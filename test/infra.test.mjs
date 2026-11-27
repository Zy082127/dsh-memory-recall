// test/infra.test.mjs
// 测试基建自检：证明 fixture 与生产同形，且能构造 Phase 1 需要的全部前置状态。
// 这批用例只依赖 node:test / node:sqlite，不触网、不落仓库目录。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  cleanupAllTempDirs,
  createMemoryDb,
  diffTree,
  liveTempCount,
  makeTempWorkspace,
  readMeowSession,
  snapshotTree,
  walState,
  writeMeowSession,
  writeTrustMarker,
} from './helpers/tmp.mjs'
import { normalizeWorkspacePath } from '../lib/home.js'

describe('临时工作区', () => {
  it('创建完整目录骨架并可清理', () => {
    const ws = makeTempWorkspace()
    assert.ok(existsSync(ws.meowDir))
    assert.ok(existsSync(join(ws.homeDir, 'trusted-workspaces')))
    assert.ok(existsSync(ws.stateDir))
    assert.ok(existsSync(ws.workspace))
    const root = ws.root
    ws.cleanup()
    assert.equal(existsSync(root), false)
  })

  it('每个工作区互相隔离', () => {
    const a = makeTempWorkspace()
    const b = makeTempWorkspace()
    assert.notEqual(a.root, b.root)
    a.cleanup()
    b.cleanup()
  })
})

describe('记忆库 fixture', () => {
  it('建出 v0.1 读取的四层表 + dream_skip', () => {
    const ws = makeTempWorkspace()
    const { db, close } = createMemoryDb(ws.dbPath, {
      rows: {
        fact: [{ id: 'f1', title: '环境', content: 'Node v24 / linux arm64', keywords: ['node'] }],
        topic: [{ id: 't1', title: '来龙去脉', content: '为什么要做这个插件', keywords: ['背景'] }],
      },
    })
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all()
        .map((r) => r.name)
      assert.deepEqual(tables, ['dream_skip', 'fact', 'lesson', 'rules', 'topic'])

      const row = db.prepare('SELECT * FROM fact WHERE id = ?').get('f1')
      assert.equal(row.title, '环境')
      assert.equal(row.status, 'active')
      assert.deepEqual(JSON.parse(row.keywords), ['node'])
      assert.equal(db.prepare('SELECT count(*) c FROM lesson').get().c, 0)
    } finally {
      close()
      ws.cleanup()
    }
  })

  it('默认值补齐：importance / status / updated_at', () => {
    const ws = makeTempWorkspace()
    const { db, close } = createMemoryDb(ws.dbPath, { rows: { fact: [{ id: 'x' }] } })
    try {
      const row = db.prepare('SELECT * FROM fact WHERE id = ?').get('x')
      assert.equal(row.importance, 3)
      assert.equal(row.status, 'active')
      assert.equal(row.title, '')
      assert.equal(row.project, null)
      assert.ok(row.updated_at > 0)
    } finally {
      close()
      ws.cleanup()
    }
  })

  it('可以只建部分层级，用于缺表降级测试', () => {
    const ws = makeTempWorkspace()
    const { db, close } = createMemoryDb(ws.dbPath, { levels: ['fact'], rows: { fact: [{ id: 'f1' }] } })
    try {
      const names = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name)
      assert.ok(names.includes('fact'))
      assert.ok(!names.includes('topic'))
    } finally {
      close()
      ws.cleanup()
    }
  })

  it('skip_inject 开关可写', () => {
    const ws = makeTempWorkspace()
    const { db, close } = createMemoryDb(ws.dbPath, { skipInject: ['sess-1'] })
    try {
      assert.equal(db.prepare('SELECT skip_inject FROM dream_skip WHERE session_id = ?').get('sess-1').skip_inject, 1)
    } finally {
      close()
      ws.cleanup()
    }
  })
})

describe('WAL 生命周期（v0.1 shm 闸门的外部依赖）', () => {
  it('连接打开时有 -wal / -shm', () => {
    const ws = makeTempWorkspace()
    const { close } = createMemoryDb(ws.dbPath, { keepOpen: true })
    try {
      const s = walState(ws.dbPath)
      assert.equal(s.db, true)
      assert.equal(s.wal, true)
      assert.equal(s.shm, true)
    } finally {
      close()
      ws.cleanup()
    }
  })

  it('最后一个连接关闭后 -wal / -shm 被删除（这就是 no-shm 的来源）', () => {
    const ws = makeTempWorkspace()
    try {
      const { close } = createMemoryDb(ws.dbPath)
      close()
      const s = walState(ws.dbPath)
      assert.equal(s.db, true)
      assert.equal(s.wal, false)
      assert.equal(s.shm, false)
    } finally {
      // F5：这条用例原先漏了 cleanup，每跑一次就往系统盘留一个 48 KB 目录
      ws.cleanup()
    }
  })
})

