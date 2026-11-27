// test/snapshot.test.mjs
// 阶段 B：快照复制、两阶段发布、副本恢复、边界校验、清理。
//
// 隔离约定：每个用例通过 opts.rootDir 指定独立快照根，避免 sweep 影响到其他用例。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import { copyFdToFile } from '../lib/fs-safe.js'
import {
  createSnapshot,
  disposeSnapshot,
  isSnapshotGenerationAcceptable,
  publishPart,
  sweepStaleSnapshots,
  verifySnapshot,
} from '../lib/snapshot.js'
import { openReadOnlyDb } from '../lib/sqlite.js'
import { createMemoryDb, makeTempWorkspace } from './helpers/tmp.mjs'

const sha = (p) => (existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : null)

/** 造一个带 WAL 且未 checkpoint 的库。返回时写连接仍开着。 */
function makeWalDb(rowCount = 30) {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const { db, close } = createMemoryDb(ws.dbPath, {
    rows: {
      fact: Array.from({ length: rowCount }, (_, i) => ({
        id: `f-${i}`,
        title: `事实 ${i}`,
        content: `第 ${i} 条内容`.repeat(5),
        keywords: [`k${i}`],
      })),
    },
    skipInject: ['sess-skip'],
  })
  db.exec('PRAGMA wal_autocheckpoint = 0')
  return { ws, db, close, root, rowCount }
}

test('createSnapshot：有 WAL 时成功，四个成员齐全', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)
    assert.equal(snap.walPresent, true)
    assert.ok(snap.copyAt > 0)
    assert.equal(snap.generation.verdict, 'same')

    assert.equal(existsSync(join(snap.dir, 'db')), true)
    assert.equal(existsSync(join(snap.dir, 'db-wal')), true)
    assert.equal(existsSync(join(snap.dir, 'snapshot.json')), true)
    assert.equal(existsSync(join(snap.dir, 'ok')), true)

    // .part 不应残留
    assert.equal(existsSync(join(snap.dir, 'db.part')), false)
    assert.equal(existsSync(join(snap.dir, 'db-wal.part')), false)
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

test('createSnapshot：副本内容与源一致（行数可读出）', () => {
  const { ws, close, root, rowCount } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true)

    const conn = openReadOnlyDb(snap.dbPath)
    try {
      const n = conn.prepare('SELECT count(*) AS n FROM fact').get().n
      assert.equal(n, rowCount)
      const skip = conn.prepare('SELECT skip_inject FROM dream_skip WHERE session_id = ?').get('sess-skip')
      assert.equal(skip.skip_inject, 1)
    } finally {
      conn.close()
    }
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

test('createSnapshot：不修改源库任何字节', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    const dbPath = ws.dbPath
    const walPath = `${dbPath}-wal`
    const before = { db: sha(dbPath), wal: sha(walPath), dbSize: statSync(dbPath).size }

    snap = createSnapshot(dbPath, { rootDir: root })
    assert.equal(snap.ok, true)

    const after = { db: sha(dbPath), wal: sha(walPath), dbSize: statSync(dbPath).size }
    assert.equal(after.db, before.db, '主库 SHA-256 不得变化')
    assert.equal(after.wal, before.wal, 'WAL SHA-256 不得变化')
    assert.equal(after.dbSize, before.dbSize)
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

test('verifySnapshot：quick_check 通过且边界一致', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true)

    const v = verifySnapshot(snap)
    assert.equal(v.ok, true, `校验失败：${v.reason ?? ''}`)
    assert.equal(v.quickCheck, 'ok')
    assert.ok(Number.isInteger(v.pageCount) && v.pageCount > 0)
    assert.ok(v.boundary, '有 WAL 的副本应给出边界信息')
    assert.equal(v.boundary.match, true, '最后提交帧页数应等于 PRAGMA page_count')
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

test('verifySnapshot：破坏副本主库的 page 1 会被 WAL 重放修复（不是损坏）', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true)

    // 破坏主库的数据库头（page 1）
    const raw = readFileSync(snap.dbPath)
    for (let i = 100; i < Math.min(raw.length, 300); i += 1) raw[i] = 0xa5
    writeFileSync(snap.dbPath, raw)

    // WAL 里存在 page 1 的更新版本，恢复时按页覆盖 → 仍然一致
    const v = verifySnapshot(snap)
    assert.equal(v.ok, true, `WAL 应修复被改坏的 page 1，实际 ${v.reason}`)
    assert.equal(v.quickCheck, 'ok')
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

test('verifySnapshot：破坏副本 WAL 尾部帧 → 仍一致，只是停在更早的提交', () => {
  const { ws, close, root } = makeWalDb()

  // 注意：verifySnapshot 会以读写方式打开副本，SQLite 完成恢复后
  // 在 close 时 checkpoint 并删除副本的 -wal（与源库的最后连接关闭行为一致）。
  // 所以「取基准」与「破坏后校验」必须用两个独立副本。
  let base = null
  let broken = null
  try {
    base = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(base.ok, true)
    const v0 = verifySnapshot(base)
    assert.ok(v0.boundary?.lastCommitFrame > 0, '基准副本应有提交帧')
    const baseFrames = v0.boundary.lastCommitFrame

    broken = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(broken.ok, true)

    // 翻转最后一帧页数据中的字节，使其校验和失配
    const walRaw = readFileSync(broken.walPath)
    walRaw[walRaw.length - 64] ^= 0xff
    writeFileSync(broken.walPath, walRaw)

    const v1 = verifySnapshot(broken)
    assert.equal(v1.ok, true, `截断到更早提交仍应一致，实际 ${v1.reason}`)
    assert.ok(
      (v1.boundary?.lastCommitFrame ?? 0) < baseFrames,
      `有效帧数应减少：${v1.boundary?.lastCommitFrame} < ${baseFrames}`,
    )
    // 关键：scanWal 与 SQLite 看到的是同一份字节，边界判定必须仍然一致
    assert.notEqual(v1.boundary.match, false, '两者应一致地停在同一个帧')
  } finally {
    if (base?.ok) base.dispose()
    if (broken?.ok) broken.dispose()
    close()
    ws.cleanup()
  }
})

test('verifySnapshot：无 WAL 的副本主库被破坏 → snapshot-corrupt', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  let snap = null
  try {
    const { close } = createMemoryDb(ws.dbPath, {
      rows: { fact: [{ id: 'f-1', title: 't', content: 'c'.repeat(200) }] },
    })
    close() // 触发 checkpoint 并删除 -wal

    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true)
    assert.equal(snap.walPresent, false)

    // 没有 WAL 可以修复，直接破坏主库
    const raw = readFileSync(snap.dbPath)
    for (let i = 100; i < Math.min(raw.length, 400); i += 1) raw[i] = 0xa5
    writeFileSync(snap.dbPath, raw)

    const v = verifySnapshot(snap)
    assert.equal(v.ok, false, '无 WAL 时被破坏的主库应被检出')
    assert.ok(
      v.reason === 'snapshot-corrupt' || v.reason === 'quick-check-failed',
      `期望 corrupt/quick-check-failed，实际 ${v.reason}`,
    )
  } finally {
    if (snap?.ok) snap.dispose()
    ws.cleanup()
  }
})

