// memory-recall · lib/snapshot.js
//
// WAL 一致性快照：把 db（+wal）复制到隔离目录，让 SQLite 在副本上完成恢复。
//
// 安全不变量（docs/PHASE1-S1-DESIGN-REVIEW-V4.md §2.1）：
//   R1  H_a 必须在复制主库之前读
//   R2  H_b 必须在复制 WAL 之后读
//   R3  db 先复制、wal 后复制（顺序不可交换）
//
// 其余规则：
//   - 两阶段发布：先写 .part，校验通过才 **link** 成正式名（原子不覆盖），最后写 ok 标记
//   - 副本一律用读写方式打开（WAL 恢复需要写 shm/wal，且只读连接可能被拒）
//   - 一切写操作只发生在 tmpdir 内，源工作区零写入
//   - 任何 suspect 判定都不产出副本（fail-closed）

import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { judgeGenerations, readDbHeader, readWalHeader, scanWal } from './wal.js'
import { copyFdToFile, openVerifiedFile, sha256Fd } from './fs-safe.js'
import { openReadWriteDb } from './sqlite.js'

/** 单个库的复制上限，超过直接跳过（避免把磁盘打满）。 */
export const DEFAULT_MAX_DB_BYTES = 256 * 1024 * 1024

const SNAPSHOT_ROOT = join(tmpdir(), 'memory-recall')
const SYSTEM_TEMP = resolve(tmpdir())

/** POSIX 权限；Windows 忽略 mode（由 ACL 决定），不得假定其语义。 */
const DIR_MODE = 0o700
const FILE_MODE = 0o600
const POSIX = process.platform !== 'win32'

/**
 * 硬链接不可用的错误码。命中即 fail-closed —— 不退回 rename 覆盖方案。
 *
 * 这些码的共同语义是「这次 link 根本没建立」：正式名不存在，因此没有半发布状态。
 *
 * - EEXIST 不在此列：那是「目标已被占用」，归 dest-exists。
 * - EACCES / EMLINK / EINVAL 也不在此列：它们分别是「目录不可写」「链接数上限」
 *   「参数非法」，不是文件系统能力缺失，归 link-failed。两者都是 fail-closed，
 *   区别只在归因措辞 —— 不要把原因说错。
 * - EPERM 在 Windows / FAT / 部分 SMB 上是「该卷不支持硬链接」的实际返回码，
 *   因此必须在此列；「目标是目录」那种 EPERM 会被 lstat 复检先行识别。
 */
const HARDLINK_UNSUPPORTED = new Set(['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'])

/** 目录是否「组和其他人完全不可访问」。Windows 无 POSIX 位语义，调用方须先判 POSIX。 */
function modeIsPrivate(mode) {
  return (mode & 0o077) === 0
}

/** 两个路径是否指向同一个位置（Windows 大小写不敏感）。 */
function samePath(a, b) {
  const ra = resolve(a)
  const rb = resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function sha256OfVerifiedFile(file) {
  const opened = openVerifiedFile(file)
  if (!opened.ok) return null
  try {
    return sha256Fd(opened.fd)
  } catch {
    return null
  } finally {
    try {
      closeSync(opened.fd)
    } catch {
      /* 忽略 */
    }
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* 不支持就忙等一次，忽略 */
  }
}

/** 删除快照目录；Windows 上文件可能被短暂占用，重试三次。 */
export function disposeSnapshot(dir) {
  if (typeof dir !== 'string' || dir === '') return false
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return true
    } catch {
      if (attempt === 2) return false
      sleepSync(50)
    }
  }
  return false
}

function fail(reason, detail) {
  return { ok: false, reason, detail: detail === undefined ? null : String(detail) }
}

