// test/memory.test.mjs
// 阶段 C：统一接口与混合调度（Live → Snapshot → 受限 Direct）。
//
// 覆盖要求（任务书「五、测试要求」）：
//   Live 只读事务 / SHM 副作用 / Snapshot DB+WAL 恢复 / WAL 消失 /
//   世代异常 / 热日志只读错误 / copyAge 计算 / Live 失败后的安全降级 / Direct 非 WAL 场景

import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { classifyAge, readMemory } from '../lib/memory.js'
import { createSnapshot, verifySnapshot } from '../lib/snapshot.js'
import { createMemoryDb, makeTempWorkspace, snapshotTree } from './helpers/tmp.mjs'

const FACTS = [
  { id: 'f-1', title: '部署端口', content: '服务默认监听 8080，改端口要同步 nginx。', keywords: ['端口', '部署'] },
  { id: 'f-2', title: '构建命令', content: 'pnpm build 会先跑类型检查。', keywords: ['构建'] },
]

/** 造一个 WAL 库并保持写连接打开（这样 -wal 与 -shm 都在）。 */
function makeLiveWorkspace(opts = {}) {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const { db, close } = createMemoryDb(ws.dbPath, {
    rows: { fact: FACTS, lesson: [{ id: 'l-1', title: '教训', content: '别在周五发版。' }] },
    skipInject: opts.skipInject ?? [],
  })
  db.exec('PRAGMA wal_autocheckpoint = 0')
  return { ws, db, close, root }
}

/** 复制 db+wal 到另一个工作区（不复制 shm），用来构造「有 wal 无 shm」。 */
function cloneWalWithoutShm(srcWs, dstWs) {
  copyFileSync(srcWs.dbPath, dstWs.dbPath)
  copyFileSync(`${srcWs.dbPath}-wal`, `${dstWs.dbPath}-wal`)
}

// ── Live ─────────────────────────────────────────────────────────────────────

test('readMemory：WAL+shm 齐备时走 live，四层数据可读', () => {
  const { ws, close, root } = makeLiveWorkspace()
  try {
    const r = readMemory(ws.root, { rootDir: root })
    assert.equal(r.ok, true, `期望成功，实际 ${r.reason}`)
    assert.equal(r.mode, 'live')
    assert.equal(r.rows.length, 3)
    assert.ok(r.rows.some((x) => x.id === 'f-1'))
    assert.ok(r.rows.some((x) => x.id === 'l-1'))
    assert.equal(r.diagnostics.freshness, 'transaction-snapshot')
    assert.match(r.diagnostics.note, /事务建立时可见的最新一致性状态/)
  } finally {
    close()
    ws.cleanup()
  }
})

test('readMemory：live 如实记录 -shm 被写（读标记）', () => {
  const { ws, close, root } = makeLiveWorkspace()
  try {
    const r = readMemory(ws.root, { rootDir: root })
    assert.equal(r.ok, true)
    assert.equal(r.mode, 'live')
    assert.equal(r.diagnostics.artifacts.shmExistedBefore, true)
    assert.equal(r.diagnostics.artifacts.shmWritten, true, '只读读取会写 -shm 的读标记')
  } finally {
    close()
    ws.cleanup()
  }
})

test('readMemory：live 读到 dream_skip 的会话开关', () => {
  const { ws, close, root } = makeLiveWorkspace({ skipInject: ['sess-a'] })
  try {
    const hit = readMemory(ws.root, { rootDir: root, sessionId: 'sess-a' })
    assert.equal(hit.skipInject, true)

    const miss = readMemory(ws.root, { rootDir: root, sessionId: 'sess-b' })
    assert.equal(miss.skipInject, false)
  } finally {
    close()
    ws.cleanup()
  }
})

test('readMemory：live 无副本，age 标记为 notApplicable 且 copyAgeMs 为 0', () => {
  const { ws, close, root } = makeLiveWorkspace()
  try {
    const r = readMemory(ws.root, { rootDir: root, maxAgeMs: 1000 })
    assert.equal(r.ok, true)
    assert.equal(r.age.notApplicable, true)
    assert.equal(r.age.copyAgeMs, 0)
    assert.equal(r.age.blocking, false)
  } finally {
    close()
    ws.cleanup()
  }
})

// ── Live 失败 → 重检 → Snapshot ──────────────────────────────────────────────

