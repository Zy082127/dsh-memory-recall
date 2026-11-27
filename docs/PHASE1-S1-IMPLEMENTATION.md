# Phase 1 · S1 实施记录（C：混合读取模式）

> 分支：`v0.2-dev` ｜ 基线：`a7c2a75` ｜ 日期：2026-11-27
> 设计依据：`docs/PHASE1-S1-DESIGN-REVIEW-V4.md`
> 实验依据：`docs/PHASE1-S1-EXPERIMENT-REPORT.md`
> 本文件记录实施结果、调用流程、测试与遗留问题。

---

## 1. 修改文件清单

### 1.1 新增

| 文件 | 行数 | 职责 |
|---|---|---|
| `lib/wal.js` | 410 | WAL 头解析与自校验、世代判定（模差 + 8 类 reason）、帧扫描（链式校验和）、主库头与回滚日志头解析 |
| `lib/snapshot.js` | 297 | 两阶段复制（H_a→db→wal→H_b）、`.part` + `ok` 发布、副本恢复与 `quick_check`、边界校验、残骸清扫 |
| `lib/sqlite.js` | 32 | `node:sqlite` 适配层（全仓库唯一的 import 点之一，另一个是冻结的 `lib/db.js`） |
| `lib/memory.js` | 494 | 统一接口 `readMemory`、`classifyAge` 纯函数、Live/Snapshot/Direct 三分支、混合调度 |
| `test/wal.test.mjs` | 382 | 26 用例 |
| `test/snapshot.test.mjs` | 360 | 13 用例 |
| `test/memory.test.mjs` | 488 | 27 用例 |
| `test/index-wiring.test.mjs` | 85 | 13 用例（布线契约，防回退） |

### 1.2 修改

| 文件 | 变更 | 理由 |
|---|---|---|
| `index.js` | +54 / −28 | 把 `openReadOnly` + `loadEntries` + `readSkipInject` 三处合并为一次 `readMemory`；移除 `closeAll` 的卸载钩子，改为启动时 `sweepStaleSnapshots`；注入日志增加 `mode` / `freshness` / `copyAgeMs` |
| `test/baseline.test.mjs` | +45 / −9 | 把「工作区 12/12 必须一致」改为「白名单外必须一致 + 白名单必须精确」。v0.2 必须改入口，旧断言已失效；新断言强度不降（见 §4.1） |
| `test/helpers/tmp.mjs` | +4 / −1 | `createMemoryDb` 增加 `journalMode` 选项（默认 `WAL`，既有用例行为不变），供 Direct 分支构造非 WAL 库 |

### 1.3 未改动

`lib/db.js`、`lib/home.js`、`lib/trust.js`、`lib/text.js`、`lib/recall.js`、`lib/state.js`、`package.json`、`cordis.patch.yml`、`locale/*`、`icon.svg` —— **全部零字节改动**。

`--ref v0.1.0-frozen --strict` 校验 12/12 通过，tag 未动。

### 1.4 关键实现说明

**A. 世代判定用模差，不用大小比较**

```js
const delta = (after.salt1 - before.salt1) >>> 0
```

`>>> 0` 是必需的：`salt-1` 是 uint32，`0xFFFFFFFF + 1 = 0` 是合法的一次 reset，有符号减法会把它误判成"倒退"。判定分 8 类（identity / same / salt2-anomaly / reset / burst / ambiguous / inconsistent / regressed），`delta === 2^31` 单列为方向歧义（RFC 1982 §3.2）。

**B. `ckptSeq` 交叉校验已真正实现，不是承诺**

`ckptSeq` 与 `salt-1` 在同一次 `walRestartHdr` 调用中同步 +1。`generationDelta` 在**正向分支**里比对两者增量，不等则报 `wal-header-inconsistent`。

放在正向分支而非入口，是因为测试暴露过一个归因缺陷：若在入口统一校验，文件被替换成更旧的一份时（`salt-1` 倒退、`ckptSeq` 也不同步）会被误报为「头字段不一致」，而真正原因是「不是同一个文件」。现在倒退分支报 `wal-sequence-regressed`（中性措辞，不断言文件被替换）。

**C. `scanWal` 的校验和种子取自 WAL 头前 24 字节**

不是从 0 开始。这一点在 V1 的伪码里是错的，会导致第一帧就校验失败、扫描结果恒为空。实测：`scanWal().dbPagesAtLastCommit` 与 `PRAGMA page_count` **精确相等**（`test/wal.test.mjs` 断言），说明实现与 SQLite 逐帧一致。

**D. 字节序按 magic 位 0 选择**

`0x377f0683` → 大端计算，`0x377f0682` → 小端计算，结果始终按大端存储。这是反直觉的（0x82 看着像"更大"），实现时按 `magic & 1` 取，不按值大小取。

**E. 复制顺序与两次读头的位置是硬编码的**

```
H_a  →  copy db  →  copy wal  →  H_b
```

`createSnapshot` 里这四步的顺序不可交换。先读 `H_a` 再做任何复制，才能让窗口左边界有效；`H_b` 必须在 `wal` 复制之后读，否则右侧盲区里的 reset 检不出。

