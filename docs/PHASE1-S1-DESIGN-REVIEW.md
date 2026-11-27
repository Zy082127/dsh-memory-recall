# Phase 1 · S1 设计审查：SQLite WAL 一致性快照

| 项 | 值 |
|---|---|
| 仓库 | `Zy082127/dsh-memory-recall` |
| 分支 | `v0.2-dev` |
| 起点 | `a7c2a7509e3328a6c08914596534fb531409df36`（Phase 0 验收提交） |
| 冻结基线 | `v0.1.0-frozen` → `000ecf2febd8c872da3365bdcc6f321a70fe02f9` |
| 本阶段 | Phase 1 / S1 —— 只读设计审查 |
| 审查性质 | 只读。未改业务源码、未连库、未建库、未 checkpoint、未提交 |
| 结论 | **CONDITIONAL PASS**（3 项前置条件，见 §0.2） |
| 日期 | 2026-11-27 |

---

## 0. 结论

### 0.1 一句话

原本 v0.1 的闸门是一个**安全不变量**（"没有 `-shm` 就不开库"），本设计把它降级为**分支路由提示**，另立三条可机器验证的不变量承担安全责任。这样做既解除了 v0.1 的静默失效，又不需要在任何情况下写入源工作区。

### 0.2 判定：CONDITIONAL PASS

设计本身成立、可实现、可测试。放行的前置条件：

| # | 条件 | 为什么阻塞 |
|---|---|---|
| **C1** | U1、U2（§12）必须先用合成库测出来：只读连接 close 时是否可能触发 checkpoint / 删除 `-wal`+`-shm`；只读连接在 `-shm` 存在但不可写时的行为 | 若 close 会 checkpoint，则"插件从不写源库"这条承诺出现缺口，live 分支的连接生命周期设计要改 |
| **C2** | D1–D5（§13）需人工裁决 | 直接影响实现量与默认行为，不宜由我代决 |
| **C3** | 验收判据改为按模式分档（§9.1） | Phase 0 遗留问题：PLAN 第 104 行"hash 与 mtime 完全不变"在 live 模式下**永远不可能通过** |

### 0.3 最重要的一条纠正

任务书第 2 点提醒"不得将 SHM 文件不存在简单理解为没有活跃写入者"——**完全正确，且比预期更严重**：本设计**不把 `-shm` 的存在性用于任何安全推理**。原因见 §4.1：`-shm` 缺失至少存在 4 种"仍有写者"的情形，其中 1 种（`locking_mode=EXCLUSIVE` 下的堆内存 wal-index）连 SQLite 官方文档都没有排除。安全责任改由 §6.2 的三条不变量承担，它们与 `-shm` 无关。

---

## 1. 本轮实际检查的文件与命令（只读证据）

### 1.1 阅读的仓库文件

| 文件 | 行范围 | 读取目的 |
|---|---|---|
| `lib/db.js` | 全 124 行 | 闸门、连接缓存、四层 SELECT、`readSkipInject`、`closeAll` |
| `index.js` | 100–259 | `agent/pre-step` 全链路、`prepend:true` + `await next()` 语义、错误兜底 |
| `test/helpers/tmp.mjs` | 118–145（`createMemoryDb`）、267–273（`walState`） | 现有 fixture 能否构造非 WAL 库 / WAL 残留态 |
| `test/infra.test.mjs` | grep 定位 | 已固化的 WAL 生命周期用例（2 条） |
| `V0.1-FROZEN.md` | 全文（历史轮） | 12 文件清单，确认 `lib/db.js` 属冻结对象 |
| `docs/PLAN-v0.2.md` / `docs/ANALYSIS-v0.2.md` | 相关章节 | S1–S5 定义与 Phase 1 验收判据原文 |

### 1.2 执行的只读命令

```bash
git rev-parse HEAD / main / v0.1.0-frozen^{commit}   # 引用核对
git status --porcelain                               # 写报告前：空
git ls-files                                         # 25 个跟踪文件，无 .db
grep -n "export function (createMemoryDb|walState|snapshotTree|diffTree)" test/helpers/tmp.mjs
node -e "…"                                          # 仅 require('node:sqlite') 取 Object.keys + fs.statSync + fs.statfs
```

### 1.3 只读证明（可复核）

| 断言 | 证据 |
|---|---|
| 未实例化任何 `DatabaseSync` | 本轮所有 `node -e` 只做了 `Object.keys(require('node:sqlite'))`、`process.versions.sqlite`、`fs.statSync`、`fs.statfs`；**没有一次 `new DatabaseSync(...)`** |
| 未连接真实库 | `~/.dsh-meow` 目录 mtime = `2026-11-25 20:28:33`（epoch `1795609713`），远早于本轮 |
| `~/.dsh` 的 mtime 变动已归因 | `2026-11-27 13:50:11` 的变动来自 `~/.dsh/.dshw-usage.json`（DSH 宿主自身用量计量），`find -newermt "-3 minutes"` 只有这两项；与本轮无关 |
| 未对任何库执行 checkpoint | 上一条成立即蕴含：无连接 ⟹ 无 checkpoint |
| 仓库无库文件 | `find . -name "*.db*" -not -path "./.git/*"` → 空 |
| 仓库未被改动（写报告前） | `git status --porcelain` → 空 |
| 读过的 `memory.db` 均为合成夹具 | 仅 `probe/ws/.dsh-meow/memory.db`、`probe/ws2/.dsh-meow/memory.db`（前几阶段自建，1–2 行假数据），且只读了前 32 字节 |

> `~/.dsh-weow` 之类目录不存在；`~/.dsh/storages/` 下无 `memory-recall`，说明插件从未在本机运行过，无运行态文件可被污染。

---

## 2. 当前架构与问题分析

### 2.1 调用链（精确到行）

```
apply(ctx)                                            index.js:63
 ├─ stateDir = <DSH_HOME>/storages/memory-recall        :64
 ├─ meowHome = resolveMeowHome()                        :65
 ├─ 消息工厂自检（import → 可调用 → 真调一次）           :68-98
 ├─ appendRecallLog(stage:'apply')                      :100
 ├─ ctx.effect(() => () => closeAll())                  :120   ← 唯一的连接回收点
 └─ ctx.on('agent/pre-step', handler, {prepend:true})   :122

handler(payload, next):
 ├─ const decision = await next()                       :125   ← 先让下游全部跑完
 └─ 闸门链：
     1) ENABLED / factory.verified                      :128
     2) decision.kind === 'enter'                       :129
     3) signal.aborted                                  :132
     4) origin !== 'subagent'                           :133
     5) 存在 source.kind === 'user' 的消息               :136
     6) workspace / sessionId 非空                       :139-142
     7) checkTrust（fail-closed）                        :147
     8) openReadOnly（本阶段核心）                        :154
     9) readSkipInject（fail-open ⚠）                     :161
    10) 去重：meow injected + 自身 state + deriveMessages :167-183
    11) loadEntries（四层 × SELECT，各自独立事务 ⚠）       :186
    12) plan()（打分/门槛/预算）                          :194
    13) createUserMessage + 契约复检                      :216-223
    14) splice 到最后一条 user 消息之前                    :225-228
    15) writeSessionState → 日志 → 返回                    :231-245
 └─ catch → 记 error，返回原 decision（不抛给宿主）        :246-254
```

`prepend: true` + `await next()` 的组合意味着：**我们的召回发生在 meow 的 pre-step 处理器结束之后**。若 meow 在该处理器内开库并关库，我们看到的一定是"关库后"的文件状态——这正是 `no-shm` 高频出现的机制来源。

### 2.2 v0.1 闸门的实际语义

`lib/db.js:60`：

```js
if (!existsSync(dbPath + '-shm')) return { ok: false, reason: 'no-shm' }
```