/**
 * 复制一份快照。
 *
 * 安全判定的顺序（任一不满足即 fail-closed，不产出副本）：
 *   1. 主库复制窗口检查（H-2）：复制前后 size / changeCounter / ino / dev / mtime 全等；
 *      **无 WAL 时额外要求副本与源逐字节相同**（没有帧可修复撕裂）。
 *   2. 世代判定（C-1）：只有 same 与 none 被接受。advanced 意味着窗口内发生过 WAL reset，
 *      旧世代里尚未回填的页已不可恢复，必须拒绝。
 *
 * 必须明说的边界：change counter 只看得到「主库文件被实际写入」，WAL 模式下
 * checkpoint 若只回填非 page 1 的页则它不变——因此它是**探测器**，不是证明。
 * 无 WAL 场景真正的证明来自「副本哈希 == 源哈希」，二者不可互相替代。
 *
 * @param {string} dbPath 源 memory.db
 * @param {{ now?: () => number, maxBytes?: number, workspaceKey?: string, rootDir?: string,
 *           hooks?: { afterDbCopy?: Function, judge?: Function } }} [opts]
 *        hooks 仅供测试注入，生产调用方（lib/memory.js）不传。
 * @returns {{ok:true, dir:string, dbPath:string, walPath:string|null, copyAt:number,
 *            generation:object, walPresent:boolean, dbSha256:string|null,
 *            walSha256:string|null, walSize:number|null, dbWindow:object,
 *            dispose:() => boolean}
 *          | {ok:false, reason:string, detail:string|null}}
 */