**F. 快照读完即删**

S1 不缓存副本。`trySnapshot` 成功读取后立即 `disposeSnapshot`，避免每轮召回残留一个目录。`copyAt` 等元数据保留在 `diagnostics` 里，为 S2 的缓存复用留字段。

**G. 年龄语义（`copyAge` ≠ `dataAge`）**

`classifyAge(copyAt, readAt, maxAgeMs)` 是纯函数：

| 条件 | state | blocking |
|---|---|---|
| `maxAge` 未配置、年龄可算 | `fresh` | `false` |
| `maxAge` 未配置、年龄不可算 | `unknown` | `false`（但 `ageUnknown: true`） |
| `maxAge` 已配置、`copyAge ≤ maxAge` | `fresh` | `false` |
| `maxAge` 已配置、`copyAge > maxAge` | `stale` | `true` |
| `maxAge` 已配置、年龄不可算／时钟回拨 | `unknown` | `true` |

`state` 描述事实，`blocking` 描述策略，两者分开。Live / Direct 返回 `notApplicable: true`、`copyAgeMs: 0` —— 它们没有副本，年龄概念不适用。

> **能力边界**：`copyAge` 是 `dataAge` 的**下界**。本设计无法给出「记忆内容不超过 N 秒旧」的保证。若要这个保证，只能走 Live（同一读事务读最新）或 `sqlite.backup()`。

---

## 2. 三种模式的调用流程与降级规则

### 2.1 总流程

```
readMemory(workspace, { sessionId, allowedModes, maxAgeMs })
  │
  ├─ 路径校验（lstat / 非符号链接 / realpath 必须在 .dsh-meow 内）
  │     └─ 失败 → { ok:false, reason }
  │
  ├─ 1) Live（allowedModes 含 'live'）
  │     前置：hdr[18]=2 且 -wal 与 -shm 都存在
  │     动作：只读打开 → BEGIN → 四层 + dream_skip → COMMIT → 关闭
  │     成功 → 返回 mode='live'
  │     失败 → 记 attempts，进入 2)
  │
  ├─ 2) 重新检查源库（重新读 hdr，不沿用 1) 的观察）
  │     └─ 读不到 → 失败
  │
  ├─ 3) Snapshot（allowedModes 含 'snapshot' 且 hdr[18]=2）
  │     动作：H_a → 复制 db → 复制 wal → H_b → 世代判定
  │           → 副本 RW 打开（恢复）→ quick_check → 边界校验
  │           → 同一连接读四层 → 关闭 → 删副本
  │     成功且年龄不阻断 → 返回 mode='snapshot'
  │     失败或年龄阻断 → 记 attempts，进入 4)
  │
  ├─ 4) Direct（allowedModes 含 'direct'）
  │     非 WAL：查回滚日志，hot-suspected 立即拒绝
  │     WAL 且 -wal 不存在：允许（主库应已完整）
  │     WAL 且 -wal 存在：拒绝（reason='wal-present'）
  │     动作：只读打开 → BEGIN → 读 → COMMIT → 关闭
  │     成功 → 返回 mode='direct'
  │
  └─ 全部失败 → { ok:false, reason, attempts }
```

### 2.2 降级规则

| 从 | 到 | 允许条件 | 不允许 |
|---|---|---|---|
| Live | Snapshot | Live 因 `no-wal` / `no-shm` / `open-failed` / `source-busy` 失败，且重检后仍是 WAL 库 | Live 因 `suspect` 类世代问题失败时**不应**跳过重检直接快照 |
| Live | Direct | 同上，但当前必须是非 WAL，或 WAL 且 `-wal` 不存在 | `-wal` 存在时不得走 Direct |
| Snapshot | Direct | 快照失败（世代异常 / 校验失败 / 超限 / 年龄阻断） | 快照已成功但年龄 `stale` 时，**不得**把同一批数据当 fresh 用；只能换模式重读 |
| 任意 | 停止 | `allowedModes` 不含后续模式 | **调度器绝不越权降级** |

**关键约束：`allowedModes` 是硬边界。** `readMemory(ws, { allowedModes: ['live'] })` 在 Live 失败时直接返回失败，不会偷偷尝试 Snapshot。测试 `readMemory：allowedModes 只允许 live 时，绝不降级` 断言 `attempts` 数组长度恰为 1。

### 2.3 各模式的失败 reason（可用于 S5 归因）

