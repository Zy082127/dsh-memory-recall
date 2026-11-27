// memory-recall · lib/wal.js
//
// WAL 头的读取、自校验、世代判定与帧扫描。纯函数 + 只读文件 IO，无 SQLite 依赖。
//
// 依据（见 docs/PHASE1-S1-DESIGN-REVIEW-V4.md）：
//   fileformat2.html §4.1  WAL 头 32 字节字段表；帧头 24 字节字段表
//   fileformat2.html §4.2  校验和算法与字节序规则（0x83→大端，0x82→小端；结果始终大端存储）
//   fileformat2.html §4.4  reset 时 salt-1 递增、salt-2 随机化
//   wal.c walRestartHdr()  salt-1 = 1 + 旧值（uint32，溢出回绕）
//   RFC 1982 §3.2          相差 2^(n-1) 时序列号比较无定义
//
// 设计约束：
//   1. 只读。不写任何文件，不 open 写句柄。
//   2. salt-2 只做相等比较，绝不参与大小运算（其字节序语义无意义）。
//   3. 校验和实现必须与 SQLite 逐帧一致，否则边界判定会静默偏移。

import { closeSync } from 'node:fs'

import { openVerifiedFile, readFdAt } from './fs-safe.js'

/** WAL 魔数：最低位是校验和字节序标志（1 = 大端，0 = 小端）。 */
export const WAL_MAGIC_BE = 0x377f0683
export const WAL_MAGIC_LE = 0x377f0682

/** 头长度与帧头长度（不含页数据）。 */
export const WAL_HEADER_SIZE = 32
export const FRAME_HEADER_SIZE = 24

/** 单次允许 reset 的次数上限（防御性，非经验频率）。 */
export const RESET_DELTA_LIMIT = 64

/** 2^31：模差方向的分界点，恰好等于此值时方向无定义。 */
const HALF = 0x80000000

/** 扫描上限，防止误读超大文件（记忆库的 WAL 远小于此）。 */
const DEFAULT_SCAN_LIMIT = 64 * 1024 * 1024

/**
 * 滚动校验和。输入必须是 8 字节的整数倍。
 * @param {Buffer} data
 * @param {number} s0
 * @param {number} s1
 * @param {boolean} bigEndian 按大端解释 32 位整数
 * @returns {[number, number]}
 */
function checksum(data, s0, s1, bigEndian) {
  let a = s0 >>> 0
  let b = s1 >>> 0
  const limit = data.length - (data.length % 8)
  for (let i = 0; i < limit; i += 8) {
    const x0 = bigEndian ? data.readUInt32BE(i) : data.readUInt32LE(i)
    const x1 = bigEndian ? data.readUInt32BE(i + 4) : data.readUInt32LE(i + 4)
    a = (a + x0 + b) >>> 0
    b = (b + x1 + a) >>> 0
  }
  return [a, b]
}

/** 从 32 字节头里解析全部字段（不做有效性判断）。 */
function parseHeader(buf) {
  const magic = buf.readUInt32BE(0)
  const bigEndian = (magic & 1) === 1
  return {
    magic,
    bigEndian,
    version: buf.readUInt32BE(4),
    pageSize: buf.readUInt32BE(8),
    ckptSeq: buf.readUInt32BE(12),
    salt1: buf.readUInt32BE(16),
    salt2: buf.readUInt32BE(20),
    cksum1: buf.readUInt32BE(24),
    cksum2: buf.readUInt32BE(28),
  }
}

/**
 * 校验 WAL 头自身的一致性（Checksum-1/2 覆盖前 24 字节）。
 * 头正在被 reset 改写时，这一步会失败——这是我们要的早退信号。
 * @param {Buffer} buf 至少 32 字节
 */
export function verifyHeaderChecksum(buf) {
  if (buf.length < WAL_HEADER_SIZE) return false
  const h = parseHeader(buf)
  const [a, b] = checksum(buf.subarray(0, 24), 0, 0, h.bigEndian)
  return a === h.cksum1 && b === h.cksum2
}

