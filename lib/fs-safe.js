// memory-recall · lib/fs-safe.js
//
// 「校验与使用同源」的文件打开层。存在的唯一理由：把 lstat 与 open 之间的
// TOCTOU 窗口压到「同一 fd」上，而不是靠两次路径查询互相印证。
//
// 威胁模型（docs/PHASE1-S1-DESIGN-REVIEW-V4.md §7 + E1 修复报告 §H-4）：
//   攻击者可在 workspace/.dsh-meow/ 下写文件时，可放置
//     memory.db-wal  → 符号链接到任意本地文件
//   让下游 readFileSync/copyFileSync 跟随链接，把目标内容读进内存或复制进 tmpdir。
//
// 三层防护，缺一不可：
//   1. lstat 先判符号链接 —— 拒绝发生在任何读取之前，绝不触碰链接目标内容；
//   2. open 时加 O_NOFOLLOW（POSIX）—— 攻击窗口收窄到内核态；Windows 无此常量；
//   3. open 之后 fstat，与 lstat 的 (dev, ino) 比对 —— 这是唯一跨平台可靠的兜底，
//      覆盖「lstat 通过后、open 之前被替换成符号链接」的情形。
//   因此 Windows 上第 3 层是**唯一**的竞态防护，不是补充。
//
// 局限（必须明说）：本模块保证「我们读到的字节来自我们校验过的那个 inode」，
// 不保证该 inode 的内容在读取期间不被别人改写。内容稳定性由上层
// （snapshot 的主库复制窗口检查）负责，两者不能互相替代。

import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from 'node:fs'

const O_NOFOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
const COPY_CHUNK = 1024 * 1024

/** lstat 与 fstat 是否指向同一个 inode。 */
function sameIdentity(a, b) {
  const ai = Number(a.ino)
  const bi = Number(b.ino)
  // ino 为 0 / 非有限数时（部分文件系统、部分平台）退回到「三元组相同」的弱判据。
  // 弱判据不会误放行符号链接（第 1 层已拦），只在极端情况下降低检出强度。
  if (Number.isFinite(ai) && ai !== 0 && Number.isFinite(bi) && bi !== 0) {
    return ai === bi && Number(a.dev) === Number(b.dev)
  }
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.birthtimeMs === b.birthtimeMs
}

/**
 * 打开一个「已确认是普通文件、且打开的就是校验过的那个 inode」的文件。
 *
 * @param {string} p
 * @returns {{ok:true, fd:number, stat:import('node:fs').Stats}
 *          | {ok:false, reason:'missing'|'symlink'|'not-a-file'|'changed-since-check'|string}}
 */
export function openVerifiedFile(p) {
  let lst
  try {
    lst = lstatSync(p)
  } catch (e) {
    return { ok: false, reason: e?.code === 'ENOENT' ? 'missing' : (e?.code ?? 'stat-failed') }
  }
  // 第 1 层：拒绝发生在 open 之前，链接目标的内容一个字节都不会被读
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink' }
  if (!lst.isFile()) return { ok: false, reason: 'not-a-file' }

  let fd = -1
  try {
    // 第 2 层（仅 POSIX）：O_NOFOLLOW 让内核在目标为符号链接时直接 ELOOP
    fd = openSync(p, constants.O_RDONLY | O_NOFOLLOW)
  } catch (e) {
    if (e?.code === 'ELOOP' || e?.code === 'EMLINK') return { ok: false, reason: 'symlink' }
    return { ok: false, reason: e?.code ?? 'open-failed' }
  }

  // 第 3 层（跨平台兜底）：确认打开的确实是刚才 lstat 到的那个 inode
  let fst
  try {
    fst = fstatSync(fd)
  } catch (e) {
    try {
      closeSync(fd)
    } catch {
      /* 忽略 */
    }
    return { ok: false, reason: e?.code ?? 'fstat-failed' }
  }
  if (!fst.isFile()) {
    try {
      closeSync(fd)
    } catch {
      /* 忽略 */
    }
    return { ok: false, reason: 'not-a-file' }
  }
  if (!sameIdentity(lst, fst)) {
    try {
      closeSync(fd)
    } catch {
      /* 忽略 */
    }
    return { ok: false, reason: 'changed-since-check' }
  }
  return { ok: true, fd, stat: fst }
}

/**
 * 从已校验的 fd 读取恰好 length 字节。
 * @returns {{buf:Buffer, n:number}} n < length 表示文件比预期短
 */
export function readFdAt(fd, length, position = 0) {
  const buf = Buffer.alloc(length)
  let off = 0
  while (off < length) {
    let n
    try {
      n = readSync(fd, buf, off, length - off, position + off)
    } catch {
      break
    }
    if (n <= 0) break
    off += n
  }
  return { buf, n: off }
}

/**
 * 从已校验的 fd 复制到目标路径。
 *
 * 之所以不用 copyFileSync：它只接受路径，会在内部重新 open 一次，
 * 把刚关上的 TOCTOU 窗口重新打开。这里全程复用同一个 fd。
 *
 * 目标端使用**独占创建**（`'wx'` = `O_CREAT|O_EXCL`，F-2）：
 *   - 目标已存在（含悬空符号链接）→ EEXIST，绝不覆盖；
 *   - POSIX 保证 O_EXCL 不跟随符号链接，因此目标为链接时也不会写进目标文件；
 *   - 前置的 lstat 只用于给出更精确的 reason，真正的原子保障是 `'wx'`。
 *
 * @param {number} fd 源（已由 openVerifiedFile 校验）
 * @param {string} destPath
 * @param {{mode?:number}} [opts] POSIX 下建议 0o600
 * @returns {{ok:true, bytes:number} | {ok:false, reason:string}}
 */
export function copyFdToFile(fd, destPath, opts = {}) {
  const mode = Number.isFinite(opts.mode) ? opts.mode : 0o600

  // 只为 reason 服务；不是安全边界（真正的边界是下面的 O_EXCL）
  let pre = null
  try {
    pre = lstatSync(destPath)
  } catch {
    /* 不存在 = 正常 */
  }
  if (pre !== null) {
    return { ok: false, reason: pre.isSymbolicLink() ? 'dest-is-symlink' : 'dest-exists' }
  }

  let dst = -1
  try {
    // Windows 忽略 mode（权限由 ACL 决定），POSIX 生效
    dst = openSync(destPath, 'wx', mode)
  } catch (e) {
    if (e?.code === 'EEXIST') return { ok: false, reason: 'dest-exists' }
    return { ok: false, reason: e?.code ?? 'dest-open-failed' }
  }
  const buf = Buffer.alloc(COPY_CHUNK)
  let pos = 0
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, COPY_CHUNK, pos)
      if (n <= 0) break
      let written = 0
      while (written < n) {
        written += writeSync(dst, buf, written, n - written, pos + written)
      }
      pos += n
    }
    return { ok: true, bytes: pos }
  } catch (e) {
    return { ok: false, reason: e?.code ?? 'copy-failed' }
  } finally {
    try {
      closeSync(dst)
    } catch {
      /* 忽略 */
    }
  }
}

/** 对已校验的 fd 计算 sha256（分块，不整体载入内存）。 */
export function sha256Fd(fd) {
  const h = createHash('sha256')
  const buf = Buffer.alloc(COPY_CHUNK)
  let pos = 0
  for (;;) {
    const n = readSync(fd, buf, 0, COPY_CHUNK, pos)
    if (n <= 0) break
    h.update(buf.subarray(0, n))
    pos += n
  }
  return h.digest('hex')
}