| reason | 含义 | 是否 fail-closed |
|---|---|---|
| `no-workspace` / `missing-db` / `not-a-file` / `symlink-db` / `db-outside-workspace` | 路径不可用 | 是 |
| `not-wal` | Live/Snapshot 不适用于非 WAL 库 | 转 Direct |
| `no-wal` / `no-shm` | Live 前置不满足 | 转 Snapshot |
| `wal-present` | Direct 不适用（会创建 shm） | 转 Live/Snapshot |
| `journal-hot` | 回滚日志热，只读连接无法回滚 | 是 |
| `journal-hot-confirmed` | SQLite 自己报 776 | 是 |
| `wal-identity` / `wal-sequence-regressed` / `wal-salt2-anomaly` / `wal-ambiguous` / `wal-reset-burst` / `wal-header-inconsistent` / `wal-reset` / `wal-vanished` / `wal-appeared` | 世代异常 | 是 |
| `snapshot-corrupt` / `snapshot-boundary-mismatch` | 副本结构或边界校验失败 | 是 |
| `copy-age-overdue` / `copy-age-unknown` | 副本年龄超限或不可算 | 是 |
| `too-large` | 源库超过复制上限（默认 256 MB） | 是（不降级为就地读） |
| `source-busy` / `source-corrupt` / `source-cantopen` | SQLite 层错误 | 是 |

### 2.4 与 v0.1 的差异

| 维度 | v0.1 | v0.2 |
|---|---|---|
| 连接生命周期 | 进程内缓存，永不失效 | 每次读取用完即关 |
| `-shm` 闸门 | `existsSync` 后直接开库 | 先查 `-wal` 与 `-shm` 都存在才走 Live |
| 读取原子性 | 四条 SELECT 无显式事务 | `BEGIN … COMMIT` 包住 |
| 无 `-shm` 时 | 直接放弃本轮 | 降级 Snapshot（复制 db + wal 后读） |
| 非 WAL 库 | `no-shm`，永远读不到 | 走 Direct（含热日志检查） |
| 失败归因 | 一个 `reason` 字符串 | `attempts` 数组，逐模式记录 |

---

## 3. 各阶段测试结果

**环境**：Node `v22.22.2` ／ SQLite `3.51.2` ／ win32 `10.0.26200` ／ NTFS ／ x64

| 阶段 | 命令 | 结果 |
|---|---|---|
| A · WAL 头与世代 | `node --test test/wal.test.mjs` | **26 / 26 pass** |
| B · Snapshot | `node --test test/snapshot.test.mjs` | **13 / 13 pass** |
| C · 统一接口与调度 | `node --test test/memory.test.mjs` | **26 pass / 1 skip**（符号链接用例在 Windows 需特权，跳过） |
| D · 布线契约 | `node --test test/index-wiring.test.mjs` | **13 / 13 pass** |
| 全量 | `node scripts/run-tests.mjs` | **141 用例 / 140 pass / 0 fail / 1 skip**（连跑两次结果一致） |
| 基线 | `node scripts/verify-baseline.mjs --ref v0.1.0-frozen --strict` | **12/12 通过，exit 0** |
| 工作区 | `node scripts/verify-baseline.mjs --worktree --json` | 12 项中 1 项 `hash-mismatch`（`index.js`，白名单内）；其余 11 项 OK |

### 3.1 任务书要求的覆盖项对照

| 要求 | 用例 |
|---|---|
| Live 只读事务 | `WAL+shm 齐备时走 live，四层数据可读`、`live 无副本，age 标记为 notApplicable` |
| SHM 副作用 | `live 如实记录 -shm 被写（读标记）`（读前读后 sha256 对比） |
| Snapshot DB+WAL 恢复 | `createSnapshot：副本内容与源一致`、`verifySnapshot：quick_check 通过且边界一致` |
| WAL 消失 | `WAL 被正常关闭删除后，snapshot 得到 verdict=none 并可读`、`WAL 模式但 -wal 不存在时 direct 可读` |
| 世代异常 | `generationDelta` 十例 + `快照层报世代异常时 fail-closed` |
| 热日志只读错误 | `非 WAL + 热日志 → journal-hot，fail-closed` |
| copyAge 计算 | `classifyAge` 八例 + `快照年龄超限时拒绝使用并降级` + `未配置 maxAge 时同样的年龄仍被接受` |
| Live 失败后的安全降级 | `无 shm 时 live 失败，重检后降级为 snapshot`、`allowedModes 只允许 live 时，绝不降级` |
| Direct 非 WAL 场景 | `非 WAL（DELETE）库走 direct，读取正确`、`WAL 且 -wal 存在时 direct 拒绝` |

### 3.2 一个测试纠正了实现

`generationDelta` 最初把 `ckptSeq` 交叉校验放在函数入口。测试 `salt-1 倒退` 期望 `wal-sequence-regressed`，实际得到 `wal-header-inconsistent` —— 说明入口校验会掩盖真正的归因。改为「只在正向分支校验」后，倒退、歧义、无变化三条路径的 reason 都变准确了。

### 3.3 两个测试纠正了对行为的理解

1. **破坏副本主库的 page 1 不会导致损坏**：WAL 里有 page 1 的更新版本，恢复时按页覆盖 → 仍然一致。用例因此改为「破坏 WAL 尾部帧 → 仍一致但停在更早提交」，并断言 `scanWal` 与 SQLite 一致地停在同一个帧。
2. **`verifySnapshot` 会消耗副本的 WAL**：副本以读写方式打开后，close 时 SQLite 会 checkpoint 并删除 `db-wal`（与源库「最后连接关闭」的行为一致）。所以「取基准」与「破坏后校验」必须用两个独立副本。这条已写进 `lib/snapshot.js` 注释。

