// scripts/run-tests.mjs
// 零依赖测试入口：递归收集 test/ 下的 *.test.mjs，交给 node --test 跑。
//
// 为什么不直接 `node --test test/`：
//   目录递归与匹配规则在不同 Node 版本/平台上有差异（Windows 上尤其明显）。
//   这里自己遍历、显式传文件列表，行为在所有目标平台一致。
//
// 用法：
//   node scripts/run-tests.mjs
//   node scripts/run-tests.mjs --coverage
//   node scripts/run-tests.mjs --filter recall      只跑路径含 "recall" 的文件

import { readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '..'))
const testDir = join(repoRoot, 'test')

function collect(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collect(full))
    else if (entry.isFile() && entry.name.endsWith('.test.mjs')) out.push(full)
  }
  return out.sort()
}

const argv = process.argv.slice(2)
const coverage = argv.includes('--coverage')
const filterIdx = argv.indexOf('--filter')
const filter = filterIdx >= 0 ? argv[filterIdx + 1] : null

let files = collect(testDir)
if (filter) files = files.filter((f) => relative(repoRoot, f).split(sep).join('/').includes(filter))

if (files.length === 0) {
  console.error(filter ? `没有匹配 "${filter}" 的测试文件` : 'test/ 下没有 *.test.mjs')
  process.exit(1)
}

const args = ['--test']
if (coverage) args.push('--experimental-test-coverage')
args.push(...files)

console.log(`node --test  ${files.length} 个文件${coverage ? '（含覆盖率）' : ''}\n`)
const r = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: repoRoot })
process.exit(r.status ?? 1)
