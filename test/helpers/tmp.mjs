// test/helpers/tmp.mjs
// 测试基建（零依赖）：临时工作区、WAL 记忆库、信任标记、meow 会话账本、目录快照。
//
// 设计约束（与 docs/PLAN-v0.2.md Phase 0.4 对应）：
//   1. 一切落在 os.tmpdir()，绝不写仓库目录、绝不碰真实 meow 库。
//   2. 表结构照抄 v0.1 的 SELECT 列（lib/db.js:13-14），保证 fixture 与生产同形。
//   3. WAL 的 -wal/-shm 生命周期是 v0.1 最关键的外部依赖，helper 必须能构造
//      「有 shm」与「无 shm」两种状态，供 Phase 1 的回归使用。

import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** v0.1 召回的四层（lib/db.js:11）。 */
export const LEVELS = ['fact', 'lesson', 'topic', 'rules']

// ── 临时目录登记表 ────────────────────────────────────────────────────────────
// 每个用例自己 try/finally 清理是主路径；这里是兜底：万一断言在 finally 之前
// 就抛出，或者新加的用例忘了写 cleanup，进程退出时仍然不会往系统盘留垃圾。
// 见 docs/PHASE0-REPORT.md §八 F5。
const LIVE_ROOTS = new Set()

/** 登记一个由测试创建的临时根目录。 */
export function registerTempRoot(root) {
  LIVE_ROOTS.add(root)
  return root
}

/** 某个临时根目录已被清理，从登记表移除。 */
export function releaseTempRoot(root) {
  LIVE_ROOTS.delete(root)
}

/** 当前仍在台账里（尚未清理）的临时根目录数量。 */
export function liveTempCount() {
  return LIVE_ROOTS.size
}

/** 强制回收全部登记在册的临时根目录，返回回收个数。 */
export function cleanupAllTempDirs() {
  let removed = 0
  for (const root of [...LIVE_ROOTS]) {
    try {
      rmSync(root, { recursive: true, force: true })
      removed++
    } catch {
      /* 已被别处删掉或正被占用，忽略 */
    }
    LIVE_ROOTS.delete(root)
  }
  return removed
}

// 进程退出（无论用例通过与否）时兜底回收
process.once('exit', cleanupAllTempDirs)

const COLUMNS = `
  id TEXT PRIMARY KEY,
  title TEXT,
  content TEXT,
  importance REAL,
  keywords TEXT,
  status TEXT,
  project TEXT,
  source_session TEXT,
  updated_at INTEGER
`

/**
 * 建一个隔离的临时工作区。
 * @param {{ prefix?: string }} [opts]
 */
export function makeTempWorkspace(opts = {}) {
  const root = registerTempRoot(mkdtempSync(join(tmpdir(), opts.prefix ?? 'memory-recall-test-')))
  const meowDir = join(root, '.dsh-meow')
  const homeDir = join(root, 'meow-home')
  const stateDir = join(root, 'state')
  const workspace = join(root, 'workspace')
  mkdirSync(meowDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(join(homeDir, 'trusted-workspaces'), { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  let cleaned = false
  return {
    root,
    workspace,
    meowDir,
    homeDir,
    stateDir,
    dbPath: join(meowDir, 'memory.db'),
    cleanup() {
      if (cleaned) return
      cleaned = true
      rmSync(root, { recursive: true, force: true })
      releaseTempRoot(root)
    },
  }
}

/**
 * 造一个与 meow-memory 同形的记忆库（WAL）。
 * @param {string} dbPath
 * @param {{ rows?: Record<string, object[]>, levels?: string[], skipInject?: string[], keepOpen?: boolean }} [opts]
 * @returns {{ db: import('node:sqlite').DatabaseSync, close: () => void }}
 */
export function createMemoryDb(dbPath, opts = {}) {
  const levels = opts.levels ?? LEVELS
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  // journalMode 可覆盖：Direct 分支需要非 WAL（DELETE）的合成库。
  // 默认仍是 WAL，保证既有用例行为不变。
  db.exec(`PRAGMA journal_mode = ${opts.journalMode ?? 'WAL'}`)
  for (const level of levels) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${level} (${COLUMNS})`)
  }
  db.exec('CREATE TABLE IF NOT EXISTS dream_skip (session_id TEXT PRIMARY KEY, skip_inject INTEGER)')

  const insert = (level, row) => {
    db.prepare(
      `INSERT OR REPLACE INTO ${level}
       (id, title, content, importance, keywords, status, project, source_session, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.title ?? '',
      row.content ?? '',
      row.importance ?? 3,
      JSON.stringify(row.keywords ?? []),
      row.status ?? 'active',
      row.project ?? null,
      row.source_session ?? null,
      row.updated_at ?? Date.now(),
    )
  }

  for (const level of levels) {
    for (const row of opts.rows?.[level] ?? []) insert(level, row)
  }
  for (const sid of opts.skipInject ?? []) {
    db.prepare('INSERT OR REPLACE INTO dream_skip (session_id, skip_inject) VALUES (?, 1)').run(sid)
  }

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      db.close()
    } catch {
      /* 已关闭 */
    }
  }
  return { db, close }
}

