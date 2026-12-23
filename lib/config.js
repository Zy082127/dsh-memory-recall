// memory-recall · lib/config.js
// 用户配置：<dshHome>/storages/memory-recall/config.json，缺省/非法字段回落默认值。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULTS = Object.freeze({
  enabled: true,
  maxItems: 3,
  maxChars: 900,
  minRel: 0.45,
  mmrLambda: 0.7,
  blockedIds: [], // 永不召回的记忆 id
  pinnedIds: [], // 命中时得分翻倍的记忆 id（仍需与查询相关）
  semanticWeight: 0.3, // 0 = 纯 BM25；越大字符 n-gram 相似度占比越高
  synonyms: {}, // { "部署": ["上线", "发布"] }，双向生效
  contextTurns: 2, // 查询除最新用户消息外，再带上最近几条用户消息
})

const RANGES = {
  maxItems: [1, 10],
  maxChars: [200, 4000],
  minRel: [0, 1],
  mmrLambda: [0, 1],
  semanticWeight: [0, 0.8],
  contextTurns: [0, 5],
}

export function sanitizeConfig(raw) {
  const out = { ...DEFAULTS }
  if (raw === null || typeof raw !== 'object') return out
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
  for (const [key, [lo, hi]] of Object.entries(RANGES)) {
    const v = raw[key]
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.max(lo, Math.min(hi, v))
  }
  for (const k of ['blockedIds', 'pinnedIds']) {
    if (Array.isArray(raw[k])) out[k] = raw[k].filter((x) => typeof x === 'string' && x !== '').slice(0, 500)
  }
  if (raw.synonyms && typeof raw.synonyms === 'object' && !Array.isArray(raw.synonyms)) {
    const syn = {}
    for (const [k, v] of Object.entries(raw.synonyms).slice(0, 200)) {
      if (Array.isArray(v)) syn[k] = v.filter((x) => typeof x === 'string' && x !== '').slice(0, 20)
    }
    out.synonyms = syn
  }
  out.maxItems = Math.round(out.maxItems)
  out.contextTurns = Math.round(out.contextTurns)
  return out
}

export function loadConfig(stateDir) {
  try {
    const file = join(stateDir, 'config.json')
    if (!existsSync(file)) return { ...DEFAULTS }
    return sanitizeConfig(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return { ...DEFAULTS }
  }
}