注释（`:2-5`）自称"绝不创建 shm / wal"，但同一段承认"打开时会触碰已存在的 `-shm` 的 mtime"。实测（前几轮 `probe/p6.mjs`）：

- 冷启动的只读连接在 WAL 库上**会创建** `-wal` 与 `-shm` 并残留；
- `readOnly: true` 约束的是**事务**，不是**文件创建**。

所以 `:60` 不是"保守的额外检查"，而是**唯一阻止本插件在用户工作区新建文件的装置**。它承担的是安全责任，而非优化责任——这正是它一旦误判就整场静默的原因。

### 2.3 缺陷清单（本轮复核后，按"是否导致静默失效"排序）

| # | 缺陷 | 位置 | 后果 | 级别 |
|---|---|---|---|---|
| C1 | 闸门与第三方连接生命周期强耦合 | `db.js:60` | 首轮 `no-shm` → 整场零召回，无重试、无升级、用户不可见 | P0 |
| C2 | 非 WAL 库与"无活跃连接"共用 `no-shm` 一个 reason | `db.js:60` | 两种根因同一条日志，无法诊断 | P0 |
| C3 | 连接缓存永不失效 | `db.js:56-57` | 库被重建/替换后继续读旧 inode | P0（S2） |
| C4 | `readSkipInject` fail-open | `db.js:104-111` | `catch → false`，库读不出时把"用户要求停止"当成"未停止"→ 违背显式指令 | P0 |
| C5 | 打开与 `-shm` 检查之间 TOCTOU | `db.js:60→63` | 检查通过后 shm 被删 → `open-failed`，同样无兜底 | P1 |
| C6 | 缓存键未规范化 | `db.js:17,56` | `C:\X` 与 `C:/X` 各建一条连接 | P2 |
| C7 | 符号链接库被硬拒 | `db.js:45,54` | `.dsh-meow` 为符号链接时永久 `db-outside-workspace` | P2 |
| C8 | `loadEntries` 全有或全无 | `db.js:84` | 单层缺列 → 四层全弃 | P1（Phase 2） |
| C9 | 四层读取不共享事务 | `db.js:79-99` | WAL 下四层可能来自四个不同快照 | P1（本轮顺手可修） |
| C10 | 静默不可观测 | `state.js:47` | 所有 skip 只进 `recall.log` | P0（S5） |

本轮 S1 负责 **C1、C2、C5、C9**，并为 C3（S2）、C4（S2）、C10（S5）留出接口。

### 2.4 一个必须写进文档的悖论

`PLAN-v0.2.md:104` 的验收判据是：

> 跑完一轮 recall 后，工作区目录树的 **hash 与 mtime 完全不变**（证明零写入）。

这三条原因使它在 live 模式下**结构性不可能通过**：

1. 打开已存在的 `-shm` 会更新其 mtime（`db.js:4-5` 自己承认）；
2. meow 的写者本身在改 `-wal` 与主库；
3. 断言窗口内宿可能仍在写 `.dsh-meow/sessions/*.json`。

**这不是 bug，是判据写错了。** 修正方案见 §9.1。

---

## 3. WAL 生命周期：三个文件到底在做什么

### 3.1 三个文件的职责（官方原文）

| 文件 | 职责 | 生命周期 |
|---|---|---|
| `memory.db` | 主库。checkpoint 把 WAL 的页**写回**这里 | 持久 |
| `memory.db-wal` | "roll-forward journal that records transactions that have been committed but not yet applied to the main database"（`walformat.html` §1.2） | 只要有连接打开就存在 |
| `memory.db-shm` | wal-index（`mxFrame`、`nBackfill`、锁矩阵）。**不放页数据，只放索引与锁** | 随连接存在；崩溃可能残留 |

关键原文（`wal.html` §4）：

> The WAL file exists for as long as any database connection has the database open. Usually, the WAL file is deleted automatically when the last connection to the database closes. **However, if the last process to have the database open exits without cleanly shutting down the database connection, or if the SQLITE_FCNTL_PERSIST_WAL file control is used, then the WAL file might be retained on disk after all connections to the database have been closed.** The WAL file is part of the persistent state of the database and should be kept with the database if the database is copied or moved. **If a database file is separated from its WAL file, then transactions that were previously committed to the database might be lost, or the database file might become corrupted.** The only safe way to remove a WAL file is to open the database file using one of the sqlite3_open() interfaces then immediately close the database using sqlite3_close().

这段话直接给出两条设计约束：

1. **复制必须带上 `-wal`**（否则"已提交事务可能丢失，或库可能损坏"）——这否定了"只复制主库"的 B 方案；
2. **不允许我们替用户删 WAL**，唯一安全删除方式是让 SQLite 自己 open→close。

### 3.2 五个状态与迁移

| 状态 | 磁盘证据 | 谁造成 | 本设计走哪条路 |
|---|---|---|---|
| **S0 无库** | 无 `memory.db` | 未初始化 | `missing-db`，跳过 |
| **S1w 写者活跃** | `-wal` 有、`-shm` 有 | meow 持有连接 | **live**（证明性最强） |
| **S2c 全部关闭（已 checkpoint）** | 无 `-wal`、无 `-shm`、db 自洽 | 最后一个连接 close | **snapshot**（只复制 db） |
| **S3x 崩溃残留** | `-wal` 有、`-shm` 无 | 进程被杀 | **snapshot**（复制 db + wal） |
| **S4d 非 WAL** | 无 `-wal`、无 `-shm`，`hdr[18]==1` | meow 未启 WAL | **direct**（只读打开，零副作用） |
| **S5j 非 WAL + 热日志** | `-journal` 非空 | 崩溃于事务中 | `journal-hot`，fail-closed（D2） |

状态判定**只需要读文件头与目录项，不需要连库**：

```
memory.db 前 32 字节：
  [0..16)  "SQLite format 3\0"
  [18]     file format write version：1 = legacy(rollback)，2 = WAL   ← 分支主判据
  [19]     file format read version
  [28]     in-header 数据库页数
```

实测（既有合成夹具，只读 32 字节）：

```
probe/ws/.dsh-meow/memory.db    magic="SQLite format 3"  hdr[18]=2  hdr[19]=2  pagecount=2
probe/ws2/.dsh-meow/memory.db   magic="SQLite format 3"  hdr[18]=2  hdr[19]=2  pagecount=3
```

### 3.3 checkpoint 到底改了什么（这决定了所有竞态）

三条官方原文决定了竞态的形态：

> **`wal.html` §3.1**：SQLite will automatically checkpoint whenever a COMMIT occurs that causes the WAL file to be 1000 pages or more in size, **or when the last database connection on a database file closes**.

> **`wal.html` §6**：The checkpoint **does not normally truncate the WAL file** (unless the journal_size_limit pragma is set). **Instead, it merely causes SQLite to start overwriting the WAL file from the beginning.** When the last connection to a database closes, that connection does one last checkpoint and then deletes the WAL and its associated shared-memory file.

> **`fileformat2.html` §4.4**：At the start of the first new write transaction, the WAL header salt-1 value is incremented and the salt-2 value is randomized. **These changes to the salts invalidate old frames in the WAL that have already been checkpointed but not yet overwritten, and prevent them from being checkpointed again.**

由此得到三条工程含义：

1. **WAL 文件不会变小**。reset 是"从头覆写"而非截断 ⇒ `wal.size` 恒定而内容全变是常态 ⇒ **只比 size 的指纹会完全失效**（必须比 mtimeNs + 校验和/salt）。
2. **"WAL 里有多少已回填"这个信息只存在于 `-shm`**。文件层面无法得知。见 §4.3。
3. **reset 之后旧帧自动失效**（salt 不匹配），这是 WAL 的自我保护机制，也是我们"失败模式是陈旧而非损坏"的根据。

### 3.4 一个决定性的实现细节：恢复时 `nBackfill` 被清零