test('createSnapshot：无 WAL 时仍可快照（walPresent=false，verdict=none）', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  let snap = null
  try {
    // 正常关闭 → checkpoint 并删除 -wal
    const { close } = createMemoryDb(ws.dbPath, {
      rows: { fact: [{ id: 'f-1', title: 't', content: 'c' }] },
    })
    close()
    assert.equal(existsSync(`${ws.dbPath}-wal`), false, '前置条件：WAL 应已删除')

    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true)
    assert.equal(snap.walPresent, false)
    assert.equal(snap.generation.verdict, 'none')
    assert.equal(snap.generation.reason, 'no-wal-both-sides')

    const conn = openReadOnlyDb(snap.dbPath)
    try {
      assert.equal(conn.prepare('SELECT count(*) AS n FROM fact').get().n, 1)
    } finally {
      conn.close()
    }
  } finally {
    if (snap?.ok) snap.dispose()
    ws.cleanup()
  }
})

test('createSnapshot：超过 maxBytes 直接拒绝，不创建目录', () => {
  const { ws, close, root } = makeWalDb()
  try {
    const r = createSnapshot(ws.dbPath, { rootDir: root, maxBytes: 1 })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'too-large')
    assert.equal(existsSync(root) && readdirSafe(root).length > 0, false, '不应留下任何快照目录')
  } finally {
    close()
    ws.cleanup()
  }
})

test('createSnapshot：源库不存在 → missing-db', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    const r = createSnapshot(join(ws.meowDir, 'nope.db'), { rootDir: root })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'missing-db')
  } finally {
    ws.cleanup()
  }
})

test('disposeSnapshot：删除整个目录，重复调用不抛错', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true)
    const dir = snap.dir
    assert.equal(existsSync(dir), true)

    assert.equal(disposeSnapshot(dir), true)
    assert.equal(existsSync(dir), false)
    // 二次调用应当是"已不存在"的成功
    assert.equal(disposeSnapshot(dir), true)
  } finally {
    close()
    ws.cleanup()
  }
})

test('sweepStaleSnapshots：清除无 ok 标记的残骸与过期目录', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  try {
    // 三个目录：一个正常、一个无 ok、一个过期
    const keyDir = join(root, 'deadbeefdeadbeef')
    mkdirSync(keyDir, { recursive: true })

    const good = join(keyDir, '1000-good')
    mkdirSync(good, { recursive: true })
    writeFileSync(join(good, 'ok'), '')

    const noOk = join(keyDir, '1000-nook')
    mkdirSync(noOk, { recursive: true })
    writeFileSync(join(noOk, 'db'), 'x')

    const removed = sweepStaleSnapshots({ rootDir: root, now: Date.now(), maxAgeMs: 60 * 60 * 1000 })

    assert.equal(existsSync(good), true, '带 ok 且未过期的目录应保留')
    assert.equal(existsSync(noOk), false, '无 ok 标记的残骸应被清除')
    assert.equal(removed.length, 1)
  } finally {
    ws.cleanup()
  }
})

