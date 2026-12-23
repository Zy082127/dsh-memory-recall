// memory-recall · lib/privacy.js
// 注入前的敏感信息处理：命中密钥/令牌模式的片段替换为 [REDACTED]，不进入模型上下文。
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /\b(?:api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*['"]?[^\s'"]{6,}/gi,
]

export function redact(text) {
  if (typeof text !== 'string') return text
  let out = text
  for (const re of PATTERNS) out = out.replace(re, '[REDACTED]')
  return out
}

export function hasSecret(text) {
  return typeof text === 'string' && redact(text) !== text
}
