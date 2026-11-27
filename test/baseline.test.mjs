// test/baseline.test.mjs
// 冻结基线校验工具的自测：解析、LF 归一、四类判定、端到端。
// 这批用例保证「12/12 通过」这个结论本身是被测试过的，而不是脚本说了算。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  countCrlf,
  hashLF,
  normalizeEol,
  parseFrozenManifest,
  verifyBaseline,
  verifyEntry,
} from '../scripts/verify-baseline.mjs'

const repoRoot = resolve(join(dirname(fileURLToPath(import.meta.url)), '..'))
const manifest = parseFrozenManifest(readFileSync(join(repoRoot, 'V0.1-FROZEN.md'), 'utf8'))

describe('冻结清单解析', () => {
  it('解析出 12 个文件', () => {
    assert.equal(manifest.length, 12)
  })

  it('字段完整且类型正确', () => {
    for (const e of manifest) {
      assert.equal(typeof e.file, 'string')
      assert.ok(e.file.length > 0)
      assert.equal(typeof e.bytes, 'number')
      assert.ok(e.bytes > 0)
      assert.match(e.sha256, /^[0-9a-f]{64}$/)
    }
  })

  it('关键条目与记录一致', () => {
    const pkg = manifest.find((e) => e.file === 'package.json')
    assert.equal(pkg.bytes, 652)
    assert.equal(pkg.sha256, 'd64cd9b2d3c04353f3eb935eb3145ac197d9db4f66f21fdc02cecfb67d3c88d6')

    const index = manifest.find((e) => e.file === 'index.js')
    assert.equal(index.bytes, 9481)
    assert.equal(index.sha256, '6745602ed62a933bf6fb69559d87b1dbe7ac330a4bdd5188ee8669f04d46f7a2')
  })

  it('不会把其他表格行误当成文件', () => {
    assert.equal(manifest.some((e) => e.file.includes('验收报告')), false)
    assert.equal(new Set(manifest.map((e) => e.file)).size, 12)
  })
})

describe('LF 归一', () => {
  it('CRLF → LF 后哈希与原文一致', () => {
    const lf = Buffer.from('a\nb\nc\n')
    const crlf = Buffer.from('a\r\nb\r\nc\r\n')
    assert.equal(hashLF(lf), hashLF(crlf))
    assert.equal(normalizeEol(crlf).toString(), 'a\nb\nc\n')
  })

  it('统计 CRLF 行数', () => {
    assert.equal(countCrlf(Buffer.from('a\r\nb\r\nc\r\n')), 3)
    assert.equal(countCrlf(Buffer.from('a\nb\n')), 0)
  })

  it('纯 LF 内容归一后不变', () => {
    const buf = Buffer.from('x\ny\n')
    assert.equal(normalizeEol(buf).equals(buf), true)
  })
})

describe('单文件判定', () => {
  const entry = { file: 'demo.txt', bytes: 3, sha256: hashLF(Buffer.from('abc')) }

  it('内容一致且字节一致 → ok', () => {
    const r = verifyEntry(entry, Buffer.from('abc'))
    assert.equal(r.status, 'ok')
    assert.equal(r.deltaBytes, 0)
  })

  it('内容一致但为 CRLF → ok-crlf（已知换行差异，不算篡改）', () => {
    const e = { file: 'demo.txt', bytes: 3, sha256: hashLF(Buffer.from('a\nb')) }
    const r = verifyEntry(e, Buffer.from('a\r\nb'))
    assert.equal(r.status, 'ok-crlf')
    assert.equal(r.crlf, 1)
    assert.equal(r.deltaBytes, 1)
  })

  it('内容被改 → hash-mismatch', () => {
    const r = verifyEntry(entry, Buffer.from('abd'))
    assert.equal(r.status, 'hash-mismatch')
    assert.notEqual(r.actualSha, entry.sha256)
  })

  it('文件缺失 → missing', () => {
    const r = verifyEntry(entry, null)
    assert.equal(r.status, 'missing')
    assert.equal(r.actualSha, null)
  })

  it('字节数不符但内容相同（无 CRLF）→ size-mismatch', () => {
    const e = { file: 'demo.txt', bytes: 99, sha256: hashLF(Buffer.from('abc')) }
    const r = verifyEntry(e, Buffer.from('abc'))
    assert.equal(r.status, 'size-mismatch')
  })
})

describe('端到端校验', () => {
  it('工作区 12/12 通过（v0.2 尚未改动冻结文件）', () => {
    const summary = verifyBaseline({ repoRoot, mode: 'worktree', ref: 'v0.1.0-frozen' })
    assert.equal(summary.total, 12)
    assert.equal(summary.failed, 0, JSON.stringify(summary.results.filter((r) => r.failed ?? false)))
    for (const r of summary.results) {
      assert.ok(['ok', 'ok-crlf'].includes(r.status), `${r.file}: ${r.status}`)
    }
  })

  it('tag 存在时，ref 模式同样 12/12（tag 未推送的克隆会自动降级，不误判）', () => {
    const summary = verifyBaseline({ repoRoot, mode: 'ref', ref: 'v0.1.0-frozen' })
    assert.equal(summary.failed, 0)
    if (summary.mode === 'ref') {
      for (const r of summary.results) assert.equal(r.status, 'ok')
    }
  })

  it('指向不存在的 ref 时降级到工作区而不是崩', () => {
    const summary = verifyBaseline({ repoRoot, mode: 'ref', ref: 'refs/heads/does-not-exist-xyz' })
    assert.equal(summary.requestedMode, 'ref')
    assert.equal(summary.mode, 'worktree')
    assert.equal(summary.failed, 0)
  })

  it('篡改一个字节必须被抓到', () => {
    const bad = { file: 'index.js', bytes: 9481, sha256: '0'.repeat(64) }
    const content = readFileSync(join(repoRoot, 'index.js'))
    const r = verifyEntry(bad, content)
    assert.equal(r.status, 'hash-mismatch')
  })
})

describe('命令行入口', () => {
  const cli = (...args) =>
    spawnSync(process.execPath, [join(repoRoot, 'scripts', 'verify-baseline.mjs'), ...args], {
      encoding: 'utf8',
      cwd: repoRoot,
    })

  it('--worktree --json 输出可解析且通过', () => {
    const r = cli('--worktree', '--json')
    assert.equal(r.status, 0, r.stderr)
    const parsed = JSON.parse(r.stdout)
    assert.equal(parsed.mode, 'worktree')
    assert.equal(parsed.total, 12)
    assert.equal(parsed.failed, 0)
  })

  it('默认模式（ref）退出码 0', () => {
    const r = cli()
    assert.equal(r.status, 0)
    assert.match(r.stdout, /通过 12\/12/)
  })

  it('--help 打印用法并退出 0', () => {
    const r = cli('--help')
    assert.equal(r.status, 0)
    assert.match(r.stdout, /用法/)
  })

  it('未知参数退出 2', () => {
    const r = cli('--nope')
    assert.equal(r.status, 2)
    assert.match(r.stderr, /未知参数/)
  })

  it('--root 指向不存在的目录时以 2 退出而不是抛栈', () => {
    const r = cli('--root', join(repoRoot, 'no-such-dir-xyz'))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /校验无法开始/)
  })
})