`walformat.html` §3（Recovery）原文：

> Recovery works by doing a single pass over the WAL, from beginning to end. The checksums are verified on each frame of the WAL as it is read. **The scan stops at the end of the file or at the first invalid checksum.** The mxFrame field is set to the index of the last valid commit frame in WAL. […] **Since the recovery procedure has no way of knowing how many frames of the WAL might have previously been copied back into the database, it initializes the nBackfill value to zero.**

这一句是整个快照方案的**地基**：

> 恢复会**从第 1 帧开始重放全部帧**，而不是"接着上次的位置继续"。

推论（§6.2 不变量的来源）：**主库镜像里被 checkpoint 写坏的页，只要在 WAL 中有对应帧，重放就会覆盖它。** 因此"撕裂的主库镜像 + 完整的同世代 WAL"重放后是正确状态；只有当 WAL **不覆盖**那块撕裂（即 WAL 世代在两次复制之间被 reset）时才会产出混杂状态。

---

## 4. 三个判定命题

### 4.1 命题一：「`-shm` 不存在 ⟹ 没有活跃写入者」

**判定：在 WAL 协议上大致成立，但存在至少 4 个反例，因此不足以作为安全不变量。**

| 反例 | 机制 | 能否用代码消除 |
|---|---|---|
| **R-a 非 WAL 库** | rollback 模式**从不产生 `-shm`**；写者持 `RESERVED`/`EXCLUSIVE` 锁，把原始页写进 `-journal`，主库处于半更新状态 | 可以：先读 `hdr[18]`，`1` 就走 direct 分支 |
| **R-b `-shm` 被第三方 unlink** | POSIX 允许 unlink 仍被 mmap 的文件；Windows 上是 delete-pending（目录项消失、句柄有效） | 不能，只能靠指纹 + 复核发现异常 |
| **R-c 刚 open 尚未触页的连接** | SQLite 惰性读页；构造连接后、第一条语句前可能尚未创建 `-shm` | 不能（窗口极短） |
| **R-d `-wal` 已建、`-shm` 未建的窗口** | 写者先建 `-wal`，再附着 wal-index | 不能（窗口极短） |
| **R-e `locking_mode=EXCLUSIVE` 下的堆内存 wal-index** | `walformat.html` §3 提到 "private heap-memory ersatz WAL-index"；该机制用于 wal-index 不可写时。是否可能出现在**写者**侧，本轮无法确认（见 U3） | 不能，需实测/读 `wal.c` |

**因此本设计不把 `-shm` 写入任何安全证明。** `-shm` 只用于**路由**：有 `-shm` 时倾向走 live（因为此时 live 是 SQLite 自己保证一致的，且不必复制整库）；无 `-shm` 时走快照分支，**但快照分支自身必须独立成立**（§6.2）。

这个降级带来一个意外好处：即使 R-a～R-e 全部真实发生，最坏结果只是"选错了分支"，而选中的分支仍会用自己的不变量把住一致性——**路由错误不会升级为数据错误**。

### 4.2 命题二：「复制 db + wal ⟹ 一致性」

**判定：不能无条件保证；给出充分条件后可以保证。**

#### 反证：为什么无条件不成立

设复制 db 的窗口为 `[t0,t1]`，复制 wal 为 `[t2,t3]`，`t1 < t2`。

| 交错 | 产出 | 判定 |
|---|---|---|
| 仅提交（写者 append 帧，不动主库） | db@t0 + wal@t3 | ✅ 一致（重放到最后一个有效提交帧） |
| checkpoint 完成并 reset WAL（发生在 `[t0,t1]` 内） | **撕裂的 db** + 新一代 wal（不含旧帧） | ❌ **混杂，且不可检测** |
| checkpoint 完成并 reset（发生在 `[t1,t2]` 之间） | db@t0（旧世代回填点）+ 新世代 wal | ❌ **缺帧混杂**（见下） |
| 整库被替换（rename / `VACUUM INTO` 覆盖） | 新库 + 旧 wal 或反之 | ❌ 身份错位 |
| wal 被删除 | db@t0 + 无 wal | ⚠ 若 db@t0 未含全部提交 ⇒ 静默丢事务 |

第二条要特别说明：`db@t0` 不是"某个提交点"，而是"某个回填进度点"。WAL 模式下**主库单独看从来不是一致的**，它只在"与同世代 WAL 合并后"才一致。因此世代不能断。

#### 证明：充分条件

记：

- `F_db(t)` = 主库在 t 时刻的字节内容；
- `G(t)` = WAL 世代 = (salt-1, salt-2, checkpoint-seq)；
- `DB₀` = 我们在 `[t0,t1]` 复制到的主库镜像。

**不变量 I1（镜像非撕裂）**：`[t0,t1]` 内主库指纹（size, mtimeNs, ctimeNs, ino, dev）不变。
> 由 `wal.html` §2.2/§6，主库字节只可能被 checkpoint 修改。I1 ⟹ 窗口内无 checkpoint 落盘 ⟹ `DB₀ = F_db(t)` 对某个单一 t 成立（点时刻镜像，非半旧半新）。

**不变量 I2（世代连续）**：`G(t1) === G(t3)`，或 `t0` 时不存在 WAL（记 `G=NONE`）且 `t0` 前主库已完成全量回填。
> 由 §3.3，`G` 只在 reset 时变化，reset 只发生在"整个 WAL 已回填并 sync 且无读者"之后。I1 已排除窗口内的全量回填，故 I2 只需防"t0 之前刚完成回填、reset 恰落在窗口内"——用复制前后各读一次 WAL 头（32 字节）即可判定，成本 O(1)。

**不变量 I3（WAL 自校验）**：`fileformat2.html` §4.1 —
> A frame is considered valid if and only if … the salt-1 and salt-2 values in the frame-header match salt values in the wal-header … the checksum values … exactly match the checksum computed consecutively on the first 24 bytes of the WAL header and the first 8 bytes and the content of all frames up to and including the current frame.

> 尾部被截断/写了一半的帧必然校验失败 ⇒ 扫描停在最后一个有效提交帧 ⇒ 结果是"较旧但完全一致"的状态，**不是**损坏。

**定理**：若 I1 ∧ I2 ∧ I3 成立，则"`DB₀` + 所复制的 WAL"经 SQLite 恢复后，等于该 WAL 最后一个有效提交帧所定义的数据库状态。

**证明要点**：由 I2，`DB₀` 的世代与 WAL 同世代（或 `DB₀` 已完成全量回填）；由 §3.4，恢复从第 1 帧重放全部帧，`nBackfill` 置 0；任何被 checkpoint 写进 `DB₀` 的页在 WAL 中都有对应帧，重放时按顺序被覆盖为其在 WAL 中的最后版本；未被 checkpoint 写过的页不含任何 WAL 帧的内容，无需修正。由 I3，超出一个有效提交帧的内容被丢弃。故最终状态 = 最后一个有效提交帧的状态。∎

**由此得到失败模式的排序（关键）**：

> 满足 I1 时，所有竞态的最坏结果都是**陈旧（少召回几条）**，不会产生**混杂（读到从未存在过的状态）**。
> 唯一能产生混杂的路径是 I1 被打破（复制期间 checkpoint 落盘）且 I2 同时被打破（世代 reset）。两者都需要"复制窗口内完成一次全量回填"，而全量回填必然修改主库字节 ⇒ I1 必被指纹捕获。

这就是"**指纹不是为了新鲜度，而是为了正确性**"的严格表述。

### 4.3 命题三：「如何判断 WAL 是否已 checkpoint」

**判定：在文件层面不可判定，且本设计不需要判定。**

