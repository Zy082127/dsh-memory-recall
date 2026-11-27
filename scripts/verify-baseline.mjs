#!/usr/bin/env node
// scripts/verify-baseline.mjs
// 校验 v0.1 冻结基线是否完整（对应 V0.1-FROZEN.md §一 的 12 个文件 / 字节 / SHA256）。
//
// 为什么要这个脚本（见 docs/ANALYSIS-v0.2.md §一）：
//   冻结记录的 SHA256 是在 LF 环境下算出来的。Windows 上 core.autocrlf=true 会把检出
//   内容转成 CRLF，12 个文件的哈希会全部对不上，而且差值恰好等于行数。本脚本先做
//   LF 归一再比对，并把 CRLF 行数作为「已知差异」单独报告，避免把换行转换误判成代码篡改。
//
// 两种模式：
//   默认      --ref v0.1.0-frozen   读 git 对象（tag 快照），判定「基线有没有被篡改」
//   --worktree                      读当前工作区，判定「v0.2 有没有动过冻结文件」
//
// 用法：
//   node scripts/verify-baseline.mjs
//   node scripts/verify-baseline.mjs --worktree
//   node scripts/verify-baseline.mjs --json
//   node scripts/verify-baseline.mjs --ref v0.1.0-frozen --strict
//
// 退出码：0 全部通过 / 1 有文件不符 / 2 用法错误、基线不可读或清单不完整

import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const DEFAULT_REF = 'v0.1.0-frozen'
const MANIFEST_PATH = 'V0.1-FROZEN.md'

/**
 * 冻结记录里必须列出的文件数（V0.1-FROZEN.md §一：12 个文件）。
 * 这是硬断言，不是「参考值」：少一条就必须失败。
 * 原因（详见 docs/PHASE0-REPORT.md §八 F2）：清单是逐行正则过滤出来的，
 * 一行被改坏（例如哈希少写一位）会被静默跳过；若只剩 11 条，旧实现照样打印
 * 「11/11 通过」并退出 0 —— 校验强度无声下降，而结论仍显示"通过"。
 */
export const EXPECTED_FILES = 12

const STRICT_ROW = /^\|\s*`([^`]+)`\s*\|\s*([\d,]+)\s*\|\s*`([0-9a-fA-F]{64})`\s*\|$/

/** 把 `| a | b | c |` 拆成 ['a','b','c']；不是表格行返回 null。 */
function tableCells(line) {
  if (!line.startsWith('|') || !line.endsWith('|')) return null
  return line
    .split('|')
    .slice(1, -1)
    .map((s) => s.trim())
}

/**
 * 判断一行「看起来想当清单行」但不符合严格格式（用于报错定位）。
 * 只认「第一列被反引号整体包住，且后面出现数字或十六进制哈希」的行，
 * 避免把 §三 / §六 那些普通表格行误判成损坏条目。
 */
function looksLikeManifestRow(line) {
  const cells = tableCells(line)
  if (cells === null || cells.length < 3) return null
  if (!/^`[^`]+`$/.test(cells[0])) return null
  const bytesLike = /^[\d,_*.\s]+$/.test(cells[1])
  const hashLike = /`[0-9a-fA-F]{8,}`/.test(cells[2])
  if (!bytesLike && !hashLike) return null
  return cells
}

function describeMalformedRow(cells) {
  if (cells.length !== 3) return `列数不符（期望 3 列，实际 ${cells.length} 列）`
  if (!/^[\d,]+$/.test(cells[1])) return `字节列不是十进制数字：「${cells[1]}」`
  const m = /^`([0-9a-fA-F]*)`$/.exec(cells[2])
  if (m === null) return `SHA256 列不是反引号包裹的十六进制：「${cells[2]}」`
  return `SHA256 长度不符（期望 64 位，实际 ${m[1].length} 位）`
}

/**
 * 解析并体检冻结清单。
 * @param {string} markdown
 * @returns {{
 *   entries: { file: string, bytes: number, sha256: string }[],
 *   malformed: { line: number, text: string, reason: string }[],
 *   duplicates: { line: number, file: string }[],
 * }}
 */
export function lintFrozenManifest(markdown) {
  if (typeof markdown !== 'string') throw new TypeError('manifest 必须是字符串')
  const entries = []
  const malformed = []
  const duplicates = []
  const seen = new Set()
  const lines = markdown.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    const m = STRICT_ROW.exec(line)
    if (m !== null) {
      const file = m[1].trim()
      if (seen.has(file)) {
        duplicates.push({ line: i + 1, file })
        continue
      }
      seen.add(file)
      entries.push({
        file,
        bytes: Number(m[2].replace(/,/g, '')),
        sha256: m[3].toLowerCase(),
      })
      continue
    }
    const loose = looksLikeManifestRow(line)
    if (loose !== null) {
      malformed.push({ line: i + 1, text: line, reason: describeMalformedRow(loose) })
    }
  }
  return { entries, malformed, duplicates }
}

