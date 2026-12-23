import test from 'node:test'
import assert from 'node:assert/strict'
import { plan } from '../lib/recall.js'

const NOW = Date.UTC(2026, 11, 1)
let n = 0
const row = (title, content, over = {}) => ({
  id: `m${++n}`, title, content, keywords: [], level: 'fact', importance: 3,
  project: null, updated_at: NOW, source_session: null, ...over,
})
const limits = { maxItems: 3, maxChars: 900, minRel: 0.3, mmrLambda: 0.7 }
const run = (rows, queryText, extra = {}) =>
  plan({ rows, queryText, currentProject: null, currentSession: 's', excludedIds: new Set(), now: NOW, limits, ...extra })

const CORPUS = [
  row('部署流程', '生产环境部署需要先在 staging 验证，再执行 deploy.sh'),
  row('数据库迁移', '迁移脚本放在 migrations 目录，执行前备份数据库'),
  row('lint 规则', 'eslint 配置禁止使用 any，提交前必须通过 lint'),
  row('午餐', '公司楼下的面馆不错'),
]

// 回归集：query → 必须排第一的记忆标题。改权重/分词后跑这里防止退化。
const REGRESSION = [
  ['怎么部署到生产环境', '部署流程'],
  ['deploy.sh 报错了', '部署流程'],
  ['迁移之前要备份数据库吗', '数据库迁移'],
  ['提交前 lint 没过', 'lint 规则'],
]
for (const [q, want] of REGRESSION) {
  test(`回归：${q}`, () => {
    const r = run(CORPUS, q)
    assert.equal(r.items[0]?.title, want)
  })
}

test('无关查询不召回', () => {
  assert.equal(run(CORPUS, 'xyzzy').items.length, 0)
})

test('排除本会话写入与已注入 id', () => {
  const rows = [row('部署流程', '部署 staging', { source_session: 's' }), row('部署备忘', '部署 staging 验证')]
  const r = run(rows, '部署 staging', { excludedIds: new Set([rows[1].id]) })
  assert.equal(r.items.length, 0)
})

test('MMR：近重复记忆只取一条，不同内容仍可入选', () => {
  const rows = [
    row('部署A', '生产部署前先在 staging 验证 deploy'),
    row('部署B', '生产部署前先在 staging 验证 deploy'),
    row('部署C', '部署回滚使用 deploy rollback 命令'),
  ]
  const r = run(rows, '部署 staging deploy rollback', { limits: { ...limits, minRel: 0.1 } })
  const titles = r.items.map((i) => i.title)
  assert.ok(!(titles.includes('部署A') && titles.includes('部署B')))
  assert.ok(titles.includes('部署C'))
})

test('mmrLambda=1 退化为纯分数排序（重复条目都保留）', () => {
  const rows = [row('A', '部署 staging 验证'), row('B', '部署 staging 验证')]
  const r = run(rows, '部署 staging', { limits: { ...limits, mmrLambda: 1, minRel: 0.1 } })
  assert.equal(r.items.length, 2)
})

test('实体加权：文件名字面命中者胜出', () => {
  const rows = [row('通用', '部署 脚本 说明 很多 部署 部署'), row('具体', '部署用 run-all.sh 完成')]
  const r = run(rows, '部署 run-all.sh', { limits: { ...limits, minRel: 0.1 } })
  assert.equal(r.items[0].title, '具体')
})

test('预算（旧）：超 maxChars 时 text 不超限', () => {
  const rows = [row('部署一', '部署 staging ' + 'x'.repeat(300)), row('部署二', '部署 staging ' + 'y'.repeat(300))]
  const r = run(rows, '部署 staging', { limits: { ...limits, maxChars: 500, mmrLambda: 1, minRel: 0.1 } })
  assert.ok(r.text.length <= 500)
})

test('命中词写入 matched，便于解释', () => {
  const r = run(CORPUS, '怎么部署到生产环境')
  assert.ok(r.items[0].matched.length > 0)
})

test('预算：长记忆被截断而不是整条丢弃', () => {
  const rows = [row('部署一', '部署 staging ' + 'x'.repeat(600))]
  const r = run(rows, '部署 staging', { limits: { ...limits, maxChars: 400, minRel: 0.1 } })
  assert.equal(r.items.length, 1)
  assert.ok(r.items[0].truncated && r.text.length <= 400 && r.text.includes('…'))
})

test('预算：连最小保留量都放不下时丢弃', () => {
  const rows = [row('部署一', '部署 staging ' + 'x'.repeat(600))]
  const r = run(rows, '部署 staging', { limits: { ...limits, maxChars: 120, minRel: 0.1 } })
  assert.equal(r.items.length, 0)
})

test('pinnedIds 在相关时提升排名', () => {
  const a = row('甲', '部署 staging 验证')
  const b = row('乙', '部署 staging 验证 部署')
  const base = run([a, b], '部署 staging', { limits: { ...limits, mmrLambda: 1, minRel: 0.1 } })
  const pinnedTop = base.items[0].id === a.id ? b : a
  const r = run([a, b], '部署 staging', { limits: { ...limits, mmrLambda: 1, minRel: 0.1, pinnedIds: [pinnedTop.id] } })
  assert.equal(r.items[0].id, pinnedTop.id)
})

test('同义词扩展：配置后"上线"能召回"部署"', () => {
  const rows = [row('部署流程', '生产部署需要先验证 staging')]
  assert.equal(run(rows, '怎么上线').items.length, 0)
  const r = run(rows, '怎么上线', { limits: { ...limits, minRel: 0.1, synonyms: { 部署: ['上线'] } } })
  assert.equal(r.items.length, 1)
})

test('混合检索：零词面重合的形态变体可经 n-gram 命中', () => {
  const rows = [row('deployment', 'deployment')]
  const off = run(rows, 'deploying', { limits: { ...limits, minRel: 0.1, semanticWeight: 0 } })
  const on = run(rows, 'deploying', { limits: { ...limits, minRel: 0.1, semanticWeight: 0.5 } })
  assert.equal(off.items.length, 0)
  assert.equal(on.items.length, 1)
})

test('混合检索：完全无关文本不会靠语义噪声入选', () => {
  assert.equal(run(CORPUS, 'qwertyuiop', { limits: { ...limits, semanticWeight: 0.8 } }).items.length, 0)
})

test('注入文本里的密钥被脱敏', () => {
  const rows = [row('部署', '部署用 token=abcdef1234567890 以及 sk-abcdefghijklmnop1234')]
  const r = run(rows, '部署 token')
  assert.ok(r.text.includes('[REDACTED]') && !r.text.includes('abcdef1234567890') && !r.text.includes('sk-abcdefghij'))
})

test('其他项目的记忆带来源标注', () => {
  const rows = [row('部署', '部署 staging 验证', { project: 'proj-a' })]
  const r = plan({ rows, queryText: '部署 staging', currentProject: 'proj-b', currentSession: 's', excludedIds: new Set(), now: NOW, limits })
  assert.ok(r.text.includes('其他项目'))
})
