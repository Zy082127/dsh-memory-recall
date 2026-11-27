#!/usr/bin/env node
// scripts/experiments/s1-probe.mjs
//
// Phase 1 · S1 只读实验探针（U1a / U1b / U1c / U6）
//
// 安全边界（硬编码，不可通过参数绕过）：
//   1. 所有数据库必须创建于 os.tmpdir() 下的独立临时根目录
//   2. 每个路径都经过 assertSandbox() 断言
//   3. 任何路径只要包含 ".dsh-meow" / ".dsh" 字面量，立即中止整个进程
//   4. 清理范围只限本轮创建的 ROOT 目录
//
// 用法：
//   node scripts/experiments/s1-probe.mjs
//   node scripts/experiments/s1-probe.mjs --only=u1a,u6
//   node scripts/experiments/s1-probe.mjs --json=out.json
//
// 子进程模式（由主进程内部调用，不对外）：
//   --child-wal <dbPath>                  模拟 meow 写连接（WAL，不自动 checkpoint）
//   --child-txn <dbPath> <journalMode>    模拟未提交事务后崩溃

import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import {
  mkdtempSync, rmSync, readFileSync, existsSync, statSync,
  writeFileSync, readdirSync, mkdirSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir, platform, release, arch } from 'node:os'
import { join, resolve, sep } from 'node:path'

// ─────────────────────────────────────────────────────────────
// 0. 沙箱
// ─────────────────────────────────────────────────────────────

const TMP = resolve(tmpdir())
const ARGV = process.argv.slice(2)
const IS_CHILD = ARGV.includes('--child-wal') || ARGV.includes('--child-txn')
// 子进程必须继承父进程的 ROOT，否则沙箱断言会把父进程传进来的合法路径判为越界
const ROOT = IS_CHILD && process.env.S1_PROBE_ROOT
  ? resolve(process.env.S1_PROBE_ROOT)
  : mkdtempSync(join(TMP, 's1-probe-'))
let KEEP_ROOT = false

const FORBIDDEN = ['.dsh-meow', `${sep}.dsh${sep}`, '/.dsh/', '\\.dsh\\', '.dsh/']

function assertSandbox(p, tag = '') {
  if (typeof p !== 'string' || p === '') {
    console.error(`[FATAL] 空路径 (${tag})`)
    process.exit(92)
  }
  const r = resolve(p)
  const low = r.toLowerCase()
  for (const f of FORBIDDEN) {
    if (low.includes(f.toLowerCase())) {
      console.error(`[FATAL] 拒绝访问疑似真实数据库路径 (${tag}): ${r}`)
      process.exit(90)
    }
  }
  if (r !== resolve(ROOT) && !r.startsWith(resolve(ROOT) + sep)) {
    console.error(`[FATAL] 路径越出沙箱 (${tag}): ${r}  (ROOT=${ROOT})`)
    process.exit(91)
  }
  return r
}

process.on('exit', () => {
  if (IS_CHILD) return            // 子进程绝不清理父进程的沙箱目录
  if (KEEP_ROOT) {
    console.error(`\n[保留诊断] 临时目录未清理: ${ROOT}`)
    return
  }
  try { rmSync(ROOT, { recursive: true, force: true }) } catch {}
})

// ─────────────────────────────────────────────────────────────
// 1. 观测原语
// ─────────────────────────────────────────────────────────────

function sha256(p) {
  if (!existsSync(p)) return null
  try { return createHash('sha256').update(readFileSync(p)).digest('hex') } catch { return null }
}

function fp(p) {
  if (!existsSync(p)) return null
  try {
    const s = statSync(p, { bigint: true })
    return {
      size: Number(s.size),
      mtimeNs: s.mtimeNs.toString(),
      ctimeNs: s.ctimeNs.toString(),
      ino: s.ino.toString(),
      dev: s.dev.toString(),
    }
  } catch (e) {
    return { error: e.message }
  }
}

/** 三文件（+ journal）完整快照：存在性 + 指纹 + SHA-256 */
function snap(dir) {
  const db = join(dir, 'memory.db')
  const wal = db + '-wal'
  const shm = db + '-shm'
  const jrn = db + '-journal'
  return {
    db: fp(db), wal: fp(wal), shm: fp(shm), journal: fp(jrn),
    dbSha: sha256(db), walSha: sha256(wal), shmSha: sha256(shm),
  }
}

