# Phase 1 · S1 合成数据库实验报告

> 实验批准范围：**U1a / U1b / U1c / U6**（仅此四项）
> 脚本：`scripts/experiments/s1-probe.mjs`（本轮新增，未提交）
> 基线：branch `v0.2-dev` @ `a7c2a7509e3328a6c08914596534fb531409df36`
> 日期：2026-11-27
> 前序：`docs/PHASE1-S1-DESIGN-REVIEW-V2.md`（CONDITIONAL PASS）

---

## 0. 摘要

### 0.1 三个改变设计的实验结果

| # | 结果 | 对设计的影响 |
|---|---|---|
| **1** | **只读连接关闭时不做 checkpoint、不删除 `-wal`/`-shm`、不修改主库字节**（U1a U1b U1c 三处一致，主库 SHA-256 前后完全相同） | V2 的**阻断项 U1 解除**。live 分支的"数据丢失级风险"**不成立** |
| **2** | **写连接（meow 侧）关闭时，无论是否有只读连接存在，都会完成 checkpoint 并删除 `-wal`/`-shm`**（U1a：db 4096→28672、wal 469712→消失、shm 消失） | 这是 meow 的固有行为，不是我们的副作用。但它会让 v0.1 缓存的长连接**指向已删除的文件**，并在下次读取时**重建 shm + 0 字节 wal** |
| **3** | **只读连接在 `-wal`/`-shm` 缺失时会重新创建它们，且关闭时不清理**（U1a：S2b 出现 32768 字节 shm + 0 字节 wal，直到 S4 仍在） | **"零写入"在 v0.1 的"先用 existsSync(shm) 闸门、再读"模式下不成立**。这不是理论风险，是每次 meow 关闭后必然发生一次的事实 |

此外 U6 给出一个**正面确证**：

> hot journal 存在时，只读连接返回 **`SQLITE_READONLY_ROLLBACK`（errcode 776）**，且**主库 SHA-256 与 journal 文件在只读阶段完全不变**——即只读连接既不回滚、也不写源库。V2 §7.4 的 `[I]` 级推论被升为 `[E]`。

### 0.2 四项实验判定

| 实验 | 问题 | 结论 | 等级 |
|---|---|---|---|
| **U1a** | 空闲只读连接关闭是否 checkpoint / 删 wal / 改主库 | **否**。三个动作均未发生；但发现"写连接关闭会删 wal 且无视只读连接" | `[E]` |
| **U1b** | 持活跃读事务的只读连接关闭是否 checkpoint / 删 wal / 改主库 | **否**。且读者持事务时**写者的 checkpoint 被完全阻塞**（db 一字节未变） | `[E]` |
| **U1c** | 异常退出遗留 WAL 时，只读连接能否正确读、关闭是否有副作用 | **能读全（2000/2000）**，关闭**零副作用**（主库 SHA 不变、wal/shm 不删） | `[E]` |
| **U6** | hot journal 下只读连接的真实行为 | **返回 `SQLITE_READONLY_ROLLBACK`(776)**，不写源库；`MEMORY`/`OFF` 模式下**无任何可检测痕迹**，只读连接静默成功 | `[E]` |

### 0.3 一句话结论

V2 中"live 分支可能删源库 WAL"的阻断项**被实验否定**，live 分支可以保留；但**"零写入"的表述必须再降一级**——真正的副作用不是关闭时删文件，而是"在文件缺失时重建文件且不清理"，这一点在 U1a 中被直接观测到，且与 v0.1 现有的缓存长连接模式叠加后**每轮 meow 关闭都会触发一次**。

---

## 1. 执行边界与合规证明

### 1.1 环境

| 项 | 值 |
|---|---|
| OS | `win32 10.0.26200`（Windows 11 24H2 族），x64 |
| 文件系统 | **NTFS**（`Get-Volume -DriveLetter C` → `NTFS`） |
| Node | `v22.22.2` |
| SQLite（Node 内置） | **`3.51.2`**（`process.versions.sqlite`） |
| libuv | `1.51.0` |
| 临时根目录 | `C:\Users\ZYqb\AppData\Local\Temp\s1-probe-<random>` |
| Node 模块状态 | `node:sqlite` 仍为 experimental（每次启动打印 `ExperimentalWarning`，不影响行为） |

> **平台声明**：以下所有 `[E]` 结论的适用范围**仅限** win32 + NTFS + x64 + Node 22.22.2 + SQLite 3.51.2。
> Linux / macOS 的文件删除语义（POSIX `unlink` 对已打开文件的行为）、`mmap` 行为、`fsync` 语义均不同，**不得直接外推**。见 §8.2。

### 1.2 沙箱机制（三重）

```js
// 1) 根目录只能是 tmpdir 下的新建目录
const ROOT = mkdtempSync(join(tmpdir(), 's1-probe-'))

// 2) 每个路径都经过断言：必须在 ROOT 内，且不得含 ".dsh-meow" / ".dsh"
function assertSandbox(p, tag) {
  const r = resolve(p); const low = r.toLowerCase()
  for (const f of FORBIDDEN) if (low.includes(f)) { console.error(...); process.exit(90) }
  if (r !== resolve(ROOT) && !r.startsWith(resolve(ROOT) + sep)) process.exit(91)
  return r
}

// 3) 子进程通过 S1_PROBE_ROOT 继承父进程的 ROOT，且子进程不注册清理钩子
```

实测过程中这套断言**生效过一次**：U1c 首轮，子进程自行新建 ROOT 导致父进程传入的路径被判为"越出沙箱"，以 exit code 91 中止（§2.5 R5 记录）。这说明断言不是装饰。

### 1.3 未触碰清单（负面证明）

| 项 | 状态 |
|---|---|
| `~/.dsh`、`~/.dsh-meow` | 未访问。脚本硬编码拒绝任何含 `.dsh` 的路径 |
| 任何真实用户数据库 | 未打开。全部数据库位于本轮 `s1-probe-*` 临时目录 |
| 真实数据库的 checkpoint / VACUUM / 写入 | 未执行 |
| 业务代码 `lib/`、`index.js`、`test/`、`scripts/*.mjs`（既有） | 未修改 |
| `git add` / `commit` / `push` / `merge` / `tag` | 未执行 |

```
$ git status --short
?? docs/PHASE1-S1-DESIGN-REVIEW-V2.md
?? docs/PHASE1-S1-DESIGN-REVIEW.md
?? docs/PHASE1-S1-EXPERIMENT-REPORT.md
?? scripts/experiments/

$ git diff --stat
(空 —— 无任何已跟踪文件被修改)
```

`scripts/experiments/` 下仅一个新文件 `s1-probe.mjs`（25 097 字节）。

### 1.4 清理策略

- 正常结束：删除本轮 `ROOT`；
- 任一实验抛异常：`KEEP_ROOT = true`，保留目录并打印路径（本轮 U1c 首轮、U1b 首轮各触发一次，已保留后修正重跑，最终产物重跑后正常清理）；
- 子进程被 `SIGKILL`：不执行 exit hook（`IS_CHILD` 分支直接 return），不会误删父进程目录。

---

## 2. 实验方案修订

> 本节对应任务书"一、先修订实验方案"的三项要求，以及执行过程中新发现的两处方案缺陷。

### 2.1 前缀单调定理的时序分析（新增）

#### 2.1.1 五个时刻与两条硬约束