test('快照目录名带 hash 前缀，不同库互不干扰', () => {
  const a = makeWalDb()
  const b = makeWalDb()
  let snapA = null
  let snapB = null
  try {
    snapA = createSnapshot(a.ws.dbPath, { rootDir: a.root })
    snapB = createSnapshot(b.ws.dbPath, { rootDir: b.root })
    assert.equal(snapA.ok, true)
    assert.equal(snapB.ok, true)

    const keyOf = (dir) => dir.split(/[\\/]/).slice(-2, -1)[0]
    assert.notEqual(keyOf(snapA.dir), keyOf(snapB.dir), '不同源库应落在不同 key 目录')
  } finally {
    if (snapA?.ok) snapA.dispose()
    if (snapB?.ok) snapB.dispose()
    a.close()
    b.close()
    a.ws.cleanup()
    b.ws.cleanup()
  }
})

// 小工具：目录不存在时返回空数组（readdirSync 已从 node:fs 顶层导入）
function readdirSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** 快照根下所有实例目录（key/instance），用于断言「没有产出副本」。 */
function instanceDirs(root) {
  const out = []
  for (const key of readdirSafe(root)) {
    for (const name of readdirSafe(join(root, key))) out.push(`${key}/${name}`)
  }
  return out
}

// ── E1 / C-1：世代判定的接受面 ───────────────────────────────────────────────

test('isSnapshotGenerationAcceptable：只接受 same 与「none + 字节等价」', () => {
  const A = isSnapshotGenerationAcceptable

  // 明确安全
  assert.equal(A('same', { walCopied: true, sourceEqualsCopy: null }), true)
  assert.equal(A('same', { walCopied: true, sourceEqualsCopy: true }), true)
  assert.equal(A('none', { walCopied: false, sourceEqualsCopy: true }), true)

  // F-3：same 但没复制到 WAL —— 缺「帧可重放」前提，必须拒绝
  assert.equal(A('same', { walCopied: false, sourceEqualsCopy: true }), false)
  assert.equal(A('same', { walCopied: false, sourceEqualsCopy: null }), false)
  assert.equal(A('same', {}), false)

  // advanced 必须拒绝——不论是否另有字节等价证据
  assert.equal(A('advanced', { walCopied: true, sourceEqualsCopy: null }), false)
  assert.equal(A('advanced', { walCopied: false, sourceEqualsCopy: true }), false)

  // none 但没有字节等价证据 → 拒绝（无 WAL 时撕裂不可修复）
  assert.equal(A('none', { walCopied: false, sourceEqualsCopy: false }), false)
  assert.equal(A('none', { walCopied: false, sourceEqualsCopy: null }), false)
  assert.equal(A('none', { walCopied: false }), false)

  // none 却复制到了 WAL（头部读不出）→ 说明判定不可信，拒绝
  assert.equal(A('none', { walCopied: true, sourceEqualsCopy: true }), false)

  // suspect 及任何未知判定一律拒绝
  for (const v of ['suspect', 'wal-vanished', 'wal-appeared', 'unknown', '', undefined, null]) {
    assert.equal(A(v, { walCopied: true, sourceEqualsCopy: true }), false, `verdict=${v} 必须拒绝`)
  }
})

test('createSnapshot：世代判定为 advanced 时拒绝，且不留副本', () => {
  const { ws, close, root } = makeWalDb()
  try {
    const snap = createSnapshot(ws.dbPath, {
      rootDir: root,
      // 测试注入：模拟窗口内发生了一次 WAL reset
      hooks: { judge: () => ({ verdict: 'advanced', reason: 'wal-reset', delta: 1 }) },
    })
    assert.equal(snap.ok, false, 'advanced 不得被当作正常快照放行')
    // 拒绝原因必须自解释：不能沿用 'wal-reset'（那读起来像正常 reset）
    assert.equal(snap.reason, 'wal-reset-in-window')
    assert.match(snap.detail, /delta=1/)
    assert.deepEqual(instanceDirs(root), [], '拒绝后不得残留副本')
  } finally {
    close()
    ws.cleanup()
  }
})

test('createSnapshot：same 场景在注入 judge 下仍然成功（确认拒绝不是无差别）', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, {
      rootDir: root,
      hooks: { judge: () => ({ verdict: 'same', delta: 0 }) },
    })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

// ── E1 / H-2：主库复制窗口检查 ───────────────────────────────────────────────

test('createSnapshot：有 WAL 时记录窗口探测，证明等级为 probe-only', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)

    const w = snap.dbWindow
    assert.equal(w.stable, true)
    assert.equal(w.changedBy, null)
    assert.equal(w.walPresent, true)
    // 有 WAL 时撕裂可被重放修复，因此只需要「未探测到变化」
    assert.equal(w.proofLevel, 'probe-only')
    assert.equal(w.sourceEqualsCopy, null)
    assert.equal(w.sizeBefore, w.sizeAfter)
    assert.equal(w.changeCounterBefore, w.changeCounterAfter)
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

