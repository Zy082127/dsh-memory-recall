// test/wal.test.mjs
// 阶段 A：WAL 头解析、自校验、世代判定、帧扫描。
//
// 关键约定：
//   1. 测试里的校验和实现独立于 lib/wal.js（用 DataView 重写一遍），
//      避免「用自己的实现验证自己」。
//   2. 真实 WAL 由合成库产生，全部落在 os.tmpdir()。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  FRAME_HEADER_SIZE,
  RESET_DELTA_LIMIT,
  WAL_HEADER_SIZE,
  WAL_MAGIC_BE,
  WAL_MAGIC_LE,
  generationDelta,
  judgeGenerations,
  readWalHeader,
  scanWal,
  verifyHeaderChecksum,
} from '../lib/wal.js'
import { createMemoryDb, makeTempWorkspace } from './helpers/tmp.mjs'

// ── 独立实现的校验和（不复用被测代码） ────────────────────────────────────────
function cksumIndependent(buf, bigEndian, s0 = 0, s1 = 0) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let a = s0 >>> 0
  let b = s1 >>> 0
  for (let i = 0; i + 8 <= buf.length; i += 8) {
    const x0 = view.getUint32(i, !bigEndian)
    const x1 = view.getUint32(i + 4, !bigEndian)
    a = (a + x0 + b) >>> 0
    b = (b + x1 + a) >>> 0
  }
  return [a, b]
}

/** 构造一个「合法」的 32 字节 WAL 头（校验和正确）。 */
function makeHeader({ salt1 = 1000, salt2 = 2000, ckptSeq = 0, pageSize = 4096, magic = WAL_MAGIC_LE } = {}) {
  const buf = Buffer.alloc(WAL_HEADER_SIZE)
  buf.writeUInt32BE(magic >>> 0, 0)
  buf.writeUInt32BE(3007000, 4)
  buf.writeUInt32BE(pageSize >>> 0, 8)
  buf.writeUInt32BE(ckptSeq >>> 0, 12)
  buf.writeUInt32BE(salt1 >>> 0, 16)
  buf.writeUInt32BE(salt2 >>> 0, 20)
  const be = (magic & 1) === 1
  const [a, b] = cksumIndependent(buf.subarray(0, 24), be)
  buf.writeUInt32BE(a, 24)
  buf.writeUInt32BE(b, 28)
  return buf
}

/** 就地改头部字段并重算校验和（模拟 reset / 篡改）。 */
function patchHeaderFile(file, patch) {
  const raw = readFileSync(file)
  const buf = Buffer.from(raw)
  if (patch.magic !== undefined) buf.writeUInt32BE(patch.magic >>> 0, 0)
  if (patch.pageSize !== undefined) buf.writeUInt32BE(patch.pageSize >>> 0, 8)
  if (patch.ckptSeq !== undefined) buf.writeUInt32BE(patch.ckptSeq >>> 0, 12)
  if (patch.salt1 !== undefined) buf.writeUInt32BE(patch.salt1 >>> 0, 16)
  if (patch.salt2 !== undefined) buf.writeUInt32BE(patch.salt2 >>> 0, 20)
  if (!patch.keepChecksum) {
    const be = (buf.readUInt32BE(0) & 1) === 1
    const [a, b] = cksumIndependent(buf.subarray(0, 24), be)
    buf.writeUInt32BE(a, 24)
    buf.writeUInt32BE(b, 28)
  }
  writeFileSync(file, buf)
}

/** 生成一个带真实 WAL 的合成库；返回时连接仍开着（close 会 checkpoint 并删 wal）。 */
function makeWalWorkspace({ rows = 40 } = {}) {
  const ws = makeTempWorkspace()
  const { db, close } = createMemoryDb(ws.dbPath, {
    rows: {
      fact: Array.from({ length: rows }, (_, i) => ({
        id: `f-${i}`,
        title: `事实 ${i}`,
        content: `第 ${i} 条事实内容，用于撑开 WAL。`.repeat(3),
        keywords: [`k${i}`],
      })),
    },
  })
  db.exec('PRAGMA wal_autocheckpoint = 0')
  return { ws, db, close }
}