function listing(dir) {
  try {
    return readdirSync(dir).sort().map((n) => {
      try {
        const s = statSync(join(dir, n), { bigint: true })
        return { name: n, size: Number(s.size) }
      } catch { return { name: n, size: null } }
    })
  } catch { return [] }
}

function dumpError(e) {
  const o = { name: e?.name, message: e?.message }
  try { for (const k of Object.keys(e)) o[k] = typeof e[k] === 'bigint' ? e[k].toString() : e[k] } catch {}
  for (const k of ['code', 'errcode', 'errstr', 'cause']) {
    if (o[k] === undefined && e && k in e) { try { o[k] = e[k] } catch {} }
  }
  return o
}

function tryRun(fn) {
  try { return { ok: true, value: fn() } }
  catch (e) { return { ok: false, error: dumpError(e) } }
}

/** 解析 rollback journal 头（fileformat.html §3；28 字节） */
function parseJournal(p) {
  if (!existsSync(p)) return { state: 'absent' }
  let buf
  try { buf = readFileSync(p) } catch (e) { return { state: 'unreadable', error: e.message } }
  if (buf.length === 0) return { state: 'empty', size: 0 }
  if (buf.length < 28) return { state: 'malformed', size: buf.length, reason: 'shorter-than-header' }
  const MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7])
  const magicOk = buf.subarray(0, 8).equals(MAGIC)
  const head = buf.subarray(0, 32)
  const base = { size: buf.length, magicOk, magicHex: buf.subarray(0, 8).toString('hex'), head32Hex: head.toString('hex') }
  if (!magicOk) return { state: 'invalid-header', ...base }
  const nRec = head.readUInt32BE(8)
  const dbOrigSize = head.readUInt32BE(16)
  const sectorSize = head.readUInt32BE(20)
  const pageSize = head.readUInt32BE(24)
  const sectorOk = sectorSize !== 0 && (sectorSize & (sectorSize - 1)) === 0
  return {
    state: (nRec === 0 || !sectorOk) ? 'malformed' : 'hot-suspected',
    nRec, dbOrigSize, sectorSize, pageSize, sectorOk, ...base,
  }
}

/** 解析 WAL 头 32 字节（fileformat2 §4.1） */
function parseWalHeader(p) {
  if (!existsSync(p)) return { state: 'absent' }
  let buf
  try { buf = readFileSync(p) } catch (e) { return { state: 'unreadable', error: e.message } }
  if (buf.length < 32) return { state: 'short', size: buf.length }
  return {
    state: 'ok',
    size: buf.length,
    magic: '0x' + buf.readUInt32BE(0).toString(16),
    version: buf.readUInt32BE(4),
    pageSize: buf.readUInt32BE(8),
    ckptSeq: buf.readUInt32BE(12),
    salt1: buf.readUInt32BE(16),
    salt2: buf.readUInt32BE(20),
  }
}

function readRowsRO(dbPath) {
  const r = tryRun(() => {
    const c = new DatabaseSync(dbPath, { readOnly: true })
    try { return c.prepare('SELECT count(*) AS n FROM t').get().n }
    finally { try { c.close() } catch {} }
  })
  return r.ok ? { ok: true, rows: r.value } : { ok: false, error: r.error }
}

function readRowsRW(dbPath) {
  const r = tryRun(() => {
    const c = new DatabaseSync(dbPath)
    try { return c.prepare('SELECT count(*) AS n FROM t').get().n }
    finally { try { c.close() } catch {} }
  })
  return r.ok ? { ok: true, rows: r.value } : { ok: false, error: r.error }
}

// ─────────────────────────────────────────────────────────────
// 2. 子进程模式
// ─────────────────────────────────────────────────────────────

const argv = ARGV
const childWalIdx = argv.indexOf('--child-wal')
const childTxnIdx = argv.indexOf('--child-txn')