test('readMemory：无 shm 时 live 失败，重检后降级为 snapshot', () => {
  const src = makeLiveWorkspace()
  const dst = makeTempWorkspace()
  const root = join(dst.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    cloneWalWithoutShm(src.ws, dst)
    assert.equal(existsSync(`${dst.dbPath}-wal`), true)
    assert.equal(existsSync(`${dst.dbPath}-shm`), false)

    const r = readMemory(dst.root, { rootDir: root })
    assert.equal(r.ok, true, `期望降级成功，实际 ${r.reason}`)
    assert.equal(r.mode, 'snapshot')
    assert.equal(r.rows.length, 3)

    // 降级链路要留在 attempts 里
    const liveAttempt = r.diagnostics.attempts.find((a) => a.mode === 'live')
    assert.equal(liveAttempt.ok, false)
    assert.equal(liveAttempt.reason, 'no-shm')

    // 快照的诊断
    assert.equal(r.diagnostics.generation.verdict, 'same')
    assert.equal(r.diagnostics.boundary.match, true)
    assert.equal(r.diagnostics.quickCheck, 'ok')
    assert.equal(r.diagnostics.copyAgeIsLowerBound, true)
    assert.ok(r.age.copyAgeMs >= 0)
  } finally {
    src.close()
    src.ws.cleanup()
    dst.cleanup()
  }
})

test('readMemory：snapshot 成功后副本目录已被清理（S1 不缓存）', () => {
  const src = makeLiveWorkspace()
  const dst = makeTempWorkspace()
  const root = join(dst.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    cloneWalWithoutShm(src.ws, dst)
    const r = readMemory(dst.root, { rootDir: root })
    assert.equal(r.ok, true)
    assert.equal(r.mode, 'snapshot')
    assert.equal(r.diagnostics.disposed, true)

    // 快照根下允许保留空的 key 目录，但不得残留任何快照实例
    const leftovers = []
    for (const key of existsSync(root) ? readdirSync(root) : []) {
      const sub = readdirSync(join(root, key))
      for (const name of sub) leftovers.push(`${key}/${name}`)
    }
    assert.deepEqual(leftovers, [], '读完应立即删除副本实例目录')
  } finally {
    src.close()
    src.ws.cleanup()
    dst.cleanup()
  }
})

test('readMemory：allowedModes 只允许 live 时，绝不降级', () => {
  const src = makeLiveWorkspace()
  const dst = makeTempWorkspace()
  const root = join(dst.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    cloneWalWithoutShm(src.ws, dst)

    const r = readMemory(dst.root, { rootDir: root, allowedModes: ['live'] })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'no-shm')
    // 只尝试了 live，没有 snapshot / direct
    assert.deepEqual(
      r.attempts.map((a) => a.mode),
      ['live'],
    )
  } finally {
    src.close()
    src.ws.cleanup()
    dst.cleanup()
  }
})

test('readMemory：allowedModes 只允许 snapshot 时跳过 live', () => {
  const { ws, close, root } = makeLiveWorkspace()
  try {
    // 有 shm，但只允许 snapshot
    const r = readMemory(ws.root, { rootDir: root, allowedModes: ['snapshot'] })
    assert.equal(r.ok, true)
    assert.equal(r.mode, 'snapshot')
    assert.equal(r.diagnostics.attempts.some((a) => a.mode === 'live'), false)
  } finally {
    close()
    ws.cleanup()
  }
})

// ── Snapshot 的世代异常 ──────────────────────────────────────────────────────

test('readMemory：快照层报世代异常时 fail-closed，不产出数据', () => {
  const { ws, close, root } = makeLiveWorkspace()
  try {
    const deps = {
      createSnapshot: () => ({ ok: false, reason: 'wal-reset', detail: 'delta=1' }),
      verifySnapshot,
    }
    // 只允许 snapshot：一旦世代异常，必须直接失败，不能偷偷改用 live
    const r = readMemory(ws.root, { rootDir: root, allowedModes: ['snapshot'], deps })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'wal-reset')
    const snap = r.attempts.find((a) => a.mode === 'snapshot')
    assert.equal(snap.ok, false)
    assert.equal(snap.reason, 'wal-reset')
  } finally {
    close()
    ws.cleanup()
  }
})

