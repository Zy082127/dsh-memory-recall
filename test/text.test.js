import test from 'node:test'
import assert from 'node:assert/strict'
import { bm25, extractEntities, splitIdentifier, tokenize } from '../lib/text.js'

test('CJK 切 bigram，停用词被过滤', () => {
  assert.deepEqual(tokenize('数据库'), ['数据', '据库'])
  assert.deepEqual(tokenize('这个'), [])
})

test('英文小写、去停用词、保留整词', () => {
  assert.deepEqual(tokenize('The Deploy'), ['deploy'])
})

test('标识符拆分', () => {
  assert.deepEqual(splitIdentifier('parseHttpResponse'), ['parse', 'http', 'response'])
  assert.deepEqual(splitIdentifier('max_items'), ['max', 'items'])
  const t = tokenize('parseHttpResponse')
  assert.ok(t.includes('parsehttpresponse') && t.includes('http'))
})

test('实体提取：文件名 / 标识符 / 报错', () => {
  const e = extractEntities('index.js 里 parseHttp 抛 TypeError，max_items 无效')
  assert.ok(e.includes('index.js') && e.includes('parsehttp') && e.includes('typeerror') && e.includes('max_items'))
})

test('BM25：命中文档分数更高，空查询全 0', () => {
  const docs = [tokenize('deploy failed on staging'), tokenize('lunch menu')]
  const s = bm25(tokenize('deploy staging'), docs)
  assert.ok(s[0] > s[1] && s[1] === 0)
  assert.deepEqual(bm25([], docs), [0, 0])
})
