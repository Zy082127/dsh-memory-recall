// memory-recall · lib/sqlite.js
//
// node:sqlite 适配层。全仓库（除冻结的 lib/db.js 外）只允许在这里 import node:sqlite，
// 以便 Node 22/24 之间 API 变动时只需改这一处（见 docs/PLAN-v0.2.md Phase 0 收敛约定）。
//
// 只做三件事：打开只读、打开读写、报告引擎版本。不含任何业务判断。

import { DatabaseSync } from 'node:sqlite'

/** @returns {import('node:sqlite').DatabaseSync} */
export function openReadOnlyDb(path) {
  return new DatabaseSync(path, { readOnly: true })
}

/** 读写打开。仅用于 tmpdir 内的副本（让 SQLite 完成 WAL 恢复），绝不用于源库。 */
export function openReadWriteDb(path) {
  return new DatabaseSync(path)
}

/** 设置忙等超时（不写库的 PRAGMA 之外的唯一连接级配置）。 */
export function setBusyTimeout(conn, ms = 200) {
  try {
    conn.exec(`PRAGMA busy_timeout = ${Number(ms) | 0}`)
  } catch {
    /* 老版本不支持时忽略，调用方仍会拿到 SQLITE_BUSY */
  }
}

/** 引擎版本，用于诊断。 */
export function sqliteVersion() {
  return process.versions.sqlite ?? 'unknown'
}