test('readMemory：世代异常后仍允许 direct 时，direct 也不能救 WAL 库', () => {
  const { ws, close, root } = makeLiveWorkspace()
  try {
    const deps = {
      createSnapshot: () => ({ ok: false, reason: 'wal-vanished' }),
      verifySnapshot,
    }
    // E1/H-1 之后 direct 只支持非 WAL 库 → 世代异常时全失败（不再有 WAL 快路径兜底）
    const r = readMemory(ws.root, { rootDir: root, allowedModes: ['snapshot', 'direct'], deps })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'wal-mode-unsupported')
    assert.deepEqual(
      r.attempts.map((a) => a.reason).filter(Boolean),
      ['wal-vanished', 'wal-mode-unsupported'],
    )
  } finally {
    close()
    ws.cleanup()
  }
})

// ── WAL 消失 ─────────────────────────────────────────────────────────────────

test('readMemory：WAL 被正常关闭删除后，snapshot 得到 verdict=none 并可读', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    const { close } = createMemoryDb(ws.dbPath, { rows: { fact: FACTS } })
    close() // checkpoint 并删除 -wal
    assert.equal(existsSync(`${ws.dbPath}-wal`), false)

    const r = readMemory(ws.root, { rootDir: root })
    assert.equal(r.ok, true)
    // live 因 no-wal 失败；WAL 模式仍可走 snapshot（只复制主库）
    assert.equal(r.mode, 'snapshot')
    assert.equal(r.diagnostics.walPresent, false)
    assert.equal(r.diagnostics.generation.verdict, 'none')
    assert.equal(r.diagnostics.generation.reason, 'no-wal-both-sides')
    assert.equal(r.rows.length, 2)
  } finally {
    ws.cleanup()
  }
})

// ── Direct ───────────────────────────────────────────────────────────────────

test('readMemory：非 WAL（DELETE）库走 direct，读取正确', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    const { close } = createMemoryDb(ws.dbPath, { journalMode: 'DELETE', rows: { fact: FACTS } })
    close()
    assert.equal(existsSync(`${ws.dbPath}-wal`), false)

    const r = readMemory(ws.root, { rootDir: root })
    assert.equal(r.ok, true, `期望 direct 成功，实际 ${r.reason}`)
    assert.equal(r.mode, 'direct')
    assert.equal(r.diagnostics.freshness, 'rollback-mode-direct')
    assert.equal(r.rows.length, 2)

    // E1/H-1 之后 direct 不再有「WAL 但无 wal」分支，因此也不再产出该诊断字段
    assert.equal('walAbsentUnverifiable' in r.diagnostics, false)
  } finally {
    ws.cleanup()
  }
})

test('readMemory：非 WAL + 热日志 → journal-hot，fail-closed', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    const { close } = createMemoryDb(ws.dbPath, { journalMode: 'DELETE', rows: { fact: FACTS } })
    close()

    // 伪造一个「头合法」的回滚日志：SQLite 只认 magic + nRec + sectorSize
    const jh = Buffer.alloc(512)
    Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]).copy(jh, 0)
    jh.writeUInt32BE(1, 8) // nRec
    jh.writeUInt32BE(512, 20) // sectorSize
    writeFileSync(`${ws.dbPath}-journal`, jh)

    const r = readMemory(ws.root, { rootDir: root })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'journal-hot')

    const direct = r.attempts.find((a) => a.mode === 'direct')
    assert.equal(direct.reason, 'journal-hot')
    assert.match(direct.detail, /nRec=1/)
  } finally {
    ws.cleanup()
  }
})

test('readMemory：WAL 模式（-wal 不存在）时 direct 被拒绝，且源目录零变化', () => {
  const ws = makeTempWorkspace()
  const root = join(ws.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    const { close } = createMemoryDb(ws.dbPath, { rows: { fact: FACTS } })
    close() // checkpoint 并删除 -wal / -shm
    assert.equal(existsSync(`${ws.dbPath}-wal`), false)
    assert.equal(existsSync(`${ws.dbPath}-shm`), false)

    const before = snapshotTree(ws.meowDir)
    const r = readMemory(ws.root, { rootDir: root, allowedModes: ['direct'] })
    const after = snapshotTree(ws.meowDir)

    assert.equal(r.ok, false)
    // E1/H-1：WAL 模式不再有 direct 快路径
    assert.equal(r.reason, 'wal-mode-unsupported')

    // 核心断言：拒绝时源目录不得新增、不得改变、不得触碰任何文件。
    // 只比行数或只比 db 相等都不够——U1a 的教训是「读一条 SELECT 就悄悄建了两个文件」。
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), '源目录不得新增文件')
    for (const [p, a] of after) {
      const b = before.get(p)
      assert.equal(a.sha256, b.sha256, `${p} 内容被改变`)
      assert.equal(a.size, b.size, `${p} 大小被改变`)
      assert.equal(a.mtimeMs, b.mtimeMs, `${p} 被触碰（mtime 变化）`)
    }
    assert.equal(existsSync(`${ws.dbPath}-shm`), false, '不得创建 -shm')
    assert.equal(existsSync(`${ws.dbPath}-wal`), false, '不得创建 -wal')
  } finally {
    ws.cleanup()
  }
})