describe('信任标记', () => {
  it('文件名按 normalizeWorkspacePath 的哈希口径生成', () => {
    const ws = makeTempWorkspace()
    try {
      const file = writeTrustMarker(ws.homeDir, ws.workspace)
      assert.ok(existsSync(file))
      const marker = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(marker.path, ws.workspace)
      assert.equal(typeof marker.trustedAt, 'number')
      const expectedHash = createHash('sha256').update(normalizeWorkspacePath(ws.workspace)).digest('hex')
      assert.equal(file, join(ws.homeDir, 'trusted-workspaces', `${expectedHash}.json`))
    } finally {
      ws.cleanup()
    }
  })

  it('大小写/尾斜杠变体归一到同一标记', () => {
    const a = normalizeWorkspacePath('C:\\Work\\Proj\\')
    const b = normalizeWorkspacePath('c:/work/proj')
    assert.equal(a, b)
  })

  it('可以造缺字段 / 坏 JSON 的异常标记', () => {
    const ws = makeTempWorkspace()
    try {
      const noPath = writeTrustMarker(ws.homeDir, ws.workspace, { path: null })
      assert.equal('path' in JSON.parse(readFileSync(noPath, 'utf8')), false)
      const broken = writeTrustMarker(ws.homeDir, join(ws.workspace, 'x'), { raw: '{not-json' })
      assert.equal(readFileSync(broken, 'utf8'), '{not-json')
    } finally {
      ws.cleanup()
    }
  })
})

describe('meow 会话账本', () => {
  it('写入后可读回，且字段与 v0.1 读取口径一致', () => {
    const ws = makeTempWorkspace()
    try {
      writeMeowSession(ws.workspace, 'sess-abc', { injected: ['f1', 't1'], currentProject: 'dsh-memory-recall' })
      const parsed = readMeowSession(ws.workspace, 'sess-abc')
      assert.deepEqual(parsed.injected, ['f1', 't1'])
      assert.equal(parsed.currentProject, 'dsh-memory-recall')
    } finally {
      ws.cleanup()
    }
  })

  it('默认写成空账本', () => {
    const ws = makeTempWorkspace()
    try {
      writeMeowSession(ws.workspace, 'sess-empty')
      const parsed = readMeowSession(ws.workspace, 'sess-empty')
      assert.deepEqual(parsed.injected, [])
      assert.equal(parsed.currentProject, null)
    } finally {
      ws.cleanup()
    }
  })
})

describe('目录快照（零写入回归的地基）', () => {
  it('未改动时 diff 为空', () => {
    const ws = makeTempWorkspace()
    try {
      writeFileSync(join(ws.workspace, 'a.txt'), 'hello')
      const before = snapshotTree(ws.workspace)
      const after = snapshotTree(ws.workspace)
      assert.deepEqual(diffTree(before, after), [])
    } finally {
      ws.cleanup()
    }
  })

  it('能识别新增 / 修改 / 删除', () => {
    const ws = makeTempWorkspace()
    try {
      writeFileSync(join(ws.workspace, 'keep.txt'), 'v1')
      writeFileSync(join(ws.workspace, 'gone.txt'), 'x')
      const before = snapshotTree(ws.workspace)

      writeFileSync(join(ws.workspace, 'keep.txt'), 'v2')
      writeFileSync(join(ws.workspace, 'new.txt'), 'y')
      const after = snapshotTree(ws.workspace, { skip: /gone\.txt/ })

      const changes = diffTree(before, after)
      assert.ok(changes.some((c) => c.path === 'keep.txt' && c.change === 'modified'))
      assert.ok(changes.some((c) => c.path === 'new.txt' && c.change === 'added'))
      assert.ok(changes.some((c) => c.path === 'gone.txt' && c.change === 'removed'))
    } finally {
      ws.cleanup()
    }
  })
})

describe('临时目录兜底清理（F5 的回归守门）', () => {
  it('用例在 cleanup 之前抛错时，目录仍在册，可被兜底回收', () => {
    const before = liveTempCount()
    let created = null
    assert.throws(() => {
      created = makeTempWorkspace()
      throw new Error('模拟用例在 cleanup 之前失败')
    }, /模拟用例在 cleanup 之前失败/)
    assert.equal(liveTempCount(), before + 1)
    assert.equal(existsSync(created.root), true)

    assert.ok(cleanupAllTempDirs() >= 1)
    assert.equal(existsSync(created.root), false)
    assert.equal(liveTempCount(), 0)
  })

  it('重复 cleanup 不抛错，且不误删别的工作区', () => {
    const a = makeTempWorkspace()
    const b = makeTempWorkspace()
    try {
      a.cleanup()
      a.cleanup()
      assert.equal(existsSync(a.root), false)
      assert.equal(existsSync(b.root), true)
      assert.equal(liveTempCount(), 1)
    } finally {
      b.cleanup()
    }
    assert.equal(liveTempCount(), 0)
  })

  it('全部用例跑完，登记表归零（= 系统盘无残留）', () => {
    assert.equal(liveTempCount(), 0)
  })
})