---

## 4. 必要设计修订的落实

| # | 要求 | 落实 |
|---|---|---|
| 1 | 解决 `ckptSeqDelta` 与伪代码未实际交叉校验的不一致 | **实现**了校验（不是删除承诺）。位置在 `generationDelta` 正向分支，reason `wal-header-inconsistent`。测试 `salt 增量与 ckptSeq 增量不一致` 覆盖 |
| 2 | salt-1 负向异常用中性 reason | 用 `wal-sequence-regressed`，`detail` 只说 "salt-1 appears to go backwards"，不断言文件被替换 |
| 3 | Live 新鲜度表述 | `diagnostics.note = 'live 返回事务建立时可见的最新一致性状态'`，`freshness = 'transaction-snapshot'`。测试断言该措辞存在 |
| 4 | 明确调度规则、降级条件、能力边界 | 本文 §2；代码里每个分支都有注释说明适用与不适用 |
| 5 | 保留 `copyAge` 与 `dataAge` 的区别 | `classifyAge` 注释与 `diagnostics.copyAgeIsLowerBound: true`；不产出任何 `dataAge` 字段 |

### 4.1 关于基线测试的改动（需要审阅）

`test/baseline.test.mjs` 的旧断言是「工作区 12/12 逐字节一致」，其历史用途是**证明 Phase 0 没有误改冻结文件**。v0.2 必须改 `index.js`，这个前提必然失效。

改动不是放宽，而是换成更强的形式：

```js
const V0_2_TOUCHED = new Set(['index.js'])

// 1) 白名单外的文件仍必须逐字节一致
// 2) 白名单必须精确：列了却没变 → 报错（防止名单过期后悄悄扩大豁免）
// 3) CLI 用例额外断言：有失败项时退出码必须非 0
```

新增的第 2 条是旧断言没有的保护：如果将来有人为了过测试往名单里塞文件，但那个文件其实没改，测试会红。第 3 条防止 CI 漏判。

---

## 5. 未解决问题、平台限制与风险

### 5.1 未解决

| # | 问题 | 影响 | 建议 |
|---|---|---|---|
| U-1 | **P2（写者自动 rewind）未逐行确认** | `K` 的物理含义、`delta` 长期为 0 的解释 | 跑 V4 的 T-2 实验 |
| U-2 | **`dataAge` 不可得** | 无法承诺「记忆不超过 N 秒旧」 | 已写进能力边界；若产品必须，需 meow 提供显式写入时刻 |
| U-3 | `maxAge` 默认值为 `null`（不限制） | 副本年龄不受约束 | 等产品裁决（V4 §4.6 四个方案） |
| U-4 | Linux 行为未验证 | §6 的三条结论仅覆盖 win32 | 跑 V3 §5.2 的 L0–L4 |
| U-5 | `776` 兜底路径无法稳定触发 | 该分支是防御性代码 | 已加注释；靠预检为主 |
| U-6 | 符号链接用例在 Windows 跳过 | 该安全分支在 Windows CI 未覆盖 | Linux job 会执行 |

### 5.2 平台限制（不得外推）

| 结论 | 适用范围 |
|---|---|
| Live 读取会写 `-shm` 读标记 | **win32 + NTFS 实测**；Linux 预期相同但未验证 |
| 只读打开在 `-shm` 缺失时会创建 shm + 0 字节 wal | **win32 + NTFS 实测**（U1a）；POSIX 下 unlink 语义不同，可能不触发 |
| 写连接关闭会 checkpoint 并删除 wal/shm | **win32 + NTFS 实测** |
| `errcode 776` / journal magic / WAL 恢复 | 跨平台（格式与错误码层面） |

### 5.3 风险

| # | 风险 | 等级 | 缓解 |
|---|---|---|---|
| R-1 | Snapshot 分支在库较大时复制成本高（默认上限 256 MB） | 中 | `too-large` 直接拒绝，不降级为就地读；上限可配 |
| R-2 | Live 分支仍会在源工作区写 `-shm` | 中 | README 必须写「不修改主库与 WAL，但会写 SHM」，不能写「零写入」 |
| R-3 | 持续写者下 Snapshot 可能反复撞上 reset | 低 | `advanced` 一律拒绝并记 reason；不重试，避免放大 IO |
| R-4 | `sweepStaleSnapshots` 在启动时遍历 tmpdir | 低 | 只处理 `memory-recall/` 子目录，失败静默 |
| R-5 | `node:sqlite` 仍是 experimental，Node 22/24 API 可能有差异 | 中 | 已收敛到 `lib/sqlite.js`；CI 覆盖 22/24 × Win/Linux |

---

## 6. git status --short

```
 M index.js
 M test/baseline.test.mjs
 M test/helpers/tmp.mjs
?? docs/PHASE1-S1-DESIGN-REVIEW-V2.md
?? docs/PHASE1-S1-DESIGN-REVIEW-V3.md
?? docs/PHASE1-S1-DESIGN-REVIEW-V4.md
?? docs/PHASE1-S1-DESIGN-REVIEW.md
?? docs/PHASE1-S1-EXPERIMENT-REPORT.md
?? lib/memory.js
?? lib/snapshot.js
?? lib/sqlite.js
?? lib/wal.js
?? scripts/experiments/
?? test/index-wiring.test.mjs
?? test/memory.test.mjs
?? test/snapshot.test.mjs
?? test/wal.test.mjs
```