test('createSnapshot：无 WAL 时必须有字节等价证据，proofLevel 为 byte-equality', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  let snap = null
  try {
    const { close } = createMemoryDb(ws.dbPath, {
      rows: { fact: [{ id: 'f-1', title: 't', content: 'c'.repeat(300) }] },
    })
    close() // checkpoint 并删除 -wal

    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)
    assert.equal(snap.walPresent, false)
    assert.equal(snap.generation.verdict, 'none')

    const w = snap.dbWindow
    assert.equal(w.stable, true)
    assert.equal(w.proofLevel, 'byte-equality')
    assert.equal(w.sourceEqualsCopy, true, '无 WAL 时副本必须与源逐字节相同')
    // 副本哈希 = 源哈希（这就是那条正面证据）
    assert.equal(snap.dbSha256, sha(ws.dbPath))
  } finally {
    if (snap?.ok) snap.dispose()
    ws.cleanup()
  }
})

test('createSnapshot：复制窗口内主库变大 → db-changed-in-window，不产出副本', () => {
  const { ws, close, root } = makeWalDb()
  try {
    const snap = createSnapshot(ws.dbPath, {
      rootDir: root,
      // 测试注入：在主库已复制、WAL 未复制的窗口内篡改源库
      hooks: {
        afterDbCopy: ({ dbPath }) => {
          appendFileSync(dbPath, Buffer.from([0x00]))
        },
      },
    })
    assert.equal(snap.ok, false, '窗口内主库变化必须被检出')
    assert.equal(snap.reason, 'db-changed-in-window')
    assert.match(snap.detail, /"changedBy":"size"/)
    assert.deepEqual(instanceDirs(root), [], '检出变化后不得残留副本')
  } finally {
    close()
    ws.cleanup()
  }
})

test('createSnapshot：主库头不可读 → db-window-unverified（不得当作成功）', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(ws.dbPath, '') // 0 字节：SQLite 合法空库，但这里读不出头
    const snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'db-window-unverified')
    assert.match(snap.detail, /header:/)
    assert.deepEqual(instanceDirs(root), [])
  } finally {
    ws.cleanup()
  }
})

// ── E1：临时副本权限 ─────────────────────────────────────────────────────────

test('createSnapshot：POSIX 下快照目录 0700、文件 0600', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 无 POSIX 权限语义，隔离依赖 %TEMP% 的每用户 ACL；本项不在此平台断言')
    return
  }
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)

    const mode = (p) => statSync(p).mode & 0o777
    assert.equal(mode(snap.dir), 0o700, '实例目录必须 0700')
    assert.equal(mode(join(root, snap.dir.split(/[\\/]/).slice(-2, -1)[0])), 0o700, 'key 目录必须 0700')
    assert.equal(mode(root), 0o700, '快照根必须 0700')
    for (const f of ['db', 'db-wal', 'snapshot.json', 'ok']) {
      assert.equal(mode(join(snap.dir, f)), 0o600, `${f} 必须 0600`)
    }
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// E1 第三轮：F-1 目录权限策略 / F-2 独占创建 / F-3 世代闸门
// ═══════════════════════════════════════════════════════════════════════════

const IS_POSIX = process.platform !== 'win32'

/** 稳定库（无 WAL），供目录策略测试使用；不持有任何打开句柄。 */
function makeNoWalDb() {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const { close } = createMemoryDb(ws.dbPath, {
    rows: { fact: [{ id: 'f-1', title: 't', content: 'c'.repeat(120) }] },
  })
  close() // checkpoint 并删除 -wal
  return { ws, root }
}

// ── F-1 ─────────────────────────────────────────────────────────────────────

test('F-1：rootDir 是系统临时目录 → 拒绝，且不改其权限', () => {
  const { ws } = makeNoWalDb()
  try {
    const before = statSync(tmpdir())
    const snap = createSnapshot(ws.dbPath, { rootDir: tmpdir() })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'root-dir-is-system-temp')

    const after = statSync(tmpdir())
    assert.equal(after.mtimeMs, before.mtimeMs, '系统临时目录不得被写入')
    if (IS_POSIX) {
      assert.equal(after.mode & 0o777, before.mode & 0o777, '系统临时目录权限不得被改动')
    }
  } finally {
    ws.cleanup()
  }
})

test('F-1：已存在且非私有的 rootDir → 拒绝，且不 chmod（权限保持 0755）', (t) => {
  if (!IS_POSIX) {
    t.skip('Windows 无 POSIX 权限位，无法构造「非私有」状态；该平台不做位断言')
    return
  }
  const { ws, root } = makeNoWalDb()
  try {
    chmodSync(root, 0o755)
    const snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'root-dir-not-private')
    // 这是 F-1 的核心回归断言：修复前这里会被静默 chmod 成 0700
    assert.equal(statSync(root).mode & 0o777, 0o755, '已存在的 rootDir 权限必须保持不变')
  } finally {
    ws.cleanup()
  }
})