/**
 * 读 WAL 头。只读前 32 字节，不读整文件。
 *
 * 经 fs-safe 的三层校验打开（lstat 拒符号链接 → O_NOFOLLOW → fstat 身份比对），
 * 因此 **WAL 被换成符号链接时不会读取链接目标的任何字节**。
 *
 * @param {string} walPath
 * @returns {{state:'ok', magic:number, pageSize:number, ckptSeq:number, salt1:number, salt2:number, bigEndian:boolean}
 *          | {state:'absent'} | {state:'short', size:number} | {state:'bad-magic', magic:string}
 *          | {state:'bad-header-checksum'} | {state:'unsafe', detail:string}
 *          | {state:'unreadable', error:string}}
 */
export function readWalHeader(walPath) {
  const opened = openVerifiedFile(walPath)
  if (!opened.ok) {
    if (opened.reason === 'missing') return { state: 'absent' }
    if (opened.reason === 'symlink' || opened.reason === 'not-a-file' || opened.reason === 'changed-since-check') {
      return { state: 'unsafe', detail: opened.reason }
    }
    return { state: 'unreadable', error: opened.reason }
  }
  try {
    const size = opened.stat.size
    if (size < WAL_HEADER_SIZE) return { state: 'short', size }
    const { buf, n } = readFdAt(opened.fd, WAL_HEADER_SIZE, 0)
    if (n < WAL_HEADER_SIZE) return { state: 'short', size: n }

    const h = parseHeader(buf)
    if (h.magic !== WAL_MAGIC_BE && h.magic !== WAL_MAGIC_LE) {
      return { state: 'bad-magic', magic: `0x${h.magic.toString(16)}` }
    }
    if (!verifyHeaderChecksum(buf)) return { state: 'bad-header-checksum' }

    return {
      state: 'ok',
      magic: h.magic,
      bigEndian: h.bigEndian,
      pageSize: h.pageSize,
      ckptSeq: h.ckptSeq,
      salt1: h.salt1,
      salt2: h.salt2,
    }
  } catch (e) {
    return { state: 'unreadable', error: e?.code ?? String(e?.message ?? e) }
  } finally {
    try {
      closeSync(opened.fd)
    } catch {
      /* 关闭失败不影响读取结果 */
    }
  }
}

/**
 * 扫描 WAL 帧，求最后一个有效提交帧。
 *
 * 规则与 SQLite 恢复一致：一旦某帧 salt 不匹配或校验和不符，立即停止，
 * 之后不再接受任何帧（不允许跳帧重同步）。
 *
 * @param {string} walPath
 * @param {{ maxBytes?: number }} [opts]
 * @returns {{ ok:true, pageSize:number, validFrames:number, lastCommitFrame:number|null,
 *             dbPagesAtLastCommit:number|null, truncatedTail:boolean }
 *          | { ok:false, reason:string, detail?:string }}
 */
