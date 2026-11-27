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
// 退出码：0 全部通过 / 1 有文件不符 / 2 用法错误或基线不可读

import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const DEFAULT_REF = 'v0.1.0-frozen'
const MANIFEST_PATH = 'V0.1-FROZEN.md'

/**
 * 从冻结记录里解析文件清单表。
 * 只认「| `path` | bytes | `64位hex` |」这种行，其余表格行忽略。
 * @param {string} markdown
 * @returns {{ file: string, bytes: number, sha256: string }[]}
 */
export function parseFrozenManifest(markdown) {
  if (typeof markdown !== 'string') throw new TypeError('manifest 必须是字符串')
  const row = /^\|\s*`([^`]+)`\s*\|\s*([\d,]+)\s*\|\s*`([0-9a-fA-F]{64})`\s*\|/
  const out = []
  const seen = new Set()
  for (const line of markdown.split(/\r?\n/)) {
    const m = row.exec(line.trim())
    if (m === null) continue
    const file = m[1].trim()
    if (seen.has(file)) continue
    seen.add(file)
    out.push({
      file,
      bytes: Number(m[2].replace(/,/g, '')),
      sha256: m[3].toLowerCase(),
    })
  }
  return out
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
 * @param {{ repoRoot: string, mode: 'ref'|'worktree', ref: string }} opts
 */
export function verifyBaseline(opts) {
  const repoRoot = opts.repoRoot
  const manifestFile = join(repoRoot, MANIFEST_PATH)
  if (!existsSync(manifestFile)) {
    throw new Error(`找不到冻结记录：${manifestFile}`)
  }
  const manifest = parseFrozenManifest(readFileSync(manifestFile, 'utf8'))
  if (manifest.length === 0) throw new Error('冻结记录里没有解析到任何文件清单行')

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
  --strict    ref 不存在时直接失败，不降级到工作区`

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
    console.error(`校验无法开始：${e?.message ?? e}`)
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