`git diff --stat`：`index.js` +54/−28、`test/baseline.test.mjs` +45/−9、`test/helpers/tmp.mjs` +4/−1。

**未提交、未推送、未打 tag。**

---

## 7. 是否访问过真实数据库

**否。**

| 检查项 | 结果 |
|---|---|
| 打开过 `~/.dsh` / `~/.dsh-meow` | 未访问 |
| 打开过任何真实 `memory.db` | 未打开 |
| 对真实库执行 checkpoint / 恢复 / 写入 / 删除 | 未执行 |
| 测试用的库 | 全部由 `test/helpers/tmp.mjs` 在 `os.tmpdir()` 下创建，路径断言拒绝含 `.dsh` 的路径 |
| 代码中的真实路径硬编码 | 无（`grep` 检查 `C:\Users` / `/root/` / `.dsh/storages` 均无命中；`dshHome()` 只在运行期由宿主环境决定） |

`lib/memory.js` 的 `resolveDb` 只从调用方传入的 `workspace` 派生 `.dsh-meow/memory.db`，并校验 realpath 必须落在 `workspace/.dsh-meow/` 内。它没有任何对固定用户目录的引用。

---

# 八、E1 第一轮核心修复（基于独立审查报告）

审查报告判定 1×CRITICAL / 4×HIGH / 15×MEDIUM / 8×LOW。本轮只修 C-1、H-1、H-2、H-4 与临时目录权限，其余按级别留档。

## 8.1 逐项修复

| 编号 | 原问题 | 修复 | 关键位置 |
|---|---|---|---|
| **C-1** | 注释写「suspect 一律不产出副本（含着 advanced）」，代码只拦 `suspect`；`advanced`（合法 WAL reset）被当正常快照放行 | 新增 `isSnapshotGenerationAcceptable()`，**只接受 `same` 与「`none` + 字节等价证据」**；`advanced` 一律拒绝，reason 改为自解释的 `wal-reset-in-window`（原 `wal-reset` 读起来像成功） | `lib/snapshot.js:259-268, 322-345` |
| **H-1** | `direct` 的「WAL 但 `-wal` 不存在」快路径会创建 `-shm` 与 0 字节 `-wal`（U1a/U1c 实测），违反「源工作区零写入」 | 删除该分支：`tryDirect` 对任何 WAL 库直接返回 `wal-mode-unsupported`。诊断字段 `walAbsentUnverifiable` 随之移除 | `lib/memory.js:310-330` |
| **H-2** | 快照只读 WAL 头，对主库在复制窗口内的变化零探测；无 WAL 时无帧可修复撕裂 | 新增主库窗口探测（`size` / `changeCounter`(offset 24) / `ino` / `dev` / `mtime`）+ **无 WAL 时强制「副本哈希 == 源哈希」**；探测到变化 → `db-changed-in-window`，探测不可行 → `db-window-unverified`；结果以 `proofLevel: 'probe-only' \| 'byte-equality'` 写入诊断与 `snapshot.json` | `lib/snapshot.js:204-263, 347-390`；`lib/wal.js` 的 `readDbHeader` 增返 `changeCounter` / `versionValidFor` |
| **H-4** | 附属文件从不做符号链接校验，`scanWal`/`copyFileSync` 会跟随链接读取任意本地文件 | 新增 `lib/fs-safe.js`：lstat 拒链接 → `O_NOFOLLOW`（POSIX）→ **open 后 fstat 与 lstat 的 (dev, ino) 比对**（Windows 无 `O_NOFOLLOW`，这层是唯一竞态防线）。`memory.js` 在**任何读取之前**先跑 `checkAuxFiles()`。所有读改走已校验 fd | `lib/fs-safe.js`；`lib/memory.js:139-171`；`lib/wal.js` 四个读取函数 |
| 权限 | POSIX 下快照落在 `/tmp` 且走 umask（通常 0755），同机其他用户可读记忆内容 | 目录链（root / key / 实例）显式 `mkdir(0700)` + `chmod(0700)`；文件 `open(0600)` / `writeFile(0600)`。Windows 不断言 POSIX 语义 | `lib/snapshot.js:36-40, 392-410` |

## 8.2 两处必须写清楚的边界

**1）`change counter` 不是证明。** 它只在主库文件被实际写入时递增；WAL 模式下若 checkpoint 只回填了非 page 1 的页，它**不变**。所以：

- 有 WAL：`proofLevel: 'probe-only'` —— 正确性不靠它，靠「世代 `same` ⟹ 帧链完整 ⟹ 重放必然收敛到某个真实提交点」（前缀单调定理）。窗口探测只是额外的免费探测器。
- 无 WAL：`proofLevel: 'byte-equality'` —— 没有帧可修复撕裂，因此必须有「副本哈希 == 源哈希」这条正面证据，`quick_check` 不能替代。