export function scanWal(walPath, opts = {}) {
  const maxBytes = opts.maxBytes ?? DEFAULT_SCAN_LIMIT

  const opened = openVerifiedFile(walPath)
  if (!opened.ok) {
    if (opened.reason === 'missing') return { ok: false, reason: 'absent' }
    if (opened.reason === 'symlink' || opened.reason === 'not-a-file' || opened.reason === 'changed-since-check') {
      return { ok: false, reason: 'unsafe', detail: opened.reason }
    }
    return { ok: false, reason: 'unreadable', detail: opened.reason }
  }

  let buf
  try {
    // 先按 fstat 的大小拒绝超限文件，避免把大文件读进内存
    if (opened.stat.size > maxBytes) return { ok: false, reason: 'too-large', detail: String(opened.stat.size) }
    const { buf: b, n } = readFdAt(opened.fd, opened.stat.size, 0)
    buf = b.subarray(0, n)
  } finally {
    try {
      closeSync(opened.fd)
    } catch {
      /* 忽略 */
    }
  }
  if (buf.length > maxBytes) return { ok: false, reason: 'too-large', detail: String(buf.length) }
  if (buf.length < WAL_HEADER_SIZE) return { ok: false, reason: 'short', detail: String(buf.length) }

  const h = parseHeader(buf)
  if (h.magic !== WAL_MAGIC_BE && h.magic !== WAL_MAGIC_LE) {
    return { ok: false, reason: 'bad-magic' }
  }
  if (!verifyHeaderChecksum(buf)) return { ok: false, reason: 'bad-header-checksum' }

  const pageSize = h.pageSize
  if (!Number.isInteger(pageSize) || pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) {
    return { ok: false, reason: 'bad-page-size', detail: String(pageSize) }
  }

  const frameSize = FRAME_HEADER_SIZE + pageSize
  let s0 = h.cksum1
  let s1 = h.cksum2
  let offset = WAL_HEADER_SIZE
  let validFrames = 0
  let lastCommitFrame = null
  let dbPagesAtLastCommit = null

  while (offset + frameSize <= buf.length) {
    const head = buf.subarray(offset, offset + FRAME_HEADER_SIZE)

    // 1) salt 必须与头一致，否则是上一世代的残留帧
    if (head.readUInt32BE(8) !== h.salt1 || head.readUInt32BE(12) !== h.salt2) break

    // 2) 链式校验和：帧头前 8 字节 + 页内容
    let [a, b] = checksum(head.subarray(0, 8), s0, s1, h.bigEndian)
    ;[a, b] = checksum(buf.subarray(offset + FRAME_HEADER_SIZE, offset + frameSize), a, b, h.bigEndian)
    if (a !== head.readUInt32BE(16) || b !== head.readUInt32BE(20)) break

    s0 = a
    s1 = b
    validFrames += 1

    const dbSize = head.readUInt32BE(4)
    if (dbSize !== 0) {
      lastCommitFrame = validFrames
      dbPagesAtLastCommit = dbSize
    }
    offset += frameSize
  }

  return {
    ok: true,
    pageSize,
    validFrames,
    lastCommitFrame,
    dbPagesAtLastCommit,
    truncatedTail: offset < buf.length,
  }
}

/**
 * 世代增量判定。参数名即语义：before 是窗口左边界（旧），after 是右边界（新）。
 *
 * @param {object} before readWalHeader 的 ok 返回值
 * @param {object} after  同上
 * @returns {{verdict:'same'|'advanced'|'suspect', reason?:string, delta:number, detail?:string}}
 */
export function generationDelta(before, after) {
  // 1) 身份：magic 与 pageSize 是同一文件的格式不变量
  if (before.magic !== after.magic || before.pageSize !== after.pageSize) {
    return {
      verdict: 'suspect',
      reason: 'wal-identity',
      delta: 0,
      detail: `magic ${before.magic}->${after.magic}, pageSize ${before.pageSize}->${after.pageSize}`,
    }
  }

  // 2) 模差（必须 >>> 0：JS 的有符号减法会把回绕算错）
  const delta = (after.salt1 - before.salt1) >>> 0
  const salt2Same = after.salt2 === before.salt2

  // ckptSeq 与 salt-1 在同一次 walRestartHdr 调用里同步递增。
  // 它只在「正向」分支里做交叉校验：负向/歧义时归因已经明确，
  // 再报 ckptSeq 不一致只会掩盖真正的原因。
  const ckptSeqDelta = (after.ckptSeq - before.ckptSeq) >>> 0

  // 3) 无变化
  if (delta === 0) {
    if (ckptSeqDelta !== 0) {
      return {
        verdict: 'suspect',
        reason: 'wal-header-inconsistent',
        delta,
        detail: `salt-1 unchanged but ckptSeq moved by ${ckptSeqDelta}`,
      }
    }
    if (salt2Same) return { verdict: 'same', delta }
    return {
      verdict: 'suspect',
      reason: 'wal-salt2-anomaly',
      delta,
      detail: 'salt-1 unchanged but salt-2 changed',
    }
  }

  // 4) 方向歧义（RFC 1982 §3.2）：+2^31 与 -2^31 同值
  if (delta === HALF) {
    return { verdict: 'suspect', reason: 'wal-ambiguous', delta, detail: 'delta == 2^31' }
  }

  // 5) 正向
  if (delta < HALF) {
    if (ckptSeqDelta !== delta) {
      return {
        verdict: 'suspect',
        reason: 'wal-header-inconsistent',
        delta,
        detail: `ckptSeqDelta=${ckptSeqDelta} != salt1Delta=${delta}`,
      }
    }
    if (delta <= RESET_DELTA_LIMIT) {
      if (!salt2Same) return { verdict: 'advanced', reason: 'wal-reset', delta }
      return {
        verdict: 'suspect',
        reason: 'wal-salt2-anomaly',
        delta,
        detail: 'salt-1 advanced but salt-2 unchanged (possible 2^-32 collision or partial header write)',
      }
    }
    return { verdict: 'suspect', reason: 'wal-reset-burst', delta }
  }

  // 6) 负向：salt-1 单调递增，倒退只能是另一个文件或头部被改写
  return {
    verdict: 'suspect',
    reason: 'wal-sequence-regressed',
    delta,
    detail: 'salt-1 appears to go backwards',
  }
}