const mkHead = (o = {}) => ({
  state: 'ok',
  magic: WAL_MAGIC_LE,
  bigEndian: false,
  pageSize: 4096,
  ckptSeq: 0,
  salt1: 100,
  salt2: 200,
  ...o,
})

// ── 头自校验 ─────────────────────────────────────────────────────────────────

test('verifyHeaderChecksum：合法头通过，任意字节改动后失败', () => {
  const good = makeHeader()
  assert.equal(verifyHeaderChecksum(good), true)

  const flipped = Buffer.from(good)
  flipped[16] ^= 0xff // 只改 salt-1，不动校验和
  assert.equal(verifyHeaderChecksum(flipped), false)

  assert.equal(verifyHeaderChecksum(Buffer.alloc(31)), false)
})

test('verifyHeaderChecksum：大端 magic 与小端 magic 都能自洽', () => {
  assert.equal(verifyHeaderChecksum(makeHeader({ magic: WAL_MAGIC_BE })), true)
  assert.equal(verifyHeaderChecksum(makeHeader({ magic: WAL_MAGIC_LE })), true)
})

// ── readWalHeader ─────────────────────────────────────────────────────────────

test('readWalHeader：文件不存在 → absent', () => {
  const ws = makeTempWorkspace()
  try {
    assert.deepEqual(readWalHeader(join(ws.meowDir, 'nope.db-wal')), { state: 'absent' })
  } finally {
    ws.cleanup()
  }
})

test('readWalHeader：不足 32 字节 → short', () => {
  const ws = makeTempWorkspace()
  try {
    const f = join(ws.meowDir, 'tiny.db-wal')
    writeFileSync(f, Buffer.from([1, 2, 3, 4, 5]))
    const h = readWalHeader(f)
    assert.equal(h.state, 'short')
    assert.equal(h.size, 5)
  } finally {
    ws.cleanup()
  }
})

test('readWalHeader：魔数不符 → bad-magic', () => {
  const ws = makeTempWorkspace()
  try {
    const f = join(ws.meowDir, 'junk.db-wal')
    writeFileSync(f, Buffer.alloc(64, 0xab))
    const h = readWalHeader(f)
    assert.equal(h.state, 'bad-magic')
  } finally {
    ws.cleanup()
  }
})

test('readWalHeader：魔数正确但校验和错 → bad-header-checksum', () => {
  const ws = makeTempWorkspace()
  try {
    const f = join(ws.meowDir, 'badck.db-wal')
    const buf = makeHeader()
    buf[18] ^= 0x01 // 改 salt-1 的低位，不重算
    writeFileSync(f, buf)
    assert.equal(readWalHeader(f).state, 'bad-header-checksum')
  } finally {
    ws.cleanup()
  }
})

test('readWalHeader：真实 WAL → ok，字段自洽', () => {
  const { ws, db, close } = makeWalWorkspace()
  try {
    const walPath = `${ws.dbPath}-wal`
    assert.equal(existsSync(walPath), true)

    const h = readWalHeader(walPath)
    assert.equal(h.state, 'ok')
    assert.ok(h.magic === WAL_MAGIC_BE || h.magic === WAL_MAGIC_LE)
    assert.equal(h.pageSize, 4096)
    assert.ok(h.salt1 > 0)
    // 刚创建的 WAL，ckptSeq 应为 0
    assert.equal(h.ckptSeq, 0)

    // 与 SQLite 自己报告的头字段对照
    const pageSize = db.prepare('PRAGMA page_size').get().page_size
    assert.equal(h.pageSize, pageSize)
  } finally {
    close()
    ws.cleanup()
  }
})

// ── scanWal ──────────────────────────────────────────────────────────────────