export function createSnapshot(dbPath, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : DEFAULT_MAX_DB_BYTES
  const hooks = opts.hooks !== null && typeof opts.hooks === 'object' ? opts.hooks : {}

  if (typeof dbPath !== 'string' || dbPath === '') return fail('missing-db')
  if (!existsSync(dbPath)) return fail('missing-db')

  const srcWal = `${dbPath}-wal`

  // ── R1：窗口左边界必须在复制主库之前读 ──────────────────────────────────
  const headBefore = readWalHeader(srcWal)
  // WAL 被换成符号链接 / 非普通文件：拒绝，且绝不读链接目标
  if (headBefore.state === 'unsafe') return fail('wal-unsafe', headBefore.detail)

  // 打开主库并把 inode 锁在同一个 fd 上：之后所有字节都从这里读，
  // 不在「校验过的路径」和「实际读的路径」之间留第二次 open。
  const src = openVerifiedFile(dbPath)
  if (!src.ok) return fail(`db-${src.reason}`)

  let dir = null
  // 发布阶段的部分成功（硬链接已建立、但 .part 名字没删掉）。
  // 这类目录仍然是**有效**快照，只是多一个文件；不做回滚，只留诊断。
  const publishWarnings = []
  try {
    const dbBefore = probeDb(dbPath, src.stat)
    if (!dbBefore.ok) return fail('db-window-unverified', dbBefore.reason)
    if (!dbBefore.headerOk) return fail('db-window-unverified', `header:${dbBefore.headerReason}`)
    if (dbBefore.size > maxBytes) return fail('too-large', dbBefore.size)

    const rootDir = typeof opts.rootDir === 'string' && opts.rootDir !== '' ? opts.rootDir : SNAPSHOT_ROOT
    // key 只允许落在 rootDir 下：调用方可传 workspaceKey，未净化时会用 `..` 逃出去
    const rawKey = opts.workspaceKey ?? createHash('sha256').update(resolve(dbPath)).digest('hex')
    const key = String(rawKey).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'default'
    const keyDir = join(rootDir, key)
    const instDir = join(keyDir, `${now()}-${Math.random().toString(36).slice(2, 8)}`)

    // F-1：三者策略不同，不能一视同仁
    //   rootDir / keyDir 可能是上一轮留下的 → 只校验、绝不 chmod；不私有就拒绝
    //   实例目录必须由本次独占创建 → 已存在即异常
    const rootCheck = ensurePrivateDir(rootDir, hooks)
    if (!rootCheck.ok) return fail(`root-${rootCheck.reason}`, rootCheck.detail)
    const keyCheck = ensurePrivateDir(keyDir, hooks)
    if (!keyCheck.ok) return fail(`key-${keyCheck.reason}`, keyCheck.detail)
    const instCheck = createPrivateDirExclusive(instDir, hooks)
    if (!instCheck.ok) return fail(instCheck.reason, instCheck.detail)
    dir = instDir

    // ── R3：先 db（从已校验的 fd 复制，不重开路径）────────────────────────
    const dstDb = join(dir, 'db')
    const dbCopy = copyFdToFile(src.fd, `${dstDb}.part`, { mode: FILE_MODE })
    if (!dbCopy.ok) {
      disposeSnapshot(dir)
      dir = null
      return fail('copy-failed', dbCopy.reason)
    }
    const dbPublish = publishPart(`${dstDb}.part`, dstDb, hooks)
    if (!dbPublish.ok) {
      disposeSnapshot(dir)
      dir = null
      return fail(dbPublish.reason, dbPublish.detail)
    }
    if (dbPublish.partial) pushPublishWarning(publishWarnings, 'db', dbPublish)

    // 测试钩子：在「主库已复制、WAL 未复制」的窗口内制造源库变化
    if (typeof hooks.afterDbCopy === 'function') hooks.afterDbCopy({ dbPath, dir })

    // ── 再 wal（可能不存在：meow 正常关闭后会删掉）─────────────────────────
    const dstWal = join(dir, 'db-wal')
    let walCopied = false
    if (existsSync(srcWal)) {
      const wal = openVerifiedFile(srcWal)
      if (!wal.ok) {
        // 符号链接 / 非普通文件 / 校验后被换走：一律拒绝，绝不读链接目标
        disposeSnapshot(dir)
        dir = null
        return fail(`wal-${wal.reason}`)
      }
      try {
        const walCopy = copyFdToFile(wal.fd, `${dstWal}.part`, { mode: FILE_MODE })
        if (!walCopy.ok) {
          disposeSnapshot(dir)
          dir = null
          return fail('copy-failed', walCopy.reason)
        }
      } finally {
        try {
          closeSync(wal.fd)
        } catch {
          /* 忽略 */
        }
      }
      const walPublish = publishPart(`${dstWal}.part`, dstWal, hooks)
      if (!walPublish.ok) {
        disposeSnapshot(dir)
        dir = null
        return fail(walPublish.reason, walPublish.detail)
      }
      if (walPublish.partial) pushPublishWarning(publishWarnings, 'db-wal', walPublish)
      walCopied = true
    }

    // ── R2：窗口右边界必须在复制 WAL 之后读 ───────────────────────────────
    const headAfter = readWalHeader(srcWal)
    if (headAfter.state === 'unsafe') {
      disposeSnapshot(dir)
      dir = null
      return fail('wal-unsafe', headAfter.detail)
    }

    // ── 主库复制窗口检查 ──────────────────────────────────────────────────
    const dbAfter = probeDb(dbPath)
    let changedBy = windowChanged(dbBefore, dbAfter)
    const dbSha256 = sha256OfVerifiedFile(dstDb)
    let sourceEqualsCopy = null

    if (changedBy === null && !walCopied) {
      // 无 WAL ⟹ 撕裂没有帧可修复 ⟹ 必须证明副本与源逐字节一致。
      // 这是本分支唯一能拿出的「窗口内主库稳定」的正面证据。
      const srcSha = sha256OfVerifiedFile(dbPath)
      sourceEqualsCopy = srcSha !== null && srcSha === dbSha256
      if (!sourceEqualsCopy) changedBy = 'content'
    }

    const dbWindow = {
      stable: changedBy === null,
      changedBy,
      walPresent: walCopied,
      sizeBefore: dbBefore.size ?? null,
      sizeAfter: dbAfter.ok ? dbAfter.size : null,
      changeCounterBefore: dbBefore.changeCounter,
      changeCounterAfter: dbAfter.ok ? dbAfter.changeCounter : null,
      mtimeBefore: dbBefore.mtimeMs ?? null,
      mtimeAfter: dbAfter.ok ? dbAfter.mtimeMs : null,
      sourceEqualsCopy,
      // F-3：proofLevel 只在**真的拿到字节等价证据**时才允许写 byte-equality。
      // 诚实标注：stable=true 也只是「未探测到变化」，不构成复制期间主库未被修改的证明。
      proofLevel: walCopied ? 'probe-only' : sourceEqualsCopy === true ? 'byte-equality' : 'none',
      // 一致性结论的依据在哪一侧，避免把「探测器」误读成「证明」
      consistencyBasis: walCopied ? 'wal-replay' : 'byte-equality',
    }

    if (!dbWindow.stable) {
      disposeSnapshot(dir)
      dir = null
      // 两类失败必须区分：
      //   db-changed-in-window  —— 探测到了实际变化（size / changeCounter / identity / mtime / 内容）
      //   db-window-unverified  —— 连探测都做不了（stat 失败 / 主库头不可读）
      const verified = changedBy === 'probe-unavailable' || changedBy === 'header-unreadable'
      return fail(
        verified ? 'db-window-unverified' : 'db-changed-in-window',
        JSON.stringify({
          changedBy,
          sizeBefore: dbWindow.sizeBefore,
          sizeAfter: dbWindow.sizeAfter,
          changeCounterBefore: dbWindow.changeCounterBefore,
          changeCounterAfter: dbWindow.changeCounterAfter,
        }),
      )
    }

    // ── 世代判定（C-1）──────────────────────────────────────────────────────
    const generation =
      typeof hooks.judge === 'function'
        ? hooks.judge(headBefore, headAfter, walCopied)
        : judgeGenerations(headBefore, headAfter, walCopied)

    if (!isSnapshotGenerationAcceptable(generation.verdict, { walCopied, sourceEqualsCopy })) {
      disposeSnapshot(dir)
      dir = null
      // 拒绝原因必须自解释，且不得长得像成功标签：
      //   advanced → 窗口内发生过 WAL reset（原始 reason 'wal-reset' 读起来像「正常 reset 了」）
      //   same     → 判定为同世代，但 WAL 没被复制，缺少「帧可重放」这一前提
      //   none     → 两侧都没 WAL，但缺少字节等价证据
      const reason = (() => {
        if (generation.verdict === 'advanced') return 'wal-reset-in-window'
        if (generation.verdict === 'same') return 'wal-generation-unverified'
        if (generation.verdict === 'none') return 'wal-absent-without-byte-equality'
        if (generation.verdict === 'suspect') return generation.reason ?? 'wal-generation-suspect'
        return `wal-generation-${String(generation.verdict)}`
      })()
      return fail(
        reason,
        generation.detail ??
          `verdict=${generation.verdict} delta=${generation.delta ?? 'n/a'} walCopied=${walCopied} sourceEqualsCopy=${sourceEqualsCopy}`,
      )
    }

    const copyAt = now()
    const walSize = walCopied ? statSync(dstWal).size : null

    const meta = {
      schema: 3,
      mode: 'snapshot',
      copyAt,
      dbBytes: statSync(dstDb).size,
      dbSha256,
      walPresent: walCopied,
      walSize,
      walSha256: walCopied ? sha256OfVerifiedFile(dstWal) : null,
      dbWindow,
      publishWarnings,
      generation: {
        verdict: generation.verdict,
        reason: generation.reason ?? null,
        delta: generation.delta ?? 0,
        salt1: headAfter.state === 'ok' ? headAfter.salt1 : null,
        salt2: headAfter.state === 'ok' ? headAfter.salt2 : null,
        ckptSeq: headAfter.state === 'ok' ? headAfter.ckptSeq : null,
      },
    }
    // F-2：两个元数据文件都用独占创建（flag:'wx'），绝不覆盖已有文件。
    // 写入失败时 ok 不会出现，因此不构成「已发布」。
    try {
      writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(meta, null, 2), { mode: FILE_MODE, flag: 'wx' })
      // ok 标记最后写：没有它一律视为残骸
      writeFileSync(join(dir, 'ok'), '', { mode: FILE_MODE, flag: 'wx' })
    } catch (e) {
      disposeSnapshot(dir)
      dir = null
      return fail(e?.code === 'EEXIST' ? 'dest-exists' : 'publish-failed', e?.code ?? String(e?.message))
    }

    return {
      ok: true,
      dir,
      dbPath: dstDb,
      walPath: walCopied ? dstWal : null,
      copyAt,
      generation,
      dbWindow,
      walPresent: walCopied,
      dbSha256,
      walSha256: meta.walSha256,
      walSize,
      publishWarnings,
      dispose: () => disposeSnapshot(dir),
    }
  } catch (e) {
    if (dir !== null) disposeSnapshot(dir)
    return fail('copy-failed', e?.code ?? e?.message)
  } finally {
    try {
      closeSync(src.fd)
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 世代判定是否可接受。**只有两种组合是明确安全的（F-3）。**
 *
 * | verdict    | 附加条件                                     | 依据 |
 * |------------|----------------------------------------------|------|
 * | `same`     | 必须 `walCopied === true`                    | 帧链完整 ⟹ 重放可修复任何撕裂 |
 * | `none`     | 必须 `walCopied === false` 且字节等价证据成立 | 无帧可修复 ⟹ 只能靠内容同一 |
 * | 其它       | 一律拒绝                                      | advanced / suspect / 未知 |
 *
 * `same` 但没复制到 WAL 是**不可接受**的：`same` 只说明两侧盐值相同，
 * 而「撕裂可被重放修复」这个前提要求我们手里确实有那份 WAL。
 *
 * @param {'same'|'advanced'|'none'|'suspect'|string} verdict
 * @param {{walCopied:boolean, sourceEqualsCopy:boolean|null}} ctx
 */
export function isSnapshotGenerationAcceptable(verdict, ctx = {}) {
  const { walCopied, sourceEqualsCopy } = ctx
  if (verdict === 'same') return walCopied === true
  if (verdict === 'none') return walCopied === false && sourceEqualsCopy === true
  return false
}

/** 读取主库的窗口探测信息。 */
function probeDb(dbPath, knownStat) {
  let st = knownStat
  if (!st) {
    try {
      st = statSync(dbPath)
    } catch (e) {
      return { ok: false, reason: e?.code ?? 'stat-failed' }
    }
  }
  const hdr = readDbHeader(dbPath)
  return {
    ok: true,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ino: Number(st.ino) || 0,
    dev: Number(st.dev) || 0,
    headerOk: hdr.ok,
    headerReason: hdr.ok ? null : hdr.reason,
    changeCounter: hdr.ok ? hdr.changeCounter : null,
  }
}

/**
 * 复制窗口内主库是否发生了变化。返回 null 表示**未探测到**变化。
 *
 * 检出能力（不得夸大）：
 *   - size / ino / dev / mtime：任何写入或替换都会触发；
 *   - changeCounter：只在主库文件被实际写入时递增。WAL 模式下若 checkpoint
 *     只回填了非 page 1 的页，它**不变**——这是已知盲区。
 *   - 时间戳精度受文件系统限制（FAT 2 秒、部分网络文件系统更粗），
 *     窗口短于精度时可能漏检。
 * 因此本函数是 fail-closed 的**探测器**，不是证明。
 */
function windowChanged(before, after) {
  if (!before?.ok || !after?.ok) return 'probe-unavailable'
  if (!before.headerOk || !after.headerOk) return 'header-unreadable'
  if (before.size !== after.size) return 'size'
  if (before.changeCounter !== after.changeCounter) return 'change-counter'
  if (before.ino !== after.ino || before.dev !== after.dev) return 'identity'
  if (before.mtimeMs !== after.mtimeMs) return 'mtime'
  return null
}

/**
 * 创建（必要时）并确认一个私有目录 —— 用于 rootDir 与 keyDir。
 *
 * F-1 的核心规则：
 *   - **本次创建**：收紧到 0700；收紧失败、或收紧后仍非私有 ⟹ 失败（隔离无法保证，不允许吞错）
 *   - **已存在**：只校验，**绝不 chmod**；归属不可确认或权限不私有 ⟹ 失败
 *
 * 之所以对已存在目录「拒绝而不收紧」：调用方传进来的目录可能根本不是我们的，
 * chmod 它就是在改别人的权限（`rootDir: '/tmp'` 甚至会把系统临时目录改坏）。
 * 无法安全判断归属时按需求拒绝，而不是猜。
 *
 * Windows：没有 POSIX 位语义，`mode` 只反映只读位，因此**不做位检查、也不 chmod**（因此也不断言私有）。
 * 该平台的隔离依赖 `%TEMP%` 的每用户 ACL —— 这是外部前提，不是本函数保证的。
 *
 * @param {string} dir
 * @param {{chmod?: Function}} [hooks] 仅测试注入
 * @returns {{ok:true, created:boolean} | {ok:false, reason:string, detail?:string}}
 */
function ensurePrivateDir(dir, hooks = {}) {
  // 系统临时目录本身永远不是「私有目录」，不允许被当成 rootDir（双平台可判，且不改其权限）
  if (samePath(dir, SYSTEM_TEMP)) return { ok: false, reason: 'dir-is-system-temp' }

  let created = false
  try {
    // 非 recursive：需要知道「这一层是不是我们建的」，recursive 会把判断抹掉
    mkdirSync(dir, { mode: DIR_MODE })
    created = true
  } catch (e) {
    if (e?.code !== 'EEXIST') return { ok: false, reason: 'mkdir-failed', detail: e?.code ?? String(e?.message) }
  }

  let st
  try {
    st = lstatSync(dir)
  } catch (e) {
    return { ok: false, reason: 'stat-failed', detail: e?.code ?? String(e?.message) }
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'dir-is-symlink' }
  if (!st.isDirectory()) return { ok: false, reason: 'not-a-directory' }

  if (!POSIX) return { ok: true, created } // Windows：无可验证的 POSIX 位

  // 归属确认（POSIX 才有 uid）
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return { ok: false, reason: 'dir-not-owned', detail: `uid=${st.uid}` }
  }

  if (created) {
    try {
      if (typeof hooks.chmod === 'function') hooks.chmod(dir)
      else chmodSync(dir, DIR_MODE)
    } catch (e) {
      // 刚建的目录收紧失败，留着就是权限未收紧的空目录 → 自己收拾干净再报错
      try {
        rmdirSync(dir)
      } catch {
        /* 忽略 */
      }
      return { ok: false, reason: 'chmod-failed', detail: e?.code ?? String(e?.message) }
    }
  }

  let mode
  try {
    mode = statSync(dir).mode & 0o777
  } catch (e) {
    return { ok: false, reason: 'stat-failed', detail: e?.code ?? String(e?.message) }
  }
  if (!modeIsPrivate(mode)) {
    return {
      ok: false,
      reason: created ? 'dir-not-private-after-chmod' : 'dir-not-private',
      detail: `mode=${mode.toString(8)}`,
    }
  }
  return { ok: true, created }
}

/**
 * 独占创建一个快照实例目录 —— 名称含时间戳与随机串，本不该存在。
 *
 * 已存在一律视为异常（可能被预置了内容/链接），**不复用、不校验、直接失败**。
 * 创建后立即收紧；失败则删掉自己建的空目录并报错。
 */
function createPrivateDirExclusive(dir, hooks = {}) {
  try {
    mkdirSync(dir, { mode: DIR_MODE })
  } catch (e) {
    return {
      ok: false,
      reason: e?.code === 'EEXIST' ? 'snapshot-dir-exists' : 'mkdir-failed',
      detail: e?.code ?? String(e?.message),
    }
  }
  if (!POSIX) return { ok: true }

  const drop = () => {
    try {
      rmdirSync(dir)
    } catch {
      /* 忽略 */
    }
  }
  try {
    if (typeof hooks.chmod === 'function') hooks.chmod(dir)
    else chmodSync(dir, DIR_MODE)
  } catch (e) {
    drop()
    return { ok: false, reason: 'chmod-failed', detail: e?.code ?? String(e?.message) }
  }
  let mode
  try {
    mode = statSync(dir).mode & 0o777
  } catch (e) {
    drop()
    return { ok: false, reason: 'stat-failed', detail: e?.code ?? String(e?.message) }
  }
  if (!modeIsPrivate(mode)) {
    drop()
    return { ok: false, reason: 'dir-not-private-after-chmod', detail: `mode=${mode.toString(8)}` }
  }
  return { ok: true }
}

/**
 * 把 `.part` 发布成正式名。目标已存在即失败（F-2：不覆盖）。
 */
function pushPublishWarning(list, file, res) {
  list.push({ file, reason: res.reason ?? 'unknown', detail: res.detail ?? null })
}

/**
 * 把 `.part` 发布成正式名。**原子不覆盖。**
 *
 * 为什么不用 `rename`：`rename(2)` 在 POSIX 上原子**替换**目标，Windows 上
 * Node 走 `MoveFileEx + MOVEFILE_REPLACE_EXISTING` 同样替换（本机实测：目标为
 * 已存在普通文件时 rename 成功并把内容换成新文件）。所以「先 lstat 判不存在、
 * 再 rename」的写法在 `[lstat, rename]` 之间有一个真实窗口：窗口内目标被创建，
 * 就会被静默覆盖。私有目录只缩小窗口，不消除它，不能拿它当证明。
 *
 * 为什么用 `link`：`link(2)` 在目标已存在时**必然**返回 `EEXIST`，不替换、不跟随链接。
 * 这是内核层面的原子「不存在才创建」，没有窗口。
 *
 * 发布成功后的清理：`unlink(partPath)` 只删除 `.part` 这个名字，此时正式名已指向
 * 同一 inode（nlink 由 2 变 1），内容不受影响。所以：
 *   - unlink 失败**不得**回滚 `finalPath`（回滚等于丢弃已发布的数据）；
 *   - 返回 `partial: true` 并保留诊断，让调用方知道目录里多了一个 `.part`。
 *
 * @param {string} partPath
 * @param {string} finalPath
 * @param {{link?:Function, unlink?:Function}} [hooks] 仅测试注入
 * @returns {{ok:true, published:true, partial:boolean, reason?:string, detail?:string}
 *          | {ok:false, published:false, reason:string, detail?:string}}
 */
export function publishPart(partPath, finalPath, hooks = {}) {
  // 前置 lstat 只为给出精确 reason（符号链接 vs 已存在）；安全边界是下面的 link
  let pre = null
  try {
    pre = lstatSync(finalPath)
  } catch {
    /* 不存在 = 正常 */
  }
  if (pre !== null) {
    return {
      ok: false,
      published: false,
      reason: pre.isSymbolicLink() ? 'dest-is-symlink' : pre.isDirectory() ? 'dest-is-directory' : 'dest-exists',
      detail: 'precheck',
    }
  }

  const link = typeof hooks.link === 'function' ? hooks.link : linkSync
  try {
    // 原子：目标存在则 EEXIST；不替换、不跟随符号链接
    link(partPath, finalPath)
  } catch (e) {
    const code = e?.code
    // 无论什么错误，先确认正式名有没有被创建 —— 绝不留下「半发布」
    let now = null
    try {
      now = lstatSync(finalPath)
    } catch {
      /* 未创建 */
    }
    if (now !== null) {
      return {
        ok: false,
        published: false,
        reason: now.isSymbolicLink() ? 'dest-is-symlink' : now.isDirectory() ? 'dest-is-directory' : 'dest-exists',
        detail: `link:${code ?? 'unknown'}`,
      }
    }
    if (HARDLINK_UNSUPPORTED.has(code)) {
      // 文件系统不支持硬链接（FAT/exFAT、部分网络盘、SMB）：fail-closed，不退回 rename
      return { ok: false, published: false, reason: 'hardlink-unsupported', detail: code }
    }
    return { ok: false, published: false, reason: 'link-failed', detail: code ?? String(e?.message) }
  }

  // link 已成功：finalPath 即为发布态，从此刻起任何失败都不许删除它
  const unlink = typeof hooks.unlink === 'function' ? hooks.unlink : unlinkSync
  try {
    unlink(partPath)
  } catch (e) {
    return {
      ok: true,
      published: true,
      partial: true,
      reason: 'unlink-part-failed',
      detail: `${e?.code ?? 'unknown'}:${partPath}`,
    }
  }
  return { ok: true, published: true, partial: false }
}

/**
 * 在副本上做结构完整性与事务边界校验。
 *
 * 注意：打开副本会触发 WAL 恢复（写副本的 shm/wal），这是预期行为——
 * 副本在 tmpdir 内，"修复副本"正是我们需要的。
 *
 * @param {{dbPath:string, walPath:string|null}} snap
 * @returns {{ok:boolean, quickCheck:string, pageCount:number|null,
 *            boundary:{lastCommitFrame:number|null, dbPages:number|null, pageCount:number|null, match:boolean|null}|null,
 *            reason?:string, detail?:string}}
 */
export function verifySnapshot(snap, hooks = {}) {
  let conn = null
  try {
    conn = openReadWriteDb(snap.dbPath)
  } catch (e) {
    return { ok: false, quickCheck: 'open-failed', pageCount: null, boundary: null, reason: 'open-failed', detail: e?.code }
  }

  try {
    let quickCheck = 'unknown'
    try {
      const row = conn.prepare('PRAGMA quick_check').get()
      quickCheck = row?.quick_check ?? String(Object.values(row ?? {})[0] ?? 'unknown')
    } catch (e) {
      return { ok: false, quickCheck: 'error', pageCount: null, boundary: null, reason: 'quick-check-failed', detail: e?.code }
    }

    if (quickCheck !== 'ok') {
      return { ok: false, quickCheck, pageCount: null, boundary: null, reason: 'snapshot-corrupt' }
    }

    let pageCount = null
    try {
      pageCount = conn.prepare('PRAGMA page_count').get().page_count
    } catch {
      pageCount = null
    }

    let boundary = null
    if (snap.walPath) {
      const scan = scanWal(snap.walPath)
      if (scan.ok) {
        boundary = {
          lastCommitFrame: scan.lastCommitFrame,
          dbPages: scan.dbPagesAtLastCommit,
          pageCount,
          match: scan.dbPagesAtLastCommit === null ? null : scan.dbPagesAtLastCommit === pageCount,
        }
        if (boundary.match === false) {
          return { ok: false, quickCheck, pageCount, boundary, reason: 'snapshot-boundary-mismatch' }
        }
      } else {
        // 副本 WAL 扫不动，说明复制到的不是可解析的 WAL —— 边界不可验证
        boundary = { lastCommitFrame: null, dbPages: null, pageCount, match: null, scanReason: scan.reason }
      }
    }

    // 允许调用方在同一个连接上读完数据再关闭：
    // 这样副本的 -wal 只会被 checkpoint 一次，也避免只读重开时重建 shm。
    if (typeof hooks.onReady === 'function') {
      try {
        hooks.onReady(conn, { quickCheck, pageCount, boundary })
      } catch (e) {
        return { ok: false, quickCheck, pageCount, boundary, reason: 'read-failed', detail: e?.code ?? e?.message }
      }
    }

    return { ok: true, quickCheck, pageCount, boundary }
  } finally {
    try {
      conn.close()
    } catch {
      /* 关闭失败不影响校验结论 */
    }
  }
}

/** 清扫超过 maxAgeMs 的残骸目录（进程被杀留下的 .part / 无 ok 目录）。 */
export function sweepStaleSnapshots(opts = {}) {
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : 24 * 60 * 60 * 1000
  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  const root = typeof opts.rootDir === 'string' && opts.rootDir !== '' ? opts.rootDir : SNAPSHOT_ROOT
  const removed = []
  if (!existsSync(root)) return removed
  let keys
  try {
    keys = readdirSync(root)
  } catch {
    return removed
  }
  for (const key of keys) {
    const keyDir = join(root, key)
    let entries
    try {
      entries = readdirSync(keyDir)
    } catch {
      continue
    }
    for (const name of entries) {
      const full = join(keyDir, name)
      let age
      try {
        age = now - statSync(full).mtimeMs
      } catch {
        continue
      }
      const hasOk = existsSync(join(full, 'ok'))
      if (!hasOk || age > maxAgeMs) {
        if (disposeSnapshot(full)) removed.push(full)
      }
    }
  }
  return removed
}