V2 §3.6 的定理只说"db 先、wal 后"，没有规定**两次读 WAL 头的位置**。没有这个规定，定理的检出能力会失效。定义：

| 符号 | 含义 |
|---|---|
| `t_a` | 读 WAL 头 `H_a` 的时刻 |
| `[t_db0, t_db1]` | 复制主库的区间 |
| `[t_w0, t_w1]` | 复制 WAL 的区间 |
| `t_b` | 读 WAL 头 `H_b` 的时刻 |

**硬约束（本轮修订新增）**：

```
R1:  t_a  ≤  t_db0            H_a 必须早于（或同时于）主库复制开始
R2:  t_b  ≥  t_w1             H_b 必须晚于（或同时于）WAL 复制结束
     t_db1 ≤  t_w0            主库先复制完，再复制 WAL（V2 已有）
```

**为什么 R1 不可放宽**：

若 `t_db0 < t_a`（先复制主库，再读 H_a），则区间 `[t_db0, t_a]` 内的 reset 不会被任何一边的头捕获——`H_a` 已经是 reset 后的新世代，`H_b` 也是新世代，`H_a == H_b`，`I2′` 判定为 `same` 而放行。此时主库镜像是旧世代（可能撕裂），WAL 是新世代（帧从零开始）→ **混杂且不可检测**。

> 也就是说：`H_a` 的作用是**窗口左边界**，不是"随便读一次头"。它必须夹在"任何可能改变主库的动作之前"。

**为什么 R2 不可放宽**：对称论证。若 `t_b < t_w1`，则 `[t_b, t_w1]` 内的 reset 不会被捕获，WAL 副本可能是"旧世代前缀 + 新世代头"的混合体，而两边头都是旧的。

#### 2.1.2 事件 × 区间矩阵

窗口 `W = [t_a, t_b]`。四类事件在五个区间内发生时的后果：

| 事件 | `[t_a, t_db0]`（复制前） | `(t_db0, t_db1)`（复制主库中） | `[t_db1, t_w0]`（两复制之间） | `(t_w0, t_w1)`（复制 WAL 中） | `(t_w1, t_b]`（复制后） |
|---|---|---|---|---|---|
| **checkpoint 回填（不 reset）** | db 复制时已是回填后状态；WAL 完整；重放修复 → **安全** | db 镜像撕裂，WAL 完整 → 逐页重放修复 → **安全** | 无影响（db 已复制完，其内容在 WAL 中均有帧）→ **安全** | 无影响 → **安全** | 无影响 → **安全** |
| **WAL reset（salt 轮换）** | `H_a` 旧、`H_b` 新 → `advanced` → **fail-closed** | 同上，且 db 撕裂不可修复（帧已失效）→ **必须 fail-closed** | `H_a` 旧、`H_b` 新 → **fail-closed** | WAL 副本混杂，`H_a` 旧、`H_b` 新 → **fail-closed** | `H_a` 旧、`H_b` 新 → **fail-closed**；若 `t_b` 恰读到 reset 前的头，则副本 = 旧世代完整内容 → **安全（陈旧）** |
| **追加提交（append）** | WAL 副本比 db 新 → 重放在较晚提交处结束 → **安全（更新）** | 同 → **安全** | 同 → **安全** | 尾部半帧 → 校验和停在前一有效帧 → **安全（陈旧）** | WAL 副本是较短前缀 → **安全（陈旧）** |
| **`-wal` 被删除** | `H_b` = `NONE`，`H_a` 存在 → **fail-closed（新判据）** | 主库可能正在被删除前的 checkpoint 改写，而我们**没有 WAL 可重放** → **必须 fail-closed** | 同 | 复制中途文件消失 → 副本长度异常 → **fail-closed** | WAL 副本已完整 → 可放行，但需记录 `wal-vanished-after-copy` |

**读出的四条硬结论**：

1. **reset 在任何区间发生，都会被"左边界 salt A + 右边界 salt B"包夹检出**，因为 `salt-1` 每次 checkpoint 单调 +1（`[D-8]`）。这是 R1/R2 存在的全部意义。
2. **append 与 checkpoint 在任何区间都安全**，因为它们不破坏"WAL 是只追加历史"这一结构事实（定理 T 的前提）。
3. **WAL 被删是唯一"read 侧无法自愈"的事件**：删除前必有全量回填（`[D-4]`），若我们的主库镜像恰好在回填过程中复制，则撕裂部分**没有 WAL 帧可以修复**。因此必须新增判据：

```
I2′-new:  H_a 存在 && H_b 不存在  →  fail-closed（snapshot-wal-vanished）
```

> 注意：U1a 的实测显示"删除前 db 已完整"（4096→28672 后 wal 才消失）。所以这条判据在**正常关闭路径**下会误报。但误报的代价是"少召回一轮"，漏报的代价是"混杂"。**取误报**。

4. **"WAL 不存在"不能一律当作 `NONE` 放行**（V2 §4.4 已提出，本轮时序分析给出结构性理由）：`H_a=NONE` 且 `H_b=EXISTS` 意味着窗口内有写者新建了 WAL，此时我们复制的主库是"无 WAL 时代"的状态——它是否完整取决于 WAL 是被正常关闭删除的，还是被外部删除的，**二者不可区分**。

#### 2.1.3 无法证明不产生混杂的情形 → 一律 fail-closed

| 情形 | 为何不可证 | 处置 |
|---|---|---|
| `t_a` 晚于 `t_db0`（违反 R1） | 左边界失效，reset 可能落在盲区 | **禁止该顺序**（实现层强制，不是运行期检查） |
| `t_b` 早于 `t_w1`（违反 R2） | 右边界失效 | 同上 |
| `H_a` 与 `H_b` 都读到"reset 之后"的新世代，但主库是 reset 之前的镜像 | 需要 `[t_db0,t_a]` 内有 reset，而这被 R1 排除 | R1 保证 |
| 主库文件在 `t_db0` **之前**已被整体替换 | 两个头都属于新文件，自洽 | **`[X]`**，只能靠"不做整库替换"的显式假设（V2 §3.7） |
| WAL 头撕裂（读到半新半旧） | — | 头自校验失败 → `bad-header-checksum` → fail-closed |

**修订后的调用顺序（实现契约）**：

```
1. readWalHeader()  → H_a          ← 必须最先
2. stat(db)         → 指纹 F0
3. copy(db → db.part)
4. copy(wal → wal.part)
5. readWalHeader()  → H_b          ← 必须在 4 之后
6. compare(H_a, H_b) → same | advanced | suspect
7. stat(db)         → 指纹 F1      ← advisory，不参与判定
```

### 2.2 U1 增加 SHA-256（R3，已落实）

原 V2 §10.1 只比"行数"和"文件存在性"。行数相同**不能**证明主库未变（例如 checkpoint 把 WAL 内容回填后行数不变但字节全变）。修订后每次采样都记录：

```
db  : size / mtimeNs / ctimeNs / ino / dev / SHA-256
wal : size / mtimeNs / ctimeNs / ino / dev / SHA-256
shm : size / mtimeNs / ctimeNs / ino / dev / SHA-256
journal: 同上（U6）
```

实测收益：U1a 中 `dbChangedByWriterClose: true`（sha 2fb9e76b→fa9c2bbd）**仅靠行数完全看不出**（2000 → 2000），只有 SHA 才能暴露"写者关闭时回填了 1 页到 6 页"。