/**
 * 只取清单条目（保持 v0.1 的返回形状，供既有调用方使用）。
 * 注意：这个函数本身不做完整性断言，需要断言时用 assertManifestIntegrity。
 * @param {string} markdown
 * @returns {{ file: string, bytes: number, sha256: string }[]}
 */
export function parseFrozenManifest(markdown) {
  return lintFrozenManifest(markdown).entries
}

function manifestError(message) {
  const e = new Error(message)
  e.manifest = true
  return e
}

/**
 * 清单完整性硬断言：损坏行 / 重复条目 / 条目数量不符，任一命中即抛错。
 * 抛出的 Error 带 manifest=true，CLI 据此把退出码定为 2（基线不可读）。
 * @param {ReturnType<typeof lintFrozenManifest>} lint
 * @param {number} [expected]
 */
export function assertManifestIntegrity(lint, expected = EXPECTED_FILES) {
  if (lint.malformed.length > 0) {
    const detail = lint.malformed.map((m) => `第 ${m.line} 行（${m.reason}）`).join('；')
    throw manifestError(`清单有 ${lint.malformed.length} 行条目损坏，无法确认覆盖全部 ${expected} 个文件：${detail}`)
  }
  if (lint.duplicates.length > 0) {
    const detail = lint.duplicates.map((d) => `${d.file}（第 ${d.line} 行）`).join('；')
    throw manifestError(`清单有重复条目：${detail}`)
  }
  if (lint.entries.length !== expected) {
    const delta = expected - lint.entries.length
    const how = delta > 0 ? `少 ${delta}` : `多 ${-delta}`
    throw manifestError(`清单条目数不符：期望 ${expected} 个，实际 ${lint.entries.length} 个（${how}）`)
  }
  return lint.entries
}

/** CRLF → LF。冻结哈希的前提是 LF，所以比对前必须归一。 */
export function normalizeEol(buf) {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  return Buffer.from(src.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
}

/** 统计 CRLF 出现次数（用于解释字节差，不参与判定）。 */
export function countCrlf(buf) {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  return (src.toString('latin1').match(/\r\n/g) ?? []).length
}

/** 对（已归一的）内容算 SHA256。 */
export function hashLF(buf) {
  return createHash('sha256').update(normalizeEol(buf)).digest('hex')
}

/**
 * 校验单个文件。
 * @param {{ file: string, bytes: number, sha256: string }} entry
 * @param {Buffer|null} content 原始字节；null 表示文件缺失
 */
export function verifyEntry(entry, content) {
  if (content === null) {
    return { ...entry, status: 'missing', actualBytes: null, actualSha: null, crlf: null, deltaBytes: null }
  }
  const actualSha = hashLF(content)
  const crlf = countCrlf(content)
  const actualBytes = content.length
  let status = 'ok'
  if (actualSha !== entry.sha256) status = 'hash-mismatch'
  else if (actualBytes !== entry.bytes) status = crlf > 0 ? 'ok-crlf' : 'size-mismatch'
  return { ...entry, status, actualBytes, actualSha, crlf, deltaBytes: actualBytes - entry.bytes }
}

/** 读 git 对象（原始 blob，不做任何换行转换）。缺失返回 null。 */
function readFromGit(repoRoot, ref, file) {
  const spec = `${ref}:${file.replace(/\\/g, '/')}`
  const r = spawnSync('git', ['-C', repoRoot, 'cat-file', '-p', spec], {
    maxBuffer: 64 * 1024 * 1024,
  })
  if (r.error || r.status !== 0) return null
  return r.stdout
}

/** ref 是否存在且指向提交。 */
function refExists(repoRoot, ref) {
  const r = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    maxBuffer: 1024 * 1024,
  })
  return r.status === 0
}

/**
 * 执行一次校验。
 * @param {{ repoRoot: string, mode: 'ref'|'worktree', ref: string, expect?: number }} opts
 */
export function verifyBaseline(opts) {
  const repoRoot = opts.repoRoot
  const expected = opts.expect ?? EXPECTED_FILES
  const manifestFile = join(repoRoot, MANIFEST_PATH)
  if (!existsSync(manifestFile)) {
    throw new Error(`找不到冻结记录：${manifestFile}`)
  }
  // 先体检清单，再逐文件比对：清单本身不完整时，比对结果没有意义
  const manifest = assertManifestIntegrity(lintFrozenManifest(readFileSync(manifestFile, 'utf8')), expected)

  let mode = opts.mode
  let effectiveRef = null
  if (mode === 'ref') {
    if (refExists(repoRoot, opts.ref)) {
      effectiveRef = opts.ref
    } else {
      // tag 未推送/未创建的克隆里不阻断流程，降级到工作区并显式告警
      mode = 'worktree'
    }
  }

  const results = manifest.map((entry) => {
    const content = mode === 'ref' ? readFromGit(repoRoot, effectiveRef, entry.file) : safeRead(join(repoRoot, entry.file))
    return verifyEntry(entry, content)
  })

  const failed = results.filter((r) => r.status !== 'ok' && r.status !== 'ok-crlf')
  return {
    repoRoot,
    mode,
    ref: effectiveRef,
    requestedMode: opts.mode,
    expected,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    results,
  }
}