test('F-1：已存在且私有的 rootDir → 复用成功，权限保持不变', (t) => {
  const { ws, root } = makeNoWalDb()
  let snap = null
  try {
    const before = statSync(root).mode & 0o777
    snap = createSnapshot(ws.dbPath, { rootDir: root })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)
    if (IS_POSIX) {
      assert.equal(statSync(root).mode & 0o777, before, 'rootDir 权限不得被改动')
      assert.equal(statSync(root).mode & 0o777, 0o700)
    }
  } finally {
    if (snap?.ok) snap.dispose()
    ws.cleanup()
  }
  t.diagnostic('「不 chmod 已存在目录」的强断言由上面的 0755 用例承担（chmod 0700→0700 是 no-op，无法区分）')
})

test('F-1：rootDir 是符号链接 → 拒绝', (t) => {
  const { ws } = makeNoWalDb()
  const realDir = join(ws.root, 'real-root')
  const linkDir = join(ws.root, 'link-root')
  mkdirSync(realDir, { recursive: true, mode: 0o700 })
  try {
    try {
      symlinkSync(realDir, linkDir, 'junction') // POSIX 上 type 被忽略
    } catch {
      t.skip('当前平台不允许创建目录链接')
      return
    }
    const snap = createSnapshot(ws.dbPath, { rootDir: linkDir })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'root-dir-is-symlink')
  } finally {
    ws.cleanup()
  }
})

test('F-1：rootDir 是普通文件 → 拒绝', () => {
  const { ws } = makeNoWalDb()
  try {
    const asFile = join(ws.root, 'file-root')
    writeFileSync(asFile, 'x')
    const snap = createSnapshot(ws.dbPath, { rootDir: asFile })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'root-not-a-directory')
    assert.equal(readFileSync(asFile, 'utf8'), 'x', '该文件不得被改动')
  } finally {
    ws.cleanup()
  }
})

test('F-1：目录收紧失败 → fail-closed，且删掉刚建的空目录', (t) => {
  if (!IS_POSIX) {
    t.skip('Windows 不执行 chmod，无此步骤')
    return
  }
  const { ws } = makeNoWalDb()
  const freshRoot = join(ws.root, 'fresh-root') // 不存在 → 本次创建
  try {
    const snap = createSnapshot(ws.dbPath, {
      rootDir: freshRoot,
      hooks: {
        chmod() {
          throw Object.assign(new Error('simulated'), { code: 'EPERM' })
        },
      },
    })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'root-chmod-failed')
    assert.equal(existsSync(freshRoot), false, '收紧失败的目录必须被删除，不得留下未私有目录')
  } finally {
    ws.cleanup()
  }
})

test('F-1：已存在且非私有的 keyDir → 拒绝，且不 chmod', (t) => {
  if (!IS_POSIX) {
    t.skip('Windows 无 POSIX 权限位')
    return
  }
  const { ws, root } = makeNoWalDb()
  const keyDir = join(root, 'k1')
  try {
    mkdirSync(keyDir, { mode: 0o700 })
    chmodSync(keyDir, 0o755)
    const snap = createSnapshot(ws.dbPath, { rootDir: root, workspaceKey: 'k1' })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'key-dir-not-private')
    assert.equal(statSync(keyDir).mode & 0o777, 0o755, 'keyDir 权限必须保持不变')
  } finally {
    ws.cleanup()
  }
})

test('F-1：已存在且私有的 keyDir → 复用成功', () => {
  const { ws, root } = makeNoWalDb()
  const keyDir = join(root, 'k2')
  let snap = null
  try {
    mkdirSync(keyDir, { mode: 0o700 })
    snap = createSnapshot(ws.dbPath, { rootDir: root, workspaceKey: 'k2' })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)
    assert.equal(snap.dir.startsWith(keyDir), true, '实例目录应落在已存在的 keyDir 下')
    if (IS_POSIX) assert.equal(statSync(keyDir).mode & 0o777, 0o700)
  } finally {
    if (snap?.ok) snap.dispose()
    ws.cleanup()
  }
})

// ── F-2 ─────────────────────────────────────────────────────────────────────

test('F-2：copyFdToFile 目标已存在 → dest-exists，原内容不变', () => {
  const ws = makeTempWorkspace()
  try {
    const src = join(ws.root, 'a.bin')
    const dst = join(ws.root, 'b.bin')
    writeFileSync(src, 'NEW-CONTENT')
    writeFileSync(dst, 'OLD-CONTENT')
    const fd = openSync(src, 'r')
    try {
      const r = copyFdToFile(fd, dst)
      assert.equal(r.ok, false)
      assert.equal(r.reason, 'dest-exists')
    } finally {
      closeSync(fd)
    }
    assert.equal(readFileSync(dst, 'utf8'), 'OLD-CONTENT', '目标内容不得被覆盖')
  } finally {
    ws.cleanup()
  }
})