**哈希可复现性（重要，避免复核时误判）**：

| 文件 | SHA-256 是否跨运行确定 | 原因 | 可用于 |
|---|---|---|---|
| `memory.db` | **确定** | 内容只由写入序列决定。U1a 两次独立运行均为 `2fb9e76b…`（写完）/ `fa9c2bbd…`（写者关闭后） | 跨运行比对、作为回归基线 |
| `memory.db-wal` | **不确定** | WAL 头含随机 `salt-1` / `salt-2`（`[D-10]`、`[D-8]`），每次创作都不同 | 仅同一轮次内前后对比、看大小与头字段 |
| `memory.db-shm` | **不确定** | wal-index 含运行时字段（读标记、进程相关值） | **只有"是否变化"有意义**，值不可跨运行比较 |

> 本报告 §3.4 / §4.3 列出的 `shm` 与 `wal` 哈希值是**首轮运行**的值。复核时会得到不同的 `shm`/`wal` 哈希，这是正常的；判据是"同一轮内是否变化"，不是"值等于报告里的值"。`memory.db` 的哈希应当且能够精确复现。

### 2.3 U1c 改用子进程异常退出（R4，已落实）

原方案允许"复制三文件"来模拟崩溃现场。本轮改为：

```
父进程 spawn(process.execPath, [脚本, '--child-wal', dbPath])
子进程：journal_mode=WAL → wal_autocheckpoint=0 → 100 事务 × 20 行 → 打印 ready → 保活
父进程：收到 ready → 记录 S0 → child.kill('SIGKILL') → 等 exit → 记录 S1
```

理由（写进报告以备审核）：

- **复制文件不是原子快照**：`copyFile` 期间源仍在被写，复制出的 db 与 wal 可能来自不同时刻，得到的是一个"从未存在过的组合"。用它做实验，观察到的行为无法归因于"崩溃"，只能归因于"复制竞态"。
- 子进程 `SIGKILL` 得到一个**真实存在过的**崩溃现场：进程被杀，内核关闭所有 fd，`-wal`/`-shm` 按 `[D-3]`/`[D-4]` 的例外条款保留在磁盘上。

实测：`kill` 返回 `{ code: null, signal: 'SIGKILL', ms: 5 }`，`-wal` 469712 / `-shm` 32768 完整保留，主库仍为 4096 字节（1 页）。

> **限定**：这是**进程崩溃**模拟，不是**掉电/OS 崩溃**模拟。后者涉及 `fsync` 语义与磁盘缓存，本轮不覆盖（`synchronous=2` 已记录，但不构成掉电测试）。见 §8.2。

### 2.4 执行中发现的两处方案缺陷（R5 / R6，如实记录）

| # | 缺陷 | 表现 | 修正 |
|---|---|---|---|
| **R5** | U1a 原设计**无法观测** `R.close()` 的效果 | 首轮跑完发现：`W.close()` 已抢先 checkpoint 并删除 wal/shm，`R.close()` 之后一切不变，三阶段 SHA 完全相同 → 实验变成"证明一个已经无事可做的动作没做事" | 增加观察点 `S2b`：**在 wal/shm 被删后，让 R 再读一次**。这一改动直接暴露了 §0.1 的第 3 条发现（重建 shm + 0 字节 wal） |
| **R6** | U6 首轮**无法构造 hot journal** | 首轮用 500 行 INTEGER（约 8KB），全部停留在 page cache 中从未写入主库；journal 头 magic 为全零 → `invalid-header` → 5 种模式的只读连接**全部成功**，看起来"只读连接能安全读 hot journal"，与预期完全相反 | 加 `PRAGMA cache_size = 10` + 400 行 × 4KB BLOB 强制 spill。修正后 3/5 模式产出真 hot journal（magic `d9d505f9...`、nRec=2） |

这两条必须留在报告里：它们说明**首轮结果若不复核就会被误读为"U6 通过"**，实际上首轮什么也没测到。

### 2.5 一处工程性修正（子进程沙箱）

U1c 首轮失败：`child exited before ready: code=91`。原因是子进程重新执行脚本时**自己新建了一个 ROOT**，父进程传入的 `dbPath` 不在子进程 ROOT 下 → `assertSandbox` 以 91 中止。

修正：子进程通过 `S1_PROBE_ROOT` 环境变量继承父进程的 ROOT，且子进程的 `process.on('exit')` 直接 return（否则正常退出时会删掉父进程的沙箱）。这是**沙箱断言按预期工作**的证据，不是缺陷。

---

## 3. U1a：空闲只读连接的关闭行为

### 3.1 环境与参数

| 项 | 值 |
|---|---|
| OS / FS | win32 10.0.26200 / NTFS / x64 |
| Node / SQLite | v22.22.2 / 3.51.2 |
| `journal_mode`（实测回读） | `wal` |
| `synchronous`（实测回读） | `2`（FULL） |
| `wal_autocheckpoint` | `0`（脚本显式设置，阻止自动回填） |
| 写入量 | 100 个事务 × 20 行 = **2000 行已提交** |
| WAL 头（写完时） | magic `0x377f0682`、version `3007000`、pageSize `4096`、ckptSeq `0`、salt1 `1643875248`、salt2 `3410427061` |
| WAL 大小 | 469 712 字节 |

### 3.2 完整步骤

```
1. W = DatabaseSync(db)                       // 读写连接
2. PRAGMA journal_mode = WAL                  // → wal
3. PRAGMA wal_autocheckpoint = 0
4. CREATE TABLE t(x INTEGER)
5. 100 × [BEGIN IMMEDIATE; 20 × INSERT; COMMIT]     // 2000 行
6. 采样 S0                                     // 写完、W 未关
7. R = DatabaseSync(db, { readOnly: true })   // 只读连接，**不执行任何语句**
8. 采样 S1                                     // 只读打开后
9. W.close()
10. 采样 S2                                    // 写连接关闭后
11. R 执行 SELECT count(*)                     // wal/shm 已被删，此读会发生什么
12. 采样 S2b
13. R.close()
14. 采样 S3
15. 新只读连接读 count(*) → 采样 S4
```

### 3.3 文件清单（逐阶段）

| 阶段 | `memory.db` | `memory.db-wal` | `memory.db-shm` |
|---|---|---|---|
| S0 写完 | 4 096 | 469 712 | 32 768 |
| S1 R 打开 | 4 096 | 469 712 | 32 768 |
| S2 `W.close()` | **28 672** | **不存在** | **不存在** |
| S2b R 再读 | 28 672 | **0** | **32 768** |
| S3 `R.close()` | 28 672 | 0 | 32 768 |
| S4 新只读读 | 28 672 | 0 | 32 768 |

### 3.4 主库 SHA-256（全值）

| 阶段 | `memory.db` SHA-256 | 变化 |
|---|---|---|
| S0 写完 | `2fb9e76bc8b8bb820a77e21342abe7b079f687749503315e13c0cf95106675e0` | — |
| S1 R 打开 | 同上 | **无变化** |
| S2 `W.close()` | `fa9c2bbd17508c910e158aad08a7c1edcfcd191e0b0d8d383f763774051ad84f` | **变了**（写连接回填） |
| S2b R 再读 | 同上 | **无变化** |
| S3 `R.close()` | 同上 | **无变化** |
| S4 新只读读 | 同上 | **无变化** |