test('readMemory：WAL 且 -wal 存在时 direct 同样拒绝', () => {
  const { ws, close, root } = makeLiveWorkspace()
  try {
    const r = readMemory(ws.root, { rootDir: root, allowedModes: ['direct'] })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'wal-mode-unsupported')
  } finally {
    close()
    ws.cleanup()
  }
})

// ── 附属文件安全（E1/H-4）────────────────────────────────────────────────────

/** 快照根下不得出现任何实例目录（证明拒绝发生在复制之前）。 */
function assertNoSnapshotInstances(root) {
  const leftovers = []
  for (const key of existsSync(root) ? readdirSync(root) : []) {
    for (const name of readdirSync(join(root, key))) leftovers.push(`${key}/${name}`)
  }
  assert.deepEqual(leftovers, [], '拒绝时不得产生任何副本')
}

// 目录占位：平台无关，覆盖「附属文件存在但不是普通文件」
for (const suffix of ['-wal', '-shm', '-journal']) {
  test(`readMemory：${suffix} 是目录 → aux-not-a-file，且不产生副本`, () => {
    const ws = makeTempWorkspace()
    const root = join(ws.root, 'snap-root')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    try {
      const { close } = createMemoryDb(ws.dbPath, { rows: { fact: FACTS } })
      close()
      mkdirSync(`${ws.dbPath}${suffix}`, { recursive: true })

      const r = readMemory(ws.root, { rootDir: root })
      assert.equal(r.ok, false)
      assert.equal(r.reason, 'aux-not-a-file')
      assert.equal(r.attempts[0].detail, suffix.slice(1))
      assertNoSnapshotInstances(root)
    } finally {
      ws.cleanup()
    }
  })
}

// 符号链接：优先文件符号链接；Windows 无特权时退回目录联接（junction），
// 二者在 lstat 上都是 isSymbolicLink() === true，因此覆盖的是同一条拒绝分支。
for (const suffix of ['-wal', '-shm', '-journal']) {
  test(`readMemory：${suffix} 是符号链接 → symlink-aux，且不读取链接目标`, (t) => {
    const ws = makeTempWorkspace()
    const root = join(ws.root, 'snap-root')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    try {
      const { close } = createMemoryDb(ws.dbPath, { rows: { fact: FACTS } })
      close()

      const secret = join(ws.root, 'outside-secret.bin')
      writeFileSync(secret, 'TOP-SECRET-CONTENT')
      let kind = 'file-symlink'
      try {
        symlinkSync(secret, `${ws.dbPath}${suffix}`, 'file')
      } catch {
        // Windows 非开发者模式禁止文件符号链接；目录联接不需要特权
        const dirTarget = join(ws.root, 'outside-secret-dir')
        mkdirSync(dirTarget, { recursive: true })
        try {
          symlinkSync(dirTarget, `${ws.dbPath}${suffix}`, 'junction')
          kind = 'junction'
        } catch {
          t.skip(`当前平台既不允许文件符号链接也不允许目录联接（${suffix}），本项未在本机验证`)
          return
        }
      }

      const r = readMemory(ws.root, { rootDir: root })
      assert.equal(r.ok, false, `${kind}: 必须拒绝`)
      assert.equal(r.reason, 'symlink-aux')
      assert.equal(r.attempts[0].detail, suffix.slice(1))
      assert.equal(r.attempts[0].mode, 'aux-check')
      assertNoSnapshotInstances(root)
    } finally {
      ws.cleanup()
    }
  })
}

// ── 路径安全 ─────────────────────────────────────────────────────────────────

test('readMemory：空 workspace → no-workspace', () => {
  assert.equal(readMemory('').reason, 'no-workspace')
  assert.equal(readMemory(undefined).reason, 'no-workspace')
})