**2）`direct` 只保留非 WAL 路径。** 「WAL 模式下读到主库而不建 shm」在原理上做不到，所以「WAL 快路径」与「零写入」二者只能选一个。选零写入。代价：WAL 库即使 `-wal` 不存在也要走快照（见 §8.4）。

## 8.3 新增/修改的测试

| 用例 | 覆盖 |
|---|---|
| `isSnapshotGenerationAcceptable：只接受 same 与「none + 字节等价」` | 10 条断言，含 `advanced`（两种上下文）、`none` 缺证据、`suspect` 家族、空串 |
| `createSnapshot：世代判定为 advanced 时拒绝，且不留副本` | **C-1 的正面证明**；断言 reason=`wal-reset-in-window`、无残留目录 |
| `createSnapshot：same 场景在注入 judge 下仍然成功` | 确认拒绝不是「无差别拒绝」 |
| `createSnapshot：有 WAL 时记录窗口探测，证明等级为 probe-only` | H-2 有 WAL 分支 |
| `createSnapshot：无 WAL 时必须有字节等价证据，proofLevel 为 byte-equality` | H-2 无 WAL 分支；断言 `snap.dbSha256 === sha(源)` |
| `createSnapshot：复制窗口内主库变大 → db-changed-in-window` | 变化检出 + 不产出副本 |
| `createSnapshot：主库头不可读 → db-window-unverified` | 「探测不可行」与「探测到变化」两类失败分离 |
| `createSnapshot：POSIX 下快照目录 0700、文件 0600` | 权限（win32 跳过并留痕） |
| `readMemory：WAL 模式（-wal 不存在）时 direct 被拒绝，且源目录零变化` | H-1 核心：比对整个 `.dsh-meow` 的**文件集合 + sha256 + size + mtime**，并断言 `-shm`/`-wal` 未被创建 |
| `readMemory：WAL 且 -wal 存在时 direct 同样拒绝` | H-1 另一侧 |
| `readMemory：{−wal,−shm,−journal} 是目录 → aux-not-a-file`（3 例） | 附属文件非普通文件 |
| `readMemory：{−wal,−shm,−journal} 是符号链接 → symlink-aux`（3 例） | H-4；Windows 无文件符号链接权限时退回**目录联接**（junction），`lstat().isSymbolicLink()` 同样为 true，覆盖同一条拒绝分支；并断言未产生任何副本 |

符号链接用例在 Windows 上**真实执行**（用 junction 兜底），不再是 skip。

## 8.4 本轮未修（按报告级别留档）

| 编号 | 内容 | 为何不在本轮 |
|---|---|---|
| H-3 | 快照先于 direct 的顺序导致稳态付 4 遍全库 IO | 与 H-1 直接冲突：WAL 库的「廉价 direct」已不存在，顺序对 WAL 库不再有替代方案。需与 D9′ 一起裁 |
| M-1/2/3/4/6 | `allowedModes` 空数组反转、模式名不校验、顶层 reason 掩盖根因、扩展错误码错配、`maxAgeMs` 不校验类型 | 属归因/入参层，不影响本轮的安全不变量 |
| M-5/M-17 | `noCopyAge` 伪造 `fresh`；`maxAgeMs` 在生产中不可观测 | 依赖 D9′ 产品语义裁决 |
| M-7/M-8/M-9(Windows)/M-10/M-12 | try/finally、清扫竞争、`rootDir` 注入、`page_count` 循环校验 | 下一轮 |
| M-11/M-13 | `readSkipInject` fail-open（继承 v0.1）、`sessionId` 未净化进路径（继承 v0.1） | 改动落在冻结文件或 index.js 既有逻辑，需单独授权 |

## 8.5 新的成本账（必须记）

无 WAL 快照现在要过：复制 → sha256(副本) → sha256(源) → `quick_check` → （无 WAL 则跳过 scanWal）= **3 遍全库读 + 1 遍全库结构检查**。这是 H-2 的直接代价，为「无 WAL 时没有帧可修复撕裂」付的保险费。若日后 H-3 要优化，**不能靠把 `quick_check` 挪到前面来省**，那条路会把保险退回到概率性检出。

---

# 九、E1 第三轮：F-1 ~ F-3 最小安全修复

来源：`E1 第二轮只读安全审查` 判定的 1×HIGH + 2×MEDIUM（放行前必修项）。

## 9.1 F-1 · 目录权限策略（原 HIGH）

**原缺陷**：`ensurePrivateTree` 对 `rootDir / keyDir / 实例目录` 一视同仁地 `chmod 0700`。`mkdirSync` 对已存在目录不报错也不改权限，所以唯一真正生效的动作就是那次 chmod —— 它会**改掉调用方传进来的任何目录**的权限。`rootDir: '/tmp'` 且以 root 运行时，`/tmp` 变 0700。

**修复**：拆成两个函数，三者策略分开。

