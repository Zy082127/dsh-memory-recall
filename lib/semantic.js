// memory-recall · lib/semantic.js
// 无依赖的轻量"语义"层：字符 2/3-gram 特征哈希向量 + 余弦相似度 + 同义词扩展。
// 补足 BM25 的字面局限（形态变化、局部重合、用户自配同义词），不等价于神经 embedding。
const DIM = 1024

function hash(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) % DIM
}

/** 文本 → 稀疏向量（Map<bucket, weight>），已 L2 归一化。 */
export function vectorize(text) {
  const t = String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
  const v = new Map()
  for (const n of [2, 3]) {
    for (let i = 0; i + n <= t.length; i++) {
      const g = t.slice(i, i + n)
      if (g.trim().length < n) continue
      const k = hash(g)
      v.set(k, (v.get(k) ?? 0) + 1)
    }
  }
  let norm = 0
  for (const x of v.values()) norm += x * x
  norm = Math.sqrt(norm) || 1
  for (const [k, x] of v) v.set(k, x / norm)
  return v
}

export function cosine(a, b) {
  const [s, l] = a.size <= b.size ? [a, b] : [b, a]
  let dot = 0
  for (const [k, x] of s) dot += x * (l.get(k) ?? 0)
  return dot
}

/**
 * 同义词扩展：synonyms 形如 { "部署": ["上线", "发布"] }（双向生效）。
 * 查询里出现任一词，就追加同组其他词。
 */
export function expandQuery(text, synonyms) {
  if (!synonyms || typeof synonyms !== 'object') return text
  const lower = String(text).toLowerCase()
  const extra = []
  for (const [key, list] of Object.entries(synonyms)) {
    if (!Array.isArray(list)) continue
    const group = [key, ...list].filter((x) => typeof x === 'string' && x !== '')
    if (group.some((w) => lower.includes(w.toLowerCase()))) {
      for (const w of group) if (!lower.includes(w.toLowerCase())) extra.push(w)
    }
  }
  return extra.length > 0 ? `${text} ${extra.join(' ')}` : text
}