test('readMemory：库不存在 → missing-db', () => {
  const ws = makeTempWorkspace()
  try {
    assert.equal(readMemory(ws.root).reason, 'missing-db')
  } finally {
    ws.cleanup()
  }
})

test('readMemory：memory.db 是符号链接 → symlink-db', (t) => {
  const ws = makeTempWorkspace()
  try {
    const outside = join(ws.root, 'outside.db')
    writeFileSync(outside, 'x')
    try {
      symlinkSync(outside, ws.dbPath, 'file')
    } catch {
      t.skip('当前平台不允许创建符号链接')
      return
    }
    assert.equal(readMemory(ws.root).reason, 'symlink-db')
  } finally {
    ws.cleanup()
  }
})

// ── copyAge 纯函数 ───────────────────────────────────────────────────────────

test('classifyAge：未配置 maxAge 时恒为 fresh，policy=unbounded', () => {
  const r = classifyAge(1000, 999999, null)
  assert.equal(r.state, 'fresh')
  assert.equal(r.blocking, false)
  assert.equal(r.policy, 'unbounded')
  assert.equal(r.copyAgeMs, 998999)
})

test('classifyAge：配置 maxAge 且未超限 → fresh', () => {
  const r = classifyAge(1000, 1500, 1000)
  assert.equal(r.state, 'fresh')
  assert.equal(r.blocking, false)
  assert.equal(r.overdueMs, null)
})

test('classifyAge：配置 maxAge 且刚好等于上限 → fresh（边界包含）', () => {
  const r = classifyAge(1000, 2000, 1000)
  assert.equal(r.state, 'fresh')
  assert.equal(r.blocking, false)
})

test('classifyAge：超限 → stale + blocking + overdueMs', () => {
  const r = classifyAge(1000, 3000, 1000)
  assert.equal(r.state, 'stale')
  assert.equal(r.blocking, true)
  assert.equal(r.overdueMs, 1000)
})

test('classifyAge：copyAt 缺失 → unknown；未配置 maxAge 时不阻断但标记', () => {
  const r = classifyAge(null, 1000, null)
  assert.equal(r.state, 'unknown')
  assert.equal(r.blocking, false)
  assert.equal(r.ageUnknown, true)
})

test('classifyAge：copyAt 缺失且配置了 maxAge → unknown 阻断', () => {
  const r = classifyAge(null, 1000, 5000)
  assert.equal(r.state, 'unknown')
  assert.equal(r.blocking, true)
})

test('classifyAge：时钟回拨（copyAt 在未来）→ unknown', () => {
  const r = classifyAge(5000, 1000, null)
  assert.equal(r.state, 'unknown')
  assert.equal(r.blocking, false)
})

test('readMemory：快照年龄超限时拒绝使用并降级', () => {
  const src = makeLiveWorkspace()
  const dst = makeTempWorkspace()
  const root = join(dst.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    cloneWalWithoutShm(src.ws, dst)

    // 让 createSnapshot 认为"副本在 t=1000 生成"，而读取时已是 t=5000
    const deps = {
      createSnapshot: (dbPath, o) => createSnapshot(dbPath, { ...o, now: () => 1000 }),
      verifySnapshot,
    }
    const r = readMemory(dst.root, {
      rootDir: root,
      allowedModes: ['snapshot'],
      maxAgeMs: 100,
      now: () => 5000,
      deps,
    })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'copy-age-overdue')
    const snap = r.attempts.find((a) => a.mode === 'snapshot')
    assert.equal(snap.reason, 'copy-age-overdue')
  } finally {
    src.close()
    src.ws.cleanup()
    dst.cleanup()
  }
})

test('readMemory：未配置 maxAge 时同样的年龄仍被接受', () => {
  const src = makeLiveWorkspace()
  const dst = makeTempWorkspace()
  const root = join(dst.root, 'snap-root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    cloneWalWithoutShm(src.ws, dst)
    const deps = {
      createSnapshot: (dbPath, o) => createSnapshot(dbPath, { ...o, now: () => 1000 }),
      verifySnapshot,
    }
    const r = readMemory(dst.root, {
      rootDir: root,
      allowedModes: ['snapshot'],
      now: () => 5000,
      deps,
    })
    assert.equal(r.ok, true)
    assert.equal(r.age.state, 'fresh')
    assert.equal(r.age.policy, 'unbounded')
    assert.equal(r.age.copyAgeMs, 4000)
  } finally {
    src.close()
    src.ws.cleanup()
    dst.cleanup()
  }
})