WAL/SHM 的 SHA-256：

| 阶段 | `wal` SHA-256 | `shm` SHA-256 |
|---|---|---|
| S0 | `d557a2a48037…` | `3661af30e37e…` |
| S1（R 空闲打开） | `d557a2a48037…`（**同 S0**） | `3661af30e37e…`（**同 S0**） |
| S2 | 不存在 | 不存在 |
| S2b | `e3b0c44298fc…`（= 空文件的 SHA-256） | `fd4c9fda9cd3…`（**新建**） |
| S3 / S4 | `e3b0c44298fc…` | `fd4c9fda9cd3…` |

### 3.5 行数与事务结果

| 读取点 | 结果 |
|---|---|
| S2b（R 在 wal/shm 被删后读） | `count(*) = 2000` ✅ |
| S4（新只读连接读） | `count(*) = 2000` ✅ |
| 期望值 | 2000（100 事务 × 20 行） |

### 3.6 SQLite 错误码与原始错误信息

**无错误**。三个步骤全部成功：

```json
[{"step":"W.close()（R 仍持有，非最后连接）","result":{"ok":true,"value":"ok"}},
 {"step":"R 在 wal/shm 被删后再读一次","result":{"ok":true,"value":2000}},
 {"step":"R.close()（此刻可能成为最后连接）","result":{"ok":true,"value":"ok"}}]
```

### 3.7 实际观察与预期的差异

| 预期（来自 V2 §6.2） | 实际观察 | 判定 |
|---|---|---|
| 只读连接关闭**可能**触发 checkpoint 并删除 WAL，导致数据丢失 | **未发生**。`R.close()` 前后 db SHA 完全一致、wal/shm 存在性不变 | **阻断项解除** |
| 只读打开"可能写 shm 读标记" | **未发生**（S0 = S1，shm SHA 一致）。因为 R 未执行任何语句 | 部分成立：**只在真正读时才写**（U1b 证实） |
| 写连接关闭"触发 checkpoint + 删 wal/shm" | **完全证实**，且**在只读连接仍打开的情况下照样执行** | 新事实 |
| （无此预期） | **只读连接在 wal/shm 缺失时读取，会重建 shm(32 768) + 0 字节 wal，并且关闭后不清理** | **新发现，见 §3.8** |

### 3.8 关键发现：只读连接会"复活"文件

S2 阶段写连接关闭后，目录里只剩 `memory.db`。S2b 阶段 R 执行一条 `SELECT count(*)`，目录立刻变成：

```
memory.db        28 672
memory.db-shm    32 768     ← 新建
memory.db-wal         0     ← 新建（空文件）
```

且此后 S3（`R.close()`）、S4（新连接读）都**没有删除**这两个文件。

机制（`[I]`，未取 SQLite 源码确认）：R 在打开时 mmap 了 shm；写者关闭时 unlink 了 shm 与 wal（POSIX 语义下已打开文件的 inode 仍有效，Windows 上 NTFS 的 delete-pending 亦同）。R 的下一次读发现 wal-index 失效，于是**按 `[D-2]` 的"目录可写即可创建"路径重新建立 shm 与 wal**。

**这条对 v0.1 是致命的**：`lib/db.js:60` 的闸门是 `if (!existsSync(dbPath + '-shm')) return { ok:false, reason:'no-shm' }`。一旦我们曾读过一次，shm 就被我们留在磁盘上，闸门**永久打开**。此后即使 meow 重启并再次关闭，闸门依然通过，因为 shm 是我们自己留的。

后果分级：

| 后果 | 严重性 |
|---|---|
| `.dsh-meow/` 下长期存在 32 KB 的 `-shm` 与 0 字节的 `-wal` | 中（垃圾文件；可能与 meow 的下次打开产生交互，见 §8.1） |
| "零写入"承诺被破坏（每轮 meow 关闭后必然新增 2 个文件） | **高**（对设计的表述是根本性的） |
| 数据错误 | **未观察到**（`[I]`：0 字节 wal 是否被下一个写者视为空 WAL、残留 shm 是否被正确重建，本轮未测，见 §8.1 的 I-2/I-5） |

### 3.9 与官方文档措辞的张力（必须记录）

`[D-3]` 原文：*"The WAL file exists **for as long as any database connection** has the database open."*
`[D-4]` 原文：*"When **the last connection** to a database closes, that connection does one last checkpoint and then deletes the WAL…"*

U1a 的实测**与这两句的字面含义不一致**：`W.close()` 时只读连接 R 仍然打开着，按字面 R 也是一个 "database connection"，WAL 不应被删除。但实测 wal 与 shm 都被删除了。

可能的解释（均为 `[I]`，本轮无法区分）：

| 解释 | 内容 | 与实测是否自洽 |
|---|---|---|
| (a) 只读连接不计入 "connection" | 文档的 "any connection" 实际指"任何可写连接" | 自洽，且能解释 U1b（只读 close 什么都不做） |
| (b) `sqlite3WalClose` 不检查引用计数 | 写连接在 `exclusiveMode==WAL_NORMAL_MODE` 且 checkpoint 成功时直接 unlink，不查还有没有别的进程 | 自洽 |
| (c) Node 的只读连接未建立完整的 WAL 引用 | 只持 fd + mmap，不参与 SQLite 的 wal 引用管理 | 自洽，且能解释 shm 被 unlink 后 R 仍可读（它只是重新打开） |

**这条张力的意义**：

V2 §6.2 的阻断项推理链条是"`[D-3]` 说 any connection ⟹ 我们可能是最后连接 ⟹ close 会 checkpoint 并删 WAL"。实测表明这个链条的**第一个环节在只读场景下不成立**——只读连接显然不参与"最后连接"的判定。

所以 U1 阻断项的解除**不是运气**，而是 V2 对文档的解读过于字面。这一点必须写清楚，否则下一次有人重读 `wal.html` 又会产生同样的担忧。

同时它也留下一个**未解的问题**：如果将来 Node 改变只读连接的实现（例如让它也注册 wal 引用），这个结论可能翻转。因此 CI 应长期保留 U1a/U1b 作为回归项（见 §8.2 的建议）。

---

## 4. U1b：持活跃读事务的只读连接关闭行为

### 4.1 环境与参数

与 U1a 完全相同（同一环境、同一写入量、同一 `wal_autocheckpoint=0`）。唯一差异：R 在 `W.close()` **之前**执行 `BEGIN` + 一条 `SELECT`，从而持有一个真实的读事务（建立 end mark）。

### 4.2 完整步骤

```
1–6.  同 U1a（W 写入 2000 行，采样 S0）
7.    R = DatabaseSync(db, { readOnly: true })
8.    R.exec('BEGIN')
9.    R.prepare('SELECT count(*) FROM t').get()    // → 2000，建立 end mark
10.   采样 S1
11.   W.close()                                    // 读者持事务
12.   采样 S2
13.   R.close()                                    // 事务未提交，直接关闭
14.   采样 S3
15.   新只读连接读 → 采样 S5
```

### 4.3 文件清单与 SHA-256（逐阶段）