if (childWalIdx >= 0) {
  const dbPath = assertSandbox(argv[childWalIdx + 1], 'child-wal')
  const db = new DatabaseSync(dbPath)
  const jm = db.prepare('PRAGMA journal_mode = WAL').get().journal_mode
  db.exec('PRAGMA wal_autocheckpoint = 0')
  const sync = db.prepare('PRAGMA synchronous').get().synchronous
  db.exec('CREATE TABLE t(x INTEGER)')
  const ins = db.prepare('INSERT INTO t VALUES (?)')
  let committed = 0
  for (let tx = 0; tx < 100; tx++) {
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 20; i++) ins.run(tx * 20 + i)
    db.exec('COMMIT')
    committed += 20
  }
  process.stdout.write(JSON.stringify({ ready: true, committed, journalMode: jm, synchronous: sync }) + '\n')
  setInterval(() => {}, 1 << 30)   // 保活，等待 SIGKILL
} else if (childTxnIdx >= 0) {
  const dbPath = assertSandbox(argv[childTxnIdx + 1], 'child-txn')
  const jm = (argv[childTxnIdx + 2] || 'DELETE').toUpperCase()
  const db = new DatabaseSync(dbPath)
  const applied = db.prepare(`PRAGMA journal_mode = ${jm}`).get().journal_mode
  const sync = db.prepare('PRAGMA synchronous').get().synchronous
  // 极小 page cache：强制脏页在提交前 spill 到主库，否则事务全程留在内存，
  // 根本不会产生 hot journal（第一轮实验即因此失败）
  db.exec('PRAGMA cache_size = 10')
  const cacheSize = db.prepare('PRAGMA cache_size').get().cache_size
  db.exec('CREATE TABLE t(x INTEGER, b BLOB)')
  db.prepare('INSERT INTO t VALUES (?, ?)').run(1, Buffer.alloc(64, 7))   // 1 行已提交
  db.exec('BEGIN IMMEDIATE')
  const ins = db.prepare('INSERT INTO t VALUES (?, ?)')
  for (let i = 0; i < 400; i++) ins.run(1000 + i, randomBytes(4096))      // 400 行 × 4KB，未提交
  process.stdout.write(JSON.stringify({
    ready: true, requested: jm, applied, synchronous: sync,
    cacheSize, uncommittedRows: 400,
    dbSizeWhenReady: existsSync(dbPath) ? Number(statSync(dbPath).size) : null,
  }) + '\n')
  setInterval(() => {}, 1 << 30)
} else {
  await main()
}

// ─────────────────────────────────────────────────────────────
// 3. 子进程控制
// ─────────────────────────────────────────────────────────────

function spawnChild(args) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [process.argv[1], ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, S1_PROBE_ROOT: ROOT },
    })
    let buf = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch {}
      rej(new Error('child ready timeout (30s)'))
    }, 30000)
    child.stdout.on('data', (d) => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        if (line.trim() === '') continue
        let o
        try { o = JSON.parse(line) } catch { continue }
        if (o.ready && !settled) { settled = true; clearTimeout(timer); res({ child, info: o }) }
      }
    })
    child.stderr.on('data', (d) => process.stderr.write('[child] ' + d.toString()))
    child.once('exit', (code, sig) => {
      if (settled) return
      settled = true; clearTimeout(timer)
      rej(new Error(`child exited before ready: code=${code} sig=${sig}`))
    })
  })
}