test('scanWal：真实 WAL 的有效帧数与最后一个提交帧的页数与 SQLite 一致', () => {
  const { ws, db, close } = makeWalWorkspace()
  try {
    const walPath = `${ws.dbPath}-wal`
    const scan = scanWal(walPath)

    assert.equal(scan.ok, true)
    assert.ok(scan.validFrames > 0, '应至少有一个有效帧')
    assert.ok(scan.lastCommitFrame !== null, '应有提交帧')

    const pc = db.prepare('PRAGMA page_count').get().page_count
    assert.equal(
      scan.dbPagesAtLastCommit,
      pc,
      `lastCommitFrame.dbSize (${scan.dbPagesAtLastCommit}) 应等于 PRAGMA page_count (${pc})`,
    )

    // 帧数 × 帧长 + 头长 不应超过文件大小
    const frameSize = FRAME_HEADER_SIZE + scan.pageSize
    assert.ok(WAL_HEADER_SIZE + scan.validFrames * frameSize <= statSync(walPath).size)
  } finally {
    close()
    ws.cleanup()
  }
})

test('scanWal：salt 被改后全部帧失效（validFrames === 0）', () => {
  const { ws, close } = makeWalWorkspace()
  try {
    const walPath = `${ws.dbPath}-wal`
    const before = scanWal(walPath)
    assert.ok(before.validFrames > 0)

    // 改 salt-1 并重算头校验和：头仍合法，但所有帧的 salt 不再匹配
    patchHeaderFile(walPath, { salt1: (before.validFrames + 0x1234) >>> 0 })

    const after = scanWal(walPath)
    assert.equal(after.ok, true, '头本身仍合法')
    assert.equal(after.validFrames, 0)
    assert.equal(after.lastCommitFrame, null)
  } finally {
    close()
    ws.cleanup()
  }
})

test('scanWal：不足一个头 → short', () => {
  const ws = makeTempWorkspace()
  try {
    const f = join(ws.meowDir, 's.db-wal')
    writeFileSync(f, Buffer.alloc(8))
    assert.equal(scanWal(f).reason, 'short')
  } finally {
    ws.cleanup()
  }
})

// ── generationDelta：九种判定 ────────────────────────────────────────────────

test('generationDelta：完全一致 → same', () => {
  const r = generationDelta(mkHead(), mkHead())
  assert.equal(r.verdict, 'same')
  assert.equal(r.delta, 0)
})

test('generationDelta：salt-1 +1 且 salt-2 变、ckptSeq +1 → advanced / wal-reset', () => {
  const r = generationDelta(
    mkHead({ salt1: 500, salt2: 600, ckptSeq: 7 }),
    mkHead({ salt1: 501, salt2: 601, ckptSeq: 8 }),
  )
  assert.equal(r.verdict, 'advanced')
  assert.equal(r.reason, 'wal-reset')
  assert.equal(r.delta, 1)
})

test('generationDelta：salt-1 前进但 salt-2 未变 → suspect / wal-salt2-anomaly', () => {
  const r = generationDelta(
    mkHead({ salt1: 500, salt2: 600, ckptSeq: 0 }),
    mkHead({ salt1: 501, salt2: 600, ckptSeq: 1 }),
  )
  assert.equal(r.verdict, 'suspect')
  assert.equal(r.reason, 'wal-salt2-anomaly')
})

test('generationDelta：salt-1 未变但 salt-2 变 → suspect / wal-salt2-anomaly', () => {
  const r = generationDelta(
    mkHead({ salt1: 500, salt2: 600, ckptSeq: 3 }),
    mkHead({ salt1: 500, salt2: 999, ckptSeq: 3 }),
  )
  assert.equal(r.verdict, 'suspect')
  assert.equal(r.reason, 'wal-salt2-anomaly')
  assert.equal(r.delta, 0)
})

test('generationDelta：delta 恰好 2^31 → suspect / wal-ambiguous（不得断言方向）', () => {
  const r = generationDelta(
    mkHead({ salt1: 0x1000, ckptSeq: 0 }),
    mkHead({ salt1: (0x1000 + 0x80000000) >>> 0, salt2: 777, ckptSeq: 0x80000000 }),
  )
  assert.equal(r.verdict, 'suspect')
  assert.equal(r.reason, 'wal-ambiguous')
  assert.equal(r.delta, 0x80000000)
})