| 阶段 | db 大小 | db SHA-256（前 10） | wal 大小 | wal SHA（前 10） | shm 大小 | **shm SHA（前 10）** |
|---|---|---|---|---|---|---|
| S0 写完 | 4 096 | `2fb9e76bc8` | 469 712 | `ae350a67c3` | 32 768 | `ee858f2ba4` |
| S1 `R.BEGIN+SELECT` | 4 096 | `2fb9e76bc8` | 469 712 | `ae350a67c3` | 32 768 | **`ba0a317a09`** ← 变 |
| S2 `W.close()` | 4 096 | `2fb9e76bc8` | 469 712 | `ae350a67c3` | 32 768 | `ba0a317a09` |
| S3 `R.close()` | 4 096 | `2fb9e76bc8` | 469 712 | `ae350a67c3` | 32 768 | `ba0a317a09` |
| S5 新只读读 | 4 096 | `2fb9e76bc8` | 469 712 | `ae350a67c3` | 32 768 | **`e5f741c10a`** ← 再变 |

完整 SHA-256（S0）：
- db：`2fb9e76bc8b8bb820a77e21342abe7b079f687749503315e13c0cf95106675e0`
- wal：`ae350a67c35fbd3c958a52422c642fe9f4771f6fa68f5e0db720ec3f2dfd2d1d`
- shm：`ee858f2ba41cd0f98bc57420bcfb6cb8f8e1d466f351a839604498dc96abf1fa`

### 4.4 行数与事务结果

| 读取点 | 结果 |
|---|---|
| S1（R 的首条 SELECT） | `2000` ✅ |
| S5（新只读连接） | `2000` ✅ |

### 4.5 SQLite 错误码与原始错误信息

**无错误**。三个关键步骤全部成功：

```json
[{"step":"R.BEGIN + 首条 SELECT（持读事务）","begin":{"ok":true,"value":"ok"},"firstRead":{"ok":true,"value":2000}},
 {"step":"W.close()（R 持读事务）","result":{"ok":true,"value":"ok"}},
 {"step":"R.close()（持读事务时直接关闭）","result":{"ok":true,"value":"ok"}}]
```

特别记录：`R.close()` 在**事务未提交**时直接关闭，**没有抛错**（Node 的 `DatabaseSync.close()` 隐含回滚读事务，不返回 `SQLITE_BUSY`）。这与写事务的行为可能不同，本轮未测（`[I]`）。

### 4.6 实际观察与预期的差异

| 预期 | 实际 | 判定 |
|---|---|---|
| `[D-22]`：读者的 end mark 会阻止 checkpoint 前进 | **完全证实**。`W.close()` 时 db 一字节未变（4096 / `2fb9e76bc8`），wal 469 712 完整保留 | `[D]` → `[E]` |
| 只读连接的 `BEGIN+SELECT` 会写 shm | **证实**。shm SHA `ee858f2b` → `ba0a317a` | `[I]` → `[E]` |
| `R.close()` 作为最后连接会 checkpoint / 删 wal | **未发生**。db/wal/shm 全部不变 | **阻断项解除** |
| 新连接的读取会改 shm | **证实**。shm SHA 再次变化（`ba0a317a` → `e5f741c1`），wal 仍 469 712 | `[E]` |

### 4.7 本节结论（U1 问题的最强证据）

U1b 构造的正是 V2 §6.2 担心的那个时序：

```
t1  meow 写连接打开并写入
t2  我们打开只读连接并开始读（持事务）
t3  meow 关闭连接        → checkpoint 被我们的 end mark 阻塞
t4  我们关闭连接（成为最后一个连接）
```

在 t4 之后观察：**主库 SHA-256 不变、WAL 仍为 469 712 字节、SHM 仍在、数据仍可读**。

> **结论：只读连接作为"最后一个连接"关闭时，不执行 checkpoint、不删除 `-wal`/`-shm`、不修改主库。**
> V2 的阻断项 U1 **不成立**，可以关闭。live 分支的"数据丢失级风险"不存在。

---

## 5. U1c：异常退出遗留 WAL 时的只读连接行为

### 5.1 环境与参数

| 项 | 值 |
|---|---|
| 构造方式 | **独立子进程 + `SIGKILL`**（不是文件复制） |
| 子进程参数 | `journal_mode=wal`、`wal_autocheckpoint=0`、100 事务 × 20 行 = 2000 行 |
| 子进程回读 | `{"ready":true,"committed":2000,"journalMode":"wal","synchronous":2}` |
| kill 结果 | `{ "code": null, "signal": "SIGKILL", "ms": 5 }` |
| WAL 头（存活时/崩溃后/只读关闭后） | 三者完全一致：magic `0x377f0682`、ckptSeq `0`、salt1 `582904089`、salt2 `1503068443` |

### 5.2 完整步骤

```
1. 父进程 spawn(node, [本脚本, '--child-wal', dbPath])
2. 子进程：建库 → WAL → wal_autocheckpoint=0 → 2000 行 → 打印 ready → setInterval 保活
3. 父进程收到 ready → 采样 S0
4. child.kill('SIGKILL') → 等 exit（实测 5 ms）
5. sleep 300 ms（让内核释放句柄）→ 采样 S1
6. R = DatabaseSync(db, { readOnly: true }) → SELECT count(*) → 采样 S2
7. R.close() → 采样 S3
8. 新只读连接读 → 采样 S4
```

### 5.3 文件清单（逐阶段）

| 阶段 | `memory.db` | `memory.db-wal` | `memory.db-shm` |
|---|---|---|---|
| S0 子进程存活 | **4 096** | 469 712 | 32 768 |
| S1 崩溃后 | 4 096 | 469 712 | 32 768 |
| S2 只读打开并读 | 4 096 | 469 712 | 32 768 |
| S3 只读关闭 | 4 096 | 469 712 | 32 768 |
| S4 最终 | 4 096 | 469 712 | 32 768 |

> 主库**只有 4 096 字节 = 1 页**。2000 行数据**全部在 WAL 中**，主库几乎为空。这是"WAL 完全未回填"的极端场景。

### 5.4 主库 SHA-256（全值）

| 阶段 | SHA-256 |
|---|---|
| S0 子进程存活 | `2fb9e76bc8b8bb820a77e21342abe7b079f687749503315e13c0cf95106675e0` |
| S1 崩溃后 | **同上**（崩溃未改变主库） |
| S2 只读打开并读 | **同上** |
| S3 只读关闭 | **同上** |
| S4 最终 | **同上** |

`shaStableAcrossRoOpenClose: true`、`shaChangedCrashToFinal: false`。

### 5.5 行数与事务结果

| 读取点 | 结果 | 说明 |
|---|---|---|
| 子进程提交数 | 2000 | 崩溃前已全部提交 |
| S2 只读连接读 | **2000** ✅ | 从 WAL 重放得到 |
| S4 新只读连接读 | **2000** ✅ | 仍然可读 |

### 5.6 SQLite 错误码与原始错误信息

**无错误**。只读连接成功完成 WAL 恢复并读出全部 2000 行：

```json
{"readViaRO":{"ok":true,"rows":2000},
 "shaStableAcrossRoOpenClose":true,
 "shaChangedCrashToFinal":false,
 "walExistedAtCrash":true,
 "walDeletedByRoClose":false,
 "shmDeletedByRoClose":false}
```

### 5.7 实际观察与预期的差异