- 只有 `-shm` 的 `nBackfill` 记录了回填进度（`walformat.html` §2.1.2）；
- 恢复过程会**故意**把 `nBackfill` 清零（§3.4 原文），说明"已回填多少"是**不可持久化、不可重建**的信息；
- `walformat.html` §2.1.1 的唯一可判定关系是：`mxFrame == nBackfill` ⟹ 全部已回填——但这需要读 `-shm`，而 `-shm` 在快照分支里本来就不存在。

**为什么不需要判定**：因为恢复从第 1 帧重放（§3.4），"已回填"与"未回填"对最终结果没有影响——重放是幂等的。我们要判定的不是"回填了多少"，而是 **"世代有没有断"**（I2），那只需要 32 字节的 WAL 头。

**顺带的诊断价值**：`mxFrame`、`nBackfill`、`checkpoint sequence number`、`salt` 可以写进 `recall.log` / `status.json`，用于回答"这轮为什么不能召回"。这是 S5 的数据源。

---

## 5. 快照方案比较

### 5.1 候选清单与判定

| 方案 | 一致性 | 对源库的副作用 | 成本 | 限制（官方依据） | 判定 |
|---|---|---|---|---|---|
| **A. live 读事务** | **强**（SQLite 保证 mxFrame 快照） | 需 `-shm` 存在且可写；写入读标记；不新建文件 | 近零 | `wal.html` §1 第 4 条：只读 WAL 库需要 `-shm` 存在或目录可写或 `immutable` | ✅ **主路径（有 shm 时）** |
| **B. 仅复制主库** | 弱 | 零 | 低 | `wal.html` §4 明文：库与 WAL 分离 ⟹ 已提交事务可能丢失、库可能损坏 | ❌ 否定 |
| **B′. 复制 db + wal，副本 RW 打开** | **条件强**（I1∧I2∧I3） | 零（副本在 tmpdir） | 一次全库拷贝（可缓存） | 需自己实现指纹/世代/发布/fail-closed | ✅ **主路径（无 shm 时）** |
| **C. `immutable=1`** | 有写者时静默错误 | 零 | 零 | Node 侧无 URI 入口（§5.3） | ❌ 不可用 |
| **D. `sqlite.backup()`** | **强**（官方保证一致快照） | 需先建立源连接 ⟹ WAL 库上会创建 `-shm` | 全库页拷贝，可分批 | 外部写入会**重启**备份，持续写入下可能永不收敛 | ⚠ 仅在"已有 shm"时可用，而那时 live 更便宜 ⇒ **本阶段不采用** |
| **E. `VACUUM INTO`** | 强 | 需**读写**连接源库 ⟹ 创建 wal/shm | 全库重写 | 需写权限 | ❌ 副作用大于收益 |
| **F. `.dump` / shell 重放** | 强 | 同 D | 极慢，需外部二进制 | 本机无 `sqlite3` CLI | ❌ |
| **G. 常驻读写连接"保活" shm** | 强 | **创建 wal/shm** | 零 | — | ❌ 正面违反承诺 |
| **H. `sqlite3_rsync`** | 强 | 需源连接 | 需外部工具 | 不在 Node 生态内 | ❌ |

### 5.2 为什么 `backup()` 最终没有位置

`backup()` 的能力是真的（Node 22.16+ / 23.8+ 导出，见 §7），官方保证也最强：

> The effect of completing the backup call sequence is to make the destination a **bit-wise identical copy of the source database as it was when the copying commenced**. (The destination becomes a "snapshot.") —— `backup.html` §1

> Whether or not the backup process is restarted as a result of writes to the source database mid-backup, **the user can be sure that when the backup operation is completed the backup database contains a consistent and up-to-date snapshot of the original.** —— `backup.html` §3.1

但它有一个无法绕过的前置条件：**`sourceDb` 必须是已打开的 `DatabaseSync`**（Node 文档原文：`sourceDb` `<DatabaseSync>` The database to backup. **The source database must be open.**）。在 WAL 库上打开连接就要 `-shm`——若 `-shm` 不存在，SQLite 会**创建**它（`wal.html` §1 第 4 条：需要 `-shm` 存在**或目录可写以便创建**）。于是：

- 有 `-shm` 时：`backup()` 可用，但 **live 读事务已经能拿到同样的强一致性快照，且不需要复制整库**；
- 无 `-shm` 时：`backup()` 会制造 `-shm`，**违反零写入**。

⇒ 两个分支都用不上它。记录在案，并保留特性探测，未来若出现"需要在有写者时离线导出整库"的需求可再启用。

### 5.3 为什么 `immutable=1` 不可用（Node 侧限制）

Node v22 文档全文检索 `immutable` / `SQLITE_OPEN_URI` / URI 文件名：**零命中**。`path` 只描述为 "should be a file path" 或 `':memory:'`。没有打开标志入口 ⇒ 无法可靠启用 `immutable`。

而且即便能用，它要求"库确实不可变"，有写者时会读到**撕裂页且不报错**（比读不到更危险）。**双重理由否定。**

---

## 6. 推荐架构

### 6.1 决策树（三分支）

```
openSnapshot(workspace)
│
├─ 0. 路径安全（沿用 v0.1，reason 不变）
│    lstat → 符号链接? → symlink-db
│    realpath → 不在 <ws>/.dsh-meow/ 下? → db-outside-workspace
│    不存在? → missing-db
│
├─ 1. 读 32 字节文件头（纯 fs，不连库）
│    magic ≠ "SQLite format 3" → bad-header
│    hdr[18] === 1 → 【direct 分支】
│    hdr[18] === 2 → 继续
│
├─ 2. 路由：-shm 是否存在（**提示，非安全判据**）
│    exists(shm) === true  → 【live 分支】
│    exists(shm) === false → 【snapshot 分支】
│
└─ 3. 兜底：任何异常 → skip（fail-closed），绝不放行部分结果
```

| 分支 | 触发 | 动作 | 一致性来源 | 写副作用 |
|---|---|---|---|---|
| **live** | WAL 且 `-shm` 存在 | `DatabaseSync(readOnly)` + `BEGIN DEFERRED` → 四层 + `dream_skip` → `COMMIT` | SQLite 的 mxFrame 快照（`fileformat2` §4.5 原文："as long as the reader uses its original mxFrame value and ignores subsequently appended content, the reader will see a consistent snapshot of the database from a single point in time"） | 可能写 `-shm` 读标记；**不新建文件、不改主库、不改 wal** |
| **snapshot** | WAL 且无 `-shm` | 复制 db（+wal）→ tmpdir → 副本 RW 打开让 SQLite 恢复 → 校验 → 读 → 删 | I1∧I2∧I3（§4.2 定理） | **零**（全部写落在 tmpdir） |
| **direct** | `hdr[18]===1` | `DatabaseSync(readOnly)` + `BEGIN DEFERRED` 直接读 | rollback 模式的共享锁 | **零**（干净库上只读打开不建任何文件） |

**live 失败不降级为 snapshot**（与前几轮方案的关键差异）：`-shm` 存在意味着可能有写者，此时复制不安全。live 打开失败就 `live-open-failed:<code>` 跳过，下一轮再试。

### 6.2 三条安全不变量（这是本设计的核心，与 `-shm` 无关）

| # | 不变量 | 如何机器验证 | 违反时 |
|---|---|---|---|
| **I1** | 主库镜像非撕裂 | 复制前后各一次 `statSync(...,{bigint:true})`，比 `size/mtimeNs/ctimeNs/ino/dev` | `snapshot-unstable`，重试 1 次，仍不等则跳过 |
| **I2** | WAL 世代连续 | 复制前后各读 32 字节 WAL 头，比 `salt1/salt2/ckptSeq`；`t0` 无 WAL 时记 `NONE` 并视为通过 | `snapshot-wal-reset`，跳过 |
| **I3** | 恢复终止于有效提交帧 | 副本 `PRAGMA quick_check` + 四表存在 + `page_count === lastCommitFrame.dbSize` | `snapshot-corrupt` / `snapshot-boundary-mismatch`，删副本、跳过 |