/**
 * 完整状态机：处理 absent / 单边缺失 / 复制失败。
 * @param {object} ha
 * @param {object} hb
 * @param {boolean} walCopiedOk
 */
export function judgeGenerations(ha, hb, walCopiedOk = true) {
  const aOk = ha?.state === 'ok'
  const bOk = hb?.state === 'ok'

  if (aOk && !bOk) {
    return { verdict: 'suspect', reason: 'wal-vanished', delta: 0, detail: `hb=${hb?.state}` }
  }
  if (!aOk && !bOk) {
    return { verdict: 'none', reason: 'no-wal-both-sides', delta: 0, detail: `${ha?.state}/${hb?.state}` }
  }
  if (!aOk && bOk) {
    return { verdict: 'suspect', reason: 'wal-appeared', delta: 0, detail: `ha=${ha?.state}` }
  }
  if (!walCopiedOk) {
    return { verdict: 'suspect', reason: 'wal-copy-failed', delta: 0 }
  }
  return generationDelta(ha, hb)
}

// ─────────────────────────────────────────────────────────────────────────────
// 主库头与回滚日志头的解析
//
// 这两个函数与 WAL 无关，但同属「SQLite 磁盘格式」的只读解析，
// 放在一起可以保证所有格式常量集中在单一模块内。
// ─────────────────────────────────────────────────────────────────────────────

/** SQLite 主库文件头的魔数（含结尾 NUL，共 16 字节）。 */
const DB_MAGIC = 'SQLite format 3\u0000'

/** 回滚日志头的魔数（fileformat.html §3）。 */
const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7])

/**
 * 读主库文件头（前 100 字节），判定日志模式。
 *
 * offset 18/19（fileformat.html §1.3.3）：1 = legacy（rollback），2 = WAL。
 * 当前版本两者应当相等；不相等说明是异常组合，调用方应按不可信处理。
 *
 * offset 24 = file change counter，offset 92 = version-valid-for（fileformat.html
 * §1.3.7 / §1.3.9）。**change counter 只在主库文件被实际写入时递增**：
 *   - rollback 模式下每次提交都递增（写的就是主库）；
 *   - WAL 模式下只有 checkpoint 真正回填了 page 1 时才递增。
 * 因此它只能作为「主库在窗口内可能被动过」的探测器，**不构成复制一致性的证明**
 * ——「checkpoint 只回填了非 page 1 的页」这种情况它完全看不见。
 *
 * @param {string} dbPath
 * @returns {{ok:true, pageSize:number, writeVer:number, readVer:number,
 *            isWal:boolean, isLegacy:boolean, consistent:boolean,
 *            changeCounter:number|null, versionValidFor:number|null, dbSizePages:number|null}
 *          | {ok:false, reason:string}}
 */
