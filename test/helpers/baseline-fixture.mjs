// test/helpers/baseline-fixture.mjs
// 冻结基线的「合成仓库」夹具：在 os.tmpdir() 里造一个含 V0.1-FROZEN.md 的目录树，
// 用来给 verify-baseline 的失败路径做端到端测试（docs/PHASE0-REPORT.md §八 F3）。
//
// 为什么不用真仓库做失败用例：
//   真仓库里的 12 个文件是冻结资产，为了让「失败路径」变红而临时改它、再改回来，
//   等于把审计对象当成可变测试道具 —— 一旦中途失败就会留下脏状态。
//   合成夹具可以任意破坏，且与真实基线完全隔离。
//
// 约束：
//   1. 目录建在 os.tmpdir()，登记到 tmp.mjs 的兜底清单，用例结束后必被回收。
//   2. 清单格式与 V0.1-FROZEN.md §一 完全同形（同样的三列表格、千分位、反引号），
//      否则测的就不是真实的解析路径。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { hashLF } from '../../scripts/verify-baseline.mjs'
import { registerTempRoot, releaseTempRoot } from './tmp.mjs'

export const MANIFEST_NAME = 'V0.1-FROZEN.md'

/** 默认夹具：12 个互不相同的小文件（数量与真实冻结清单一致）。 */
export function defaultFixtureFiles(count = 12) {
  return Array.from({ length: count }, (_, i) => ({
    file: `pkg/file${String(i + 1).padStart(2, '0')}.txt`,
    content: `fixture entry ${i + 1}\nsecond line ${i + 1}\n`,
  }))
}

/** 按 (路径, 内容) 算出一条清单记录：字节数取 LF 形态，与冻结记录口径一致。 */
export function manifestRow(file, content) {
  const buf = Buffer.from(content, 'utf8')
  return { file, bytes: buf.length, sha256: hashLF(buf) }
}

/** 渲染成与 V0.1-FROZEN.md §一 同形的 markdown 表格。 */
export function renderManifest(rows) {
  return [
    '# 合成冻结记录（测试夹具，非真实 v0.1 记录）',
    '',
    '| 文件 | 字节 | SHA256 |',
    '|---|---|---|',
    ...rows.map((r) => `| \`${r.file}\` | ${r.bytes.toLocaleString('en-US')} | \`${r.sha256}\` |`),
    '',
  ].join('\n')
}

/**
 * 造一个合成基线仓库。
 * @param {{ files?: {file: string, content: string}[], manifest?: boolean }} [opts]
 * @returns {{
 *   root: string,
 *   manifestPath: string,
 *   rows: { file: string, bytes: number, sha256: string }[],
 *   write: (file: string, content: string) => string,
 *   remove: (file: string) => void,
 *   setManifest: (rows: { file: string, bytes: number, sha256: string }[]) => void,
 *   cleanup: () => void,
 * }}
 */
export function makeBaselineFixture(opts = {}) {
  const root = registerTempRoot(mkdtempSync(join(tmpdir(), 'memory-recall-baseline-')))
  const manifestPath = join(root, MANIFEST_NAME)
  const rows = []
  let cleaned = false

  const write = (file, content) => {
    const full = join(root, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
    return full
  }

  for (const { file, content } of opts.files ?? defaultFixtureFiles()) {
    write(file, content)
    rows.push(manifestRow(file, content))
  }

  const fixture = {
    root,
    manifestPath,
    rows,
    write,
    remove(file) {
      rmSync(join(root, file), { force: true })
    },
    setManifest(nextRows) {
      writeFileSync(manifestPath, renderManifest(nextRows))
    },
    cleanup() {
      if (cleaned) return
      cleaned = true
      rmSync(root, { recursive: true, force: true })
      releaseTempRoot(root)
    },
  }

  if (opts.manifest !== false) fixture.setManifest(rows)
  return fixture
}