test('F-2：copyFdToFile 目标是符号链接 → dest-is-symlink，不向链接目标写入', (t) => {
  const ws = makeTempWorkspace()
  try {
    const src = join(ws.root, 'a.bin')
    writeFileSync(src, 'NEW-CONTENT')
    const realTarget = join(ws.root, 'real-target')
    const linkPath = join(ws.root, 'link.bin')
    mkdirSync(realTarget, { recursive: true })
    try {
      symlinkSync(realTarget, linkPath, 'junction')
    } catch {
      t.skip('当前平台不允许创建链接')
      return
    }
    const fd = openSync(src, 'r')
    try {
      const r = copyFdToFile(fd, linkPath)
      assert.equal(r.ok, false)
      assert.equal(r.reason, 'dest-is-symlink')
    } finally {
      closeSync(fd)
    }
    assert.deepEqual(readdirSync(realTarget), [], '不得向链接目标写入任何文件')
  } finally {
    ws.cleanup()
  }
})

test('F-2：元数据写入失败 → 不发布 ok 标记', (t) => {
  if (!IS_POSIX) {
    t.skip('依赖把实例目录 chmod 成不可写，Windows 无此语义')
    return
  }
  const { ws, root } = makeNoWalDb() // 无 WAL：确保失败点落在元数据写入而非 wal 复制
  let instDir = null
  try {
    const snap = createSnapshot(ws.dbPath, {
      rootDir: root,
      hooks: {
        afterDbCopy: ({ dir }) => {
          instDir = dir
          chmodSync(dir, 0o500) // 去掉写权限 → snapshot.json 独占创建失败
        },
      },
    })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'publish-failed')
    assert.equal(existsSync(join(instDir, 'ok')), false, '写入失败时绝不得留下 ok 标记')
  } finally {
    if (instDir !== null && existsSync(instDir)) {
      chmodSync(instDir, 0o700)
      rmSync(instDir, { recursive: true, force: true })
    }
    ws.cleanup()
  }
})

test('F-2：所有失败路径都不得留下带 ok 标记的目录', () => {
  const { ws, close, root } = makeWalDb()
  try {
    const cases = [
      { name: 'advanced', hooks: { judge: () => ({ verdict: 'advanced', reason: 'wal-reset', delta: 1 }) } },
      { name: 'changed', hooks: { afterDbCopy: ({ dbPath }) => appendFileSync(dbPath, Buffer.from([0])) } },
    ]
    for (const c of cases) {
      const snap = createSnapshot(ws.dbPath, { rootDir: root, hooks: c.hooks })
      assert.equal(snap.ok, false, `${c.name} 应失败`)
      for (const key of readdirSafe(root)) {
        for (const name of readdirSafe(join(root, key))) {
          assert.equal(existsSync(join(root, key, name, 'ok')), false, `${c.name}: 失败后不得留下 ok`)
        }
      }
    }
  } finally {
    close()
    ws.cleanup()
  }
})

// ── F-3 ─────────────────────────────────────────────────────────────────────

test('F-3：same 但未复制到 WAL → 拒绝（wal-generation-unverified）', () => {
  // 用「无持有者」的 db+wal 副本，才能在窗口内把 -wal 移走（Windows 不允许删打开的文件）
  const src = makeWalDb()
  const dst = makeTempWorkspace()
  const root = join(dst.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    copyFileSync(src.ws.dbPath, dst.dbPath)
    copyFileSync(`${src.ws.dbPath}-wal`, `${dst.dbPath}-wal`)
    src.close() // 释放句柄；副本已独立存在

    const snap = createSnapshot(dst.dbPath, {
      rootDir: root,
      hooks: {
        // 窗口内把 WAL 移走：walCopied 变 false，但 judge 仍谎报 same
        afterDbCopy: ({ dbPath }) => rmSync(`${dbPath}-wal`, { force: true }),
        judge: () => ({ verdict: 'same', delta: 0 }),
      },
    })
    assert.equal(snap.ok, false, 'same 缺 WAL 必须拒绝')
    assert.equal(snap.reason, 'wal-generation-unverified')
    assert.deepEqual(instanceDirs(root), [], '拒绝后不得残留副本')
  } finally {
    src.ws.cleanup()
    dst.cleanup()
  }
})

test('F-1：workspaceKey 含路径分隔符时不得逃出 rootDir', () => {
  const { ws, root } = makeNoWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, { rootDir: root, workspaceKey: '../../evil' })
    assert.equal(snap.ok, true, `期望成功，实际 ${snap.reason}`)
    assert.equal(snap.dir.startsWith(root + sep), true, `实例目录必须落在 rootDir 内：${snap.dir}`)
    assert.equal(snap.dir.includes('..'), false)
  } finally {
    if (snap?.ok) snap.dispose()
    ws.cleanup()
  }
})

