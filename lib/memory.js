// memory-recall · lib/memory.js
//
// 统一读取接口 + 混合调度（Live → Snapshot → 受限 Direct）。
//
// 对外只有两个函数：
//   readMemory(workspace, options)         —— 读四层记忆 + dream_skip，返回统一结构
//   classifyAge(copyAt, readAt, maxAgeMs)  —— 副本年龄分档（纯函数，可单测）
//
// 设计约束（docs/PHASE1-S1-DESIGN-REVIEW-V4.md）：
//   1. Live 优先：只读连接 + 单个读事务内完成四层读取。
//      Live 的语义是「事务建立时可见的最新一致性状态」，不承诺读取瞬间的最新提交。
//   2. Live 失败后必须**重新检查源库**，不得沿用失败时的观察再决定是否快照。
//   3. Snapshot 由 SQLite 在副本上恢复，并做世代/完整性/边界三重校验。
//      只承诺 copyAge（副本年龄），不承诺 dataAge（数据年龄）。
//   4. Direct 仅用于非 WAL 库；WAL 库（无论 -wal 是否存在）一律交给 Snapshot。
//      原因：只读连接在 -shm 缺失时会创建 -shm 与 0 字节 -wal，与「源工作区零写入」不可兼得。
//   5. 调度器绝不违反调用方的 allowedModes / maxAgeMs 限制。
//   6. 复用 lib/db.js 的 loadEntries / readSkipInject（纯函数，零重复实现）。