function killAndWait(child) {
  return new Promise((res) => {
    let done = false
    const finish = (o) => { if (!done) { done = true; res(o) } }
    const t0 = Date.now()
    const timer = setTimeout(() => finish({ code: null, signal: null, ms: Date.now() - t0, note: 'exit-timeout' }), 10000)
    child.once('exit', (code, signal) => { clearTimeout(timer); finish({ code, signal, ms: Date.now() - t0 }) })
    try { child.kill('SIGKILL') } catch (e) { clearTimeout(timer); finish({ code: null, signal: null, ms: 0, note: 'kill-threw: ' + e.message }) }
  })
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

// ─────────────────────────────────────────────────────────────
// 4. U1a
// ─────────────────────────────────────────────────────────────

async function u1a() {
  const dir = join(ROOT, 'u1a'); mkdirSync(dir)
  const dbPath = assertSandbox(join(dir, 'memory.db'), 'u1a-db')
  const out = { id: 'U1a', dir, steps: [], samples: {}, files: {} }

  const w = new DatabaseSync(dbPath)
  const jm = w.prepare('PRAGMA journal_mode = WAL').get().journal_mode
  w.exec('PRAGMA wal_autocheckpoint = 0')
  const sync = w.prepare('PRAGMA synchronous').get().synchronous
  w.exec('CREATE TABLE t(x INTEGER)')
  const ins = w.prepare('INSERT INTO t VALUES (?)')
  let committed = 0
  for (let tx = 0; tx < 100; tx++) {
    w.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 20; i++) ins.run(tx * 20 + i)
    w.exec('COMMIT')
    committed += 20
  }
  out.meta = { journalMode: jm, synchronous: sync, committed, walHeader: parseWalHeader(dbPath + '-wal') }
  out.samples.S0_after_writes = snap(dir)
  out.files.S0 = listing(dir)

  const r = new DatabaseSync(dbPath, { readOnly: true })   // 空闲：不执行任何语句
  out.samples.S1_after_ro_open = snap(dir)
  out.files.S1 = listing(dir)

  out.steps.push({ step: 'W.close()（R 仍持有，非最后连接）', result: tryRun(() => { w.close(); return 'ok' }) })
  out.samples.S2_after_writer_close = snap(dir)
  out.files.S2 = listing(dir)
  out.walHeaderAfterWriterClose = parseWalHeader(dbPath + '-wal')

  // 关键观察：WAL/SHM 已被写者删除，而 R 仍然打开着。R 还能读吗？
  const readAfterDelete = tryRun(() => r.prepare('SELECT count(*) AS n FROM t').get().n)
  out.steps.push({ step: 'R 在 wal/shm 被删后再读一次', result: readAfterDelete })
  out.samples.S2b_ro_read_after_wal_deleted = snap(dir)
  out.files.S2b = listing(dir)

  out.steps.push({ step: 'R.close()（此刻可能成为最后连接）', result: tryRun(() => { r.close(); return 'ok' }) })
  out.samples.S3_after_ro_close = snap(dir)
  out.files.S3 = listing(dir)
  out.walHeaderAfterRoClose = parseWalHeader(dbPath + '-wal')

  out.after = { rows: readRowsRO(dbPath) }
  out.files.S4 = listing(dir)
  out.samples.S4_final = snap(dir)

  out.analysis = analyseU1(out, committed)
  return out
}

// ─────────────────────────────────────────────────────────────
// 5. U1b
// ─────────────────────────────────────────────────────────────

async function u1b() {
  const dir = join(ROOT, 'u1b'); mkdirSync(dir)
  const dbPath = assertSandbox(join(dir, 'memory.db'), 'u1b-db')
  const out = { id: 'U1b', dir, steps: [], samples: {}, files: {} }

  const w = new DatabaseSync(dbPath)
  const jm = w.prepare('PRAGMA journal_mode = WAL').get().journal_mode
  w.exec('PRAGMA wal_autocheckpoint = 0')
  const sync = w.prepare('PRAGMA synchronous').get().synchronous
  w.exec('CREATE TABLE t(x INTEGER)')
  const ins = w.prepare('INSERT INTO t VALUES (?)')
  let committed = 0
  for (let tx = 0; tx < 100; tx++) {
    w.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 20; i++) ins.run(tx * 20 + i)
    w.exec('COMMIT')
    committed += 20
  }
  out.meta = { journalMode: jm, synchronous: sync, committed, walHeader: parseWalHeader(dbPath + '-wal') }
  out.samples.S0_after_writes = snap(dir)

  const r = new DatabaseSync(dbPath, { readOnly: true })
  const begin = tryRun(() => { r.exec('BEGIN'); return 'ok' })
  const firstRead = tryRun(() => r.prepare('SELECT count(*) AS n FROM t').get().n)
  out.steps.push({ step: 'R.BEGIN + 首条 SELECT（持读事务）', begin, firstRead })
  out.samples.S1_ro_holds_read_txn = snap(dir)

  out.steps.push({ step: 'W.close()（R 持读事务）', result: tryRun(() => { w.close(); return 'ok' }) })
  out.samples.S2_writer_closed_reader_active = snap(dir)
  out.samples.S2_after_writer_close = out.samples.S2_writer_closed_reader_active
  out.files.S2 = listing(dir)
  out.walHeaderAfterWriterClose = parseWalHeader(dbPath + '-wal')

  const direct = tryRun(() => { r.close(); return 'ok' })
  out.steps.push({ step: 'R.close()（持读事务时直接关闭）', result: direct })
  out.samples.S3_after_ro_close = snap(dir)
  out.files.S3 = listing(dir)
  out.walHeaderAfterRoClose = parseWalHeader(dbPath + '-wal')

  if (!direct.ok) {
    const rb = tryRun(() => { r.exec('ROLLBACK'); return 'ok' })
    const c2 = tryRun(() => { r.close(); return 'ok' })
    out.steps.push({ step: '补救：ROLLBACK + close', rollback: rb, close: c2 })
    out.samples.S4_after_remedy = snap(dir)
    out.files.S4 = listing(dir)
  }

  out.after = { rows: readRowsRO(dbPath) }
  out.files.S5 = listing(dir)
  out.samples.S5_final = snap(dir)
  out.walHeaderFinal = parseWalHeader(dbPath + '-wal')

  out.analysis = analyseU1(out, committed)
  return out
}