/**
 * 写 meow 的信任标记（路径哈希口径与 lib/home.js normalizeWorkspacePath 一致）。
 * @param {string} homeDir meow 的 HomeDir
 * @param {string} workspace
 * @param {{ trustedAt?: number|null, path?: string|null, raw?: string }} [opts]
 */
export function writeTrustMarker(homeDir, workspace, opts = {}) {
  const dir = join(homeDir, 'trusted-workspaces')
  mkdirSync(dir, { recursive: true })
  const normalized = String(workspace).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const hash = createHash('sha256').update(normalized).digest('hex')
  const file = join(dir, `${hash}.json`)
  if (typeof opts.raw === 'string') {
    writeFileSync(file, opts.raw)
    return file
  }
  const marker = {
    trustedAt: opts.trustedAt === undefined ? Date.now() : opts.trustedAt,
    path: opts.path === undefined ? workspace : opts.path,
  }
  if (marker.trustedAt === null) delete marker.trustedAt
  if (marker.path === null) delete marker.path
  writeFileSync(file, JSON.stringify(marker))
  return file
}

/**
 * 写 meow 的会话账本 <workspace>/.dsh-meow/sessions/<sid>.json。
 * @param {string} workspace
 * @param {string} sessionId
 * @param {{ injected?: string[], currentProject?: string|null, extra?: object }} [opts]
 */
export function writeMeowSession(workspace, sessionId, opts = {}) {
  const dir = join(workspace, '.dsh-meow', 'sessions')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId}.json`)
  writeFileSync(
    file,
    JSON.stringify({
      injected: opts.injected ?? [],
      currentProject: opts.currentProject ?? null,
      ...(opts.extra ?? {}),
    }),
  )
  return file
}

/** 读取 meow 会话账本（用于断言插件没有改它）。 */
export function readMeowSession(workspace, sessionId) {
  return JSON.parse(readFileSync(join(workspace, '.dsh-meow', 'sessions', `${sessionId}.json`), 'utf8'))
}

function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * 目录树快照：路径 → { size, mtimeMs, sha256 }。
 * 用于「跑完一轮召回，工作区一个字节都没变」这类硬断言。
 * @param {string} dir
 * @param {{ skip?: RegExp }} [opts]
 */
export function snapshotTree(dir, opts = {}) {
  const out = new Map()
  if (!existsSync(dir)) return out
  const walk = (current) => {
    for (const name of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, name.name)
      const rel = relative(dir, full).split(sep).join('/')
      if (opts.skip instanceof RegExp && opts.skip.test(rel)) continue
      if (name.isDirectory()) {
        out.set(`${rel}/`, { size: 0, mtimeMs: 0, sha256: 'dir' })
        walk(full)
      } else if (name.isFile()) {
        const st = statSync(full)
        out.set(rel, { size: st.size, mtimeMs: st.mtimeMs, sha256: hashFile(full) })
      }
    }
  }
  walk(dir)
  return out
}

/**
 * 比较两个快照，返回差异描述数组（空数组 = 完全没变）。
 * @returns {{ path: string, change: 'added'|'removed'|'modified' }[]}
 */
export function diffTree(before, after) {
  const diffs = []
  for (const [path, a] of after) {
    const b = before.get(path)
    if (b === undefined) diffs.push({ path, change: 'added' })
    else if (b.sha256 !== a.sha256 || b.size !== a.size) diffs.push({ path, change: 'modified' })
  }
  for (const path of before.keys()) {
    if (!after.has(path)) diffs.push({ path, change: 'removed' })
  }
  return diffs
}

/** 判断 WAL 附属文件当前是否存在（Phase 1 的 shm 闸门回归会用到）。 */
export function walState(dbPath) {
  return {
    db: existsSync(dbPath),
    wal: existsSync(`${dbPath}-wal`),
    shm: existsSync(`${dbPath}-shm`),
  }
}