export function readDbHeader(dbPath) {
  const opened = openVerifiedFile(dbPath)
  if (!opened.ok) {
    if (opened.reason === 'missing') return { ok: false, reason: 'missing-db' }
    if (opened.reason === 'symlink') return { ok: false, reason: 'symlink-db' }
    if (opened.reason === 'not-a-file') return { ok: false, reason: 'not-a-file' }
    if (opened.reason === 'changed-since-check') return { ok: false, reason: 'db-changed-since-check' }
    return { ok: false, reason: opened.reason }
  }
  try {
    const { buf, n } = readFdAt(opened.fd, 100, 0)
    if (n < 100) return { ok: false, reason: 'short-header' }
    if (buf.subarray(0, 16).toString('latin1') !== DB_MAGIC) return { ok: false, reason: 'not-sqlite' }

    let pageSize = buf.readUInt16BE(16)
    if (pageSize === 1) pageSize = 65536
    const writeVer = buf[18]
    const readVer = buf[19]
    const changeCounter = buf.readUInt32BE(24)
    const versionValidFor = buf.readUInt32BE(92)
    // 头部内置库大小仅在 changeCounter === versionValidFor 时有效（fileformat.html §1.3.7）
    const dbSizePages =
      changeCounter === versionValidFor && changeCounter !== 0 ? buf.readUInt32BE(28) : null

    return {
      ok: true,
      pageSize,
      writeVer,
      readVer,
      isWal: writeVer === 2 && readVer === 2,
      isLegacy: writeVer === 1 && readVer === 1,
      consistent: writeVer === readVer,
      changeCounter,
      versionValidFor,
      dbSizePages,
    }
  } catch (e) {
    return { ok: false, reason: e?.code ?? 'read-failed' }
  } finally {
    try {
      closeSync(opened.fd)
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 检查回滚日志是否为「热」。
 *
 * 判定完全依据 fileformat.html §3：日志只有在「存在且含有效头」时才算有效。
 * DELETE / TRUNCATE / PERSIST 三种提交方式分别留下「不存在 / 零长度 / 头被清零」，
 * 因此都能被这里区分。
 *
 * 局限（docs/PHASE1-S1-DESIGN-REVIEW-V4.md §7.6）：journal_mode = MEMORY / OFF
 * 时根本没有日志文件，这里查不到任何痕迹——那属于不可检测边界。
 *
 * @param {string} journalPath
 * @returns {{state:'absent'|'empty'|'malformed'|'invalid-header'|'hot-suspected',
 *            nRec?:number, sectorSize?:number, detail?:string}}
 */
export function inspectRollbackJournal(journalPath) {
  const opened = openVerifiedFile(journalPath)
  if (!opened.ok) {
    if (opened.reason === 'missing') return { state: 'absent' }
    if (opened.reason === 'symlink' || opened.reason === 'not-a-file' || opened.reason === 'changed-since-check') {
      return { state: 'unsafe', detail: opened.reason }
    }
    return { state: 'malformed', detail: opened.reason }
  }

  try {
    if (opened.stat.size === 0) return { state: 'empty' }
    // 只需要 28 字节的头：不再把整个日志读进内存
    const { buf, n } = readFdAt(opened.fd, 28, 0)
    if (n < 28) return { state: 'malformed', detail: 'shorter-than-header' }
    if (!buf.subarray(0, 8).equals(JOURNAL_MAGIC)) return { state: 'invalid-header' }

    const nRec = buf.readUInt32BE(8)
    const sectorSize = buf.readUInt32BE(20)
    if (nRec === 0) return { state: 'malformed', detail: 'nRec-zero' }
    if (sectorSize === 0 || (sectorSize & (sectorSize - 1)) !== 0) {
      return { state: 'malformed', detail: `bad-sector-size:${sectorSize}` }
    }
    return { state: 'hot-suspected', nRec, sectorSize }
  } catch (e) {
    return { state: 'malformed', detail: e?.code ?? 'read-failed' }
  } finally {
    try {
      closeSync(opened.fd)
    } catch {
      /* 忽略 */
    }
  }
}