test('generationDelta：salt-1 倒退 → suspect / wal-sequence-regressed（中性 reason）', () => {
  const r = generationDelta(
    mkHead({ salt1: 900, salt2: 1 }),
    mkHead({ salt1: 899, salt2: 2 }),
  )
  assert.equal(r.verdict, 'suspect')
  assert.equal(r.reason, 'wal-sequence-regressed')
  // delta 是模差，应接近 2^32
  assert.equal(r.delta, 0xffffffff)
})

test('generationDelta：uint32 回绕（0xFFFFFFFF → 0）→ advanced，delta === 1', () => {
  const r = generationDelta(
    mkHead({ salt1: 0xffffffff, salt2: 11, ckptSeq: 0xffffffff }),
    mkHead({ salt1: 0, salt2: 12, ckptSeq: 0 }),
  )
  assert.equal(r.verdict, 'advanced')
  assert.equal(r.delta, 1)
})

test('generationDelta：magic 不同 → suspect / wal-identity', () => {
  const r = generationDelta(mkHead({ magic: WAL_MAGIC_LE }), mkHead({ magic: WAL_MAGIC_BE }))
  assert.equal(r.verdict, 'suspect')
  assert.equal(r.reason, 'wal-identity')
})

test('generationDelta：pageSize 不同 → suspect / wal-identity', () => {
  const r = generationDelta(mkHead({ pageSize: 4096 }), mkHead({ pageSize: 8192 }))
  assert.equal(r.verdict, 'suspect')
  assert.equal(r.reason, 'wal-identity')
})

test('generationDelta：salt 增量与 ckptSeq 增量不一致 → suspect / wal-header-inconsistent', () => {
  const r = generationDelta(
    mkHead({ salt1: 100, salt2: 200, ckptSeq: 0 }),
    mkHead({ salt1: 101, salt2: 201, ckptSeq: 5 }),
  )
  assert.equal(r.verdict, 'suspect')
  assert.equal(r.reason, 'wal-header-inconsistent')
})

test('generationDelta：delta 恰好 K 与 K+1 的边界', () => {
  const atLimit = generationDelta(
    mkHead({ salt1: 0, salt2: 1, ckptSeq: 0 }),
    mkHead({ salt1: RESET_DELTA_LIMIT, salt2: 2, ckptSeq: RESET_DELTA_LIMIT }),
  )
  assert.equal(atLimit.verdict, 'advanced')

  const overLimit = generationDelta(
    mkHead({ salt1: 0, salt2: 1, ckptSeq: 0 }),
    mkHead({ salt1: RESET_DELTA_LIMIT + 1, salt2: 2, ckptSeq: RESET_DELTA_LIMIT + 1 }),
  )
  assert.equal(overLimit.verdict, 'suspect')
  assert.equal(overLimit.reason, 'wal-reset-burst')
})

// ── judgeGenerations：状态机 ────────────────────────────────────────────────

test('judgeGenerations：左有右无 → wal-vanished', () => {
  const r = judgeGenerations(mkHead(), { state: 'absent' })
  assert.equal(r.reason, 'wal-vanished')
})

test('judgeGenerations：两侧都无 → none / no-wal-both-sides', () => {
  const r = judgeGenerations({ state: 'absent' }, { state: 'absent' })
  assert.equal(r.verdict, 'none')
  assert.equal(r.reason, 'no-wal-both-sides')
})

test('judgeGenerations：左无右有 → wal-appeared', () => {
  const r = judgeGenerations({ state: 'absent' }, mkHead())
  assert.equal(r.reason, 'wal-appeared')
})

test('judgeGenerations：复制失败 → wal-copy-failed', () => {
  const r = judgeGenerations(mkHead(), mkHead(), false)
  assert.equal(r.reason, 'wal-copy-failed')
})

test('judgeGenerations：正常情况转交 generationDelta', () => {
  const r = judgeGenerations(mkHead(), mkHead())
  assert.equal(r.verdict, 'same')
})
