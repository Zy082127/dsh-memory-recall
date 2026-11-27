// test/baseline.test.mjs
// 冻结基线校验工具的自测：解析、LF 归一、四类判定、端到端。
// 这批用例保证「12/12 通过」这个结论本身是被测试过的，而不是脚本说了算。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EXPECTED_FILES,
  assertManifestIntegrity,
  countCrlf,
  hashLF,
  lintFrozenManifest,
  normalizeEol,
  parseFrozenManifest,
  verifyBaseline,
  verifyEntry,
} from '../scripts/verify-baseline.mjs'
import { makeBaselineFixture, manifestRow, renderManifest } from './helpers/baseline-fixture.mjs'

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

// ── v0.2 实施阶段允许变更的冻结文件白名单 ────────────────────────────────────
// Phase 0 的前提是「工作区与 v0.1 逐字节一致」，用来证明基建没有误改。
// 进入 v0.2 实施后该前提自然失效：入口必须改。于是把断言换成更强的形式——
// 「只允许白名单内的文件变化，其余 11 个仍必须逐字节一致」，并且
// 「白名单必须精确」：名单里的文件若已不再变化，说明名单过期，同样要报错。
//
// 规则：只增不减；每加一条都要在此写明原因。
const V0_2_TOUCHED = new Set([
  'index.js', // v0.2 接入统一读取接口 readMemory（lib/memory.js），必须改入口
])

