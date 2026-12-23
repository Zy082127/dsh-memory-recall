import test from 'node:test'
import assert from 'node:assert/strict'
import { hasSecret, redact } from '../lib/privacy.js'
import { cosine, expandQuery, vectorize } from '../lib/semantic.js'

test('redact 覆盖常见密钥格式', () => {
  assert.ok(hasSecret('ghp_' + 'a'.repeat(30)))
  assert.ok(hasSecret('AKIAABCDEFGHIJKLMNOP'))
  assert.ok(hasSecret('password: hunter2hunter2'))
  assert.ok(!hasSecret('普通的部署说明 deploy.sh'))
})
test('redact 保留非敏感文本', () => {
  assert.equal(redact('hello world'), 'hello world')
})
test('cosine：相同文本为 1，无关接近 0', () => {
  assert.ok(Math.abs(cosine(vectorize('部署流程'), vectorize('部署流程')) - 1) < 1e-9)
  assert.ok(cosine(vectorize('部署流程'), vectorize('qwerty')) < 0.1)
})
test('expandQuery 双向、不改无关查询', () => {
  const syn = { 部署: ['上线'] }
  assert.ok(expandQuery('怎么上线', syn).includes('部署'))
  assert.equal(expandQuery('午餐', syn), '午餐')
})
