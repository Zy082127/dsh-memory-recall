// test/index-wiring.test.mjs
// 阶段 D：index.js 与统一读取接口的布线契约。
//
// 目的不是测 DSH 运行时（那需要宿主），而是防止回退：
//   - 入口必须走 readMemory，不再直接持有连接
//   - 不得残留 v0.1 的 openReadOnly / loadEntries / closeAll 调用
//   - 读取失败与 skip-inject 两条早退路径必须仍然存在
// 这些是"改回去就会红"的硬约束。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const source = readFileSync(join(repoRoot, 'index.js'), 'utf8')

test('index.js 从 lib/memory.js 引入 readMemory', () => {
  assert.match(source, /import\s*\{[^}]*\breadMemory\b[^}]*\}\s*from\s*'\.\/lib\/memory\.js'/)
})

test('index.js 不再直接使用 v0.1 的连接级 API', () => {
  for (const banned of ['openReadOnly', 'loadEntries', 'readSkipInject', 'closeAll']) {
    const usage = new RegExp(`\\b${banned}\\b`)
    assert.equal(usage.test(source), false, `index.js 不应再出现 ${banned}`)
  }
})

test('index.js 不再从 lib/db.js 引入任何东西', () => {
  assert.equal(/from\s*'\.\/lib\/db\.js'/.test(source), false)
})

test('pre-step 内部调用了 readMemory 且带 sessionId', () => {
  assert.match(source, /readMemory\(\s*workspace\s*,\s*\{\s*sessionId\s*\}\s*\)/)
})

test('读取失败时早退并记录 attempts', () => {
  assert.match(source, /if\s*\(!read\.ok\)/)
  assert.match(source, /attempts:\s*read\.attempts/)
})

test('skip-inject 早退路径仍存在，且记录 mode', () => {
  assert.match(source, /if\s*\(read\.skipInject\)/)
  assert.match(source, /reason:\s*'skip-inject'/)
})

test('打分使用 read.rows，不再引用 loaded.rows', () => {
  assert.match(source, /rows:\s*read\.rows/)
  assert.equal(/\bloaded\.rows\b/.test(source), false)
  assert.equal(/\bopened\.conn\b/.test(source), false)
})

test('注入日志带 mode 与新鲜度字段，便于观测降级', () => {
  assert.match(source, /mode:\s*read\.mode/)
  assert.match(source, /freshness:\s*read\.diagnostics\?\.freshness/)
  assert.match(source, /copyAgeMs:\s*read\.age\?\.copyAgeMs/)
})

test('启动时清扫快照残骸', () => {
  assert.match(source, /sweepStaleSnapshots\(\)/)
})

test('原有闸门顺序未被破坏：信任门先于读取', () => {
  const trustIdx = source.indexOf('checkTrust(')
  const readIdx = source.indexOf('readMemory(')
  assert.ok(trustIdx > 0, '必须有信任门')
  assert.ok(readIdx > trustIdx, '信任门必须先于读取')
})

test('去重逻辑仍在读取之后、打分之前', () => {
  const readIdx = source.indexOf('readMemory(')
  const dedupIdx = source.indexOf('already-in-history')
  const planIdx = source.indexOf('plan({')
  assert.ok(readIdx < dedupIdx, '读取应早于去重判定')
  assert.ok(dedupIdx < planIdx, '去重应早于打分')
})

test('仍然只在 decision.kind === "enter" 时工作', () => {
  assert.match(source, /decision\?\.kind\s*!==\s*'enter'/)
})

test('仍然跳过 subagent 来源的会话', () => {
  assert.match(source, /origin\s*===\s*'subagent'/)
})