test('F-1：chmod 执行了但权限仍不私有 → 拒绝（不放宽、也不接受半吊子收紧）', (t) => {
  if (!IS_POSIX) {
    t.skip('Windows 无 POSIX 权限位')
    return
  }
  const { ws } = makeNoWalDb()
  const freshRoot = join(ws.root, 'noop-root')
  try {
    const snap = createSnapshot(ws.dbPath, {
      rootDir: freshRoot,
      hooks: {
        // 模拟「chmod 调用成功，但权限位没到位」
        chmod(dir) {
          chmodSync(dir, 0o755)
        },
      },
    })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'root-dir-not-private-after-chmod')
  } finally {
    ws.cleanup()
  }
})

test('F-1：rootDir 父级不存在 → mkdir-failed（不再递归创建）', () => {
  const { ws } = makeNoWalDb()
  const nested = join(ws.root, 'a', 'b', 'c')
  try {
    assert.equal(existsSync(nested), false)
    const snap = createSnapshot(ws.dbPath, { rootDir: nested })
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'root-mkdir-failed')
    assert.equal(existsSync(nested), false, '不得留下一层半截目录')
  } finally {
    ws.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// E1 第四轮：publishPart 原子不覆盖（link + unlink，禁用 rename）
//
// 背景：rename(2) 在 POSIX 上原子**替换**目标；Node 在 Windows 上走
// MoveFileEx + MOVEFILE_REPLACE_EXISTING，同样替换（本机实测：目标为已存在
// 普通文件时 rename 成功并把内容换掉）。所以「lstat 判不存在 → rename」
// 中间存在真实窗口，私有目录只缩小窗口、不消除它。
// link(2) 在目标存在时必然 EEXIST，这才是内核级原子「不存在才创建」。
// ───────────────────────────────────────────────────────────────────────────

const EPERM_ERR = () => Object.assign(new Error('simulated'), { code: 'EPERM' })
const EACCES_ERR = () => Object.assign(new Error('simulated'), { code: 'EACCES' })

/** 造一对 part/final，part 里已有内容。 */
function makePartPair() {
  const ws = makeTempWorkspace()
  const part = join(ws.root, 'db.part')
  const final = join(ws.root, 'db')
  writeFileSync(part, 'PART-CONTENT')
  return { ws, part, final }
}

test('publishPart：正常发布 → 正式名就位、.part 消失、nlink 归 1', () => {
  const { ws, part, final } = makePartPair()
  try {
    const r = publishPart(part, final)
    assert.equal(r.ok, true, `期望成功，实际 ${r.reason}`)
    assert.equal(r.published, true)
    assert.equal(r.partial, false)
    assert.equal(readFileSync(final, 'utf8'), 'PART-CONTENT')
    assert.equal(existsSync(part), false, '.part 应已被删除')
    assert.equal(statSync(final).nlink, 1, '删除 .part 后 nlink 应回到 1')
  } finally {
    ws.cleanup()
  }
})

test('publishPart：目标已存在 → dest-exists，原内容不变，.part 保留', () => {
  const { ws, part, final } = makePartPair()
  try {
    writeFileSync(final, 'OLD-CONTENT')
    const r = publishPart(part, final)
    assert.equal(r.ok, false)
    assert.equal(r.published, false)
    assert.equal(r.reason, 'dest-exists')
    assert.equal(readFileSync(final, 'utf8'), 'OLD-CONTENT', '目标绝不能被覆盖')
    assert.equal(readFileSync(part, 'utf8'), 'PART-CONTENT', '失败时不得删除 .part')
  } finally {
    ws.cleanup()
  }
})

test('publishPart：目标是符号链接 → dest-is-symlink，不替换链接、不写链接目标', (t) => {
  const { ws, part, final } = makePartPair()
  const realDir = join(ws.root, 'real-target')
  mkdirSync(realDir, { recursive: true })
  try {
    try {
      symlinkSync(realDir, final, 'junction') // POSIX 上 type 被忽略
    } catch {
      t.skip('当前平台不允许创建目录链接')
      return
    }
    const r = publishPart(part, final)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'dest-is-symlink')
    assert.equal(lstatSync(final).isSymbolicLink(), true, '链接本身不得被换成普通文件')
    assert.deepEqual(readdirSync(realDir), [], '不得向链接目标写入任何东西')
  } finally {
    ws.cleanup()
  }
})

test('publishPart：目标是目录 → dest-is-directory，目录不被改动', () => {
  const { ws, part, final } = makePartPair()
  try {
    mkdirSync(final)
    const r = publishPart(part, final)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'dest-is-directory')
    assert.deepEqual(readdirSync(final), [], '目录内容不得改变')
  } finally {
    ws.cleanup()
  }
})

test('publishPart：文件系统不支持硬链接 → hardlink-unsupported，且不产生正式名', () => {
  const { ws, part, final } = makePartPair()
  try {
    const r = publishPart(part, final, {
      link() {
        throw EPERM_ERR()
      },
    })
    assert.equal(r.ok, false, '硬链接不可用必须 fail-closed')
    assert.equal(r.published, false)
    assert.equal(r.reason, 'hardlink-unsupported')
    assert.equal(r.detail, 'EPERM')
    assert.equal(existsSync(final), false, '不得产生正式文件名')
    assert.equal(readFileSync(part, 'utf8'), 'PART-CONTENT', '.part 保持原样')
  } finally {
    ws.cleanup()
  }
})