| 预期 | 实际 | 判定 |
|---|---|---|
| 崩溃遗留 WAL 时，只读连接能读出全部已提交数据 | **完全证实**（2000/2000，主库仅 1 页） | `[I]` → `[E]` |
| 只读连接读 WAL 需要可写的 shm | 本轮 shm 残留且可写，**未构成反例**；shm 不可写的情形仍未测（U2 未批准） | 仍为 `[I]` |
| 只读关闭会删 wal/shm 或改主库 | **未发生**（SHA 与文件大小全程不变） | 阻断项再次否定 |
| （无此预期） | 只读连接**没有**触发任何 checkpoint：主库仍是 1 页 | 新事实：只读连接不会"顺手"回填 |

### 5.8 结论

这是 U1 系列中**最强的场景**：主库 1 页、WAL 469 KB、写者已死。只读连接完整恢复并读出全部数据，且**关闭后源工作区一字节未变**。

> 结合 U1a/U1b：**"只读连接关闭"这一动作在三个不同场景（空闲 / 持读事务 / 崩溃遗留）下都无副作用。**
> U1 的阻断性已解除。

唯一遗留：`-shm` 的可写性未测（U2 未批准），见 §8.1。

---

## 6. U6：hot journal 下的只读连接行为

### 6.1 环境与参数

| 项 | 值 |
|---|---|
| 构造方式 | 独立子进程 + 未提交事务 + `SIGKILL` |
| **关键参数** | `PRAGMA cache_size = 10`（页）——**必须**，否则脏页不 spill，journal 头 magic 为零，构造不出 hot journal（见 §2.4 R6） |
| 未提交数据量 | 400 行 × 4 096 字节 BLOB ≈ 1.6 MB（远超 10 页 cache） |
| 已提交数据 | 1 行 |
| 崩溃时主库大小 | **1 826 816 字节**（≈ 446 页，脏页已 spill） |
| `synchronous` | `2`（FULL） |
| 测试模式 | `DELETE` / `TRUNCATE` / `PERSIST` / `MEMORY` / `OFF` |

### 6.2 完整步骤（每个模式重复一次）

```
1. spawn 子进程：PRAGMA journal_mode=<MODE> → cache_size=10 → CREATE TABLE
2. 插入 1 行并提交
3. BEGIN IMMEDIATE → 插入 400 行（4KB BLOB）→ 不提交 → 打印 ready → 保活
4. 父进程采样 S0（子进程存活、事务未提交）
5. SIGKILL → sleep 300ms → 采样 S1（崩溃现场）
6. 解析 <db>-journal 头：magic / nRec / dbOrigSize / sectorSize / pageSize
7. R = DatabaseSync(db, { readOnly: true }) → SELECT count(*) → 采样 S2
8. R.close() → 采样 S3
9. 读写连接读一次 → 采样 S4
10. 再次解析 journal
```

### 6.3 文件清单（崩溃后 S1）

| 模式 | `memory.db` | `memory.db-journal` | 其它 |
|---|---|---|---|
| DELETE | 1 826 816 | **9 728** | — |
| TRUNCATE | 1 826 816 | **9 728** | — |
| PERSIST | 1 826 816 | **9 728** | — |
| MEMORY | 1 826 816 | **不存在** | — |
| OFF | 1 826 816 | **不存在** | — |

### 6.4 journal 头解析（崩溃后 S1，逐字段）

| 模式 | 存在 | 大小 | magic（hex） | magic 有效 | nRec | dbOrigSize | sectorSize | pageSize | 判定 |
|---|---|---|---|---|---|---|---|---|---|
| DELETE | 是 | 9 728 | `d9d505f920a163d7` | ✅ | 2 | 2 | 512 | 4 096 | **hot-suspected** |
| TRUNCATE | 是 | 9 728 | `d9d505f920a163d7` | ✅ | 2 | 2 | 512 | 4 096 | **hot-suspected** |
| PERSIST | 是 | 9 728 | `d9d505f920a163d7` | ✅ | 2 | 2 | 512 | 4 096 | **hot-suspected** |
| MEMORY | 否 | — | — | — | — | — | — | — | **absent** |
| OFF | 否 | — | — | — | — | — | — | — | **absent** |

magic 与 `[D-17]` 的官方取值完全一致：`0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7`。

### 6.5 主库 SHA-256（逐阶段，全值前缀 12 位）

| 模式 | S1 崩溃后 | S2 只读读中 | S3 只读关闭 | S4 读写连接后 |
|---|---|---|---|---|
| DELETE | `634a5d20cdaf` | （读失败，未采样） | `634a5d20cdaf` | `1dc0ae1bc349`（**回滚** → 8 192 字节） |
| TRUNCATE | `faa714276519` | 同上 | `faa714276519` | `1dc0ae1bc349`（同上） |
| PERSIST | `bdc90682e05f` | 同上 | `bdc90682e05f` | `1dc0ae1bc349`（同上） |
| MEMORY | `e09fbbe2aefa` | `e09fbbe2aefa` | `e09fbbe2aefa` | `e09fbbe2aefa`（**未改变**） |
| OFF | `7059cfee314d` | `7059cfee314d` | `7059cfee314d` | `7059cfee314d`（**未改变**） |

`shaChangedByRoRead` 全部为 **false**。

### 6.6 行数与事务结果

| 模式 | 已提交期望 | 只读连接读到 | 读写连接读到 | journal 最终 |
|---|---|---|---|---|
| DELETE | 1 | **报错** | 1 | **不存在**（被读写连接回滚后删除） |
| TRUNCATE | 1 | **报错** | 1 | **不存在** |
| PERSIST | 1 | **报错** | 1 | **不存在** |
| MEMORY | 1 | **1** | 1 | 不存在 |
| OFF | 1 | **1** | 1 | 不存在 |

### 6.7 SQLite 错误码与原始错误信息（完整）

**DELETE / TRUNCATE / PERSIST（三种模式完全相同）**：

```json
{
  "name": "Error",
  "message": "attempt to write a readonly database",
  "code": "ERR_SQLITE_ERROR",
  "errcode": 776,
  "errstr": "attempt to write a readonly database"
}
```

> 以上为脚本 `dumpError()` 采集到的**全部**字段。本轮刻意未采集 `stack`（与分析无关，且会掩盖真正的 errcode）。

**`errcode` 解算**：

```
776 = 0x0308
    = 8 | (3 << 8)
    = SQLITE_READONLY | (3 << 8)
    = SQLITE_READONLY_ROLLBACK
```

即：SQLite 明确告诉调用者「这个库需要回滚，但连接是只读的，我拒绝」。

**错误文案有误导性**：`"attempt to write a readonly database"` 表面上像"你试图写"，实际语义是"我需要写（回滚）但你只读"。这条必须写进代码注释，否则后续维护者会误判为"我们的代码在写库"。

**MEMORY / OFF**：无错误，`SELECT count(*)` 返回 `1`。

### 6.8 实际观察与预期的差异

| 预期（V2 §7.4，`[I]` 级） | 实际 | 判定 |
|---|---|---|
| hot journal + 只读连接 → 返回 `SQLITE_READONLY_ROLLBACK` | **完全证实**，errcode 776 | `[I]` → `[E]` |
| 只读连接不会回滚、不会写源库 | **证实**：db SHA 与 journal 文件在只读阶段完全不变 | `[I]` → `[E]` |
| `journal_mode=MEMORY/OFF` 崩溃后不可检测 | **证实**：无 journal 文件，只读连接**静默成功** | `[X]` 得到实证 |
| `[D-16]`：journal 有效 = 存在 + 有效 header | **证实**：PERSIST 崩溃时 header 有效（`d9d5...`），未被清零 | `[D]` → `[E]` |
| （无此预期） | 读写连接回滚后，三种模式的 db 都收敛到**同一个 SHA**（`1dc0ae1bc349`，8 192 字节），且 journal 被删除 | 新事实：回滚结果是确定的 |
| （无此预期） | MEMORY/OFF 崩溃后，主库**永久保留 1.8 MB 的未提交孤儿页**，读写连接也不回收 | 新事实，见 §6.9 |