// ─────────────────────────────────────────────────────────────
// 6. U1c
// ─────────────────────────────────────────────────────────────

async function u1c() {
  const dir = join(ROOT, 'u1c'); mkdirSync(dir)
  const dbPath = assertSandbox(join(dir, 'memory.db'), 'u1c-db')
  const out = { id: 'U1c', dir, steps: [], samples: {}, files: {} }

  const { child, info } = await spawnChild(['--child-wal', dbPath])
  out.meta = { childInfo: info }
  out.samples.S0_child_alive = snap(dir)
  out.files.S0 = listing(dir)
  out.walHeaderWhileAlive = parseWalHeader(dbPath + '-wal')

  out.steps.push({ step: 'SIGKILL 子进程（模拟 meow 崩溃）', result: await killAndWait(child) })
  await sleep(300)

  out.samples.S1_after_crash = snap(dir)
  out.files.S1 = listing(dir)
  out.walHeaderAfterCrash = parseWalHeader(dbPath + '-wal')

  const rOpen = tryRun(() => {
    const c = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const n = c.prepare('SELECT count(*) AS n FROM t').get().n
      out.samples.S2_ro_open_and_read = snap(dir)
      return n
    } finally {
      out.steps.push({ step: 'R.close()', result: tryRun(() => { c.close(); return 'ok' }) })
    }
  })
  out.after = { readViaRO: rOpen.ok ? { ok: true, rows: rOpen.value } : { ok: false, error: rOpen.error } }
  out.samples.S3_after_ro_close = snap(dir)
  out.files.S3 = listing(dir)
  out.walHeaderAfterRoClose = parseWalHeader(dbPath + '-wal')

  out.after.rowsAfterAllClosed = readRowsRO(dbPath)
  out.samples.S4_final = snap(dir)
  out.files.S4 = listing(dir)

  out.analysis = {
    committedExpected: info.committed,
    readViaRo: out.after.readViaRO,
    shaStableAcrossRoOpenClose:
      out.samples.S2_ro_open_and_read?.dbSha === out.samples.S3_after_ro_close?.dbSha,
    shaChangedCrashToFinal:
      out.samples.S1_after_crash.dbSha !== out.samples.S4_final.dbSha,
    walExistedAtCrash: out.samples.S1_after_crash.wal !== null,
    walDeletedByRoClose:
      out.samples.S1_after_crash.wal !== null && out.samples.S3_after_ro_close.wal === null,
    shmDeletedByRoClose:
      out.samples.S1_after_crash.shm !== null && out.samples.S3_after_ro_close.shm === null,
  }
  return out
}

// ─────────────────────────────────────────────────────────────
// 7. U6
// ─────────────────────────────────────────────────────────────