**为什么不是"看 `-shm` 判断有没有写者"**：因为那是一个**不可证伪的负命题**（无法证明"没有"）。改成三条正向可验证的不变量后，每条都能在测试里被构造成红/绿，且不依赖对 meow 行为的任何假设。

### 6.3 事务边界校验（可证明，不依赖时间戳）

依据 `fileformat2.html` §4 帧头 offset 4：

> For commit records, the size of the database file in pages after the commit. For all other records, zero.

实现方式（纯 JS，40 行，零 SQLite 依赖）：

```
scanWal(buf) → { ok, salt1, salt2, ckptSeq, pageSize, validFrames,
                 lastCommitFrame, dbPagesAtLastCommit, truncatedTail }
  - 校验 WAL 头 32 字节（magic 0x377f0682/0x377f0683）
  - 逐帧（24B 头 + pageSize 数据）链式累积校验和：
        s0 += x(i) + s1;  s1 += x(i+1) + s0        （官方 §4.2 伪码）
  - 遇 salt 不匹配或校验和不符 → 停（= SQLite 的 §3 恢复规则）
  - 记录最后一个 dbSize ≠ 0 的帧 = lastCommitFrame
```

用途（三处，全部是"验证"而非"决策"）：

1. **复制前**：记录 `salt1/salt2/ckptSeq`（I2 的基线），并得知 WAL 是否含有效提交帧；
2. **复制后**：重扫副本，确认 `dbPagesAtLastCommit` 与"副本恢复后的 `PRAGMA page_count`"**相等**（I3 的强形式）；
3. **诊断**：`status.json` 里写 `{generation, validFrames, lastCommitFrame, truncatedTail}`，出问题时能直接看出是"WAL 本来就空"还是"尾部被截断"。

> 该扫描器必须与 SQLite 的判定**逐帧一致**，因此在测试里用"故意破坏第 N 帧"的夹具双向对照（§9.3 T-B6）。

### 6.4 两阶段发布（防"看起来有效"的残骸）

```
<tmpdir>/memory-recall/<sha256(realpath)[:16]>/<epochMs>-<rand>/
  ├─ db.part          ← 复制中（扩展名 .part，永不被当作有效副本）
  ├─ wal.part
  ├─ db / db-wal      ← 校验通过后 rename 而来（原子发布）
  ├─ snapshot.json    ← {fingerprint, generation, boundary, mode, createdAt}
  └─ ok               ← 空文件，最后创建；无此标记的目录一律视为无效
```

规则：

1. **复制只写 `.part`**；校验通过才 `rename` 为正式名，最后写 `ok` 标记；
2. 打开副本前必须先看到 `ok`，否则视为残骸 → 直接删；
3. 进程被杀留下的 `.part` 与无 `ok` 目录，由**下次启动清扫**（超过 24h 或同 realpath 下无 `ok`）；
4. `0700` 目录 / `0600` 文件（副本是完整记忆库；Linux `/tmp` 是 1777，默认权限等于公开给同机用户）；
5. 删除失败（Windows 上映射未释放）→ 重试 3 次（50ms 间隔）→ 仍失败则保留并记 `cleanup-deferred`，**不抛**。

### 6.5 副本为什么要 **RW** 打开

两个理由：

1. WAL 恢复需要写 `-shm`（`walformat.html` §3：wal-index 不可写时会退化为私有堆索引，但那条路是给"库里本来没有 shm"的读者用的，行为更复杂）；
2. `readOnly: true` + 非空 `-wal` 在部分平台直接 `SQLITE_CANTOPEN` / `SQLITE_READONLY_RECOVERY`。

副本在 tmpdir，写多少都是我们的地盘。这也是"**永不修复源库，只修复副本**"这条原则的落点。

### 6.6 与 S2 的边界（本轮不实现）

S1 定义契约，S2 做缓存：

```ts
openSnapshot(workspace, deps?) →
  | { ok: true,  mode: 'live'|'snapshot'|'direct', conn, path, fingerprint, generation, boundary, release() }
  | { ok: false, reason: ReasonCode, detail?: string }
```

- `release()` 是 S1 必须提供的（live 分支关连接 / snapshot 分支删目录）；S1 内部**不维护跨轮缓存**，保持 v0.1 的"进程内单连接"行为不变（最小改动）；
- `fingerprint` / `generation` / `boundary` 三个字段是给 S2 做失效判断的输入，S1 只负责**生成**，不复用；
- S2 引入缓存后，复用条件 = `fingerprint` 全等（含 `ino`/`dev`），这一条已由 §5.3 的字段集保证可判。

---

## 7. Node 22 / 24 能力矩阵（实测 + 文档）

| 能力 | Node 22.22.2（本机实测） | Node 24 | 引入版本 | 本设计怎么用 |
|---|---|---|---|---|
| `node:sqlite` | ✅ 无需 flag | ✅ | 22.13 起无需 flag / 22.5 引入 | 必须 |
| SQLite 引擎版本 | **3.51.2**（`process.versions.sqlite`） | 同代 | — | — |
| `DatabaseSync` / `StatementSync` | ✅ | ✅ | 22.5 | 必须 |
| `constructor{ readOnly }` | ✅ | ✅ | 22.5 | live / direct 分支 |
| `constructor{ timeout }` | ✅ | ✅ | **22.16** / 24.0 | 替代 `PRAGMA busy_timeout`（更可靠：设置发生在 open 阶段） |
| `constructor{ open:false }` + `.open()` | ✅ | ✅ | 22.5 | 可选：先判定再开 |
| **`sqlite.backup()`（模块级）** | ✅ `typeof === 'function'`，`length === 2` | ✅ | **22.16.0** / 23.8.0 | 本阶段**不采用**（§5.2），但保留特性探测 |
| `DatabaseSync.prototype.backup` | ❌ 不存在 | ❌ | — | 上一轮误判点：能力在**模块级**，不在原型上 |
| URI 文件名 / `immutable=1` | ❌ 文档零记载，无打开标志入口 | ❌ | — | **不可用** |
| `fs.statSync(p,{bigint:true})` → `mtimeNs/ctimeNs/ino/dev` | ✅ 全部 `bigint` | ✅ | 12.10+ | 指纹（I1）主依据 |
| `fs.statfs` | ✅ `function` | ✅ | 18.15+ | 复制前判剩余空间 |
| `PRAGMA quick_check` / `page_count` | ✅（普通 SQL） | ✅ | — | I3 校验 |
| 模块稳定性 | 1.1 Active development | **1.2 Release candidate** | — | 需 `lib/sqlite.js` 适配层 |

**硬约束三条**：

1. **必须特性检测**：`timeout` 与 `backup()` 都是 22.16 才有。写法 `typeof sqlite.backup === 'function'`，缺失时走降级路径并记 `degraded:no-backup-api`（本阶段用不到，但适配层要留）。
2. **`engines` 应写 `>=22.16.0`**（当前 `package.json` 在冻结清单内 → Phase 3 改，本轮仅记录）。
3. **收敛到 `lib/sqlite.js`**：稳定性 1.1/1.2，API 可能改名（`backup` 从 22.16 到 24 就经历了 path 支持 `Buffer`/`URL` 的变化），`require('node:sqlite')` 只允许出现在这一个文件里。

---

## 8. 并发与异常场景

### 8.1 十二个场景 × 本设计的响应