import { closeSync, existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { loadEntries, readSkipInject } from './db.js'
import { openVerifiedFile, sha256Fd } from './fs-safe.js'
import {
  inspectRollbackJournal,
  readDbHeader,
} from './wal.js'
import { createSnapshot, disposeSnapshot, verifySnapshot } from './snapshot.js'
import { openReadOnlyDb, setBusyTimeout } from './sqlite.js'

/** 默认允许的模式顺序，即调度优先级。 */
export const DEFAULT_MODES = ['live', 'snapshot', 'direct']

/** busy_timeout：与 v0.1 保持一致（200ms）。 */
const BUSY_TIMEOUT_MS = 200

/** SQLite 错误码（sqlite3.h 主码）。 */
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const SQLITE_READONLY = 8
const SQLITE_CORRUPT = 11
const SQLITE_CANTOPEN = 14
/** SQLITE_READONLY | (3 << 8)：需要回滚但连接只读。 */
const SQLITE_READONLY_ROLLBACK = 776

function errCode(e) {
  return typeof e?.errcode === 'number' ? e.errcode : null
}

/** 把 SQLite 错误映射为稳定的 reason 字符串。 */
function mapSqliteError(e) {
  switch (errCode(e)) {
    case SQLITE_BUSY:
    case SQLITE_LOCKED:
      return 'source-busy'
    case SQLITE_READONLY_ROLLBACK:
      return 'journal-hot-confirmed'
    case SQLITE_READONLY:
      return 'source-readonly'
    case SQLITE_CORRUPT:
      return 'source-corrupt'
    case SQLITE_CANTOPEN:
      return 'source-cantopen'
    default:
      return 'source-error'
  }
}

/**
 * 文件内容指纹（用于判断 -shm 是否被写过）。
 * 走 fs-safe 的校验式打开：符号链接 / 非普通文件 / 读失败一律返回 null，
 * 不会跟随链接读取目标内容。
 */
function fileDigest(p) {
  const opened = openVerifiedFile(p)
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

/**
 * 副本年龄分档。纯函数：不读时钟、不碰文件。
 *
 * 语义（V4 §4.1）：copyAge 是副本从生成到被读的时长，它是 dataAge 的**下界**，
 * 不是上界。maxAge 约束的是副本年龄，不是数据新鲜度。
 *
 * @param {number|null} copyAt 副本生成时刻（epoch ms）
 * @param {number} readAt 读取时刻（epoch ms）
 * @param {number|null} maxAgeMs 允许的最大副本年龄；null 表示不限制
 * @returns {{state:'fresh'|'stale'|'unknown', blocking:boolean, policy:'bounded'|'unbounded',
 *            copyAgeMs:number|null, maxAgeMs:number|null, overdueMs:number|null, ageUnknown:boolean}}
 */
export function classifyAge(copyAt, readAt, maxAgeMs) {
  const policy = maxAgeMs === null || maxAgeMs === undefined ? 'unbounded' : 'bounded'
  const base = { policy, maxAgeMs: policy === 'bounded' ? maxAgeMs : null }

  const unknown = () => ({
    ...base,
    state: 'unknown',
    blocking: policy === 'bounded',
    copyAgeMs: null,
    overdueMs: null,
    ageUnknown: true,
  })

  if (typeof copyAt !== 'number' || !Number.isFinite(copyAt)) return unknown()
  if (typeof readAt !== 'number' || !Number.isFinite(readAt)) return unknown()

  const copyAgeMs = readAt - copyAt
  // 时钟回拨：copyAt 落在未来，算不出可信年龄
  if (copyAgeMs < 0) return unknown()

  if (policy === 'unbounded' || copyAgeMs <= maxAgeMs) {
    return { ...base, state: 'fresh', blocking: false, copyAgeMs, overdueMs: null, ageUnknown: false }
  }
  return {
    ...base,
    state: 'stale',
    blocking: true,
    copyAgeMs,
    overdueMs: copyAgeMs - maxAgeMs,
    ageUnknown: false,
  }
}

/**
 * 检查 memory.db 的三个附属文件不是符号链接。
 *
 * 必须在任何读取之前调用：`readWalHeader` / `scanWal` / `inspectRollbackJournal`
 * 各自的 fs-safe 层是第二道防线，但在这里拒绝可以保证**链接目标一个字节都不被读**，
 * 并且给出可区分的原因。
 *
 * 检查与使用之间仍有 TOCTOU 窗口，这里只做「早退」；真正的竞态防护在
 * `lib/fs-safe.js` 的 open + fstat 身份比对里（Windows 无 O_NOFOLLOW，那层是唯一防线）。
 *
 * @param {string} dbPath
 * @returns {{ok:true} | {ok:false, reason:string, detail:string}}
 */
function checkAuxFiles(dbPath) {
  for (const [suffix, label] of [
    ['-wal', 'wal'],
    ['-shm', 'shm'],
    ['-journal', 'journal'],
  ]) {
    const p = `${dbPath}${suffix}`
    let st
    try {
      st = lstatSync(p)
    } catch {
      continue // 不存在是正常状态
    }
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-aux', detail: label }
    if (!st.isFile()) return { ok: false, reason: 'aux-not-a-file', detail: label }
  }
  return { ok: true }
}

/**
 * 解析并校验目标库路径。
 *
 * 与 v0.1 同口径（拒绝符号链接、拒绝越出 .dsh-meow），但**不使用 realpath 替换路径**：
 * SQLite 依据打开时传入的路径派生 `-wal` / `-shm` 名称。若用 realpath 的长名打开，
 * 而宿主用短名（8.3）或不同大小写打开，两边会指向不同的附属文件。
 * 因此 realpath 只用于安全校验，实际读写仍用原始路径（与 v0.1 一致）。
 *
 * @param {string} workspace
 * @returns {{ok:true, dbPath:string} | {ok:false, reason:string}}
 */
function resolveDb(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return { ok: false, reason: 'no-workspace' }

  const dbPath = join(workspace, '.dsh-meow', 'memory.db')

  let st
  try {
    st = lstatSync(dbPath)
  } catch {
    return { ok: false, reason: 'missing-db' }
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-db' }
  if (!st.isFile()) return { ok: false, reason: 'not-a-file' }

  let real
  try {
    real = realpathSync(dbPath)
  } catch {
    return { ok: false, reason: 'unresolvable-db' }
  }

  const meowRoot = resolve(workspace, '.dsh-meow') + sep
  if (!real.startsWith(meowRoot)) return { ok: false, reason: 'db-outside-workspace' }

  return { ok: true, dbPath }
}

/** 在给定连接上读四层 + dream_skip。调用方负责事务与关闭。 */
function readAll(conn, sessionId) {
  const loaded = loadEntries(conn)
  if (!loaded.ok) return { ok: false, reason: loaded.reason, detail: loaded.error ?? null }
  const skipInject = sessionId ? readSkipInject(conn, sessionId) : false
  return { ok: true, rows: loaded.rows, skipInject }
}

/**
 * Live 分支：只读连接 + 单个读事务。
 *
 * 副作用（docs/PHASE1-S1-EXPERIMENT-REPORT.md §3.2，仅 Windows + NTFS 实测）：
 *   - 打开：不改任何文件
 *   - 第一次 SELECT：写 -shm 的读标记
 *   - 关闭：不改任何文件、不 checkpoint、不删 -wal/-shm
 *
 * @returns {{ok:true, rows:object[], skipInject:boolean, diagnostics:object}
 *          | {ok:false, reason:string, detail?:string|null}}
 */
function tryLive(dbPath, sessionId) {
  const hdr = readDbHeader(dbPath)
  if (!hdr.ok) return { ok: false, reason: hdr.reason }
  if (!hdr.isWal) return { ok: false, reason: 'not-wal' }

  const walPath = `${dbPath}-wal`
  const shmPath = `${dbPath}-shm`
  if (!existsSync(walPath)) return { ok: false, reason: 'no-wal' }
  // 保守：-shm 不存在时不开库。只读连接在缺失时会**创建** shm 与 0 字节 wal（U1a 实证）。
  if (!existsSync(shmPath)) return { ok: false, reason: 'no-shm' }

  const shmDigestBefore = fileDigest(shmPath)

  let conn = null
  try {
    conn = openReadOnlyDb(dbPath)
  } catch (e) {
    return { ok: false, reason: mapSqliteError(e), detail: String(errCode(e)) }
  }

  try {
    setBusyTimeout(conn, BUSY_TIMEOUT_MS)

    conn.exec('BEGIN')
    const read = readAll(conn, sessionId)
    conn.exec('COMMIT')

    if (!read.ok) return { ok: false, reason: read.reason, detail: read.detail }

    const shmDigestAfter = fileDigest(shmPath)
    return {
      ok: true,
      rows: read.rows,
      skipInject: read.skipInject,
      diagnostics: {
        freshness: 'transaction-snapshot',
        // 读事务建立之后才提交的写入，本事务看不到——这是 SQLite 的保证，不是缺陷
        note: 'live 返回事务建立时可见的最新一致性状态',
        artifacts: {
          shmExistedBefore: true,
          shmExistedAfter: shmDigestAfter !== null,
          // 只读读取会写 -shm 的读标记（U1b 实证），这里如实记录
          shmWritten: shmDigestBefore !== null && shmDigestAfter !== null && shmDigestBefore !== shmDigestAfter,
        },
      },
    }
  } catch (e) {
    return { ok: false, reason: mapSqliteError(e), detail: String(errCode(e)) }
  } finally {
    try {
      conn?.close()
    } catch {
      /* 关闭失败不影响已读到的数据 */
    }
  }
}

/**
 * Snapshot 分支：复制到隔离目录，由 SQLite 在副本上恢复后读取。
 *
 * @returns {{ok:true, rows, skipInject, snapshot, generation, boundary, diagnostics}
 *          | {ok:false, reason:string, detail?:string|null}}
 */
function trySnapshot(dbPath, sessionId, opts, deps) {
  const snap = deps.createSnapshot(dbPath, { rootDir: opts.rootDir, maxBytes: opts.maxBytes, now: opts.now })
  if (!snap.ok) return { ok: false, reason: snap.reason, detail: snap.detail }

  let captured = null
  const verify = deps.verifySnapshot(snap, {
    // 与校验共用同一个连接：副本的 -wal 只会被 checkpoint 一次
    onReady: (conn) => {
      captured = readAll(conn, sessionId)
    },
  })

  if (!verify.ok) {
    disposeSnapshot(snap.dir)
    return { ok: false, reason: verify.reason, detail: verify.detail ?? null }
  }
  if (captured === null) {
    disposeSnapshot(snap.dir)
    return { ok: false, reason: 'snapshot-read-skipped' }
  }
  if (!captured.ok) {
    disposeSnapshot(snap.dir)
    return { ok: false, reason: captured.reason, detail: captured.detail }
  }

  // S1 不缓存副本：数据已在内存，读完立即删除，避免每轮残留一个目录。
  // 需要复用时（S2）再引入 copyAt/copyAge 判定与留存策略。
  disposeSnapshot(snap.dir)

  return {
    ok: true,
    rows: captured.rows,
    skipInject: captured.skipInject,
    copyAt: snap.copyAt,
    generation: snap.generation,
    boundary: verify.boundary,
    diagnostics: {
      freshness: 'snapshot-copy',
      // 副本年龄是 dataAge 的下界，不是上界（V4 §4.1）
      copyAgeIsLowerBound: true,
      quickCheck: verify.quickCheck,
      pageCount: verify.pageCount,
      walPresent: snap.walPresent,
      dbSha256: snap.dbSha256,
      walSize: snap.walSize,
      // 主库复制窗口的探测结果与证明等级，供事后归因
      dbWindow: snap.dbWindow ?? null,
      disposed: true,
    },
  }
}

/**
 * Direct 分支：就地只读。**仅非 WAL 库**。
 *
 * 适用：hdr[18]=1（rollback 模式）且无热日志。
 *
 * 不适用：**任何 WAL 模式的库**。原因不是保守，而是原理性的：
 * 只读连接在 `-shm` 缺失时会创建 `-shm` 与 0 字节 `-wal`（U1a / U1c 实测），
 * 而「WAL 模式且 `-wal` 不存在」恰恰就是附属文件缺失、必被创建的那个场景。
 * 因此「WAL 快路径」与「源工作区零写入」不可兼得，本分支不再提供它。
 * WAL 库（无论 `-wal` 是否存在）一律交给 snapshot。
 *
 * @returns {{ok:true, rows, skipInject, diagnostics}
 *          | {ok:false, reason:string, detail?:string|null}}
 */
function tryDirect(dbPath, sessionId) {
  const hdr = readDbHeader(dbPath)
  if (!hdr.ok) return { ok: false, reason: hdr.reason }
  if (!hdr.consistent) {
    return { ok: false, reason: 'format-inconsistent', detail: `write=${hdr.writeVer} read=${hdr.readVer}` }
  }
  if (hdr.readVer > 2) return { ok: false, reason: 'unsupported-format', detail: String(hdr.readVer) }

  if (hdr.isWal) {
    return { ok: false, reason: 'wal-mode-unsupported', detail: 'direct 仅支持非 WAL 库' }
  }

  // 非 WAL：热日志必须拦下。只读连接无法回滚，读到的是半更新状态。
  const journal = inspectRollbackJournal(`${dbPath}-journal`)
  if (journal.state === 'hot-suspected') {
    return {
      ok: false,
      reason: 'journal-hot',
      detail: `nRec=${journal.nRec} sectorSize=${journal.sectorSize}`,
    }
  }
  if (journal.state === 'unsafe') {
    // -journal 是符号链接 / 非普通文件：拒绝，绝不读链接目标
    return { ok: false, reason: 'journal-unsafe', detail: journal.detail }
  }

  let conn = null
  try {
    conn = openReadOnlyDb(dbPath)
  } catch (e) {
    return { ok: false, reason: mapSqliteError(e), detail: String(errCode(e)) }
  }

  try {
    setBusyTimeout(conn, BUSY_TIMEOUT_MS)
    conn.exec('BEGIN')
    const read = readAll(conn, sessionId)
    conn.exec('COMMIT')
    if (!read.ok) return { ok: false, reason: read.reason, detail: read.detail }

    return {
      ok: true,
      rows: read.rows,
      skipInject: read.skipInject,
      diagnostics: {
        freshness: 'rollback-mode-direct',
      },
    }
  } catch (e) {
    // 兜底：即使预检漏了，SQLite 也会用 776 告诉我们"需要回滚但只读"
    return { ok: false, reason: mapSqliteError(e), detail: String(errCode(e)) }
  } finally {
    try {
      conn?.close()
    } catch {
      /* 忽略 */
    }
  }
}

/** 无副本场景（live / direct）的年龄占位：copyAge 语义上不适用。 */
function noCopyAge(maxAgeMs, now) {
  return { ...classifyAge(now, now, maxAgeMs), copyAgeMs: 0, notApplicable: true }
}

/**
 * 混合调度读取。
 *
 * @param {string} workspace 工作区根（其下有 .dsh-meow/memory.db）
 * @param {{ sessionId?:string, allowedModes?:string[], maxAgeMs?:number|null,
 *           now?:() => number, rootDir?:string, maxBytes?:number }} [options]
 * @returns {{ok:true, mode:'live'|'snapshot'|'direct', rows:object[], skipInject:boolean,
 *            age:object, diagnostics:object}
 *          | {ok:false, reason:string, attempts:object[]}}
 */
export function readMemory(workspace, options = {}) {
  const opts = {
    sessionId: typeof options.sessionId === 'string' ? options.sessionId : null,
    allowedModes:
      Array.isArray(options.allowedModes) && options.allowedModes.length > 0
        ? options.allowedModes
        : DEFAULT_MODES,
    maxAgeMs: options.maxAgeMs === undefined ? null : options.maxAgeMs,
    now: typeof options.now === 'function' ? options.now : Date.now,
    rootDir: options.rootDir,
    maxBytes: options.maxBytes,
  }

  const deps = options.deps ?? { createSnapshot, verifySnapshot }
  const attempts = []
  const resolved = resolveDb(workspace)
  if (!resolved.ok) return { ok: false, reason: resolved.reason, attempts }

  const { dbPath } = resolved
  const allowed = (mode) => opts.allowedModes.includes(mode)

  // ── 0) 附属文件安全检查（必须先于任何读取）───────────────────────────────
  const aux = checkAuxFiles(dbPath)
  if (!aux.ok) {
    attempts.push({ mode: 'aux-check', ok: false, reason: aux.reason, detail: aux.detail })
    return { ok: false, reason: aux.reason, detail: aux.detail, attempts }
  }

  // ── 1) Live ────────────────────────────────────────────────────────────────
  if (allowed('live')) {
    const live = tryLive(dbPath, opts.sessionId)
    attempts.push(
      live.ok
        ? { mode: 'live', ok: true }
        : { mode: 'live', ok: false, reason: live.reason, detail: live.detail ?? null },
    )
    if (live.ok) {
      return {
        ok: true,
        mode: 'live',
        rows: live.rows,
        skipInject: live.skipInject,
        age: noCopyAge(opts.maxAgeMs, opts.now()),
        diagnostics: { ...live.diagnostics, attempts, sqlite: process.versions.sqlite ?? null },
      }
    }
  }

  // ── 2) 重新检查源库（不沿用 live 阶段的任何观察） ─────────────────────────
  const recheck = readDbHeader(dbPath)
  if (!recheck.ok) {
    attempts.push({ mode: 'recheck', ok: false, reason: recheck.reason })
    return { ok: false, reason: recheck.reason, attempts }
  }

  // ── 3) Snapshot（仅 WAL 库；非 WAL 没有 WAL 可复制） ───────────────────────
  if (allowed('snapshot')) {
    if (!recheck.isWal) {
      attempts.push({ mode: 'snapshot', ok: false, reason: 'not-wal' })
    } else {
      const snap = trySnapshot(dbPath, opts.sessionId, opts, deps)
      if (snap.ok) {
        const age = classifyAge(snap.copyAt, opts.now(), opts.maxAgeMs)
        if (age.blocking) {
          // 副本超龄或年龄无法判定：不得静默使用
          attempts.push({
            mode: 'snapshot',
            ok: false,
            reason: age.state === 'stale' ? 'copy-age-overdue' : 'copy-age-unknown',
            detail: `copyAgeMs=${age.copyAgeMs}`,
          })
        } else {
          attempts.push({ mode: 'snapshot', ok: true })
          return {
            ok: true,
            mode: 'snapshot',
            rows: snap.rows,
            skipInject: snap.skipInject,
            age,
            diagnostics: {
              ...snap.diagnostics,
              copyAt: snap.copyAt,
              copyAgeMs: age.copyAgeMs,
              agePolicy: age.policy,
              ageUnknown: age.ageUnknown,
              generation: snap.generation,
              boundary: snap.boundary,
              attempts,
              sqlite: process.versions.sqlite ?? null,
            },
          }
        }
      } else {
        attempts.push({ mode: 'snapshot', ok: false, reason: snap.reason, detail: snap.detail ?? null })
      }
    }
  }

  // ── 4) Direct（受限：非 WAL 且无热日志，或 WAL 但无 -wal） ────────────────
  if (allowed('direct')) {
    const direct = tryDirect(dbPath, opts.sessionId)
    attempts.push(
      direct.ok
        ? { mode: 'direct', ok: true }
        : { mode: 'direct', ok: false, reason: direct.reason, detail: direct.detail ?? null },
    )
    if (direct.ok) {
      return {
        ok: true,
        mode: 'direct',
        rows: direct.rows,
        skipInject: direct.skipInject,
        age: noCopyAge(opts.maxAgeMs, opts.now()),
        diagnostics: { ...direct.diagnostics, attempts, sqlite: process.versions.sqlite ?? null },
      }
    }
  }

  const last = attempts.filter((a) => a.mode !== 'recheck').at(-1)
  return { ok: false, reason: last?.reason ?? 'all-modes-failed', attempts }
}