### 6.9 MEMORY / OFF 的正确解读（防止过度乐观）

实测：无 journal，只读连接成功读到 `1` 行（正确值），读写连接也读到 `1` 行，主库保持 1 826 816 字节不变。

**不能**由此得出"MEMORY/OFF 崩溃是安全的"。正确解读是：

1. 400 行未提交数据确实被写进了主库文件，成为**孤儿页**。精确核算：崩溃后 1 826 816 字节，正常回滚后 8 192 字节，差额 **1 818 624 字节 = 444 页 × 4 096**，即 444 个孤儿页（400 个数据页 + 44 个溢出/结构页）；
2. 它们**不可见**，因为 B-tree 的根页/父指针未被修改（SQLite 先在叶页写入，最后才改父指针）；
3. 本轮崩溃点恰好落在"叶页已写、父指针未改"的窗口内 → 可见数据仍是最后提交状态；
4. **若崩溃发生在父指针已更新而数据页未写完的窗口，就会读到结构损坏**。本轮没有构造到该窗口。

因此这条的正确表述是：

> `[E]` 在这一次崩溃中，MEMORY/OFF 的库**恰好**处于一致的可见状态。
> `[X]` 这不构成"安全"的证明；`journal_mode=MEMORY/OFF` 崩溃后的一致性**无法保证**，且**无法检测**。

附带发现：这 1.8 MB 孤儿页在读写连接打开后**没有被回收**（S4 大小不变）。它们会一直占着文件，直到 `VACUUM`。对 `.dsh-meow` 的磁盘占用是一个实际影响，但不是正确性问题（`[I]`：未验证 freelist 是否把它们标记为可用）。

---

## 7. 横向对比与判定

### 7.1 三条问题的直接回答

| 问题 | 回答 | 证据 |
|---|---|---|
| **只读连接的打开会不会改变源工作区？** | **空闲打开不会**（U1a S0=S1，shm SHA 不变）。**一旦执行语句就会**（U1b：shm SHA 变）。 | `[E]` |
| **只读连接的关闭会不会改变源工作区？** | **不会**。三个场景（空闲 / 持读事务 / 崩溃遗留）下：主库 SHA 不变、wal/shm 不删、不 checkpoint。 | `[E]` |
| **在 `-wal`/`-shm` 缺失时读取会怎样？** | **会重建它们**（shm 32 768 + 0 字节 wal），且**关闭后不清理**。 | `[E]` |

### 7.2 对 V2 报告的修订

| V2 结论 | 修订 | 依据 |
|---|---|---|
| §6.2：只读连接可能是"最后一个连接"，close 会 checkpoint 并删除 WAL，**数据丢失级风险** | **推翻**。只读 close 不做任何事。阻断项 U1 关闭 | U1a/U1b/U1c |
| §6.8：live 分支的"零写入"在原理上不成立（会写 shm 读标记） | **维持并加强**。不仅写 shm，还会**创建** wal+shm 且不清理 | U1a S2b |
| §6.3：读者会阻塞 checkpoint | **证实且更强**：读者持事务时，写者 close 的 checkpoint **完全无法推进**（db 一字节未变） | U1b S2 |
| §4.4：`-wal` 消失不能简单记 `NONE` | **维持**，并给出时序判据 `H_a 存在 && H_b 不存在 → fail-closed` | §2.1.2 |
| §7.4：hot journal 时只读连接返回 `SQLITE_READONLY_ROLLBACK` | **证实**，errcode 776，且不写源库 | U6 |
| §7.6：`MEMORY/OFF` 崩溃残留不可检测 | **证实**：无 journal、只读静默成功 | U6 |
| `[D-3]`：WAL 文件在"任何连接"打开期间存在 | **措辞与实测不符**：写者关闭时删除了 WAL，尽管只读连接仍打开。只读连接不参与"最后连接"判定（§3.9） | `[E]` |
| §3.3：`size` 只在 db 页数增长时变化；只回填不增长时不变 | **增长分支被验证**：U1a 中 checkpoint 使 db 由 1 页增至 7 页（4 096→28 672），size 确实变了。但"只回填、不增长"的分支本轮**未构造到**（需写满已有页后再回填），V2 的判断仍为 `[I]` | `[I]` 保留 |

### 7.3 新增的设计约束（必须写进 S1 实现）

| # | 约束 | 理由 |
|---|---|---|
| **C-N1** | 读 WAL 头 `H_a` **必须先于**复制主库；`H_b` **必须晚于**复制 WAL | §2.1.1 R1/R2 |
| **C-N2** | 新增判据 `H_a 存在 && H_b 不存在 → snapshot-wal-vanished`（fail-closed） | §2.1.2 |
| **C-N3** | live 分支必须在 `open` 前检查 `-wal` **与** `-shm` 同时存在，并在 `open` 后复核 | U1a：缺失时读取会重建 |
| **C-N4** | 不得依赖"`-shm` 存在 ⟹ 我们没写"这一推论；shm 可能是我们自己（或上一轮）留下的 | U1a S2b |
| **C-N5** | 若检测到本轮**创建了** shm/wal（open 前不存在、open 后存在），记录 `live-created-artifact` 并在该轮 fail-closed | U1a |
| **C-N6** | direct 分支遇到 hot journal 时必须把 `errcode 776` 翻译为 reason `journal-hot-confirmed`，**不得**把原始文案 `"attempt to write a readonly database"` 直接透出给用户 | U6 |
| **C-N7** | 不得用 `journal_mode=MEMORY/OFF` 场景下的"读取成功"作为安全判据 | U6 §6.9 |

---

## 8. 未验证推论与平台边界

### 8.1 本轮**没有**验证的（`[I]` / `[X]`）

| # | 未验证项 | 为什么重要 | 怎么解决 |
|---|---|---|---|
| I-1 | `-shm` 存在但**不可写**时，只读连接能否读 | live 分支的多用户/沙箱可用性 | **U2**（未批准） |
| I-2 | 只读连接重建 shm 时，meow 下次打开的交互（是否报错、是否重建 wal-index） | §3.8 的残留文件是否会伤到 meow | 新增实验：U8（重建残留 → 写者打开） |
| I-3 | `DatabaseSync.close()` 在**写事务**未提交时的行为 | 与 U1b 的读事务行为可能不同 | 新增实验 |
| I-4 | 掉电/OS 崩溃（而非进程崩溃）后的行为 | `synchronous=2` 只能覆盖进程崩溃 | 需要真实断电或虚拟机，超出范围 |
| I-5 | 0 字节 `-wal` 是否被下一个写者正确识别为空 WAL | 影响 §3.8 的垃圾文件是否有害 | 新增实验 |
| I-6 | MEMORY/OFF 崩溃在"父指针已更新"窗口下的行为 | §6.9 的乐观解读可能不成立 | 构造更精确的崩溃点（需注入故障，成本高） |
| X-1 | 主库被整文件替换（`VACUUM INTO` 覆盖）时的行为 | 唯一能产生"混杂"的路径 | 无法检测，只能假设 |
| X-2 | 网络文件系统上的行为 | `[D-24]`：WAL 不支持网络盘 | 检测到 UNC 路径直接跳过 |