| # | 场景 | 走哪条路 | 结果 | 依据 |
|---|---|---|---|---|
| 1 | 写者活跃且 `-shm` 在 | live | 一致快照 | `fileformat2` §4.5 mxFrame |
| 2 | 写者刚建 `-wal`、`-shm` 未建（R-d） | snapshot | 复制 db+wal；db 未被写（写者此时只写 wal）⇒ I1 成立；重放到最后有效提交帧 ⇒ 一致 | §4.2 |
| 3 | checkpoint 与复制同时发生 | snapshot | 主库字节变化 ⇒ **I1 破** ⇒ 丢弃重试 ⇒ 仍变则跳过（不产出混杂） | §4.2 |
| 4 | 最后连接关闭（触发 checkpoint + 删 wal/shm） | snapshot | 主库变化 ⇒ I1 破；或 wal 消失 ⇒ I2 破 ⇒ 丢弃 | §4.2 |
| 5 | WAL reset（salt 轮换）落在窗口内 | snapshot | I2 破 ⇒ `snapshot-wal-reset` | `fileformat2` §4.4 |
| 6 | 库被 rename 覆盖 / `VACUUM INTO` | snapshot | `ino`/`dev` 变化 ⇒ I1 破 | §5.3 |
| 7 | 复制中进程被杀 | — | 只留 `.part`，无 `ok` 标记 ⇒ 下次启动清除，永不误用 | §6.4 |
| 8 | 磁盘空间不足 | snapshot | 复制前 `statfs` 预检；`ENOSPC` → 删部分文件 → `snapshot-copy-failed:ENOSPC` | §6.4 |
| 9 | WAL 尾部有半帧（崩溃残留） | snapshot | WAL 校验和失败 ⇒ 停在最后有效提交帧 ⇒ 一致但略陈旧 | `walformat` §3 |
| 10 | 库超大（> 上限） | snapshot | `snapshot-too-large`，**不复制**（先 `stat` 再决定） | §6.4 |
| 11 | `-shm` 在检查后被删（C5 TOCTOU） | live | 打开可能 `open-failed` ⇒ 跳过；或 SQLite 自行建 shm ⇒ **需要 I2' 检测**（见下） | U2 |
| 12 | 网络文件系统 | 全部 | WAL 在 NFS 上不受支持（`wal.html` §1 缺点第 1 条："WAL does not work over a network filesystem"）⇒ 无法检测，只能文档化 | 风险 R6 |

**场景 11 的补丁（live 分支的"零新建"复核）**：打开连接后立刻 `existsSync(shm)` 再看一次。若打开前不存在、打开后存在 ⇒ 我们**创建**了 shm ⇒ 立即 `close()` 并把该情况记为 `live-created-artifact`（**不删除**，删除可能伤到 meow 的活连接）。这是"零写入"承诺的一个已知窄缝，必须写进 README 而不是隐藏。

### 8.2 live 分支的连接生命周期（与 v0.1 的差异）

v0.1 把连接缓存到进程结束（`db.js:56-57`、`closeAll` 只在 `ctx.effect` 卸载时调用）。这带来一个此前未记录的副作用：

> `wal.html` §4：The WAL file exists **for as long as any database connection has the database open**.

即：**只要我们不关连接，meow 的"最后连接关闭 → checkpoint + 删 wal/shm"就永远不会发生**。这解释了 v0.1 的"要么整场好、要么整场坏"双峰行为——首轮成功即"撑住"了 `-shm`，此后每轮都能命中缓存；首轮失败则永远没有第二次机会。

本设计的选择：**S1 保持这一行为不变**（不推翻现有架构），只补两件事：

1. 每轮读取包在 `BEGIN DEFERRED … COMMIT` 内（修 C9，消除四层跨快照）；
2. live 打开失败时不再永久放弃，改为每轮重试（修 C1 的一半）。

连接是否应该在空闲时主动关闭，交由 S2 决定（涉及"是否愿意影响 meow 的 checkpoint 时机"这个价值判断，见 D3）。

---

## 9. 测试用例设计

> 全部基于 `os.tmpdir()` 合成库，不接触真实数据。本轮**只设计不执行**。

### 9.1 先修判据：验收按模式分档（C3）

| 模式 | 应断言 | 不应断言 |
|---|---|---|
| **snapshot** | `diffTree` 为空（无新增/删除/内容变化）——**这才是真正的零写证据** | mtime（副本在 tmpdir，源目录根本不该被动） |
| **live** | 不新增 `-wal`/`-shm`（若原本不存在）；主库 `sha256` 不变；`-wal` 内容允许变（写者在写） | **mtime 不变**（打开即触 shm mtime，`db.js:4-5` 自认） |
| **direct** | `diffTree` 为空 | — |

### 9.2 fixture 需要补的三个能力

```js
createMemoryDb(path, { journalMode: 'delete' })  // 现硬编码 WAL（tmp.mjs:121），无法构造非 WAL 库
walResidue(path, targetDir)                      // 连接开着时把 db+wal 复制出去 → 崩溃残留态（目标无 shm）
scanWal / fingerprintOf                          // 与生产端同一实现，避免"测试自证"
```

> 第三条最重要：**测试与生产必须共用同一个指纹/扫描函数**，否则用例全绿而线上误判。

### 9.3 用例清单（32 条，标 ★ 者为判别性用例）

#### A. live 分支（7）

| # | 用例 | 构造 | 断言 |
|---|---|---|---|
| A1 | 正常读取 | 写连接开着 | `mode:'live'`，四层行数与写入一致 |
| A2 | 事务内一致 | 写连接在两轮之间提交 | 同一轮内四层 `updated_at` 最大值来自同一提交点 |
| A3 | 不新建文件 | 打开前后 `walState` | `wal/shm` 存在性不变 |
| A4 | 主库字节不变 | 前后 `sha256(memory.db)` | 相等 |
| A5 ★ | 打开前 shm 被删 | `unlinkSync(shm)` 后再开 | 不得转为复制；返回 `live-open-failed:*` 或 `live-created-artifact` |
| A6 | 只读约束 | live 连接上 `INSERT` | 抛错（`SQLITE_READONLY`），证明未被写成读写 |
| A7 | `busy_timeout` | 写者持排他锁 | 200ms 内返回而非无限等待 |

#### B. snapshot 分支（14）

| # | 用例 | 构造 | 断言 |
|---|---|---|---|
| B1 | 已关闭库（S2c） | 建库→写→close | `mode:'snapshot'`，行数正确 |
| B2 ★ | WAL 残留态（S3x） | `walResidue`：连接开着时复制 db+wal 到目标（无 shm） | 副本必须读到**未 checkpoint 的行**（B′ vs B 的判别） |
| B3 ★ | 完全无写工作区 | B1 前后 `snapshotTree` | `diffTree` 为空 |
| B4 ★ | 复制顺序 | 注入 fs 钩子 | 调用序列为 `['copy:db','copy:wal']` |
| B5 ★ | I1 破坏 | 注入"第二次 stat 返回不同 mtimeNs" | 丢弃 + 重试 1 次 → `snapshot-unstable`，**未注入** |
| B6 ★ | I2 破坏 | 注入"复制后 WAL 头 salt 不同" | `snapshot-wal-reset`，未注入 |
| B7 ★ | I3 破坏 | 手工篡改副本 WAL 中间一帧 | 扫描停在该帧前；`page_count` 与 `dbPages` 不等 → `snapshot-boundary-mismatch` 或读到截断前状态且边界自洽 |
| B8 | 超限 | 上限 1KB，库 8KB | `snapshot-too-large`，目标目录为空（证明没复制） |
| B9 | 残骸不误用 | 手工造 `.part` + 无 `ok` 的目录 | 被识别为残骸并删除，不读 |
| B10 | 清理 | `release()` 后 | 目录不存在；重复 `release()` 不抛 |
| B11 | 权限（POSIX） | 检查目录/文件 mode | `0700` / `0600`；Windows 跳过 |
| B12 | 四表缺失 | 删掉 `topic` 表 | 明确 reason，不静默返回空 |
| B13 | 磁盘满 | 注入 `ENOSPC` | `snapshot-copy-failed:ENOSPC`，无残留 |
| B14 ★ | 事务边界 | 提交 N 次，每次写哨兵行；在已知边界处取快照 | 副本含且仅含边界前提交的哨兵行；`page_count === dbPagesAtLastCommit` |