| 目标 | 是否本次创建 | 处置 |
|---|---|---|
| `rootDir` | 是 | chmod 0700；chmod 失败 ⟹ **删掉自己建的空目录并失败**（`root-chmod-failed`） |
| `rootDir` | 否 | **只校验、绝不 chmod**；非目录 / 符号链接 / 非私有 / 归属不符 ⟹ 失败 |
| `keyDir` | 同上 | 同上（`key-*` 前缀） |
| 实例目录 | 必须 | **独占创建**；已存在即 `snapshot-dir-exists`（不复用、不校验） |

新增判据：

- `root-dir-is-system-temp`：`rootDir` 等于系统临时目录时直接拒绝。这条双平台可判，因此**顺带让「不得改动系统临时目录」这条要求在本机（Windows）也能被验证**。
- `dir-not-owned`：POSIX 下 `st.uid !== process.getuid()` 即拒绝（归属无法确认时按需求拒绝，而不是猜）。
- `dir-not-private` / `dir-not-private-after-chmod`：`mode & 0o077 !== 0`。
- **不再吞错**：原实现的 `try { chmod } catch {}` 是"隔离失效但不报错"，现改为失败路径。

Windows：无 POSIX 位语义，`mode` 只反映只读位，因此**不做位检查、也不 chmod**，隔离依赖 `%TEMP%` 的每用户 ACL —— 这是外部前提，不是本模块的保证，已在注释里写明。

顺带修掉一个同源问题：`workspaceKey` 未净化时可用 `../..` 让 `keyDir` 逃出 `rootDir`。现按 `[A-Za-z0-9_-]` 过滤后截 16 位。

## 9.2 F-2 · 目标文件独占创建（原 MEDIUM）

`copyFdToFile` 的目标端由 `'w'`（`O_CREAT|O_TRUNC`，**跟随符号链接并覆盖**）改为 `'wx'`（`O_CREAT|O_EXCL`）：

- 目标已存在 → `dest-exists`，不覆盖；
- 目标是符号链接 → `dest-is-symlink`（前置 lstat 只为给出精确 reason；POSIX 保证 `O_EXCL` 不跟随链接，那才是原子保障）；
- `snapshot.json` 与 `ok` 改用 `{ flag: 'wx' }`，写入失败 → `publish-failed` 并整目录清理，**ok 永不出现**；
- `.part → 正式名` 的发布统一走 `publishPart()`，目标已存在即失败（原来是裸 `renameSync`，POSIX 下会静默覆盖）。

其余写入点核查：`lib/wal.js` 全只读；`lib/memory.js` 无写；`lib/state.js` 用 tmp+rename 覆盖自己的会话文件（预期行为，本轮不动）；SQLite 在副本目录内自建 `-shm/-wal`（在 0700 独占目录内，可接受）。

## 9.3 F-3 · 世代闸门（原 MEDIUM）

```js
if (verdict === 'same') return walCopied === true          // 新增 walCopied 要求
if (verdict === 'none') return walCopied === false && sourceEqualsCopy === true
return false
```

`same` 但没复制到 WAL 现在被拒绝：`same` 只说明两侧盐值相同，而"撕裂可被重放修复"这一前提要求我们手里确实有那份 WAL。拒绝原因按 verdict 分开，不再共用 `wal-reset`：

| verdict | 拒绝 reason |
|---|---|
| `advanced` | `wal-reset-in-window` |
| `same`（walCopied=false） | `wal-generation-unverified` |
| `none`（缺字节等价） | `wal-absent-without-byte-equality` |
| `suspect` | 各自的原始 reason |
| 未知值 | `wal-generation-<value>` |

`proofLevel` 不再无条件写 `byte-equality`：只有 `sourceEqualsCopy === true` 才允许，否则 `none`；并新增 `consistencyBasis: 'wal-replay' | 'byte-equality'`，明确一致性结论来自哪一侧，避免把探测器误读成证明。

## 9.4 测试

| 组 | 用例 | 平台 |
|---|---|---|
| F-1 | rootDir 是系统临时目录 → 拒绝且不改其权限 | 双平台 |
| F-1 | 已存在非私有 rootDir（0755）→ 拒绝，**权限保持 0755**（核心回归） | POSIX |
| F-1 | 已存在私有 rootDir → 复用成功，权限不变 | 双平台（位断言 POSIX） |
| F-1 | rootDir 是符号链接 → 拒绝 | 双平台（junction 兜底） |
| F-1 | rootDir 是普通文件 → 拒绝，文件不被改动 | 双平台 |
| F-1 | 目录收紧失败 → fail-closed 且删掉空目录 | POSIX |
| F-1 | keyDir 非私有 → 拒绝且不 chmod / keyDir 私有 → 复用成功 | 前者 POSIX，后者双平台 |
| F-1 | workspaceKey 含 `../` 不得逃出 rootDir | 双平台 |
| F-1 | 新建实例目录 0700、文件 0600 | POSIX |
| F-2 | 目标已存在 → `dest-exists`，内容不变 | 双平台 |
| F-2 | 目标是符号链接 → `dest-is-symlink`，不向目标写入 | 双平台 |
| F-2 | 元数据写入失败 → 不发布 ok | POSIX |
| F-2 | 所有失败路径都不得留下带 ok 的目录 | 双平台 |
| F-3 | 纯函数：same/none 的 4 种组合 + advanced/suspect/未知（含 `undefined`/`null`） | 双平台 |
| F-3 | 集成：same 但窗口内 WAL 被移走 → `wal-generation-unverified` | 双平台 |