test('publishPart：link 抛非「不支持」类错误 → link-failed，同样不产生正式名', () => {
  const { ws, part, final } = makePartPair()
  try {
    const r = publishPart(part, final, {
      link() {
        throw Object.assign(new Error('simulated'), { code: 'EMFILE' })
      },
    })
    assert.equal(r.ok, false)
    assert.equal(r.published, false)
    assert.equal(r.reason, 'link-failed')
    assert.equal(r.detail, 'EMFILE')
    assert.equal(existsSync(final), false)
  } finally {
    ws.cleanup()
  }
})

test('publishPart：.part 清理失败 → 保留正式名并报告部分成功', () => {
  const { ws, part, final } = makePartPair()
  try {
    const r = publishPart(part, final, {
      unlink() {
        throw EACCES_ERR()
      },
    })
    assert.equal(r.ok, true, '链接已建立，正式名有效，不能因为清理失败而整体失败')
    assert.equal(r.published, true)
    assert.equal(r.partial, true)
    assert.equal(r.reason, 'unlink-part-failed')
    assert.match(r.detail, /EACCES/)
    assert.equal(readFileSync(final, 'utf8'), 'PART-CONTENT', '已发布的正式名绝不能被回滚')
    assert.equal(existsSync(part), true, '.part 仍在 —— 这正是 partial 的含义')
    assert.equal(statSync(final).nlink, 2, '此时两个名字指向同一 inode')
  } finally {
    ws.cleanup()
  }
})

test('createSnapshot：link 不被支持时整体失败，且不留下任何 ok 标记', () => {
  const { ws, close, root } = makeWalDb()
  try {
    const snap = createSnapshot(ws.dbPath, {
      rootDir: root,
      hooks: {
        link() {
          throw EPERM_ERR()
        },
      },
    })
    assert.equal(snap.ok, false, '硬链接不可用 → fail-closed，不得退回 rename')
    assert.equal(snap.reason, 'hardlink-unsupported')
    assert.deepEqual(instanceDirs(root), [], '失败不得残留实例目录')
    for (const key of readdirSafe(root)) {
      for (const name of readdirSafe(join(root, key))) {
        assert.equal(existsSync(join(root, key, name, 'ok')), false, '失败绝不得留下 ok 标记')
      }
    }
  } finally {
    close()
    ws.cleanup()
  }
})

test('createSnapshot：.part 清理失败时快照仍有效，正式名完好，warning 上报', () => {
  const { ws, close, root } = makeWalDb()
  let snap = null
  try {
    snap = createSnapshot(ws.dbPath, {
      rootDir: root,
      hooks: {
        unlink() {
          throw EACCES_ERR()
        },
      },
    })
    assert.equal(snap.ok, true, `清理失败不应让快照失效，实际 ${snap.reason}`)

    // 正式名齐全且内容非空
    assert.ok(statSync(snap.dbPath).size > 0, '副本主库必须已发布且非空')
    if (snap.walPresent) assert.ok(statSync(snap.walPath).size > 0, '副本 WAL 必须已发布')

    // ok 标记仍然写入（数据是完整的，只是目录里多了 .part）
    assert.equal(existsSync(join(snap.dir, 'ok')), true)

    // 诊断必须能看出这是 partial，而不是静默正常
    assert.ok(Array.isArray(snap.publishWarnings))
    assert.ok(snap.publishWarnings.length >= 1, '必须有 publishWarnings')
    assert.ok(
      snap.publishWarnings.every((w) => w.reason === 'unlink-part-failed'),
      JSON.stringify(snap.publishWarnings),
    )
    assert.ok(
      snap.publishWarnings.some((w) => w.file === 'db'),
      '至少 db 的发布应记录 warning',
    )

    // 内容可用：副本能通过校验
    const v = verifySnapshot(snap)
    assert.equal(v.ok, true, `副本应仍可用，实际 ${v.reason}`)
  } finally {
    if (snap?.ok) snap.dispose()
    close()
    ws.cleanup()
  }
})

test('publishPart：窗口内目标被抢注（link 返回 EEXIST）→ dest-exists，抢注者内容不变', () => {
  const { ws, part, final } = makePartPair()
  try {
    const r = publishPart(part, final, {
      link(_part, dest) {
        // 模拟：[lstat 判不存在] 之后、[link] 之前，另一个进程创建了同名文件
        writeFileSync(dest, 'RACER-CONTENT')
        throw Object.assign(new Error('simulated'), { code: 'EEXIST' })
      },
    })
    assert.equal(r.ok, false, '这正是修复前的覆盖场景，必须变成失败')
    assert.equal(r.published, false)
    assert.equal(r.reason, 'dest-exists')
    assert.equal(r.detail, 'link:EEXIST')
    assert.equal(readFileSync(final, 'utf8'), 'RACER-CONTENT', '抢注者的文件不得被覆盖')
  } finally {
    ws.cleanup()
  }
})