#### C. direct / 非 WAL（5）

| # | 用例 | 构造 | 断言 |
|---|---|---|---|
| C1 ★ | 非 WAL 库 | `journalMode:'delete'` | `hdr[18]===1` → `mode:'direct'`，能读到数据（v0.1 在此**永久失败**） |
| C2 ★ | 零副作用 | C1 前后 `snapshotTree` | `diffTree` 为空，无 `-journal` 产生 |
| C3 | 热日志 | 造非空 `-journal` | `journal-hot`，跳过（D2 决定是否实现 copy+rollback） |
| C4 | 头损坏 | 改 `hdr[18]=9` / magic 错 | `bad-header` |
| C5 | 空库 | 0 字节 `memory.db` | `bad-header` 或 `missing-db`，不崩 |

#### D. 路径与安全（4）

| # | 用例 | 断言 |
|---|---|---|
| D1 | 符号链接库 | `symlink-db`（保持 v0.1） |
| D2 | 库在 workspace 外 | `db-outside-workspace` |
| D3 | 路径大小写变体（Windows） | 同一 realpath 只产生一个快照目录 |
| D4 | `hdr` 校验不阻塞 | 头读取失败不影响其余闸门日志 |

#### E. fail-closed 汇总（2）

| # | 用例 | 断言 |
|---|---|---|
| E1 | 所有 reason 分支 | 一律 `items.length === 0`，`decision` 原样返回 |
| E2 | 任意 reason 下 | 工作区 `diffTree` 为空（除 live 分支的 shm mtime） |

### 9.4 通过标准

- 32 条全绿，`node scripts/run-tests.mjs` 零依赖运行；
- `lib/db.js` + `lib/walfmt.js` 行覆盖 ≥ 95%；
- **★ 用例（9 条）必须存在**——它们证明的是"这次改动有没有用"，不是覆盖率填充；
- 不出现"为了绿而放宽断言"。B5/B6/B7 三条必须能红：实现完成后要**故意把补丁去掉**跑一次，确认会红。

---

## 10. 风险清单

| # | 风险 | 性质 | 缓解 | 残余 |
|---|---|---|---|---|
| R1 | 时间戳粒度掩盖"复制期间被改" | 检测手段的固有盲区（FAT 2s） | `size+ctimeNs+ino` 组合；I2 的 salt 与 I3 的边界校验都不依赖时间戳 | 极低 |
| R2 | `quick_check` 只查结构，不查跨页语义 | SQLite 设计使然 | 承认；真实损失表现为"略旧/略乱"，非安全后果；I3 提供独立边界证据 | 低 |
| R3 | `-shm` 被第三方 unlink 而写者仍在 | 外部行为不可控 | 本设计不依赖 shm 做安全推理（§4.1）⇒ 该反例只影响路由，不影响正确性 | 低 |
| R4 | live 分支 TOCTOU：检查到 shm → 打开前被删 → 我们创建了 shm | 无法在不加 OS 锁前提下消除 | 打开后复核 + `live-created-artifact` 记录 + 文档明示"零写入"的精确边界（D5） | 中（须文档化） |
| R5 | 只读连接 close 触发 checkpoint / 删 wal | 见 U1；若成立则"从不写源库"出现缺口 | C1 前置条件：**先测出来再定**；若成立则改为"不主动 close，随进程退出" | 待定 |
| R6 | 网络文件系统上 WAL 本身不可靠 | `wal.html` §1 缺点第 1 条 | 无法可靠检测；`status.json` 暴露异常后由用户判断 | 中 |
| R7 | 副本落在 tmpdir，多用户机可被同机用户读 | 权限 | `0700/0600` | 低 |
| R8 | 全库复制成本（大库每轮拷） | 性能 | S2 指纹缓存 + 上限；库通常 < 10MB | 低 |
| R9 | Node `node:sqlite` 稳定性 1.1/1.2，API 可能变 | 上游演进 | `lib/sqlite.js` 适配层 + 特性检测 | 低 |
| R10 | 我们长期持有连接会推迟 meow 的 checkpoint，`-wal` 可能增长 | 行为副作用 | S1 保持现状；D3 由人工决定是否改为按需关闭 | 中（须文档化） |

---

## 11. 实施步骤建议（S1 范围内，7 步）

> 本轮**不执行**任何一步。每步都以"可独立回滚 + 有测试"为界。

| 步 | 内容 | 改动面 | 验收 |
|---|---|---|---|
| **1** | `lib/sqlite.js` 适配层（re-export + 特性探测 `hasBackup`/`hasTimeout`）+ `lib/fingerprint.js`（`statSync bigint` → 指纹对象，生产与测试共用） | 新增 2 文件，0 修改 | 单测：字段类型/缺失文件/大小写路径 |
| **2** | `lib/walfmt.js`：`readDbHeader`（32B）+ `scanWal`（链式校验和）+ `walHeaderIdentity`（salt/ckptSeq） | 新增 1 文件 | 单测：正常 WAL / 半帧 / salt 不匹配 / 空文件 |
| **3** | fixture 扩展：`journalMode`、`walResidue`、`tornWal` | `test/helpers/tmp.mjs` 增量 | C1/C3/B2 用例能构造出来 |
| **4** | `openReadOnly` → `openSnapshot`（保留旧签名兼容：返回对象增加 `mode`/`release`；`index.js` 只改一处调用） | `lib/db.js`（**冻结文件，会产生基线漂移**） | A1–A7 全绿 |
| **5** | snapshot 分支：复制 → 两阶段发布 → 恢复 → I1/I2/I3 校验 → 清理 | `lib/db.js` + 新 `lib/snapshot.js` | B1–B14 全绿 |
| **6** | `loadEntries` 包进 `BEGIN DEFERRED/COMMIT`（修 C9）；`readSkipInject` 移入同一事务 | `lib/db.js` | A2 由红转绿 |
| **7** | reason 细化 + 日志字段（`mode`/`reason`/`generation`/`boundary`/`ms`） | `lib/db.js`、`index.js` 日志行 | E1/E2 全绿；`recall.log` 可诊断 |

**关于第 4 步的基线影响**：改 `lib/db.js` 必然使 worktree 12/12 变 11/12。Phase 0 已把 CI 的基线步骤改为 `--ref`（F1 修复）+ `--strict`（F4），因此**不会误红**；本地跑 `verify-baseline --worktree` 会红，这是预期的，届时应在提交说明里写明"预期漂移：lib/db.js"。

**不建议**在 S1 里一并做：连接缓存失效（S2）、`readSkipInject` 的 fail-open 改 fail-closed（S2，改变既有行为，需 D4）、`status.json`（S5）。理由：一次只移动一个可证明正确的边界。

---

## 12. 未解决问题（需实测/文档，不阻塞设计，阻塞实现细节）