## 9.5 遗留

1. **5 个 POSIX 用例在 Windows 上跳过，本机从未执行过**（WSL 被安全策略禁用）。它们会在 ubuntu CI 矩阵里跑；在此之前，"已存在非私有 rootDir 不被 chmod"这条核心回归**只有静态论证，没有运行证据**。
2. `rootDir` 不再 `recursive` 创建：调用方传入的嵌套路径若父级不存在，会得到 `root-mkdir-failed`（原先是静默递归创建）。默认路径与全部测试不受影响。
3. 实例目录独占创建后，命名碰撞（`时间戳+6位随机`）会得到 `snapshot-dir-exists` 而非复用——这是有意的行为改变。

---

# 十、E1 第四轮：publishPart 原子不覆盖（link 取代 rename）

## 10.1 原缺陷

```js
// 旧实现
try { pre = lstatSync(finalPath) } catch {}
if (pre !== null) return { ok:false, reason:'dest-exists' }
renameSync(partPath, finalPath)          // ← 窗口
```

`[lstat, rename]` 之间存在真实窗口：窗口内目标被创建，就会被静默覆盖。

**本轮实测推翻了「竞态只在 POSIX」这个假设**：

```
rename -> 已存在的普通文件 : RENAMED(覆盖了)  最终内容=NEW
rename -> 已存在的 junction : FAILED code=EPERM  target内容= []
platform = win32
```

Node 的 `renameSync` 在 Windows 上走 `MoveFileEx + MOVEFILE_REPLACE_EXISTING`，**同样替换**。所以这是双平台缺陷。私有目录（0700 / 每用户 ACL）+ 独占创建的实例目录只**缩小**窗口，不消除它 —— 不能拿它当证明。

## 10.2 修复

```js
linkSync(partPath, finalPath)   // 目标存在必然 EEXIST；不替换、不跟随链接
unlinkSync(partPath)            // 仅在 link 成功后；删的是名字，不是内容
```

| 情形 | 返回 | 处置 |
|---|---|---|
| link 成功、unlink 成功 | `ok:true, partial:false` | 正常 |
| link 成功、unlink 失败 | `ok:true, published:true, partial:true, reason:'unlink-part-failed'` | **保留 finalPath**，写入 `publishWarnings`，ok 标记照写 |
| link 返回 EEXIST | `ok:false, reason:'dest-exists', detail:'link:EEXIST'` | 不覆盖；`.part` 保留 |
| 目标是符号链接 | `ok:false, reason:'dest-is-symlink'` | 不替换链接、不写链接目标 |
| 目标是目录 | `ok:false, reason:'dest-is-directory'` | 目录不动 |
| 文件系统不支持硬链接 | `ok:false, reason:'hardlink-unsupported'` | fail-closed，**不退回 rename** |
| 其它 link 错误 | `ok:false, reason:'link-failed'` | fail-closed |

`HARDLINK_UNSUPPORTED = {EPERM, ENOSYS, ENOTSUP, EOPNOTSUPP, EXDEV}`。刻意不含 `EACCES / EMLINK / EINVAL` —— 那三个是「目录不可写 / 链接数上限 / 参数非法」，同样 fail-closed，但归 `link-failed`，避免把原因说错。`EEXIST` 单独走 `dest-exists`。

`lib/snapshot.js` 的 `renameSync` 已从 import 中移除（不是留着不用，是删掉），确保不存在退回路径。

## 10.3 与「部分成功」有关的语义

`partial:true` 时目录里同时存在 `db` 与 `db.part`（nlink=2，同一 inode）。这是**有效**快照：正式名已就位、内容完整、`ok` 标记照写，`verifySnapshot` 通过。只多一个文件，不回滚、不降级。诊断进 `publishWarnings: [{file, reason, detail}]`，并写入 `snapshot.json`。

## 10.4 本轮未改

- `snapshot.json` / `ok` 仍是 `writeFileSync(..., {flag:'wx'})`（O_EXCL），按要求未动。
- `lib/state.js` 仍用 `renameSync` 写自己的会话状态与日志轮转 —— 那是冻结的 v0.1 文件、且覆盖的是它自己的临时文件（tmp+rename 是预期语义），不在本缺陷范围内。

## 10.5 测试

新增 10 例（`test/snapshot.test.mjs`）：正常发布 / 目标已存在 / 目标为符号链接 / 目标为目录 / 硬链接不支持 / link 抛非预期错误 / `.part` 清理失败 / 抢注 EEXIST / 集成「link 失败不留 ok」/ 集成「unlink 失败快照仍有效」。

其中「抢注 EEXIST」用注入 hook 在 `link` 调用内先创建目标再抛 EEXIST，**这是时序模拟，不是真实并发竞态**——单进程测试无法制造真正的多进程抢占。