async function u6() {
  const modes = ['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'OFF']
  const results = []
  for (const mode of modes) {
    const dir = join(ROOT, `u6-${mode.toLowerCase()}`); mkdirSync(dir)
    const dbPath = assertSandbox(join(dir, 'memory.db'), `u6-${mode}-db`)
    const rec = { id: `U6-${mode}`, dir, steps: [], samples: {}, files: {} }

    let spawned
    try { spawned = await spawnChild(['--child-txn', dbPath, mode]) }
    catch (e) {
      rec.fatal = dumpError(e); results.push(rec); continue
    }
    const { child, info } = spawned
    rec.meta = { requestedMode: mode, childInfo: info }
    rec.samples.S0_child_alive_uncommitted = snap(dir)
    rec.files.S0 = listing(dir)
    rec.journalWhileAlive = parseJournal(dbPath + '-journal')

    rec.steps.push({ step: 'SIGKILL 子进程（事务未提交）', result: await killAndWait(child) })
    await sleep(300)

    rec.samples.S1_after_crash = snap(dir)
    rec.files.S1 = listing(dir)
    rec.journalAfterCrash = parseJournal(dbPath + '-journal')

    const roRead = tryRun(() => {
      const c = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const n = c.prepare('SELECT count(*) AS n FROM t').get().n
        rec.samples.S2_during_ro_read = snap(dir)
        return n
      } finally {
        rec.steps.push({ step: 'R.close()', result: tryRun(() => { c.close(); return 'ok' }) })
      }
    })
    rec.roRead = roRead.ok ? { ok: true, rows: roRead.value } : { ok: false, error: roRead.error }
    rec.samples.S3_after_ro_close = snap(dir)
    rec.files.S3 = listing(dir)
    rec.shaChangedByRoRead = rec.samples.S1_after_crash.dbSha !== rec.samples.S3_after_ro_close.dbSha

    rec.rwRead = readRowsRW(dbPath)
    rec.samples.S4_after_rw = snap(dir)
    rec.files.S4 = listing(dir)
    rec.journalFinal = parseJournal(dbPath + '-journal')

    results.push(rec)
  }
  return { id: 'U6', modes, results }
}

// ─────────────────────────────────────────────────────────────
// 8. 判定辅助
// ─────────────────────────────────────────────────────────────

function analyseU1(out, committed) {
  const s0 = out.samples.S0_after_writes
  const s2 = out.samples.S2_after_writer_close
  const s3 = out.samples.S3_after_ro_close
  const rows = out.after?.rows
  return {
    committedExpected: committed,
    dbShaAfterWrites: s0.dbSha,
    dbShaAfterWriterClose: s2.dbSha,
    dbShaAfterRoClose: s3.dbSha,
    dbChangedByWriterClose: s0.dbSha !== s2.dbSha,
    dbChangedByRoClose: s2.dbSha !== s3.dbSha,
    walPresentAfterWriterClose: s2.wal !== null,
    walPresentAfterRoClose: s3.wal !== null,
    shmPresentAfterWriterClose: s2.shm !== null,
    shmPresentAfterRoClose: s3.shm !== null,
    walDeletedByRoClose: s2.wal !== null && s3.wal === null,
    shmDeletedByRoClose: s2.shm !== null && s3.shm === null,
    walSizeAtWriterClose: s2.wal?.size ?? null,
    rowsReadAfter: rows,
    rowsMatchCommitted: rows?.ok === true && rows.rows === committed,
  }
}

// ─────────────────────────────────────────────────────────────
// 9. 主流程
// ─────────────────────────────────────────────────────────────

async function main() {
  const onlyArg = argv.find((a) => a.startsWith('--only='))
  const only = onlyArg ? onlyArg.slice('--only='.length).split(',').map((s) => s.trim().toLowerCase()) : null
  const want = (k) => !only || only.includes(k)

  const result = {
    env: {
      node: process.version,
      sqlite: process.versions.sqlite,
      platform: platform(),
      release: release(),
      arch: arch(),
      tmpdir: TMP,
      root: ROOT,
      pid: process.pid,
      time: new Date().toISOString(),
    },
    experiments: {},
  }

  const runOne = async (key, fn) => {
    if (!want(key)) return
    process.stderr.write(`\n=== ${key.toUpperCase()} ===\n`)
    try {
      result.experiments[key] = await fn()
      process.stderr.write(`--- ${key} done ---\n`)
    } catch (e) {
      KEEP_ROOT = true
      result.experiments[key] = { id: key, fatal: dumpError(e), stack: e?.stack }
      process.stderr.write(`--- ${key} FAILED: ${e?.message} ---\n`)
    }
  }

  await runOne('u1a', u1a)
  await runOne('u1b', u1b)
  await runOne('u1c', u1c)
  await runOne('u6', u6)

  const jsonArg = argv.find((a) => a.startsWith('--json='))
  if (jsonArg) writeFileSync(resolve(jsonArg.slice('--json='.length)), JSON.stringify(result, null, 2))

  process.stdout.write(JSON.stringify(result, null, 2) + '\n')

  if (Object.values(result.experiments).some((x) => x && x.fatal)) KEEP_ROOT = true
}