| # | 未知 | 为什么重要 | 怎么解决（下阶段可做） |
|---|---|---|---|
| **U1** | 只读连接作为**最后一个**连接 close 时，是否触发 checkpoint 并删除 `-wal`/`-shm` | 若会，则"插件从不写源库"出现缺口（R5）→ 连接生命周期设计要改 | 合成库：写连接关闭后仅留只读连接 → close → 观察三文件与主库 mtime；或读 `wal.c: sqlite3WalClose` 的 `pWal->readOnly` 分支 |
| **U2** | `-shm` 存在但当前进程无写权限时，只读连接能否读 | 决定 live 分支在"多用户/沙箱"环境下的可用性 | 合成库 + `chmod 0444` shm |
| **U3** | `locking_mode=EXCLUSIVE` 下写者能否不建 `-shm`（`WAL_HEAPMEMORY_MODE`） | 会影响"无 shm ⟹ 无写者"的经验判断（但**不影响本设计的安全性**，见 §4.1） | 读 `src/wal.c`；或合成库实测 |
| **U4** | `sqlite.backup()` 在 WAL 源上是否必然创建 `-shm` | 决定它未来能否用于"有写者时离线导出" | 合成库实测 |
| **U5** | meow 的真实连接生命周期（长连 / 每轮开关） | 决定 live 与 snapshot 的命中率，进而决定 S1 的价值能否被感知 | `status.json` 观察一周的 `mode` 分布（S5） |
| **U6** | meow 是否设 `wal_autocheckpoint` / `journal_size_limit` | 决定 reset 频率与复制成本 | 只读连接上 `PRAGMA wal_autocheckpoint`（需连真实库，本轮禁止） |
| **U7** | `.dsh-meow` 是否可能位于网络盘 | WAL 在 NFS 上不可靠 | 文档提示 + `status.json` 异常计数 |
| **U8** | Windows 上删除被映射的副本文件行为（`EBUSY`/`EACCES`） | 决定清理重试策略与残骸清扫频率 | CI 的 windows job 里加清理用例 |

---

## 13. 需人工决策（D1–D8）

| # | 决策点 | 我的建议 | 备选 |
|---|---|---|---|
| **D1** | snapshot 分支默认开？上限多少？ | **默认开**；上限 32MB（可配置），`stat` 预检，超限优雅跳过 | 默认关（S1 退化为"仅重试"，静默失效仍在） |
| **D2** | 非 WAL + 热日志（S5j）是否实现"复制 db+journal → 副本回滚" | **先 fail-closed（`journal-hot`）**，只观测；确认 meow 真的存在 rollback 模式再实现 | 直接实现（约 40 行，但 rollback journal 的世代判定比 WAL 更脆） |
| **D3** | 是否保留 v0.1 的"进程内长连接" | **保留**（S1 最小改动，S2 再决定） | 改为按轮开关（可减少对 meow checkpoint 的影响，但引入 U1 风险） |
| **D4** | `readSkipInject` 的 fail-open（`db.js:108`）是否在 S1 内改为 fail-closed | **不在 S1 改**，留 S2 并单列一个"行为变更"提交 | 立即改（会改变既有行为：库读不出时从"照常注入"变成"不注入"） |
| **D5** | 是否承认"零写入"的精确边界：live 分支可能写 `-shm` 读标记、极端竞态下可能创建 shm | **承认并写进 README**（而不是隐藏） | 拒绝承认 ⟹ live 分支不可用 ⟹ 只能全程 snapshot（成本与新鲜度都变差） |
| **D6** | 是否实现纯 JS `scanWal`（约 40 行）用于边界校验 | **实现**（I3 的强形式必须靠它，否则只能依赖 SQLite 单方面结论） | 不实现，只用 `page_count` 与 `quick_check`（弱一些，但少一个需要维护的格式实现） |
| **D7** | 副本目录位置与清扫策略 | `os.tmpdir()/memory-recall/<hash16>/`，启动清扫 >24h，`0700/0600` | 放 stateDir（会写用户目录，违反"零写入"精神） |
| **D8** | 测试期是否加 `PRAGMA integrity_check`（全量，慢） | **仅测试加**，生产只用 `quick_check` | 生产也加（大库上不可接受） |

---

## 14. 结论复述

**CONDITIONAL PASS。**

- 设计成立：三条不变量（I1 镜像非撕裂、I2 世代连续、I3 边界自洽）都是**正向可验证**的，且**不依赖 `-shm` 的存在性**，因此任务书第 2 点的陷阱被结构性规避。
- `db + wal` 复制**不是**天然一致，但在 I1∧I2∧I3 下可证一致；失败模式被压缩为"陈旧"而非"混杂"（§4.2 定理）。
- Node 22/24 侧无阻断性缺口；`backup()` 存在但**本约束下没有适用位**（§5.2），`immutable=1` 不可用（§5.3）。
- 放行条件：**C1**（U1/U2 先测）、**C2**（D1–D5 裁决）、**C3**（验收判据按模式分档）。

**本轮未做**：任何编码、任何建库、任何连库、任何 checkpoint、任何提交。

---

## 附录 A：引用索引（SQLite 官方文档）

| 编号 | 出处 | 用于 |
|---|---|---|
| Q1 | `https://www.sqlite.org/wal.html` §1 缺点第 4 条 | 只读 WAL 库需要 `-shm` 存在或目录可写；3.22.0 起的放宽条件 |
| Q2 | 同上 §1 缺点第 1 条 | WAL 不支持网络文件系统（R6） |
| Q3 | 同上 §2.2 Concurrency | checkpoint 与读者并发；"读到读者之后的位置必须停"；写者 rewind |
| Q4 | 同上 §3.1 Automatic Checkpoint | 1000 页阈值；**最后一个连接关闭时**触发 |
| Q5 | 同上 §4 The WAL File | WAL 随连接存在；崩溃可残留；**库与 WAL 分离会导致丢事务或损坏**；删 WAL 的唯一安全方式 |
| Q6 | 同上 §5 Read-Only Databases | 三个可读条件（`-shm`+`-wal` 存在 / 目录可写 / `immutable`） |
| Q7 | 同上 §6 Avoiding Excessively Large WAL Files | **checkpoint 不截断而是从头覆写**；checkpoint starvation |
| Q8 | `https://www.sqlite.org/walformat.html` §1.2 | WAL 是 "roll-forward journal" |
| Q9 | 同上 §2.1.1 | `mxFrame` 定义；`mxFrame == nBackfill` ⟹ 全部已回填 |
| Q10 | 同上 §3 Recovery | **扫描止于首个无效校验和**；`mxFrame` = 最后有效提交帧；**恢复把 `nBackfill` 置 0** |
| Q11 | 同上 §3 Recovery（只读分支） | shm 只读时创建私有堆 wal-index 并恢复 |
| Q12 | `https://www.sqlite.org/fileformat2.html` §4.1 | 帧有效性的两个条件（salt 匹配 + 链式校验和） |
| Q13 | 同上 §4.2 | 校验和算法伪码（`s0 += x(i)+s1; s1 += x(i+1)+s0`） |
| Q14 | 同上 §4.4 | reset 时 salt-1 递增、salt-2 随机化，**使旧帧失效** |
| Q15 | 同上 §4.5 | `mxFrame` 快照一致性原文 |
| Q16 | 同上 §4 帧头 | "For commit records, the size of the database file in pages after the commit. For all other records, zero." |
| Q17 | `https://www.sqlite.org/backup.html` §1 | 备份完成后目标 = 源在开始时刻的逐位镜像 |
| Q18 | 同上 §3.1 | 外部写入导致备份**重启**；完成时保证一致且最新的快照；可能永不收敛 |
| Q19 | `https://nodejs.org/docs/latest-v22.x/api/sqlite.html` | `sqlite.backup(sourceDb, destination[, options])`，v22.16.0；`sourceDb` 必须已打开；`rate` 默认 100；返回 `Promise<页数>` |
| Q20 | 同上（DatabaseSync 选项） | `open`/`readOnly`/`timeout`(22.16)/`readBigInts` 等；**无 URI / immutable 记载** |

## 附录 B：本轮文件变更

```
$ git status --short
?? docs/PHASE1-S1-DESIGN-REVIEW.md
```

**唯一变更是本报告本身**（新增未跟踪文件，未 `git add`、未提交、未推送）。

对任务书"禁止修改仓库文件"的理解与执行边界：交付物被明确指定为 `docs/PHASE1-S1-DESIGN-REVIEW.md`，故判定该新建文件属预期交付；**其余 25 个跟踪文件零改动**，`lib/` 与 `index.js` 一个字节未动，无提交、无推送、无合并。若要求连本报告也不落仓库，可随时移出到仓库外并以附件形式交付。