### 8.2 平台边界（不得外推）

| 结论 | 可外推到 Linux？ | 原因 |
|---|---|---|
| 只读 close 无副作用 | **未知**。POSIX 语义下 unlink 已打开文件不报错，`sqlite3WalClose` 的分支可能不同 | 必须在 Linux CI 上重跑 |
| 写者 close 会删 wal/shm 且无视只读连接 | **可能不同**（Windows 的 delete-pending 与 POSIX unlink 语义不同） | 同上 |
| 只读连接重建 shm + 0 字节 wal | **可能不同**（POSIX 下 mmap 的文件被 unlink 后仍可用，未必触发重建） | 同上 |
| `errcode 776` = `SQLITE_READONLY_ROLLBACK` | **是**（错误码是跨平台的，`[D]` 级） | 可外推 |
| journal magic / nRec / sectorSize 布局 | **是**（`[D-17]`，格式跨平台） | 可外推 |
| 只读连接能读崩溃遗留 WAL | **是**（`[D]` 保证的恢复机制） | 可外推 |

> **建议**：把 U1a/U1b/U1c/U6 加入 CI 的 `ubuntu-latest` matrix（现有 CI 已是 Win/Linux × 22/24），作为 `scripts/experiments/` 的非阻塞步骤运行，用于观察跨平台差异。这是一条待批准的建议，本轮未改 CI。

---

## 9. 结论

### 9.1 对 U1 的最终判定

> **V2 的阻断项 U1 不成立。**
> 只读连接在"空闲"、"持活跃读事务"、"崩溃遗留 WAL"三种场景下关闭，均不执行 checkpoint、不删除 `-wal`/`-shm`、不修改主库字节（主库 SHA-256 前后完全一致）。
> live 分支的"数据丢失级风险"在 win32 + NTFS + Node 22.22.2 + SQLite 3.51.2 上**未观察到**，可以解除阻断。

但**新增一条同级约束**（C-N3/C-N4/C-N5）：只读连接在文件缺失时**会创建** shm/wal 并留下，这使"零写入"在当前 v0.1 的闸门设计下不成立。这不是风险，是必然事件。

### 9.2 对 U6 的最终判定

> hot journal 场景下，只读连接返回 `SQLITE_READONLY_ROLLBACK (776)` 且不写源库——**direct 分支可以依赖错误码作为权威判据**，自研 journal 预检只用于产生 reason code。
> `journal_mode=MEMORY/OFF` 崩溃后**无任何可检测痕迹**，只读连接静默成功——该 `[X]` 边界得到实证，必须在 README 中明写。

### 9.3 S1 是否具备编码条件

| 条件 | 状态 |
|---|---|
| U1 阻断项 | ✅ **已解除**（win32） |
| U6 阻断项 | ✅ **已解除**（错误码可依赖） |
| I2′ 时序约束（R1/R2） | ✅ 已在 §2.1 定稿，可实现对 |
| `-shm` 不可写（U2） | ⚠ 未测。实现时应**保守**：`accessSync(shm, W_OK)` 不通过就跳过 live |
| 跨平台一致性 | ⚠ 未验证。Linux 上的三条结论均为 `[I]` |
| D9′（是否接受"可能陈旧"） | ⚠ **仍未裁决**，这是产品语义问题，实验不能回答 |

**建议**：S1 可以进入编码，但需先裁决 D9′；且 live 分支的实现必须写成"U2 未通过则自动降级 snapshot"，而不是假设 shm 一定可写。

### 9.4 本轮交付物

| 文件 | 说明 |
|---|---|
| `docs/PHASE1-S1-EXPERIMENT-REPORT.md` | 本文件 |
| `scripts/experiments/s1-probe.mjs` | 实验脚本（可直接复现，`--only=` 支持单项重跑） |

原始 JSON 输出（`exp-u1a.json` / `exp-u1b.json` / `exp-u1c.json` / `exp-u6.json`）已生成于工作区上级目录，**未放入仓库**（体积与噪音考虑）；需要归档的话可另行指示。

### 9.5 停止点

按要求停止于此。**未开始任何 S1 编码**，未修改业务代码，未提交、未推送、未合并。等待人工审核后再决定下一步。

---

## 附录 A：实验环境完整记录

```
node            v22.22.2
sqlite          3.51.2
libuv           1.51.0
platform        win32
release         10.0.26200
arch            x64
filesystem      NTFS   (Get-Volume -DriveLetter C)
tmpdir          C:\Users\ZYqb\AppData\Local\Temp
module status   node:sqlite experimental (ExperimentalWarning on import)
```

## 附录 B：复现方式

```bash
# 全部四项
node scripts/experiments/s1-probe.mjs

# 单项
node scripts/experiments/s1-probe.mjs --only=u1a
node scripts/experiments/s1-probe.mjs --only=u1b
node scripts/experiments/s1-probe.mjs --only=u1c
node scripts/experiments/s1-probe.mjs --only=u6

# 落盘 JSON
node scripts/experiments/s1-probe.mjs --json=result.json
```

脚本内置三重沙箱断言（§1.2），任何含 `.dsh` 的路径会以 exit 90 中止，任何越出 `ROOT` 的路径以 exit 91 中止。

## 附录 C：证据分级对照

| 结论 | 等级 | 来源 |
|---|---|---|
| WAL 文件在任何连接打开期间存在；最后连接关闭时 checkpoint 后删除 | `[D]` | `wal.html` §4 / §6（V2 引用 D-3/D-4） |
| 只读 WAL 库需要 shm 写权限或目录写权限 | `[D]` | `wal.html` §1（D-2） |
| 读者 end mark 阻止 checkpoint | `[D]` | `wal.html` §2.2（D-22） |
| journal 有效 = 存在 + 有效 header；magic `d9d505f920a163d7` | `[D]` | `fileformat.html` §3（D-16/D-17） |
| WAL salt-1 每次 checkpoint 递增 | `[D]` | `fileformat2.html` §4.4（D-8） |
| **只读 close 不 checkpoint / 不删 wal / 不改主库** | **`[E]`** | 本报告 §3.7 §4.6 §5.7 |
| **写者 close 删 wal/shm 且无视只读连接** | **`[E]`** | 本报告 §3.7 |
| **只读连接会重建 shm + 0 字节 wal 且不清理** | **`[E]`** | 本报告 §3.8 |
| **只读连接持事务时写者 checkpoint 完全无法推进** | **`[E]`** | 本报告 §4.6 |
| **崩溃遗留 WAL 时只读连接可完整读出** | **`[E]`** | 本报告 §5.5 |
| **hot journal → errcode 776，且不写源库** | **`[E]`** | 本报告 §6.7 |
| **MEMORY/OFF 崩溃后无可检测痕迹，只读静默成功** | **`[E]`** | 本报告 §6.8 |
| 只读连接重建 shm 的**机制**（wal-index 失效后重建） | `[I]` | 未读 SQLite 源码 |
| `-shm` 不可写时的行为 | `[I]` | U2 未做 |
| Linux 上的相同行为 | `[I]` | 未在 Linux 跑 |
| 主库被整体替换 | `[X]` | 不可检测 |