describe('端到端校验', () => {
  it('工作区校验：白名单外的冻结文件必须逐字节一致，且白名单精确', () => {
    const summary = verifyBaseline({ repoRoot, mode: 'worktree', ref: 'v0.1.0-frozen' })
    assert.equal(summary.total, 12)

    const changed = summary.results.filter((r) => !['ok', 'ok-crlf'].includes(r.status))
    const unexpected = changed.filter((r) => !V0_2_TOUCHED.has(r.file))
    assert.deepEqual(
      unexpected.map((r) => `${r.file}:${r.status}`),
      [],
      '白名单之外的冻结文件不得被改动',
    )

    // 白名单必须精确：列了却没变，说明名单过期
    const actuallyChanged = new Set(changed.map((r) => r.file))
    for (const file of V0_2_TOUCHED) {
      assert.ok(actuallyChanged.has(file), `白名单条目 ${file} 已不再变化，应从名单移除`)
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
    // 降级后按工作区判定：失败项应恰好是白名单（v0.2 已改入口）
    const failedFiles = summary.results.filter((r) => !['ok', 'ok-crlf'].includes(r.status)).map((r) => r.file)
    assert.deepEqual(failedFiles.sort(), [...V0_2_TOUCHED].sort())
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

  it('--worktree --json 输出可解析，失败项恰好是白名单', () => {
    const r = cli('--worktree', '--json')
    const parsed = JSON.parse(r.stdout)
    assert.equal(parsed.mode, 'worktree')
    assert.equal(parsed.total, 12)

    const failedFiles = parsed.results
      .filter((x) => !['ok', 'ok-crlf'].includes(x.status))
      .map((x) => x.file)
    assert.deepEqual(failedFiles.sort(), [...V0_2_TOUCHED].sort())
    assert.equal(parsed.failed, V0_2_TOUCHED.size)
    // 有失败项时退出码必须非 0，否则 CI 会漏掉
    assert.notEqual(r.status, 0, '工作区存在变更时不得返回 0')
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

// ─────────────────────────────────────────────────────────────────────────────
// F2：清单完整性硬断言
// 旧实现只有 `manifest.length === 0` 一道闸门，一行被改坏就静默少一条，
// 结论仍显示「N/N 通过」。这批用例把「少一条必须失败」变成可回归的契约。
// ─────────────────────────────────────────────────────────────────────────────

const manifestText = readFileSync(join(repoRoot, 'V0.1-FROZEN.md'), 'utf8')

/** 造一行合法清单记录（哈希为占位十六进制，不参与真实校验）。 */
const fakeRow = (i, over = {}) => ({
  file: `f${i}.txt`,
  bytes: 10,
  sha256: String(i % 10).repeat(64),
  ...over,
})
const twelveRows = () => Array.from({ length: 12 }, (_, i) => fakeRow(i + 1))
const manifestOf = (rows) => renderManifest(rows)

describe('清单完整性硬断言（F2）', () => {
  it(`EXPECTED_FILES 为 ${EXPECTED_FILES}，且真实清单恰好满足`, () => {
    assert.equal(EXPECTED_FILES, 12)
    const lint = lintFrozenManifest(manifestText)
    assert.equal(lint.entries.length, EXPECTED_FILES)
    assert.doesNotThrow(() => assertManifestIntegrity(lint))
  })

  it('真实清单没有损坏行 / 重复条目（防误报）', () => {
    const lint = lintFrozenManifest(manifestText)
    assert.deepEqual(lint.malformed, [])
    assert.deepEqual(lint.duplicates, [])
  })

  it('少一条 → 失败，并说明差额', () => {
    const lint = lintFrozenManifest(manifestOf(twelveRows().slice(0, 11)))
    assert.throws(() => assertManifestIntegrity(lint), /清单条目数不符：期望 12 个，实际 11 个（少 1）/)
  })

  it('多一条 → 失败', () => {
    const lint = lintFrozenManifest(manifestOf([...twelveRows(), fakeRow(99)]))
    assert.throws(() => assertManifestIntegrity(lint), /实际 13 个（多 1）/)
  })

  it('空清单 → 失败（不允许 0/0 通过）', () => {
    const lint = lintFrozenManifest(manifestOf([]))
    assert.throws(() => assertManifestIntegrity(lint), /期望 12 个，实际 0 个（少 12）/)
  })

  it('SHA256 少一位 → 定位到行号并说明位数', () => {
    const rows = twelveRows()
    rows[3] = { ...rows[3], sha256: rows[3].sha256.slice(0, 63) }
    const lint = lintFrozenManifest(manifestOf(rows))
    assert.equal(lint.entries.length, 11) // 坏行不会被当成合法条目
    assert.equal(lint.malformed.length, 1)
    assert.match(lint.malformed[0].reason, /第 3 行|长度不符|63 位/)
    assert.throws(() => assertManifestIntegrity(lint), /条目损坏/)
  })

  it('字节列不是数字 → 判定为损坏行', () => {
    const rows = twelveRows()
    rows[0] = { ...rows[0], bytes: '9,4x1' }
    const lint = lintFrozenManifest(manifestOf(rows))
    assert.equal(lint.malformed.length, 1)
    assert.match(lint.malformed[0].reason, /字节列不是十进制数字/)
    assert.throws(() => assertManifestIntegrity(lint), /条目损坏/)
  })

  it('重复条目 → 失败', () => {
    const rows = twelveRows()
    const lint = lintFrozenManifest(manifestOf([...rows, rows[0]]))
    assert.equal(lint.entries.length, 12)
    assert.equal(lint.duplicates.length, 1)
    assert.throws(() => assertManifestIntegrity(lint), /重复条目：f1\.txt/)
  })

  it('不把冻结记录里其他表格行误判成损坏条目', () => {
    const text = [
      '| 验收报告 v4 | 工作区 `memory-recall-v0.1-acceptance.md` | `6741a42c65e6e7eb7c1535c50d552275131749b801b24581e3b42980cb3e1438` |',
      '| 全量备份 | `/sdcard/Download/x.tar.gz` | `a41c4e2384fece6375effcc9982c894c8ced38c17d3d9f1b0e9ec3997a26e453`（335,371,049 B） |',
      '| 问题 | 表现 | 数据 |',
      manifestOf(twelveRows()).split('\n')[4],
    ].join('\n')
    const lint = lintFrozenManifest(text)
    assert.deepEqual(lint.malformed, [])
    assert.equal(lint.entries.length, 1)
  })

  it('真实记录被删掉一行 → 整体校验拒绝开始（不是 11/11 通过）', () => {
    const lines = manifestText.split('\n')
    const idx = lines.findIndex((l) => l.includes('lib/db.js'))
    const broken = [...lines.slice(0, idx), ...lines.slice(idx + 1)].join('\n')
    const lint = lintFrozenManifest(broken)
    assert.equal(lint.entries.length, 11)
    assert.throws(() => assertManifestIntegrity(lint), /期望 12 个，实际 11 个/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// F3：CLI 失败路径端到端
// 用 os.tmpdir() 里的合成仓库证明：真出问题时，退出码与失败计数确实是对的。
// 夹具自身先跑一遍「全对→0」，确保失败用例的红色不来自夹具缺陷。
// ─────────────────────────────────────────────────────────────────────────────

describe('CLI 失败路径端到端（F3）', () => {
  const script = join(repoRoot, 'scripts', 'verify-baseline.mjs')
  const runCli = (root, ...args) =>
    spawnSync(process.execPath, [script, '--worktree', '--root', root, ...args], {
      encoding: 'utf8',
      cwd: repoRoot,
    })

  /** 跑一次并返回 { status, stdout, stderr, json }。 */
  const runJson = (root) => {
    const r = runCli(root, '--json')
    let json = null
    try {
      json = JSON.parse(r.stdout)
    } catch {
      json = null
    }
    return { ...r, json }
  }

  it('合成夹具本身 12/12 通过 → 退出 0（失败用例的红色不来自夹具）', () => {
    const fx = makeBaselineFixture()
    try {
      const r = runJson(fx.root)
      assert.equal(r.status, 0, r.stderr)
      assert.equal(r.json.total, 12)
      assert.equal(r.json.failed, 0)
    } finally {
      fx.cleanup()
    }
  })

  it('篡改一个文件 → 退出 1，失败计数为 1', () => {
    const fx = makeBaselineFixture()
    try {
      fx.write('pkg/file01.txt', 'tampered content\n')
      const r = runJson(fx.root)
      assert.equal(r.status, 1, `期望退出码 1，实际 ${r.status}`)
      assert.equal(r.json.failed, 1)
      assert.equal(r.json.passed, 11)
      const bad = r.json.results.find((x) => x.file === 'pkg/file01.txt')
      assert.equal(bad.status, 'hash-mismatch')
      assert.notEqual(bad.actualSha, bad.sha256)
    } finally {
      fx.cleanup()
    }
  })

  it('失败时的文本输出要点明文件与结论', () => {
    const fx = makeBaselineFixture()
    try {
      fx.write('pkg/file02.txt', 'tampered content\n')
      const r = runCli(fx.root)
      assert.equal(r.status, 1)
      assert.match(r.stdout, /通过 11\/12/)
      assert.match(r.stdout, /✗ pkg\/file02\.txt/)
      assert.match(r.stdout, /结论：存在不一致，停止后续操作。/)
    } finally {
      fx.cleanup()
    }
  })

  it('文件被删 → 退出 1，状态为 missing', () => {
    const fx = makeBaselineFixture()
    try {
      fx.remove('pkg/file03.txt')
      const r = runJson(fx.root)
      assert.equal(r.status, 1)
      assert.equal(r.json.failed, 1)
      assert.equal(r.json.results.find((x) => x.file === 'pkg/file03.txt').status, 'missing')
    } finally {
      fx.cleanup()
    }
  })

  it('两个文件坏掉 → 失败计数为 2（不是"有一处就停"）', () => {
    const fx = makeBaselineFixture()
    try {
      fx.write('pkg/file04.txt', 'x\n')
      fx.remove('pkg/file05.txt')
      const r = runJson(fx.root)
      assert.equal(r.status, 1)
      assert.equal(r.json.failed, 2)
      assert.equal(r.json.passed, 10)
    } finally {
      fx.cleanup()
    }
  })

  it('清单少一条 → 退出 2，拒绝开始校验', () => {
    const fx = makeBaselineFixture()
    try {
      fx.setManifest(fx.rows.slice(0, 11))
      const r = runCli(fx.root)
      assert.equal(r.status, 2)
      assert.match(r.stderr, /冻结记录不完整/)
      assert.match(r.stderr, /期望 12 个，实际 11 个/)
      assert.equal(r.stdout, '')
    } finally {
      fx.cleanup()
    }
  })

  it('清单某行哈希被截断 → 退出 2，报出行号与位数', () => {
    const fx = makeBaselineFixture()
    try {
      const rows = fx.rows.map((r, i) => (i === 5 ? { ...r, sha256: r.sha256.slice(0, 60) } : r))
      fx.setManifest(rows)
      const r = runCli(fx.root)
      assert.equal(r.status, 2)
      assert.match(r.stderr, /条目损坏/)
      assert.match(r.stderr, /60 位/)
    } finally {
      fx.cleanup()
    }
  })

  it('清单缺一整行且文件仍在 → 退出 2（不是 11/11 通过）', () => {
    const fx = makeBaselineFixture()
    try {
      fx.setManifest(fx.rows.filter((r) => r.file !== 'pkg/file07.txt'))
      const r = runCli(fx.root)
      assert.equal(r.status, 2)
      assert.doesNotMatch(r.stdout, /通过 11\/11/)
    } finally {
      fx.cleanup()
    }
  })

  it('清单文件不存在 → 退出 2', () => {
    const fx = makeBaselineFixture({ manifest: false })
    try {
      const r = runCli(fx.root)
      assert.equal(r.status, 2)
      assert.match(r.stderr, /找不到冻结记录/)
    } finally {
      fx.cleanup()
    }
  })

  it('清单被截断成半行 → 退出 2（不静默跳过）', () => {
    const fx = makeBaselineFixture()
    try {
      const rows = fx.rows
      const text = renderManifest(rows).replace(/\n$/, '')
      const broken = text.replace(/(\| `pkg\/file06\.txt` \| \d+ \| `[0-9a-f]{64}` \|)/, '| `pkg/file06.txt` | 9 | `abc')
      assert.notEqual(broken, text, '替换没生效，夹具失效')
      fx.write('V0.1-FROZEN.md', broken)
      const r = runCli(fx.root)
      assert.equal(r.status, 2)
    } finally {
      fx.cleanup()
    }
  })
})

describe('夹具辅助函数自检', () => {
  it('manifestRow 的字节数按 LF 计算，与 hashLF 口径一致', () => {
    const row = manifestRow('a.txt', 'a\nb\n')
    assert.equal(row.bytes, 4)
    assert.equal(row.sha256, hashLF(Buffer.from('a\nb\n')))
  })

  it('千分位不会破坏解析（9,481 这种写法）', () => {
    const big = 'x'.repeat(9481)
    const row = { file: 'big.txt', bytes: 9481, sha256: hashLF(Buffer.from(big)) }
    assert.match(renderManifest([row]), /\| 9,481 \|/)
    const lint = lintFrozenManifest(renderManifest([row]))
    assert.equal(lint.entries[0].bytes, 9481)
  })

  it('合成目录建在 os.tmpdir()，不在仓库里', () => {
    const fx = makeBaselineFixture()
    try {
      assert.equal(fx.root.startsWith(repoRoot), false)
      assert.equal(fx.root.includes('memory-recall-baseline-'), true)
    } finally {
      fx.cleanup()
    }
  })
})