function safeRead(file) {
  try {
    return readFileSync(file)
  } catch {
    return null
  }
}

const STATUS_LABEL = {
  ok: 'OK',
  'ok-crlf': 'OK(CRLF)',
  'hash-mismatch': 'HASH MISMATCH',
  'size-mismatch': 'SIZE MISMATCH',
  missing: 'MISSING',
}

/** 终端显示宽度：CJK / 全角按 2 列算，用于对齐表头（否则中文列会错位）。 */
export function displayWidth(text) {
  let w = 0
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0)
    w +=
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6)
        ? 2
        : 1
  }
  return w
}

/** 按显示宽度左/右补齐。 */
export function padDisplay(text, width, align = 'left') {
  const s = String(text)
  const gap = Math.max(0, width - displayWidth(s))
  return align === 'right' ? ' '.repeat(gap) + s : s + ' '.repeat(gap)
}

function printReport(summary) {
  const modeLabel = summary.mode === 'ref' ? `git ref ${summary.ref}` : '工作区（worktree）'
  console.log(`memory-recall · v0.1 冻结基线校验`)
  console.log(`仓库：${summary.repoRoot}`)
  console.log(`来源：${modeLabel}${summary.mode !== summary.requestedMode ? '  ⚠ 请求的 ref 不存在，已降级' : ''}`)
  console.log('')
  console.log(
    padDisplay('文件', 22) + padDisplay('冻结字节', 10, 'right') + padDisplay('实际字节', 10, 'right') + padDisplay('CRLF', 6, 'right') + '  结果',
  )
  console.log('-'.repeat(70))
  for (const r of summary.results) {
    console.log(
      padDisplay(r.file, 22) +
        padDisplay(r.bytes, 10, 'right') +
        padDisplay(r.actualBytes ?? '-', 10, 'right') +
        padDisplay(r.crlf ?? '-', 6, 'right') +
        '  ' +
        (STATUS_LABEL[r.status] ?? r.status),
    )
  }
  console.log('-'.repeat(70))
  console.log(`清单：${summary.total} 条（期望 ${summary.expected} 条）`)
  console.log(`通过 ${summary.passed}/${summary.total}`)
  if (summary.failed > 0) {
    console.log('')
    for (const r of summary.results.filter((x) => x.status !== 'ok' && x.status !== 'ok-crlf')) {
      console.log(`  ✗ ${r.file}: 期望 ${r.sha256.slice(0, 16)}… / 实际 ${(r.actualSha ?? '缺失').slice(0, 16)}…`)
    }
  }
  console.log('')
  console.log(summary.failed === 0 ? '结论：冻结基线与记录一致。' : '结论：存在不一致，停止后续操作。')
}

function parseArgs(argv) {
  const opts = { mode: 'ref', ref: DEFAULT_REF, json: false, root: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--worktree') opts.mode = 'worktree'
    else if (a === '--ref') opts.ref = argv[++i] ?? DEFAULT_REF
    else if (a.startsWith('--ref=')) opts.ref = a.slice(6)
    else if (a === '--json') opts.json = true
    else if (a === '--root') opts.root = argv[++i]
    else if (a.startsWith('--root=')) opts.root = a.slice(7)
    else if (a === '--strict') opts.strict = true
    else if (a === '--help' || a === '-h') opts.help = true
    else return { error: `未知参数：${a}` }
  }
  return opts
}

const USAGE = `用法：node scripts/verify-baseline.mjs [--worktree] [--ref <tag>] [--json] [--root <dir>] [--strict]

  默认        比对 git tag（${DEFAULT_REF}）里的提交内容
  --worktree  比对当前工作区文件
  --ref <r>   指定其他 ref（分支 / tag / commit）
  --json      输出 JSON，便于 CI 归档
  --root <d>  指定仓库根目录（默认取本脚本的上一级）
  --strict    ref 不存在时直接失败，不降级到工作区

清单完整性：V0.1-FROZEN.md 必须恰好列出 ${EXPECTED_FILES} 个文件；
条目缺失、重复或格式损坏一律判失败（退出码 2），不会降级为「N/N 通过」。`

async function main(argv) {
  const opts = parseArgs(argv)
  if (opts.error) {
    console.error(opts.error)
    console.error(USAGE)
    return 2
  }
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  const repoRoot = resolve(opts.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'))

  let summary
  try {
    summary = verifyBaseline({ repoRoot, mode: opts.mode, ref: opts.ref })
  } catch (e) {
    // 清单不完整和「读不到仓库」是两类问题，分开报，便于定位
    console.error(`${e?.manifest ? '冻结记录不完整' : '校验无法开始'}：${e?.message ?? e}`)
    return 2
  }

  if (summary.mode !== opts.mode && opts.strict) {
    console.error(`ref ${opts.ref} 不存在，且指定了 --strict`)
    return 2
  }

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    printReport(summary)
  }
  return summary.failed === 0 ? 0 : 1
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2))
}
