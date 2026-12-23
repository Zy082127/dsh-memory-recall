import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS, sanitizeConfig } from '../lib/config.js'

test('非法输入回落默认值', () => {
  assert.deepEqual(sanitizeConfig(null), DEFAULTS)
  assert.deepEqual(sanitizeConfig({ maxItems: 'x', minRel: NaN }), DEFAULTS)
})
test('越界被钳制，maxItems 取整', () => {
  const c = sanitizeConfig({ maxItems: 99.4, minRel: -1, mmrLambda: 2, enabled: false })
  assert.equal(c.maxItems, 10)
  assert.equal(c.minRel, 0)
  assert.equal(c.mmrLambda, 1)
  assert.equal(c.enabled, false)
})

test('blockedIds / pinnedIds 只保留非空字符串', () => {
  const c = sanitizeConfig({ blockedIds: ['a', 1, '', 'b'], pinnedIds: 'x' })
  assert.deepEqual(c.blockedIds, ['a', 'b'])
  assert.deepEqual(c.pinnedIds, [])
})
