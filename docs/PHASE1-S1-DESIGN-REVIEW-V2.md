# Phase 1 · S1 设计审查（第二轮 / V2）

> 对象：`dsh-memory-recall` v0.2 `S1 · SQLite WAL 一致性快照`
> 基线：branch `v0.2-dev` @ `a7c2a7509e3328a6c08914596534fb531409df36`
> 前序：`docs/PHASE1-S1-DESIGN-REVIEW.md`（V1，737 行，结论 CONDITIONAL PASS）
> 本轮性质：**纯只读设计审查**。不编码、不建库、不连库、不 checkpoint、不提交、不推送。
> 日期：2026-11-27

---

## 0. 结论

### 0.1 一句话

V1 的三条不变量在**方向上是对的**，但在**证据结构上是错的**：它把一个不可判定的前提（I1）当成定理的输入，把两个只能做归因的观测（I2/I3）当成保证，并把一个可能造成**数据丢失**的操作（只读连接关闭）降级为"未解决问题"。

V2 修正后的结论不变——**CONDITIONAL PASS，暂不批准 S1 编码**——但放行条件的性质变了：从"补测试 + 做决策"变成"**必须先关闭一个数据丢失级未知项，且必须先重写定理的证明结构**"。

### 0.2 六项逐条判定

| # | 审查项 | V1 结论 | V2 结论 | 变化 |
|---|---|---|---|---|
| 1 | **I1** 元数据指纹是否足以证明复制期间主库未被修改 | 是，可作为不变量前提 | **不足以证明，且不需要证明**；降级为启发式检测（advisory）。定理必须改写为不含 I1 的形式 | **重写** |
| 2 | **I2** 仅比较 WAL 头是否足以判断世代连续 | 足以判定 reset | **能判定"同一文件上的 reset"，不能判定"文件身份被替换"**；须改为方向性判据 + 启用 WAL 头自校验 | **收窄 + 加强** |
| 3 | **I3** scanWal / 最后提交帧 / dbSize / page_count / quick_check 的关系 | 三者共同构成边界自洽性 | **必须拆成 I3a/I3b/I3c**；`quick_check` 与 `page_count` 等式**都不能证明事务一致性**；I3c 明确不可证 | **拆分** |
| 4 | **live 分支**只读连接是否改变源工作区 | 可能写 `-shm` 读标记（窄缝） | **可能删除源库的 `-wal`，从而丢弃已提交事务**。这是数据丢失级风险，**升级为阻断项**；U1 未通过前 live 分支不得实现 | **升级为阻断** |
| 5 | **direct 分支**如何识别 hot journal | `hdr[18]===1` 即走 direct | **`hdr[18]===1` 不构成任何安全结论**；安全性来自 SQLite 锁协议 + 错误码，不是来自文件头 | **换依据** |
| 6 | **backup API** 在 WAL / 只读 / 无 SHM 下的行为 | 能力为真但"无适用位" | 结论保留，**理由必须改写**：不是"不需要"，而是"前置动作本身违反零写入"；同时它是唯一有官方一致性保证的导出手段，价值要单列 | **理由重写** |

### 0.3 三条必须写进结论的硬事实

1. **微软只保证"改变句柄关闭时"时间戳正确**（`[D-1]`）。我们要检测的对象恰恰是一个被其他进程长期持有写句柄的文件。因此 I1 **在原理上**无法提供证明，不只是"精度不够"。
2. **`wal.html` 明确写着"最后一个连接关闭时做一次 checkpoint 并删除 WAL 及其共享内存文件"**（`[D-4]`），且同页说"WAL 文件在任何连接打开期间都存在"（`[D-3]`）。二者合起来意味着：**我们的只读连接有可能成为"最后一个连接"并触发删除**。V1 把它列为 U1 且注明"不阻塞设计"，这个定级是错的。
3. **官方文档在"只读 WAL 库对 `-shm` 的权限要求"上自相矛盾**：§1 要求写权限，§5 只要求可读（`[D-2]` vs `[D-5]`）。任何以文档为依据的结论在这里都必须降级为推论，并交给实验裁决。

### 0.4 本轮证据构成（重要）

| 等级 | 含义 | 本轮数量 |
|---|---|---|
| `[D]` | SQLite / Microsoft / Node 官方文档明文保证 | **26 条**（见附录 A，编号 D-1…D-26） |
| `[E-api]` | 本机 API 存在性与版本探测（不触库） | **3 条** |
| `[E]` | 合成数据库上的行为实验验证 | **0 条** |
| `[I]` | 未验证推论（有文档或源码依据，但未实测） | 全文标注 |
| `[X]` | 无法提供绝对保证的边界 | **7 处**（§3.7、§4.6、§5.6、§6.8、§7.7、§8.7、§12） |

> **本轮 `[E]` 为零。** 这是有意为之：任务书要求"如果需要实验，只能提出实验方案；未经批准不得执行"。因此本报告中**任何**关于 SQLite 运行时行为的陈述，只要不是 `[D]`，一律标 `[I]`，不得被下游当作已验证事实引用。V1 §7 标题写作"实测 + 文档"，其中"实测"仅指 `process.versions.sqlite` 与 `typeof` 探测，属 `[E-api]`，不构成任何 WAL 行为证据。此项在 V2 中已重新标注。

---

## 1. 审查边界与只读证明

### 1.1 基线（执行于 2026-11-27 13:5x）

```
HEAD    a7c2a7509e3328a6c08914596534fb531409df36   (= origin/v0.2-dev)
branch  v0.2-dev
tag     v0.1.0-frozen  annotated a3dbf891 → commit 000ecf2f  (已推送，未重打未移动)
main    000ecf2febd8c872da3365bdcc6f321a70fe02f9   (未动)
status  ?? docs/PHASE1-S1-DESIGN-REVIEW.md          (V1 报告，未 add)
```

V2 报告为**第二个**未跟踪文件。除 `docs/` 下两份报告外，工作区无任何改动。

### 1.2 本轮读取的文件

| 文件 | 用途 |
|---|---|
| `lib/db.js`（全文 130 行） | 复核 `openReadOnly`、`loadEntries`、`readSkipInject`、`closeAll` 的行级语义 |
| `docs/PHASE1-S1-DESIGN-REVIEW.md` | 逐节比对 V1 论断，定位需推翻/收窄处 |
| `V0.1-FROZEN.md`、`package.json` | 确认冻结清单与 `engines` 现状 |
| SQLite 官方文档 4 篇 | `wal.html`、`fileformat.html`、`fileformat2.html`、`backup.html` |
| Node 官方文档 1 篇 | `node:sqlite`（v24 线） |
| Microsoft 官方文档 1 篇 | `File Times` |
| libuv 源码 1 处 | `src/win/fs.c` · `fs__stat_handle` 的时间字段映射 |

### 1.3 本轮**未**做的事（负面清单）

- 未创建任何 SQLite 数据库（含内存库以外的任何库）
- 未打开 `~/.dsh-meow/memory.db` 或任何真实 DSH / meow 数据库
- 未执行 `PRAGMA`、未执行 checkpoint、未执行 `VACUUM`
- 未运行 `node --test`（会创建临时库）
- 未修改 `lib/`、`index.js`、`test/`、`scripts/`、`.github/`
- 未 `git add` / `commit` / `push` / `tag`

唯一执行过的 Node 命令是模块导出探测（不打开数据库）：

```js
import('node:sqlite').then(m => [Object.keys(m), typeof m.backup])
// → exports: DatabaseSync,StatementSync,backup,constants,default ; backup: function
// → node v22.22.2
```

---

## 2. 证据分级体系（本轮方法论）

V1 的核心问题是**结论与证据的强度不匹配**：文档事实、经验判断、设计选择被写成同一种语气。V2 引入四级标记，全文强制使用。

### 2.1 四级定义

| 标记 | 定义 | 可否作为设计前提 | 可否作为定理输入 |
|---|---|---|---|
| `[D]` | 官方文档**明文**陈述，或官方源码**逐行可见**的实现 | 可以 | 可以 |
| `[E]` | 在 `os.tmpdir()` 合成库上**实际运行**并观察到的行为 | 可以（限被测平台/版本） | 可以（限范围） |
| `[I]` | 有文档/源码依据但**未实测**的推论 | 可以，须标注 | **不可以** |
| `[X]` | 原理上无法给出绝对保证的边界 | 只能写成"已知残留风险" | 不可以 |

### 2.2 一条元规则

> **定理的输入只能是 `[D]` 或 `[E]`。**
> 用 `[I]` 当输入得到的结论，必须同样标 `[I]`，并且不得写成"保证"。

V1 §4.2 的定理以 I1 为输入，而 I1 的验证手段（文件时间戳）在目标场景下只有 `[I]` 级可靠性（§3），因此**定理整体只能算 `[I]`**。这是 V2 必须重写它的根本原因，而不是措辞问题。

---

## 3. 问题一重审：I1 文件元数据指纹是否足以证明复制期间主库未被修改

### 3.1 先把 I1 想证明的东西说清楚

V1 的 I1 原文：

> **I1（镜像非撕裂）**：`[t0,t1]` 内主库指纹（size, mtimeNs, ctimeNs, ino, dev）不变。
> ⟹ 窗口内无 checkpoint 落盘 ⟹ `DB₀ = F_db(t)` 对某个单一 t 成立。

这里有一个隐藏的推理跳跃：**"指纹不变"被当成"字节不变"的同义词**。这个等式在什么条件下成立？只有当"任何字节改动都必然改变这五个字段中的至少一个"时成立。本节逐字段检查这个条件。

### 3.2 微软对文件时间戳的保证范围（决定性）

`[D-1]` Microsoft Learn · *File Times*：

> **The only guarantee about a file time stamp is that the file time is correctly reflected when the handle that makes the change is closed.**

同一页另一句：

> **When writing to a file, the last write time is not fully updated until all handles that are used for writing are closed.**

这两句的含义必须被完整读出：

1. 微软**只保证**"改变句柄关闭后"时间戳正确；
2. 对于**正被其他进程以写句柄持有**的文件，窗口内读到的 `mtime` **不受保证**。

而我们要检测的对象，正是 `.dsh-meow/memory.db` —— **一个由 meow（better-sqlite3 / node:sqlite 写连接）长期持有写句柄的文件**。

于是 I1 面对的不是"精度够不够"的工程问题，而是"**官方明确不保证**"的语义问题：

> `[D]` 推论（严格）：在本设计的核心场景（有活跃写者的 WAL 库）中，`mtime` 的窗口内取值**不具备**"反映窗口内全部写入"的保证。
> 因此 **I1 不能作为"字节未变"的证明**。

这一条足以否决 V1 的定理结构。后面三条（精度、文件系统差异、网络文件系统）只是加重，不是主要理由。

### 3.3 五个指纹字段逐项审计

| 字段 | 来源（Windows / libuv） | 何时变化 | 能否检出"窗口内 checkpoint 落盘" | 已知反例 |
|---|---|---|---|---|
| `size` | `FILE_STANDARD_INFORMATION.EndOfFile` | 文件增长/截断 | **仅在 db 页数增加时**；checkpoint 只回填到已有页时 **size 完全不变** | checkpoint 不改变 db 页数（最常见情形） |
| `mtime` | `LastWriteTime` | 写入 | 理论上可以，但受 `[D-1]` 限制 | 写句柄未关；FAT 2s 粒度；SMB 属性缓存 |
| `ctime` | **`ChangeTime`**（元数据变更时间） | 属性/元数据变更 | 间接（写入通常伴随 ChangeTime 更新） | 语义未在 MS 文档中定义到"内容写入必更新"的强度 |
| `ino` | NTFS FileIndex（`st_ino`） | 新建文件 | **只在文件被替换时变** | 替换发生在 `t0` 之前 → 两次 stat 都是新值 |
| `dev` | 卷序列号 | 跨卷移动 | 基本不变 | 无鉴别力 |

**关于 `ctime` 的一处事实更正**（本轮通过读 libuv 源码确认，推翻一个常见误解）：

`[E-api]` `libuv/src/win/fs.c` · `fs__stat_handle`：

```c
uv__filetime_to_timespec(&statbuf->st_atim,      stat_info.LastAccessTime.QuadPart);
uv__filetime_to_timespec(&statbuf->st_ctim,      stat_info.ChangeTime.QuadPart);
uv__filetime_to_timespec(&statbuf->st_mtim,      stat_info.LastWriteTime.QuadPart);
uv__filetime_to_timespec(&statbuf->st_birthtim,  stat_info.CreationTime.QuadPart);
```

即 Windows 上 Node 的 `statSync().ctimeNs` 来自 **`ChangeTime`**，不是 `CreationTime`。这与 POSIX 的 `ctime` 语义一致（元数据变更），**不是**创建时间。

这条更正对 I1 是**有利**的（ctime 确实会随元数据变动），但它同时说明：`ctime` 的更新条件由 NTFS 定义，而微软文档并未承诺"任何内容写入必然更新 ChangeTime"。因此 `ctime` 只能算**冗余观测**，不能算**独立证据**。

**结论（字段级）**：五个字段中，只有 `mtime` 对"就地回填但不增长"的 checkpoint 敏感，而 `mtime` 恰恰是受 `[D-1]` 限制最严重的那个。`size`/`ino`/`dev` 在该场景下**恒定不变**。所以 I1 的检出能力**几乎完全依赖一个官方不保证的字段**。

### 3.4 文件系统语义差异（加重项，非主要理由）

| 文件系统 | write time 精度 | 其它语义 | 对 I1 的影响 |
|---|---|---|---|
| NTFS | 存储 100ns（FILETIME 单位）；**实际分辨率受系统时钟粒度限制**（`[I]`，未取官方文档量化） | `[D-1]` 只保证句柄关闭后正确；last access 延迟至多 1 小时更新（`[D-1]` 原文） | 主场景，受 `[D-1]` 直接限制 |
| FAT / FAT32 | **2 秒**（`[D-1]` 原文："write time has a resolution of 2 seconds"）；create time 10ms；access time 1 天 | **以本地时间存储**（`[D-1]`），DST 切换导致时间戳跳变 1 小时 | 2 秒内的 checkpoint 不可检出；DST 导致假阳性 |
| exFAT | 10ms（通用知识，未取官方页面 → `[I]`） | — | 略好于 FAT |
| SMB / 网络盘 | 客户端属性缓存（`[I]`，未取官方页面） | 客户端与服务器时钟可能不同 | 缓存期内完全不可检出 |
| 内存盘 / tmpfs | 取决于实现 | — | 副本侧无关，源侧罕见 |

`[D-1]` 的两条原文直接支撑 FAT 与 DST 两个反例：

> The FAT file system records times on disk in local time. […] When it becomes daylight saving time, the time retrieved by **GetFileTime** is off an hour, because the cache is not updated.

DST 使 `mtime` 发生 **±1 小时跳变**：既可能让"未变"看起来"变了"（假阳性 → 无谓重试），也可能在秋季回拨时让两次 stat 的差值"看起来是过去"（假阴性）。

### 3.5 NTFS 隧道效应：元数据不等于身份

`[D-6]` Microsoft 文档（经 Raymond Chen 与 `FileSystemInfo.CreationTime` 文档转述）：NTFS/FAT 存在 **file system tunneling**，删除或改名后 **约 15 秒**内（注册表 `MaximumTunnelEntryAgeInSeconds`，默认 15，最大 71）在同目录重建同名文件，会**继承原文件的创建时间与 8.3 短名映射**。

对 I1 的影响：

- 我们**没有**使用 `birthtime`，因此直接冲击为零（这是一个正确的选择，V1 未说明理由，V2 补记）；
- 但它证明了一件事：**文件元数据可以被系统主动"伪装"**。任何以元数据为身份依据的方案，都必须先排除这类机制，而不能默认元数据是内容的不变量。

### 3.6 逻辑修正：I1 可以删掉，定理仍然成立

这是本轮最重要的技术结论。V1 的定理把 I1 当前提；实际上**在"先 db 后 wal"的复制顺序下，db 镜像的撕裂会被 WAL 重放自动修复**，因此定理不需要 I1。

#### 命题（前缀单调定理）

设：

- `M` = 我们在 `[t0,t1]` 复制得到的主库镜像（**允许是撕裂的**，即由不同时刻的页拼成）；
- `W` = 随后复制的 WAL 字节序列，其头部世代为 `G_W`，其中通过链式校验的有效帧集为 `F`，最后一个提交帧定义的数据库页数为 `P`；
- `Recover(M, W)` = SQLite 在副本上执行的 WAL 恢复（从第 1 帧重放，`nBackfill` 视为 0，见 `[D-7]`）。

则：

> **若 `W` 是该 WAL 文件在某一时刻 `t_w ≥ t1` 的完整内容（或其前缀，且截断点之后无有效帧），则 `Recover(M, W)` 的结果等价于"该 WAL 最后一个有效提交帧所定义的状态"，与 `M` 是否撕裂无关。**
> 并且该状态**是数据库在某个真实时刻曾经存在过的状态**（可能是陈旧的）。

#### 证明

1. 恢复按帧顺序把每帧的页内容写入镜像：页 `p` 的最终内容是 `W` 中**最后一帧**涉及 `p` 的内容；若 `W` 中无帧涉及 `p`，则保留 `M` 中的 `p`。（`[D-7]`：恢复从第 1 帧开始重放，逐帧覆盖。）
2. `M` 中任一页 `p` 的两种来源：
   - **(a) 曾被 checkpoint 写过**：其内容必等于 `W` 中某帧 `k` 的 `p` 版本（checkpoint 的输入只能是 WAL 帧）。若 `W` 中还有更晚的 `p` 帧，重放会覆盖；若无，则 `M` 中的 `p` 就是 `W` 中 `p` 的最后一版 → 正确。
   - **(b) 从未被 checkpoint 写过**：`M` 中的 `p` 是"该页最近一次被 checkpoint 落盘"的历史内容，与 `W` 无关；若 `W` 有 `p` 帧则被覆盖 → 正确；若无 `p` 帧，说明该页自上次落盘以来未被修改 → 保留也正确。
3. 两种情况都收敛到"`W` 最后一帧定义的状态"。撕裂（`p` 来自(a)的旧版本而 `q` 来自(b)）在第 1 步的逐页覆盖中被消除，因为覆盖是**按页**而非按时间点。∎

#### 这个定理依赖什么、不依赖什么

| 依赖 | 强度 | 说明 |
|---|---|---|
| 复制顺序 **db 先、wal 后** | 必须 | 若先复制 wal 再复制 db，则 `M` 可能包含比 `W` 更晚的页 → 混杂 |
| `W` 是"某一时刻的完整内容或其前缀" | 必须 | 由"文件只追加、reset 才回卷"保证（`[D-8]`） |
| `W` 的头部与帧自洽 | 必须 | 由帧校验和保证（`[D-9]`）；头撕裂由头自身校验和排除（§4.5） |
| **I1（指纹不变）** | **不需要** | 这正是本节的结论 |
| 主库文件身份未变（未被外部替换） | 必须 | **这是新暴露的前提**，见 §3.7 |

#### 由此得到的失败模式

> 只要"db 先 wal 后 + 文件身份未变"，**所有**竞态的最坏结果是**陈旧**（少召回若干条），**不会**是**混杂**（读到从未存在过的状态）。

这与 V1 的结论方向一致，但**证明路径不同**：V1 靠"检测到变化就丢弃"，V2 靠"变化本身在结构上无害"。这个差别有实际后果——V1 在指纹漏检时会**静默产出错误结果**，V2 在指纹漏检时**仍然正确**。

#### I1 的定位（修正后）

| V1 定位 | V2 定位 |
|---|---|
| 不变量 / 定理前提 | **启发式检测器（advisory）** |
| 违反 ⟹ 结果不可信 | 违反 ⟹ fail-fast，避免"复制了却白读"；**不违反也不代表一定没变** |
| 报错码 `snapshot-unstable` | 保留，但语义改为 `snapshot-unstable-suspected`（存疑，非判定） |

I1 仍然值得保留，理由有三（都是工程理由，不是安全理由）：

1. **省成本**：主库 30MB 时复制耗时可观，若已怀疑不稳定，早退比复制完再发现更划算；
2. **可归因**：`status.json` 里区分"本轮为什么跳过"（`unstable` vs `too-large` vs `no-wal`）对 S5 的运维价值远大于一个笼统的失败；
3. **可测试**：I1 是唯一能在合成库上构造"红/绿"的窗口级检测点，去掉它会让场景 3（checkpoint 与复制同时）失去可断言的观测面——但断言的内容要改成"**允许产出陈旧结果，不允许产出混杂结果**"。

### 3.7 `[X]` 边界一：文件身份替换

I1 原本想覆盖、但实际上覆盖不了的一类场景：

> 主库在 `t0` 之前被**整文件替换**（`VACUUM INTO` 覆盖、备份还原、`rename` 换库），而 `-wal` 仍是旧库的残留。

此时：

- `M` 是新库（页布局已变，`VACUUM` 后页号全部重排）；
- `W` 是旧库的 WAL（帧里的页号指向旧布局）；
- 重放会把旧布局的页写进新库 → **混杂，且任何文件内校验都无法发现**，因为两个文件各自都完全自洽。

`ino` 可以检出"替换发生在窗口内"，但**检不出"替换发生在窗口之前"**（两次 stat 都是新 ino）。

`[X]` 结论：

> **本设计无法保证"主库文件身份在整个会话期间未变"。**
> 唯一的防御是**显式假设**：DSH / meow 不对 `.dsh-meow/memory.db` 做整文件替换（不 `VACUUM INTO` 覆盖、不从备份还原、不手工换库）。
> 该假设必须写进 README 的"已知限制"，不能只写在设计文档里。若未来发现 meow 会 `VACUUM`，则必须在每轮加一次"库头部指纹 + 表结构指纹"的软校验，且仍不能完全消除。

### 3.8 若一定要"证明"，唯一路径是什么

| 手段 | 能否证明"窗口内字节未变" | 现实性 |
|---|---|---|
| 双次全库 SHA256（复制时算一次，复制后重算） | **不能**。第二次哈希与第一次之间仍有窗口；只能把窗口从"复制耗时"缩小到"哈希耗时"，且成本翻倍 | 可作为 `paranoid` 开关 |
| 对源库加排他锁 | 能，但**会阻塞 meow 写入**，违反"不干扰业务" | 不可接受 |
| 文件系统快照（VSS / LVM / btrfs / ZFS） | **能**，这是唯一真正原子的手段 | Windows 上需管理员 + 卷影复制，插件场景不可行 |
| 让写者协作（meow 主动导出） | 能 | 需要改 meow，超出 S1 范围 |

`[X]` 结论：**在"不锁、不要求特权、不协作"的约束下，"复制期间源库绝对未被修改"这个命题不可证。**
本设计的应对不是"想办法证明它"，而是**构造一个不需要它的定理**（§3.6）。这是 V2 相对 V1 的根本性改进。

### 3.9 本节结论

| 问题 | 答案 |
|---|---|
| 元数据指纹足以证明吗？ | **不足以**。`[D-1]` 直接排除了"写句柄未关闭时 mtime 可信"这一前提；`size`/`ino`/`dev` 在关键场景恒定；FAT/SMB/DST 进一步削弱 |
| 是检测手段还是证明？ | **检测手段**，且只能做到"疑似"，做不到"确定" |
| 需要它来保证正确性吗？ | **不需要**。前缀单调定理（§3.6）不含 I1 |
| 是否夸大保证？ | V1 夸大了。V2 将其降级为 advisory，并把"不变"改述为"未观察到变化" |
| 剩余不可保证的边界 | 文件身份替换（§3.7）；窗口内 reset 且同时发生撕裂（概率极低，但仍需 I2 兜底，见 §4.6） |

---

## 4. 问题二重审：仅比较 WAL 头部是否足以判断世代连续

### 4.1 WAL 头的字段与确切语义（官方原文）

`[D-10]` `fileformat2.html` §4.1 · WAL Header Format：

> The WAL header is 32 bytes in size and consists of the following eight big-endian 32-bit unsigned integer values:

| Offset | Size | Description（原文） |
|---|---|---|
| 0 | 4 | Magic number. 0x377f0682 or 0x377f0683 |
| 4 | 4 | File format version. Currently 3007000. |
| 8 | 4 | Database page size. Example: 1024 |
| 12 | 4 | Checkpoint sequence number |
| 16 | 4 | **Salt-1: random integer incremented with each checkpoint** |
| 20 | 4 | **Salt-2: a different random number for each checkpoint** |
| 24 | 4 | Checksum-1: First part of a checksum on the first 24 bytes of header |
| 28 | 4 | Checksum-2: Second part of a checksum on the first 24 bytes of header |

`[D-8]` `fileformat2.html` §4.4 · WAL Reset：

> After a complete checkpoint, if no other connections are in transactions that use the WAL, then subsequent write transactions can overwrite the WAL file from the beginning. This is called "resetting the WAL". At the start of the first new write transaction, the **WAL header salt-1 value is incremented and the salt-2 value is randomized**. These changes to the salts **invalidate old frames** in the WAL that have already been checkpointed but not yet overwritten, and prevent them from being checkpointed again.
>
> The WAL file can optionally be truncated on a reset, but it need not be.

从这两段可以确定三件事，且都很关键：

1. **salt-1 是单调的**（"incremented"——每次 checkpoint 递增，reset 时再递增），不是纯随机。这给了一个**方向性判据**（§4.3）。
2. **salt-2 每次 checkpoint 重新随机** → 单独用 salt-2 判等，碰撞概率约 2⁻³²（`[I]`：SQLite 取 32 位随机数，未取源码确认取值方式）。
3. **reset 不截断文件** → 旧帧仍物理存在，只是因为 salt 不匹配而失效（`[D-7]` 的帧有效性规则会排除它们）。这一点决定了"读到的 WAL 可能比有效帧更长"，且**这是正常的、安全的**。

### 4.2 WAL 头自带校验和：V1 漏掉的一层免费防护

`[D-10]` 表最后两行：`Checksum-1/2` 是"a checksum on the **first 24 bytes** of header"。

这意味着：**WAL 头可以自校验**。若 reset 时 32 字节头正被重写而我们读到了半新半旧的头，校验和会失败 → 可直接判"头撕裂"。

V1 只用"复制前后各读 32 字节比较"，没有验证头自身是否自洽。V2 要求补上：

```
readWalHeader(fd) →
  { ok: true, magic, pageSize, ckptSeq, salt1, salt2 }
  | { ok: false, reason: 'short' | 'bad-magic' | 'bad-header-checksum' }
```

`bad-header-checksum` 是一个**独立且强**的信号：它说明我们读到了正在被改写的头，此时**必须 fail-closed**，而不是"当作没变"。

> 注意：头自校验只覆盖前 24 字节，不覆盖 salt 之外的内容；且它**不能**替代"复制前后比较"（因为两次读都可能各自自洽但属于不同世代）。两层都要有。

### 4.3 八种操作 × 可检测性矩阵

符号：`H_b` = 复制前读到的头，`H_a` = 复制后读到的头，`S` = 我们复制的 WAL 字节序列。

| # | 期间发生的操作 | 头的变化 | 仅比头能否检出 | 对结果的实际影响 | 判定 |
|---|---|---|---|---|---|
| 1 | **追加**新帧（含新提交） | 无 | **不能**（也不需要） | `S` 是较短前缀 → 重放到较早提交 → **陈旧** | ✅ 安全 |
| 2 | 写到一半的帧（崩溃/正在写） | 无 | 不能 | 该帧校验和失败 → 停在前一有效帧 → **陈旧** | ✅ 安全 |
| 3 | **截断到 0**（`journal_size_limit` 或显式 truncate） | 无 | **不能** | `S` 可能比"当前文件"长（读到的是截断前内容）→ 重放 → 陈旧或正确 | ✅ 安全 |
| 4 | **reset 覆写头**（salt 轮换） | salt1++、salt2 随机 | **能** | 需 fail-closed（见下） | ⚠ 检出后拒绝 |
| 5 | **reset 但不截断**（旧帧残留） | salt 变 | 能；**即使漏检也安全** | 旧帧 salt 不匹配 → 被排除 → 重放只到新世代帧 | ✅ 安全（双保险） |
| 6 | **`-wal` 被删除**（最后连接关闭） | 文件消失 | 能（记 `NONE`） | 若删除前已完成全量回填 → 主库完整；若未完成 → **静默丢事务** | ⚠ 需区分（见 4.4） |
| 7 | **`-wal` 删除后由新连接重建** | salt1 继续递增 | 能（方向性） | 旧库已全量回填 → 新 WAL 从零开始 → 安全 | ✅ 安全 |
| 8 | **整库被替换**（db+wal 一起换成另一份） | 可能 salt1 更小或无规律 | **仅靠 salt1 单调性**，且可能漏检 | **混杂** | ❌ `[X]` |

**矩阵读出的核心结论**：

> 只有第 **4** 和第 **8** 类需要 I2 拦截。
> 第 5 类即使 I2 漏检也安全（salt 失效是物理层的，不依赖我们的判断）。
> 第 1/2/3/7 类全部收敛到"陈旧"，不需要任何检测。

因此 I2 的**真实职责**被压缩到一件事：**发现"同一文件上发生了 reset，且我们复制的 WAL 与当时的主库不同世代"**。而这恰是 V1 定理里唯一需要 I2 的地方。

### 4.4 第 6 类（`-wal` 消失）为什么不能简单记 `NONE` 并通过

V1 的规则是：「`t0` 时不存在 WAL → 记 `NONE` 并视为通过」。

`[D-3]` `wal.html` §4：

> The WAL file exists for as long as any database connection has the database open. Usually, the WAL file is deleted automatically when the last connection to the database closes.

`[D-4]` `wal.html` §6：

> When the last connection to a database closes, that connection does one last checkpoint and then deletes the WAL and its associated shared-memory file, to clean up the disk.

两段合起来给出一个**条件性保证**：删除发生在"一次最后的 checkpoint"之后。如果这条路径是唯一删除途径，那么"WAL 不存在"确实意味着"主库已完整"，记 `NONE` 是正确的。

但 `wal.html` 同段紧接着写了反例：

> However, if the last process to have the database open exits without cleanly shutting down the database connection, or if the SQLITE_FCNTL_PERSIST_WAL file control is used, then the WAL file **might be retained** on disk after all connections to the database have been closed.

这说的是"可能保留"，没说"可能被非 SQLite 途径删除"。所以：

- `[D]`：SQLite 的正常删除路径**先 checkpoint 后删除**；
- `[I]`：第三方 `unlink` / 清理脚本 / 用户误删 不在任何保证范围内；
- `[X]`：我们**无法区分**"被 SQLite 正常删除"与"被外部删除"——两者都表现为"文件不存在"。

因此 V2 的规则改为：

```
walState(t0) = NONE
  → 不直接放行。追加两项检查：
    (a) 主库 hdr[18]===2（仍声明 WAL 模式）而 -wal 不存在 → 说明"WAL 被删除但模式未回退"，
        这在 SQLite 正常关闭路径下是允许的（删除 wal 不改 hdr[18]），
        在外部误删下也长这样 → 无法区分。
    (b) 因此：只允许"主库 + 无 WAL"这一组合**直接读**（direct 分支），
        不允许用它构造"快照"（因为没有 WAL 就没有需要重放的东西，复制主库即可）。
```

关键推论：**"无 WAL" 场景下，"复制"这个动作本身是多余的** —— 直接读主库（用 SQLite 的锁）即可，且不需要任何一致性证明。这消除了 V1 里"记 NONE 并视为通过"这个含糊的放行口。

### 4.5 I2 必须改成方向性判据（这是 V2 的实质加强）

V1 的 I2 是"相等"判据：`G(t1) === G(t3)`。

问题：**"相等"无法区分"没变"和"变了又变回来"**（salt2 碰撞），也无法利用 salt1 的单调性来发现"文件身份变化"。

V2 改为三值判据：

```
compareGenerations(before, after) →
  | { verdict: 'same',    note: 'H_a 与 H_b 完全一致' }
  | { verdict: 'advanced', note: 'salt1 递增，且 ckptSeq 递增或不变' }   // reset 发生
  | { verdict: 'suspect',  note: 'salt1 回退 / 跳变过大 / magic 或 pageSize 变化' }
```

判定规则：

| 观测 | 判定 | 动作 |
|---|---|---|
| `H_a.magic !== H_b.magic` 或 `H_a.pageSize !== H_b.pageSize` | `suspect` | fail-closed（`snapshot-wal-identity`）。**pageSize 变化意味着不是同一个库** |
| `H_a.salt1 === H_b.salt1 && H_a.salt2 === H_b.salt2` | `same` | 通过 |
| `H_a.salt1 > H_b.salt1`（无符号比较）且差值 ≤ 64 | `advanced` | fail-closed（`snapshot-wal-reset`），可重试一次 |
| `H_a.salt1 > H_b.salt1` 但差值 > 64 | `suspect` | fail-closed（`snapshot-wal-reset-burst`）——短时间内 64 次 checkpoint 不合理 |
| `H_a.salt1 < H_b.salt1`（回退） | `suspect` | fail-closed（`snapshot-wal-identity`）——salt1 单调，回退只能是文件被换 |

**为什么差值上限有意义**：`salt1` 每次 checkpoint +1。若复制窗口（通常几十毫秒到几秒）内 salt1 跳了 64 次，说明要么库在疯狂 checkpoint（说明写压力极大，此时本就不该复制），要么文件不是同一个。两种情况下 fail-closed 都是对的。`[I]`：64 这个数字是工程取值，需要 U 实验校准，不应写死。

**为什么"回退"是强信号**：`[D-8]` 明确 salt1 "incremented"，即单调递增（模 2³²）。回退在 2³² 次 checkpoint 内不可能发生。所以回退 ⟹ 文件身份变了 ⟹ 第 8 类场景被检出。

这补上了 V1 的一个真实漏洞：**V1 的 `salt1/salt2/ckptSeq` 等值比较，在"整库被替换成另一份同结构库"时可能偶然相等（若两份库的 WAL 都恰好处于同一 salt 状态，概率极低但非零），而方向性判据把"回退"单独抓出来，把检出面扩大了。**

### 4.6 `[X]` 边界二：无法可靠检测的情形

| 情形 | 为什么检不出 | 后果 | 缓解 |
|---|---|---|---|
| 新库的 `salt1` 恰好 **大于** 旧库，且差值 ≤ 64 | 方向性判据认为"正常前进" | 混杂 | 无。只能依赖"不替换文件"的假设（§3.7） |
| 新库 `pageSize` 与 `magic` 恰好相同 | 同上 | 混杂 | 同上。pageSize 相同是常态，鉴别力弱 |
| WAL 在复制期间被 reset **两次**，salt1 增加 2，且我们读到的头是第二次之后的 | 判为 `advanced`，fail-closed | 无（已拒绝） | — |
| 读头时刚好读到"头已写 salt、未写 checksum"的中间态 | **能**检出（头自校验失败，§4.2） | 无 | — |
| 文件系统把 `read()` 缓存在页缓存，我们读到的是旧内容而 stat 是新值 | `[I]` 未验证；POSIX 下同一 fd 的 read 与 stat 无一致性保证 | 可能读到旧头 → 判 `same` → 沿用旧判断 | 用 `O_DIRECT` 不可行；接受 |

`[X]` 结论：

> **I2 能判定"同一文件上是否发生了 reset"，不能判定"文件是否还是同一个"。**
> 后者只有 `ino`（且仅在窗口内替换时有效）+ `pageSize`/`magic` 的弱鉴别力，无法构成保证。

### 4.7 本节结论

| 问题 | 答案 |
|---|---|
| 仅比较 WAL 头足以判断世代连续吗？ | **不足以**。它只能检出 reset，检不出文件身份替换 |
| 哪些可检测？ | reset（salt 轮换）、头撕裂（自校验）、文件被删、salt1 回退、pageSize/magic 变化 |
| 哪些无法可靠检测？ | 无 WAL 时的"正常删除 vs 外部误删"；整库替换且新库 salt1 更大；页缓存导致的陈旧读 |
| 需要加强什么？ | ①启用头自校验；②改用方向性判据（含回退与跳变上限）；③"无 WAL"不再走快照分支 |
| I2 的定位 | **归因与 fail-fast**，不是"世代连续的证明" |

---

## 5. 问题三重审：scanWal / 最后提交帧 / dbSize / page_count / quick_check 的关系

### 5.1 五个概念的精确定义

| 概念 | 定义 | 来源 |
|---|---|---|
| `scanWal` | 我们自己实现的 WAL 扫描器：读头 → 逐帧验证 salt + 链式校验和 → 停在第一个无效帧 | 我们写的代码（`[I]`，未实现） |
| `lastCommitFrame` | `scanWal` 找到的**最后一个** `dbSize ≠ 0` 的帧 | `[D-11]`："For commit records, the size of the database file in pages after the commit. For all other records, zero." |
| `P`（= `dbSizeAtLastCommit`） | 该帧的 offset 4 处的值：提交后数据库的页数 | 同上 |
| `PRAGMA page_count` | SQLite 报告的数据库页数 | `[D-13]`：优先用 in-header size（offset 28），**但仅当它有效**；否则用实际文件大小 |
| `PRAGMA quick_check` | 结构完整性检查 | SQLite 语义（`[I]`：本轮未跑，未取 pragma 文档原文） |

### 5.2 关键发现：`page_count` 在 WAL 库上的来源，不是 db 头

`[D-13]` `fileformat.html` §1.3.7：

> The in-header database size is only considered to be valid if it is non-zero and if the 4-byte change counter at offset 24 exactly matches the 4-byte version-valid-for number at offset 92.

而 `[D-12]` `fileformat.html` §1.3.6 明确：

> In WAL mode, changes to the database are detected using the wal-index and so the change counter is not needed. **Hence, the change counter might not be incremented on each transaction in WAL mode.**

这两条合起来产生一个重要后果：

> 在 WAL 模式下，主库头的 `change counter` 与 `version-valid-for` **可能不匹配**（因为 change counter 不是每事务都递增，而 checkpoint 把 page 1 搬回主库时两者可能处于不同步状态）。
> ⟹ 主库头的 **in-header size 可能被判为"无效"**。
> ⟹ `PRAGMA page_count` 只能回退到"实际文件大小"或"wal-index 的 dbsize"。

`[I]`（未验证，需 U4）：SQLite 在 WAL 库上计算 page count 时，会优先使用 wal-index 中记录的"最后一个提交帧的 dbSize"，而不是主库头。这是合理的实现（否则 WAL 中有未回填的页增长就看不见），但**本轮无法从文档直接确认**。

**这直接否定了 V1 的 I3 强形式**：

> V1：`page_count === lastCommitFrame.dbSize` 是"副本恢复终止于有效提交帧"的证明。

V2 的反驳：

- 若 `page_count` 来自 wal-index 的 dbsize，那么它**本身就是 `P` 的另一个副本**，等式 `page_count === P` 变成了"同一个值的两种读法"，**不构成独立验证**（循环论证）；
- 若 `page_count` 来自文件大小，那么它等于 `ceil(文件字节数 / pageSize)`，与 `P` 相等只说明"文件大小正好是 P 页"，**不说明 WAL 重放到了哪里**；
- 两种情况都不能推出"恢复终止于有效提交帧"，更不能推出"数据是某个真实历史状态"。

### 5.3 `quick_check` 的能力边界

`quick_check` 检查的是**结构**：B-tree 页格式、cell 指针、索引与表的行数一致、freelist 完整性、`NOT NULL` 约束等。

它**不**检查、也**无法**检查：

| 不是 quick_check 能回答的问题 | 为什么 |
|---|---|
| 这个库是"最新"的吗？ | 陈旧库的结构同样完整 |
| 有没有丢掉已提交的事务？ | 丢失事务后的库是一个**合法的旧状态** |
| 有没有混杂两个状态？ | **这是唯一值得讨论的**——见下 |
| 页内容是否属于该页号？ | B-tree 结构自洽即可通过 |

关于"混杂"：若混杂发生在**页级**（某页来自状态 A、相邻页来自状态 B），quick_check **有一定概率**发现（B-tree 父子指针、cell 偏移会矛盾），但**不保证**——因为两个状态可能共享大部分页，且被换掉的页恰好是叶子页数据，结构仍然自洽。

> `[I]` 结论：`quick_check` 对"混杂"的检出是**概率性的、不可量化的**。把它写成"通过 quick_check ⟹ 一致"是把结构检查当成了事务一致性证明，这正是任务书第 3 点明确禁止的。

### 5.4 I3 必须拆成三条，且只有两条可用

| 编号 | 陈述 | 证据等级 | 能证明什么 | 不能证明什么 |
|---|---|---|---|---|
| **I3a** | 副本恢复后 `PRAGMA quick_check` 返回 `ok` | `[I]`（可实现，未验证） | 副本**结构**自洽 | 事务一致性、新鲜度、非混杂 |
| **I3b** | `PRAGMA page_count === P`（`scanWal` 算出的最后一个提交帧的 dbSize） | `[I]`（可实现，未验证） | **我们的 scanWal 实现与 SQLite 的恢复边界一致**（若两者独立实现） | 数据一致性；若 page_count 源自 wal-index，则连"独立"都不成立（§5.2） |
| **I3c** | 该状态是数据库在某个真实时刻存在过的状态 | `[D]`（由 §3.6 定理 + `[D-7]`/`[D-8]` 推出） | 一致性（"不是混杂"） | **新鲜度**（可能是很旧的状态） |

**关键澄清**：I3c 之所以能成立，不是因为 quick_check 或 page_count，而是因为**前缀单调定理**。也就是说：

> 一致性来自"WAL 是一部只追加的历史日志"这个结构事实，
> **不来自**任何运行时检查。

运行时检查（scanWal、quick_check、page_count）的作用是：

1. 发现**实现 bug**（我们的 scanWal 与 SQLite 不一致）；
2. 发现**复制异常**（读到的字节不是文件内容的前缀）；
3. 提供**可诊断的失败原因**。

它们**不是**一致性的来源。V1 把这三者写成"三条不变量共同保证一致性"，是把"验证手段"与"保证来源"混为一谈。

### 5.5 校验和实现的两个陷阱（会让 scanWal 静默出错）

#### 陷阱一：字节序与 magic 的映射是反直觉的

`[D-9]` `fileformat2.html` §4.2 原文：

> The 32-bit integers are **big-endian if the magic number in the first 4 bytes of the WAL header is 0x377f0683** and the integers are **little-endian if the magic number is 0x377f0682**.
> The checksum values are **always stored in the frame header in a big-endian format regardless of which byte order is used to compute the checksum**.

即：

| magic | 计算时按 | 存储时按 |
|---|---|---|
| `0x377f0683` | **大端** | 大端 |
| `0x377f0682` | **小端** | 大端 |

直觉上 0x82 像"大端版本号 +1"，实际相反。实现时若按"magic & 1 → 大端"以外的任何规则，都会在**一半的库上**算出错误校验和。

后果分级：

- 算错导致"本该有效的帧被判无效" → 扫描提前停止 → 得到更旧的边界 → **陈旧（安全）**；
- 算错导致"本该无效的帧被判有效" → 把垃圾当数据 → **混杂（危险）**。

第二种在数学上不太可能（校验和碰撞需要巧合），但**如果实现里对"校验和不匹配"做了容错**（例如"前 3 帧失败就跳过继续"），就会人为制造第二种后果。因此实现约束：

> **scanWal 必须严格单调：一旦某帧无效，立即停止，之后不再接受任何帧。** 不允许跳过、不允许重同步。

#### 陷阱二：校验和的起点是"WAL 头的前 24 字节"

`[D-7]` 帧有效性第 2 条：

> The checksum values in the final 8 bytes of the frame-header **exactly match the checksum computed consecutively on the first 24 bytes of the WAL header** and the first 8 bytes and the content of all frames up to and including the current frame.

即累积链的初始种子 = `checksum(header[0..24])`，而不是 0。V1 §6.3 的伪码写的是 `s0 = s1 = 0` 起始，**漏了头部种子**。按那个伪码实现，第一帧就会校验失败，扫描结果永远为空 → 所有库都被判"无有效帧" → 永远走陈旧路径。

这是 V1 的一处**会直接导致功能失效的实现级错误**（不是设计错误，但必须记录）。

正确的实现骨架：

```
seed = checksum(header[0..24], byteOrder)          // 得到 (s0, s1)
s0 = header.checksum1; s1 = header.checksum2       // 或直接用 seed 的结果做初值
for each frame:
    s0,s1 = checksum(frame[0..8] 即 pgno+dbSize, s0, s1)
    s0,s1 = checksum(frame[24..24+pageSize], s0, s1)
    if (s0,s1) != (frame.checksum1, frame.checksum2 按大端读) → stop
```

（细节以实现时的官方伪码 + 对照测试为准；此处只标出"种子必须来自头部"这一结构。）

### 5.6 `[X]` 边界三：scanWal 无法验证的事

| 事项 | 为什么不能 |
|---|---|
| 我们读到的字节序列**就是**文件的真实内容 | `read()` 与"文件内容"之间没有原子性保证；并发写入下读到的可能是任意交错 |
| `P` 是"当前最新"的页数 | `P` 只是"我们复制的这段字节里最后一个提交帧"的页数；源库可能已经又提交了 5 次 |
| 恢复后 SQLite 看到的是同一个 `P` | 若 SQLite 使用 wal-index 缓存，且 wal-index 与文件不同步，两者可能不一致（`[I]`） |
| 副本与源库"等价" | 只能保证"副本 = 源的某个历史前缀"，不能保证"= 现在" |

`[X]` 结论：

> **扫描器能证明"这段字节自洽"，不能证明"这段字节是源的当前状态"。**
> 后者在任何"读文件"的方案里都不可得——这正是为什么本设计的失败模式必须是"陈旧"，而不是"最新"。

### 5.7 本节结论

| 问题 | 答案 |
|---|---|
| scanWal 与最后提交帧的关系 | `scanWal` 产出 `lastCommitFrame` 与 `P`；这是**纯字节推导**，不依赖 SQLite |
| `P` 与 `page_count` 的关系 | 两者**可能同源**（都来自 wal-index 语义），等式不构成独立验证；`[I]` 需 U4 裁决 |
| `quick_check` 能证明什么 | 只证明结构自洽；**不能**证明事务一致性、不能证明新鲜度、对混杂只有概率性检出 |
| 是否会夸大 | V1 夸大了。V2 明确：一致性的来源是"WAL 是只追加历史"这一结构事实，不是任何运行时检查 |
| 必须修的实现错误 | 校验和种子必须取自 WAL 头前 24 字节（V1 伪码从 0 开始，会导致扫描恒为空） |
| 必须补的约束 | 严格单调、不允许跳帧重同步；按 magic 选择字节序（0x82→小端，0x83→大端） |

---

## 6. 问题四重审：live 分支的只读连接是否会改变源工作区状态

### 6.1 先把官方文档摆出来，不做任何解读

| 编号 | 出处 | 原文 |
|---|---|---|
| `[D-2]` | `wal.html` §1 缺点第 4 条 | It is **not possible to open read-only WAL databases**. The opening process **must have write privileges for "-shm"** wal-index shared memory file associated with the database, **if that file exists**, or else **write access on the directory** containing the database file if the "-shm" file does not exist. Beginning with 3.22.0, a read-only WAL-mode database file can be opened if the `-shm` and `-wal` files already exist **or those files can be created** or the database is immutable. |
| `[D-5]` | `wal.html` §5 | On newer versions, a WAL-mode database … can still be read as long as one or more of the following conditions are met: (1) The `-shm` and `-wal` files **already exist and are readable**. (2) There is **write permission on the directory** … so that the `-shm` and `-wal` files can be created. (3) The database connection is opened using the **immutable** query parameter. |
| `[D-3]` | `wal.html` §4 | The WAL file **exists for as long as any database connection has the database open**. |
| `[D-4]` | `wal.html` §6 | **When the last connection to a database closes, that connection does one last checkpoint and then deletes the WAL and its associated shared-memory file**, to clean up the disk. |
| `[D-22]` | `wal.html` §2.2 | A checkpoint can run concurrently with readers, however **the checkpoint must stop when it reaches a page in the WAL that is past the end mark of any current reader**. … Thus a **long-running read transaction can prevent a checkpointer from making progress**. |
| `[D-23]` | `wal.html` §6 | **Checkpoint starvation.** … if a database has many concurrent overlapping readers and there is always at least one active reader, then **no checkpoints will be able to complete and hence the WAL file will grow without bound**. |

### 6.2 阻断级发现：我们的连接可能是"最后一个连接"

`[D-3]` 与 `[D-4]` 合起来推出一个 V1 没有正面处理的事实：

> "最后一个连接"的判定**不区分读连接与写连接**。文档说的是 "any database connection" 和 "the last connection"。

于是存在这个时序：

```
t0   meow 写连接打开，WAL 中有 K 个已提交但未回填的事务
t1   meow 关闭写连接（进程退出 / 连接池回收）
     → 此时我们的只读连接仍持有数据库 → 我们成为唯一连接 → "最后连接"未达成
t2   我们读取（live 分支）
t3   我们 close()
     → 若 SQLite 认为"这是最后一个连接"，按 [D-4] 它会
        (a) 做一次 checkpoint，然后
        (b) 删除 -wal 和 -shm
```

**如果 (a) 因只读而失败、(b) 仍然执行**，那么 WAL 中被 (a) 拒绝回填的事务就**永久消失**，而主库还是旧的。这是**静默的数据丢失**，且发生在"我们只是读了一下"之后。

`[I]`（倾向于乐观，但未验证）：SQLite 在 `sqlite3WalClose` 里对只读连接很可能有专门分支——checkpoint 返回 `SQLITE_READONLY` 时 `isDelete` 保持为 0，于是**不删**。若如此，本风险不存在。

`[I]`（倾向于悲观的一点）：`[D-4]` 的措辞是无条件的"does one last checkpoint and then deletes"，没有任何"except read-only connections"的限定。文档层面**没有给豁免**。

**为什么这条必须升级为阻断项**（V1 定级错误的原因）：

| 维度 | 评估 |
|---|---|
| 后果严重性 | **数据丢失**（已提交事务消失），远高于 v0.1 现有的"完全不召回" |
| 发生概率 | 取决于 meow 是否会在插件存活期间关闭连接。若 meow 与插件同进程同生命周期，概率低；若 meow 是独立进程且会重启，概率**不低** |
| 可检测性 | 事后**完全不可检测**（丢事务后的库是一个合法状态） |
| 验证成本 | **一次合成库实验，约 40 行代码，5 分钟** |

结论：**风险高 + 验证便宜 = 必须验证后才能写代码**。这不是"设计缺陷"，而是"设计的一个前提未确认，且该前提失效后果不可逆"。

V1 把它列为 U1 并注明"不阻塞设计，阻塞实现细节"——这句话本身没错，但 V1 §8.1 的场景 4 写的是"最后连接关闭 → 主库变化 ⇒ I1 破 ⇒ 丢弃"，**把主语搞错了**：那个场景描述的是 meow 关闭连接，V2 发现的是**我们自己的连接关闭**。前者只影响一次读取，后者影响源库本身。

### 6.3 功能性副作用：我们会改变 meow 的 checkpoint 行为（这条被完全低估）

`[D-22]` 与 `[D-23]` 说明：

- 读者的 end mark 会**阻塞 checkpoint 前进**；
- 持续有读者时，**checkpoint 无法完成，WAL 无界增长**。

V1 只说"可能写 `-shm` 读标记"，把一个**行为层面**的副作用描述成了**文件层面**的副作用。实际上：

| 副作用 | 层面 | 后果 |
|---|---|---|
| 写 `-shm` 的 `aReadMark` | 文件 | 修改了源工作区的文件内容（1 字节级别的写） |
| 阻止 checkpoint 回填越过我们的 end mark | **行为** | meow 的 WAL 可能比平时长；meow 的读性能可能下降；磁盘占用上升 |
| 长事务（若我们跨轮不 COMMIT） | **行为** | 可使 checkpoint **永久**无法完成（`[D-23]` 的 starvation） |

第三行是 v0.1 的真实风险：`db.js` 的四条 SELECT **没有包在显式事务里**，但 SQLite 的 autocommit 会在每条语句后结束读事务，所以不构成长期读者。真正长期占用的是**连接本身**（`connections` Map 永不清理，`db.js:17` / `:56-57`）。

`[I]`：连接空闲（无活跃读事务）时，是否仍阻止 checkpoint？按 `[D-22]`，阻止条件是"past the end mark of any current reader"，而 end mark 属于**读事务**。无活跃读事务的连接不应有 end mark。因此**空闲长连接大概率不阻塞 checkpoint**，只有读取瞬间会短暂阻塞。

若这条 `[I]` 成立，则 v0.1 的"长连接撑住 `-shm`"解释（V1 §8.2）仍然成立（因为 `-shm` 随连接存在，`[D-3]`），但它对 checkpoint 的实际阻塞**远小于** V1 的暗示。这是一个需要 U 实验一并澄清的点（U1b）。

### 6.4 官方文档在"shm 权限要求"上自相矛盾

对比 `[D-2]` 与 `[D-5]`：

| 出处 | 对 `-shm` 的要求 |
|---|---|
| §1 缺点第 4 条 | "**must have write privileges** for `-shm` … if that file exists" |
| §5 条件 1 | "The `-shm` and `-wal` files already exist and are **readable**" |

两处对同一件事给出不同强度（写权限 vs 可读）。合理的解释是：§5 是 3.22.0 之后的新路径（只读媒体场景），§1 是旧表述未同步更新。但**我们无法从文档确定**，因为：

- 若 shm 可读但不可写，SQLite 可能改用 **heap-memory wal-index**（`[I]`：`walformat.html` §3 提到 "private heap-memory ersatz"，本轮未取该页原文 → 降级为 `[I]`）；
- 此时读者**看不到其他进程的 wal-index 更新**，可能读到与写者不一致的状态；
- 也可能直接 `SQLITE_CANTOPEN`。

这正是 **U2** 的内容。V2 的处理：

> **在 U2 完成前，live 分支必须要求"shm 可写"**（按 `[D-2]` 的严格版本），并在打开前用 `accessSync(shm, W_OK)` 预检。若不可写 → 直接跳过 live，**不尝试**"也许能读"。
> 理由：`[D-5]` 允许的那条路径的语义（heap-memory wal-index 下的一致性）完全未知，而"读到不一致数据的只读连接"比"读不到"危险一个数量级。

### 6.5 TOCTOU：检查与打开之间的窗口

V1 已识别（场景 11），并给出补丁："打开后复核 `existsSync(shm)`"。V2 补充三点：

1. **补丁的方向是对的，但状态必须持久化**：`live-created-artifact` 事件要写入 `status.json`，否则每次重启都重复触发却无人知晓；
2. **创建了就不能删**：删除他人的 `-shm` 可能使其活跃读者/写者失效（`[D-3]`：shm 与连接同生命周期）。正确动作是 `close()` + 本轮 fail-closed + 记录；
3. **`close()` 本身可能触发 §6.2 的风险**——即"为了补救一个副作用而执行另一个可能更危险的操作"。因此顺序必须是：
   ```
   open → 复核 shm 是否被创建
        → 若被创建：立即 close（此时 WAL 是我们刚建的 0 字节文件 + 无已提交帧 → close 的 checkpoint 无事可做 → 删除安全）
        → 若未创建：正常使用
   ```
   也就是说，**这个补救路径恰好是安全的**，因为"我们创建了 shm"意味着"此前无任何连接"，也就没有未回填的事务。这是一个可以论证的细节，值得写进实现注释。

### 6.6 U1 / U2 未验证前，live 分支的处置

| 阶段 | 允许做什么 | 不允许做什么 |
|---|---|---|
| **现在（U1/U2 未做）** | 在设计文档中保留 live 分支；把 U1/U2 写成可执行实验 | 写 live 分支代码；在 CI 中启用 live 路径 |
| U1 通过（只读 close 不删 WAL） | 实现 live 分支，附带 §6.5 的复核 | — |
| U1 失败（只读 close 会删 WAL） | **live 分支整体废弃**，改为「每轮打开 → 读 → 立即关闭，且关闭前确保不成为最后连接」——但这**做不到**（无法阻止自己成为最后连接） | 任何形式的 live 读取 |
| U2 失败（shm 不可写则读不了） | live 分支加 `W_OK` 预检；不可写时降级 snapshot | 在 shm 不可写时尝试 open |

**若 U1 失败，本设计还剩什么？**

仍剩两分支：

- **snapshot**（WAL + 无 shm 或 shm 不可写）：复制 db + wal 到 tmpdir；
- **direct**（无 WAL 或 rollback 模式）：就地只读。

但注意：**snapshot 分支的触发条件会从"无 shm"扩大到"全部 WAL 场景"**，因为 live 被废弃。这时每轮都要复制整个库 → 成本从 O(0) 变成 O(size)。这是 U1 失败的**主要代价**，也是 D1（默认开快照 + 大小上限）必须提前裁决的原因。

`[I]` 一个可能的中间路线（仅记录，不建议在 S1 做）：让 meow 侧协作（在 meow 内提供一个只读导出接口），从根本上消除这个矛盾。这超出 S1 范围，属于 S6/S7 的架构议题。

### 6.7 live 分支重写后的前置条件清单

若 U1/U2 均通过，live 分支的打开流程必须是：

```
1. existsSync(db) && !isSymbolicLink(db) && realpath 在 .dsh-meow 内        （v0.1 已有）
2. readHeader(db) → hdr[18]===2 且 hdr[19]===2                              （新增，避免在 rollback 库上走 live）
3. existsSync(shm) && existsSync(wal)                                       （[D-5] 条件 1）
4. accessSync(shm, W_OK) && accessSync(wal, R_OK)                           （[D-2] 严格版）
5. readWalHeader(wal) → ok（含头自校验）                                     （新增，§4.2）
6. open(readOnly) + busy_timeout
7. 立即复核 shm/wal 仍存在（§6.5）
8. BEGIN DEFERRED → 一条 SELECT → 确认拿到 SHARED 锁（失败则 SQLITE_BUSY，rollback）
9. 四层读取 + dream_skip
10. COMMIT
```

其中 3–5 是**预检**（便宜、可给出精确 reason code），6–8 是**权威判定**（由 SQLite 决定）。

### 6.8 `[X]` 边界四：live 分支无法保证的事

| 事项 | 原因 |
|---|---|
| "我们绝对没有写源工作区" | `-shm` 的 `aReadMark` 写入是 WAL 协议的一部分，无法避免（`[D-2]` 要求 shm 可写即为此） |
| "我们的连接不会成为最后连接" | 无法控制 meow 的生命周期 |
| "我们的读取不影响 meow 的 checkpoint 进度" | `[D-22]` 明确读者会阻塞 checkpoint |
| "shm 与我们看到的 wal 属于同一世代" | 两者之间没有原子性；但 SQLite 的 wal-index 恢复机制会处理（`[I]`） |

`[X]` 结论：

> **live 分支的"零写入"在原理上不成立。** 它能做到的是"不修改主库、不修改 WAL、不新增文件"。
> 这一点必须在 README 里写成精确表述，而不是笼统的"只读"。

---

## 7. 问题五重审：direct 分支如何识别非 WAL 模式下的 hot journal

### 7.1 `hdr[18]` 的准确语义

`[D-14]` `fileformat.html` §1.3.3：

> The file format write version and file format read version at offsets 18 and 19 are intended to allow for enhancements of the file format in future versions of SQLite. In current versions of SQLite, **both of these values are 1 for rollback journalling modes and 2 for WAL journalling mode**. If a version of SQLite … encounters a database file where the read version is 1 or 2 but the write version is greater than 2, then the database file must be treated as read-only. If a database file with a read version greater than 2 is encountered, then that database **cannot be read or written**.

要点：

1. `18` 和 `19` 在**当前版本**下应当相等（同为 1 或同为 2）；
2. `write version > 2 && read version ∈ {1,2}` → **只读**（不是"不能读"）；
3. `read version > 2` → **完全不可读**。

V1 只用了 `hdr[18]===1`，没有检查：

- `hdr[19]`（若 18=1 而 19=2，是异常组合，应 fail-closed）；
- `hdr[18] > 2` 的情形（此时应按 `[D-14]` 判为只读，而不是"走 direct 分支"）；
- `hdr[19] > 2`（应 fail-closed `unsupported-format`）。

### 7.2 hot journal 的官方定义与判定材料

`[D-15]` `fileformat.html` §1.1：

> If the application or host computer crashes before the transaction completes, then the rollback journal or write-ahead log contains information needed to restore the main database file to a consistent state. When a rollback journal or write-ahead log **contains information necessary for recovering the state of the database**, they are called a "**hot journal**" or "hot WAL file". Hot journals and WAL files are only a factor during error recovery scenarios and so are uncommon, but they are **part of the state of an SQLite database and so cannot be ignored**.

`[D-16]` `fileformat.html` §3：

> The next time SQLite attempts to open the database file, the presence of the rollback journal file will be detected and the journal will be **automatically played back** to restore the database to its state at the start of the incomplete transaction.
>
> A rollback journal is **only considered to be valid if it exists and contains a valid header**. Hence a transaction can be committed in one of three ways:
> 1. The rollback journal file can be **deleted**,
> 2. The rollback journal file can be **truncated to zero length**, or
> 3. The header of the rollback journal can be **overwritten with invalid header text** (for example, all zeros).
>
> These three ways … correspond to the **DELETE, TRUNCATE, and PERSIST** settings … of the journal_mode pragma.

`[D-17]` 合法 rollback journal 头（§3 表格）：

| Offset | Size | 内容 |
|---|---|---|
| 0 | 8 | `0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7` |
| 8 | 4 | Page Count（`nRec`） |
| … | … | （sector size、db size 等） |

### 7.3 为什么 `hdr[18]===1` 不能推出"可安全读取"

四个反例，按危险程度排序：

| # | 场景 | `hdr[18]` | journal 文件 | 我们能否检出 | 后果 |
|---|---|---|---|---|---|
| **A** | 崩溃后留下 hot journal | 1 | 存在、magic 有效 | **能**（`[D-16]` 的"有效 header"规则） | 若只读无法回滚 → 必须 fail-closed |
| **B** | 写者正持有 RESERVED 锁、已写 journal、正在改主库 | 1 | 存在、magic 有效 | **能**（journal 证据） | 同上；但 SQLite 的共享锁会让我们先遇到 `SQLITE_BUSY` |
| **C** | `journal_mode=MEMORY` 的写者崩溃 | 1 | **不存在** | **不能** | 主库处于半更新状态，且**没有任何恢复材料**。这是数据库已损坏，不是读取方式的问题 |
| **D** | `journal_mode=OFF` 的写者活跃 | 1 | **不存在** | **不能** | 写者直接改主库；我们若同时读 → 撕裂读 |

C 和 D 是**原理性盲区**：文件系统层面没有任何痕迹可查。

对 C 的正确认识：`MEMORY` 模式下 journal 在内存里，崩溃后丢失 → 主库永久损坏。**任何读者都无法避免读到损坏的库**，这不是 direct 分支的缺陷，而是数据库本身已损坏。因此 C 的正确处置不是"检测"，而是"**接受并让 SQLite 自己报错**"（`quick_check` 或查询时报 `SQLITE_CORRUPT`）。

对 D 的正确认识：活跃写者会持 EXCLUSIVE 锁来写主库（rollback 模式），我们的 SHARED 锁会与之互斥 → 拿到 `SQLITE_BUSY` → 不读。**锁协议本身是防线**。真正危险的是"写者已释放锁但主库还是撕裂的"——那只在崩溃后成立，即场景 C。

**结论**：`hdr[18]===1` 只说明"这是 rollback 模式的库"，**不说明"当前没有未完成的事务"**。它连"有没有 journal 文件"都不告诉你。

### 7.4 正确的安全依据：SQLite 的锁 + 错误码，而不是文件头

`[D-16]` 说"下次 SQLite 打开数据库时会检测并回放 journal"。这句话给出了一个**权威判定入口**：

> 让 SQLite 自己去判断有没有 hot journal，我们只看它的结论。

具体机制（`[I]`，需 U6 验证）：

| SQLite 的行为 | 我们能观察到什么 | 结论 |
|---|---|---|
| 无 hot journal | `BEGIN` 成功，`SELECT` 成功 | 可读 |
| 有 hot journal，且连接**可写** | SQLite 自动回放 → 我们读到回滚后的状态 | 可读（但**写了源库**，违反零写入） |
| 有 hot journal，连接**只读** | 返回 `SQLITE_READONLY_ROLLBACK`（`[I]`：错误码名称需验证） | **必须 fail-closed** |
| 有活跃写者持锁 | `BEGIN` 或首个 `SELECT` 返回 `SQLITE_BUSY` | 跳过本轮 |

第三行是本方案的核心：**只读连接不会回放 journal**，因此要么报错、要么在我们不知情的情况下读到撕裂库。前者是我们需要的，后者是灾难。而 SQLite 的设计正是"只读不能回滚"，所以它会报错。

**但有一个前提必须验证**：`readOnly: true` 是否真的让 SQLite 放弃回放？如果 SQLite 检测到文件可写（进程有写权限）而只是打开了 `SQLITE_OPEN_READONLY` 标志，它是否仍会拒绝回放？

`[I]`：会拒绝，因为 `SQLITE_OPEN_READONLY` 是连接级约束，`pager.c` 在需要回放时会检查 `pPager->readOnly` 并返回 `SQLITE_READONLY_ROLLBACK`。

这是 U6 的核心问题。

### 7.5 自研预检的正确位置：给 reason code，不给安全结论

自研检查仍有价值，但**只用于产生可诊断的失败原因**：

```
precheckRollback(dbPath) →
  | { journal: 'absent' }                       // DELETE 已提交 / MEMORY / OFF / 从未写
  | { journal: 'empty' }                        // TRUNCATE 已提交（size 0）
  | { journal: 'invalid-header' }               // PERSIST 已提交（header 被清零）
  | { journal: 'hot-suspected', nRec, sectorSize }   // magic 有效 → 疑似 hot
  | { journal: 'malformed', reason }            // size < 28 / nRec 不合理 / sectorSize 非 2 的幂
```

判定顺序（严格按 `[D-16]`）：

1. 文件不存在 → `absent`；
2. `size === 0` → `empty`；
3. `size < 28` → `malformed`（不足以容纳头）；
4. 前 8 字节 ≠ magic → `invalid-header`（PERSIST 提交）；
5. `nRec`（offset 8）为 `0xFFFFFFFF` 或 `0`，或 `sectorSize`（offset 20）不是 2 的幂 → `malformed`；
6. 否则 → `hot-suspected`。

`hot-suspected` 的动作：**fail-closed，但 reason 写 `journal-hot-suspected`**，同时**仍然尝试 open + BEGIN**，由 SQLite 给最终裁决：

- 若 SQLite 成功 → 说明我们的预检误报（可能是 PERSIST 残留但 header 恰好有效？不可能；更可能是"journal 已回放但文件未删"的罕见状态）→ **仍要 fail-closed**，因为预检与权威判定不一致本身就是异常信号；
- 若 SQLite 报 `SQLITE_READONLY_ROLLBACK` → 确认 → fail-closed，reason 升级为 `journal-hot-confirmed`。

> 设计原则：**预检与权威判定必须是"与"关系，不是"或"关系。** 任一为否 → 拒绝。这样两边都不能单独放行一个可疑库。

### 7.6 `[X]` 边界五：direct 分支的不可检测面

| 情形 | 可检测？ | 说明 |
|---|---|---|
| hot journal（DELETE 模式崩溃） | ✅ | journal 文件 + magic + SQLite 错误码，双重 |
| hot journal（PERSIST 模式崩溃） | ✅ | header 有效（PERSIST 只在提交时清零，崩溃时保持有效） |
| hot journal（TRUNCATE 模式崩溃） | ⚠ **可能不可检测** | 若崩溃发生在"截断到 0"之后、"主库写完"之前，则 journal 为空 + 主库撕裂 → **无任何痕迹**。实际顺序是"先写主库、再截断 journal"，所以更可能的状态是"journal 非空 + 主库完整" → 可检测。但**顺序依赖实现细节，本轮无法确认** |
| `journal_mode=MEMORY` 崩溃 | ❌ | journal 在内存，无痕迹 |
| `journal_mode=OFF` 崩溃 | ❌ | 无 journal |
| 写者活跃（任意模式） | ✅ | 锁冲突 → `SQLITE_BUSY` |

`[X]` 结论：

> **direct 分支无法检测"journal_mode=MEMORY 或 OFF 下的崩溃残留"。**
> 此时主库处于半更新状态且无恢复材料——这是数据库已损坏，不是本设计能修复或规避的问题。
> 必须写进 README 的已知限制：本设计**不修复**源库，只保证"不主动把损坏扩大"；遇到 `SQLITE_CORRUPT` 应原样上报，不得吞掉。

### 7.7 本节结论

| 问题 | 答案 |
|---|---|
| `hdr[18]===1` 能否认定可安全读？ | **不能**。它只说明模式，不说明事务状态 |
| 如何识别 hot journal？ | 三层：①文件存在性 + 大小；②magic + nRec + sectorSize 合理性（`[D-16]`/`[D-17]`）；③**SQLite 的错误码（权威）** |
| 哪层是安全依据？ | **第三层**。前两层只产生 reason code |
| 哪些情况无法检测？ | `journal_mode=MEMORY/OFF` 的崩溃残留（`[X]`） |
| 是否需要复制 journal 到副本回滚？ | V1 的 D2 建议"先 fail-closed"。V2 同意，并补充理由：**只读连接本来就不能回滚**，所以"就地读"在 hot journal 场景下无解，只能拒绝或复制。复制方案留待 S1 之后 |

---

## 8. 问题六重审：SQLite 官方 backup API 的真实行为

### 8.1 官方给出的保证（这部分是全文最强的）

`[D-18]` `backup.html` §1：

> The effect of completing the backup call sequence is to make the destination a **bit-wise identical copy of the source database as it was when the copying commenced**. (The destination becomes a "snapshot.")

`[D-19]` `backup.html` §3.1：

> Whether or not the backup process is restarted as a result of writes to the source database mid-backup, **the user can be sure that when the backup operation is completed the backup database contains a consistent and up-to-date snapshot of the original.** However: … If the backup process is restarted frequently enough **it may never run to completion** and the `backupDb()` function may never return.

`[D-20]` Node 文档 · `sqlite.backup(sourceDb, path[, options])`：

> `sourceDb` `<DatabaseSync>` — The database to backup. **The source database must be open.**
>
> The backed-up database can be used normally during the backup process. Mutations coming from the same connection … will be reflected in the backup right away. However, **mutations from other connections will cause the backup process to restart**.
>
> `rate` — Positive number of pages to be transmitted in each batch. **Default: `100`**.

**这三条合起来是"一致性保证"的最强形式**：不需要我们理解 WAL、不需要校验和、不需要世代判断。只要 `backup()` 返回成功，目标就是源在"复制开始时"的逐位副本。

### 8.2 但前置条件链是不可绕过的

```
backup(sourceDb, destPath)
   └─ sourceDb 必须是已打开的 DatabaseSync           [D-20]
        └─ 打开一个 WAL 库需要 -shm 可写，或目录可写  [D-2]
             └─ 若 -shm 不存在 → 打开时**创建** -shm（和 -wal）
                  └─ 违反"零写入"承诺
```

这条链的每一环都有文档支撑，没有任何一环是我们的猜测。因此：

> **`backup()` 在"无 `-shm`"场景下不可用**，不是因为它不能工作，而是因为**让它工作所需的第一个动作就已经破坏了使用它的理由**。

这与 V1 的结论一致，但 V1 的理由是"有 shm 时 live 更便宜"——那只是"不划算"，不是"不能用"。V2 的理由是"**前置动作违反硬约束**"——这是"不能用"。区别在于：前者在 live 分支被废弃后（§6.6 的 U1 失败情形）会失效（因为那时没有更便宜的方案了），后者不会。

### 8.3 文件副作用清单（必须逐项列出，不能只说"会建 shm"）

| 副作用 | 对象 | 依据 | 严重性 |
|---|---|---|---|
| 创建 `-shm`（若不存在） | **源工作区** | `[D-2]`：目录可写时即可创建 | **高**（违反零写入） |
| 创建 `-wal`（若不存在） | **源工作区** | 同上（`[D-2]` 原文 "those files can be created"） | **高** |
| 写 `-shm` 的 `aReadMark` | **源工作区** | `[D-2]`：需要 shm 写权限 | 中（1 字节级） |
| 创建目标文件 | tmpdir | `[D-20]`：`path` 处新建或覆盖 | 低 |
| 目标文件继承 `hdr[18]=2`（WAL 模式） | tmpdir 副本 | `[D-18]`：逐位相同 ⟹ header 也被复制 | **中**（见下） |
| 目标文件被以默认 journal_mode 打开时创建 `-wal`/`-shm` | tmpdir | 同上 | 低（tmpdir 内） |
| 源库被读锁定（每批 `rate` 页期间） | **源工作区（行为）** | `[D-19]`：step 期间持读锁 | 中（可能使 meow 短暂 `SQLITE_BUSY`） |
| 源库在备份期间被外部写入 → 备份**重启** | 行为 | `[D-19]`/`[D-20]` | **高**（可能永不完成，见 8.4） |

**第 5 行需要展开**：`[D-18]` 说目标是"bit-wise identical copy"，那么目标文件的第 18/19 字节也是 `2`（WAL 模式）。这意味着：

> 备份产物是一个"**声明自己是 WAL 模式的单文件库**"，它没有 `-wal`，但下次用 SQLite 打开它时，SQLite 会为它创建 `-wal`/`-shm`。

在 tmpdir 内这无害，但如果 S1 之后有人把副本当作"自包含的可分发文件"（比如给用户导出），就会踩坑。必须写进设计约束：**副本只能由本插件在 tmpdir 内读写，不得作为导出格式。**

### 8.4 restart 语义为什么在本场景下是"很可能发生"

`[D-19]`/`[D-20]`：外部连接的写入会导致备份**从头开始**。

而本设计的场景恰恰是"meow 可能正在写"：
- 若 meow 空闲 → 备份一次完成；
- 若 meow 每 100ms 写一次（典型 agent 会话）→ 备份每批 100 页就被打断 → **`rate` 越小越容易被反复重启**；
- 极端情况：**永不完成**（`[D-19]` 明文）。

`[I]`：Node 的 `backup()` 返回 Promise，无内置超时。若永不完成，Promise 永不 settle → 需要一个外层 `Promise.race` + 超时，超时后**无法取消**底层 `sqlite3_backup`（Node 未暴露 abort）→ 只能丢弃 Promise 并让连接泄漏。这是 Node 绑定层的一个真实缺陷（`[I]`，需 U5 验证）。

因此即便忽略零写入问题，`backup()` 作为"每轮召回前调用一次"的手段也是**不可靠的**：它可能在写压力大时永久挂起。这一点 V1 没有提到。

### 8.5 结论：理由改写，结论保留

| V1 的说法 | V2 修正 |
|---|---|
| "有 `-shm` 时 live 更便宜，所以不用 backup" | **理由不成立**（若 live 被废弃，此论据消失） |
| — | **真正的理由**：`backup()` 的**第一个动作**（打开源库）就会在无 `-shm` 时创建 `-shm`/`-wal`，直接违反"不新增文件"的硬约束（`[D-2]`） |
| — | **第二个理由**：restart 语义使其在活跃写者下可能永不完成，且 Node 层无法取消（`[I]`） |
| — | **第三个理由**：产物是 WAL 模式单文件，不是自包含格式，容易误用 |

### 8.6 它的不可替代价值（必须单列，不能因为"不用"就贬低）

`[D-18]`/`[D-19]` 是全 SQLite 生态里**唯一**由官方保证"一致且最新"的复制手段。相对本设计的自研复制：

| 维度 | 自研 db+wal 复制 | `backup()` |
|---|---|---|
| 一致性保证来源 | 我们自己证明（§3.6 定理） | **SQLite 官方保证** |
| 是否需要理解 WAL 格式 | 需要（scanWal、校验和、字节序） | 不需要 |
| 新鲜度 | **可能陈旧** | **最新**（`[D-19]` "up-to-date"） |
| 对源库副作用 | 零（复制文件） | **建 shm/wal + 读锁** |
| 活跃写者下 | 安全（得到旧状态） | 可能永不完成 |

**结论**：自研方案用"可能陈旧"换"零副作用"；`backup()` 用"副作用 + 可能挂起"换"最新且官方保证"。

这个交换在 S1 的约束下不划算，但**如果未来产品需求变成"必须拿到最新状态"**（例如用户手动触发"导出我的记忆"），`backup()` 是唯一正确选择，且此时"建 shm"是可接受的（因为是一次性显式操作，不是每轮静默执行）。

→ 建议：在 `lib/sqlite.js` 适配层保留 `backup` 的特性探测，并在 S5 的"诊断/导出"功能中启用，而不是永久删除。

### 8.7 `[X]` 边界六：backup 也无法保证的事

| 事项 | 原因 |
|---|---|
| "备份期间源库未被修改" | 会被修改，且会导致 restart；但最终结果仍一致（`[D-19]`） |
| "备份一定会完成" | `[D-19]` 明文可能永不完成 |
| "备份不会影响源库的写者" | 每批 step 期间持读锁，写者可能 `SQLITE_BUSY`（`[D-19]` 的 `SQLITE_BUSY` 处理段落） |
| "备份产物可以独立分发" | 它是 WAL 模式单文件，打开会创建 `-wal`（§8.3） |

`[X]` 结论：

> `backup()` 保证**内容一致性**，不保证**可用性**（可能挂起）、不保证**无副作用**（建 shm/读锁）、不保证**产物自包含**。
> 把"官方保证一致"读成"官方保证一切"，是另一种形式的夸大。

---

## 9. 修订后的不变量集合

### 9.1 不变量集合重排（I1 退出定理，新增 I2′ 与定理 T）

| 编号 | 陈述 | 等级 | 作用 | 违反时 |
|---|---|---|---|---|
| **I2′** | WAL 世代未回退、未跳变（方向性判据 + 头自校验） | `[D]` 支撑 | **fail-fast 与归因**：发现 reset 或文件替换 | `snapshot-wal-reset` / `snapshot-wal-identity`，fail-closed |
| **I3a** | 副本恢复后 `quick_check` 通过 | `[I]` | 排除结构损坏与实现 bug | `snapshot-corrupt` |
| **I3b** | `page_count === P`（scanWal 与 SQLite 的边界一致） | `[I]` | 验证 scanWal 实现正确性 | `snapshot-boundary-mismatch` |
| **I1′** | 复制前后主库指纹未观察到变化 | `[I]` | **advisory**：早退、省成本、可诊断 | `snapshot-unstable-suspected`（重试一次，仍变则跳过） |
| **定理 T** | db→wal 顺序 + 文件身份未变 ⟹ 结果为源的某个历史状态 | `[D]`（§3.6） | **一致性的真正来源** | 不适用（这是结构事实，不是检查） |

关键变化：

1. **I1 从定理前提降为 advisory**，且其违反**不再意味着结果不可信**；
2. **一致性的来源从"三条检查"变成"定理 T"**——检查只负责发现实现 bug 和异常；
3. **新增判据：文件身份未变**（`pageSize`/`magic`/`ino`/`salt1` 方向），它是定理 T 的前提，也是新的 `[X]` 边界。

### 9.2 失败模式排序（修订）

```
满足"db 先 wal 后" + "文件身份未变"
        │
        ├─ 一切竞态的最坏结果 = 陈旧（少召回 0..N 条）      ← 可接受
        │
        └─ 唯一能产生"混杂"的路径 = 文件身份被替换          ← [X]，靠假设排除
```

对比 V1：

```
V1：I1∧I2∧I3 ⟹ 一致；I1 破 ⟹ 丢弃
    问题：I1 可能漏检（[D-1]），漏检 ⟹ 静默混杂

V2：定理 T ⟹ 一致（不需要 I1）；I2′ 只负责发现异常
    结果：I1 漏检无害；I2′ 漏检仅在"文件被替换"时有害，而那是显式假设排除的
```

### 9.3 决策树（修订）

```
                     ┌─ 不存在 db ────────────────────────────→ missing-db
                     │
                     ├─ hdr[19] > 2 ─────────────────────────→ unsupported-format（fail-closed）
                     │
readHeader(db) ──────┤
                     ├─ hdr[18]===1 && hdr[19]===1（rollback）
                     │     ├─ journal 存在且 magic 有效 ─────→ journal-hot（fail-closed）
                     │     └─ 否则 → direct（就地只读 + SQLite 错误码裁决）
                     │
                     └─ hdr[18]===2 && hdr[19]===2（WAL）
                           ├─ wal 不存在 ───────────────────→ direct（无 WAL 可重放，直接读主库）
                           │
                           ├─ wal 存在 && shm 存在 && shm 可写
                           │     └─ live（U1/U2 通过后启用；否则降级 snapshot）
                           │
                           └─ 其他（无 shm / shm 不可写）
                                 └─ snapshot（复制 db + wal → tmpdir → 校验 → 读 → 删）
```

与 V1 的差异：

- 新增 `hdr[19] > 2` 的分支（`[D-14]`）；
- **"WAL 但无 wal"不再走 snapshot**（§4.4），改走 direct；
- live 分支增加"shm 可写"的硬前置（§6.4）；
- rollback 分支增加 journal 预检（§7.5）。

---

## 10. 实验方案（**本轮未执行，待批准**）

> 以下 6 个实验全部在 `os.tmpdir()` 下创建合成库，**不触碰任何真实 DSH / meow 数据**。
> 本轮**一行都没有运行**。落盘位置建议：`scripts/experiments/s1-probe.mjs`（批准后创建）。

### 10.0 共同约束（写进脚本头部，作为硬断言）

```js
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 's1-probe-'))

// 硬断言：任何路径都必须落在 ROOT 内，且 ROOT 必须在 tmpdir 内
function assertSandbox(p) {
  const r = resolve(p)
  if (!r.startsWith(resolve(ROOT))) throw new Error('SANDBOX VIOLATION: ' + r)
  if (r.includes('.dsh-meow'))   throw new Error('REFUSING: path mentions .dsh-meow')
  return r
}
process.on('exit', () => { try { rmSync(ROOT, { recursive: true, force: true }) } catch {} })
```

所有实验必须输出**观察表**（不是布尔断言），因为目的是"看行为"，不是"测对错"。

### 10.1 U1：只读连接作为最后一个连接关闭时的行为（**阻断项**）

**为什么必须先做**：§6.2，后果是数据丢失，成本约 40 行。

**三个变体**（必须全做，它们的结论可能不同）：

| 变体 | 构造 | 检验什么 |
|---|---|---|
| **U1a** | 写连接 W 打开并写入（`wal_autocheckpoint=0`）→ 只读 R 打开（空闲，无事务）→ 关闭 W → 关闭 R | 空闲只读连接是否触发 checkpoint/删 wal |
| **U1b** | 同上，但 R 在关闭 W **之前**执行 `BEGIN; SELECT ...`（保持事务） | 活跃读者存在时，W 关闭后 wal 是否残留；R 关闭后是否被删 |
| **U1c** | 库已存在且 WAL 有未回填帧（模拟 meow 异常退出：用 `SQLITE_FCNTL_PERSIST_WAL` 不可用，则用"W 打开写入后直接 kill 子进程"）→ 仅用 R 打开、读、关闭 | 最贴近真实场景：只有我们一个连接 |

**核心代码（U1a）**：

```js
import { DatabaseSync } from 'node:sqlite'
import { existsSync, statSync } from 'node:fs'

function snap(dir) {
  const db = join(dir, 'memory.db')
  const st = (p) => { try { const s = statSync(p, { bigint: true }); return { size: Number(s.size), mtimeNs: String(s.mtimeNs) } } catch { return null } }
  return { db: st(db), wal: st(db + '-wal'), shm: st(db + '-shm') }
}

function u1a() {
  const dir = assertSandbox(mkdtempSync(join(ROOT, 'u1a-')))
  const db = join(dir, 'memory.db')

  // 1. 建库并写入；关掉自动 checkpoint，让 WAL 保留未回填帧
  const w = new DatabaseSync(db)
  w.exec('PRAGMA journal_mode = WAL')
  w.exec('PRAGMA wal_autocheckpoint = 0')
  w.exec('CREATE TABLE t(x INTEGER)')
  for (let i = 0; i < 2000; i++) w.prepare('INSERT INTO t VALUES (?)').run(i)
  const rowsBefore = w.prepare('SELECT count(*) AS n FROM t').get().n

  // 2. 只读连接（空闲）
  const r = new DatabaseSync(db, { readOnly: true })
  const rowsViaR = r.prepare('SELECT count(*) AS n FROM t').get().n

  const before = snap(dir)

  // 3. 关闭写连接（R 仍持有 → 不是"最后连接"）
  w.close()
  const afterWClose = snap(dir)

  // 4. 关闭只读连接（此刻我们是"最后连接"）
  r.close()
  const afterRClose = snap(dir)

  // 5. 用新连接读回，检查数据是否完整
  const v = new DatabaseSync(db, { readOnly: true })
  const rowsAfter = v.prepare('SELECT count(*) AS n FROM t').get().n
  v.close()

  return { rowsBefore, rowsViaR, rowsAfter, before, afterWClose, afterRClose,
           walDeletedByRClose: before.wal !== null && afterRClose.wal === null }
}
```

**判定表**（三种结果，对应三种设计结论）：

| 观察 | 含义 | 对 live 分支的结论 |
|---|---|---|
| `afterRClose.wal !== null` | 只读连接不删 wal | ✅ **安全**，live 可实现 |
| `wal === null` 且 `rowsAfter === rowsBefore` | 关闭前已完成全量回填，删除安全 | ⚠ 安全但**改变了源库**（WAL 被回填 + 删除）→ 违反"不改变源工作区"，仍应废弃 live |
| `wal === null` 且 `rowsAfter < rowsBefore` | **数据丢失** | ❌ **live 分支必须废弃** |

> 注意第二行：即使不丢数据，"我们的 close 导致 meow 的 WAL 被 checkpoint 并删除"本身就是**对源工作区的实质性改变**（主库字节变了、WAL 没了）。这已经足以否决 live 分支的"零写入"表述。V1 只考虑"是否丢数据"，漏了"是否改变源库"。

**U1b 补充观察项**：`R` 的活跃读事务是否使 `afterWClose.wal` 比 `before.wal` 更大或不变（检验 `[D-22]` 的"checkpoint 必须停在读者 end mark"）。

**U1c 的构造难点**：模拟"meow 异常退出"。可行做法：
- 子进程写入后 `process.kill(pid, 'SIGKILL')`（POSIX）/ `taskkill /F`（Windows）；
- 或使用 `SQLITE_FCNTL_PERSIST_WAL`（Node 未暴露 → 不可用）；
- 或直接复制"写入中的库三文件"到新目录（`cp` 时 W 仍打开）→ 得到一份"未回填"的库快照。

推荐第三种：**复制三文件**，可控且跨平台。

### 10.2 U1b′：空闲长连接是否阻塞 checkpoint

**问题**：`[D-22]` 说读者 end mark 阻止 checkpoint。空闲（无读事务）连接是否有 end mark？

**方法**：

```js
// W 写入 2000 行（wal 增长）；R 打开但**不执行任何语句**
// 在 R 存在的情况下，让 W 执行 PRAGMA wal_checkpoint(PASSIVE)，读回 {busy, log, checkpointed}
// 对照：R 关闭后重复一次
// 再对照：R 执行 BEGIN + SELECT 后（持读事务）重复一次
```

**判定**：若"R 空闲"与"R 不存在"的 `checkpointed` 值相同 → 空闲连接不阻塞；若不同 → 空闲连接也阻塞（则 v0.1 的长连接模式会在整个会话期间压制 meow 的 checkpoint，这是比 V1 描述更严重的问题）。

### 10.3 U2：`-shm` 存在但不可写时能否只读打开

| 平台 | 构造方法 |
|---|---|
| Linux / macOS | `chmod 0444 shm` + `chmod 0555 dir`（目录不可写防止重建） |
| Windows | `icacls <dir> /deny "%USERNAME%":(W)` —— 对当前用户加 deny ACE，不需要管理员 |
| Windows（备选） | 把整个目录复制到 `%ProgramData%` 下并设置只读 ACL；或直接判定"Windows 侧无法可靠构造，以 Linux 结果为准" |

**观察项**：

1. `new DatabaseSync(db, {readOnly:true})` 是否抛错？错误码？
2. 若打开成功，`SELECT` 能否读到 WAL 中未回填的数据？
3. 是否创建了新的 shm（说明它绕过了不可写的旧 shm）？
4. 读到的是"最新"还是"最后一次 checkpoint"的状态？（用写入前后的行数判断）

**判定**：若"打开成功但读到的是旧状态且不报错" → **这是最危险的结果**，必须永远禁止在 shm 不可写时走 live。

### 10.4 U4：`PRAGMA page_count` 在 WAL 库上的来源

**为什么重要**：决定 I3b 是否是循环论证（§5.2）。

**方法**：

```js
const w = new DatabaseSync(db)
w.exec('PRAGMA journal_mode = WAL')
w.exec('PRAGMA wal_autocheckpoint = 0')      // 关键：阻止自动回填
w.exec('CREATE TABLE t(x BLOB)')
// 插入足够多的数据，使 db 文件增长到 N0 页；WAL 中有更多页
const filePagesBefore = statSync(db).size / pageSize    // 主库实际页数
const pc = w.prepare('PRAGMA page_count').get()          // SQLite 报告的页数
```

**判定**：

- `pc > filePagesBefore` → page_count **不是**来自文件大小（因为文件还没长到那么大）→ 只能来自 wal-index/in-header → **证实 §5.2 的 `[I]`**；
- `pc === filePagesBefore` → 来自文件大小 → I3b 是"文件大小 vs WAL 边界"的比较，有独立价值；
- 另外必须在**副本**（复制 db+wal 到新目录后打开）上重复一次，因为 I3b 是在副本上做的。

### 10.5 U5：`sqlite.backup()` 在 WAL 源上的文件副作用

**方法**：

1. 建 WAL 库，写入，关闭所有连接，删除 `-shm`（保留 `-wal`？不行，正常关闭会删 wal）。
   → 正确构造：`wal_autocheckpoint=0` 写入后，**复制三文件到新目录**，在新目录里**删掉 `-shm`**，保留 `-wal`。这样得到"WAL 库 + 有 wal + 无 shm"的状态。
2. 记录该目录的文件清单（`readdirSync`）。
3. `const src = new DatabaseSync(dbp, { readOnly: true })`（**先看这一步本身是否创建 shm**）。
4. `await sqlite.backup(src, join(dir2, 'copy.db'))`。
5. 记录两个目录的文件清单变化。

**判定**：

- 步骤 3 创建了 `-shm` → 证实"打开即副作用"，`backup` 不可用于零写入场景；
- 步骤 4 在目标目录创建了 `copy.db-wal` / `copy.db-shm` → 证实产物非自包含（§8.3）；
- 步骤 3 抛错（`SQLITE_CANTOPEN`）→ 证实"无 shm 时连打开都不行"。

### 10.6 U6：hot journal 与只读连接的错误码

**方法**（跨平台，不需要杀进程）：

```js
// 1. 建库（rollback 模式，默认 DELETE）
const w = new DatabaseSync(db)
w.exec('CREATE TABLE t(x INTEGER)')
w.prepare('INSERT INTO t VALUES (1)').run()

// 2. 开启事务并写入，**不提交**，此时 journal 文件已存在且 header 有效
w.exec('BEGIN IMMEDIATE')
w.prepare('INSERT INTO t VALUES (2)').run()

// 3. 复制 db + journal 到新目录（模拟崩溃现场；W 仍打开，原库不受影响）
copyFileSync(db, join(dir2, 'memory.db'))
copyFileSync(db + '-journal', join(dir2, 'memory.db-journal'))

// 4. 在新目录上用只读连接打开
const r = new DatabaseSync(join(dir2, 'memory.db'), { readOnly: true })
try { r.prepare('SELECT count(*) AS n FROM t').get() } catch (e) { record(e.code, e.message) }
```

**观察项与判定**：

| 观察 | 含义 |
|---|---|
| 抛 `SQLITE_READONLY_ROLLBACK`（或含 `READONLY` 的码） | ✅ 只读连接拒绝回滚 → direct 分支可依赖此信号 |
| 抛 `SQLITE_BUSY` / `SQLITE_LOCKED` | 锁冲突路径，可依赖 |
| **成功返回且行数为 1**（回滚后状态） | 说明只读连接**执行了回滚**（写了副本）→ 在副本上可接受，在源库上不可接受 → direct 分支必须改为"只复制再读" |
| **成功返回且行数为 2**（未提交数据可见） | 最坏情况：读到了未提交状态 → 必须立刻废弃 direct 分支的就地读 |

**补充变体**：分别用 `journal_mode = DELETE / TRUNCATE / PERSIST / MEMORY / OFF` 重复，记录每种模式下"journal 文件是否存在 + 内容是否可判定 + 只读连接行为"。这直接产出 §7.3 表格的实测版本。

### 10.7 U7：`DatabaseSync` 的 `timeout` 选项版本边界（顺带）

V1 §7 写"`timeout` 22.16 / 24.0 引入"，Node 官方文档标注 **v24.0.0 新增**。两者冲突，且本机为 22.22.2。验证方法（不触盘）：

```js
try { new DatabaseSync(':memory:', { timeout: 100 }); ok = true } catch (e) { ok = e.code }
```

内存库不落盘、不涉及任何真实路径，属零风险探测。建议与 U1 一并执行，用于确定 `engines` 的下界（当前 `package.json` 在冻结清单内，改动属 Phase 3）。

### 10.8 实验优先级与预计成本

| 实验 | 阻塞什么 | 成本 | 优先级 |
|---|---|---|---|
| **U1a/U1b/U1c** | **live 分支能否存在** | 60 行 / 10 分钟 | **P0（阻断）** |
| U6 | direct 分支的安全依据 | 80 行 / 15 分钟 | **P0（阻断）** |
| U4 | I3b 是否循环论证 | 30 行 / 5 分钟 | P1 |
| U1b′ | v0.1 长连接的真实副作用 | 40 行 / 10 分钟 | P1 |
| U5 | backup 的副作用清单 | 40 行 / 10 分钟 | P2 |
| U2 | live 的可用性边界 | 30 行 + ACL / 15 分钟 | P2 |
| U7 | `engines` 下界 | 5 行 / 1 分钟 | P3 |

---

## 11. 验收标准修订

### 11.1 核心原则变更

| V1 | V2 |
|---|---|
| 断言"结果一致" | 断言"**要么一致，要么明确陈旧**"；**永不混杂** |
| 用 `quick_check` 判成功 | `quick_check` 只判"结构未损坏"，不作为成功判据 |
| 三模式同一套断言 | 按模式分档，每档有自己的"允许/禁止" |

### 11.2 三种模式的最小断言集

| 断言 | live | snapshot | direct |
|---|---|---|---|
| 读到的是某个已提交状态（不含未提交数据） | 必须 | 必须 | 必须 |
| 四层 `SELECT` 在同一读事务内 | **必须**（修 C9） | 必须（同一连接） | 必须 |
| 不修改主库字节 | 必须 | 必须 | 必须 |
| 不修改 `-wal` 字节 | 必须 | 必须 | 必须 |
| 不新增文件 | **不能保证**（见 §6.8）→ 改为"新增文件必须被记录" | 必须（在源侧） | 必须 |
| 失败时 fail-closed（不返回部分结果） | 必须 | 必须 | 必须 |
| 陈旧是否可接受 | 不适用（live 读最新） | **可接受** | 不适用 |

### 11.3 必须新增的 6 条判别性用例

| # | 用例 | 断言 | 判别什么 |
|---|---|---|---|
| T-N1 | 复制窗口内制造 checkpoint（另一连接持续写入 + 手动 checkpoint） | 结果**要么是本轮前状态，要么是某中间状态**；`quick_check` 通过；**不得出现"页 5 来自状态 A、页 6 来自状态 B"** | 定理 T 是否成立 |
| T-N2 | 复制窗口内 reset WAL（`wal_checkpoint(TRUNCATE)`） | 必须返回 `snapshot-wal-reset` 或被重试；不得静默成功 | I2′ 方向性判据 |
| T-N3 | 复制前后把 WAL 换成另一份（模拟文件替换，salt1 更小） | 必须返回 `snapshot-wal-identity` | 新增判据 |
| T-N4 | 构造 hot journal + 只读打开 | 必须抛错或 fail-closed；不得返回未提交数据 | U6 的断言化 |
| T-N5 | `journal_mode=MEMORY` 下构造"撕裂库"（手工改主库中间页） | 允许 `SQLITE_CORRUPT` 或读到损坏数据，但**不得崩溃**、不得写回源库 | `[X]` 边界的兜底 |
| T-N6 | scanWal 与 SQLite 边界对照（同一份 WAL，用 `PRAGMA page_count` 交叉验证） | 两者必须一致；不一致时以 SQLite 为准并记 `scanWal-bug` | 校验和实现正确性 |

### 11.4 通过标准（修订）

S1 通过需同时满足：

1. U1 三变体全部给出**"不丢数据且不改变源库"**的结论，否则 live 分支从设计中移除；
2. U6 给出"只读连接不会回滚源库"的确证，否则 direct 分支改为"复制后读"；
3. T-N1 ~ T-N6 全绿；
4. 62 条既有用例不回归；
5. 基线校验 `--strict` 仍绿（12/12 文件零字节改动）。

---

## 12. `[X]` 边界汇总（七处，必须写进 README）

| # | 边界 | 影响 | 唯一缓解 |
|---|---|---|---|
| X1 | 复制期间源库是否被修改**不可证** | 可能读到撕裂镜像 | 定理 T 使其无害（§3.6） |
| X2 | 主库文件身份是否被替换**不可证**（替换发生在窗口前） | 混杂 | 显式假设 DSH/meow 不做整库替换 |
| X3 | scanWal 读到的字节是否"就是文件内容" | 无保证 | 接受（失败方向是陈旧） |
| X4 | live 分支必然写 `-shm`、必然影响 checkpoint 进度 | 改变源工作区行为 | 精确表述"只读"，不用"零写入" |
| X5 | `journal_mode=MEMORY/OFF` 的崩溃残留不可检测 | 可能读到损坏库 | 不修复、不吞错，原样上报 |
| X6 | `backup()` 可能永不完成且无法取消 | 挂起 | 本阶段不用 |
| X7 | 网络文件系统上 WAL 本身不可靠（`[D-24]`：WAL does not work over a network filesystem） | 任意错误 | 检测到 UNC/网络盘时直接跳过并记录 |

---

## 13. 需人工决策（D1′ – D10′）

| # | 决策点 | V1 建议 | V2 建议 | 变化 |
|---|---|---|---|---|
| **D1′** | snapshot 分支默认开？上限？ | 默认开，32MB | **默认开，上限改为 64MB 且可配**；理由是若 U1 失败导致 live 废弃，snapshot 将成为 WAL 场景唯一路径，32MB 上限会误杀大库 | 数值调整 + 理由更新 |
| **D2′** | rollback + hot journal 是否实现"复制后回滚" | 先 fail-closed | **维持 fail-closed**，并补充：只读连接本来就不能回滚，所以"就地读"无解（§7.6） | 理由补强 |
| **D3′** | 是否保留 v0.1 长连接 | 保留 | **改为"必须重审"**：长连接使 `-shm` 常驻（`[D-3]`），并可能长期压制 checkpoint（U1b′）。建议 S1 先保留（最小改动），但把"按轮开关"从 S2 提前为 **S1 的可选开关**，用 status.json 观察后再定 | **升级** |
| **D4′** | `readSkipInject` 的 fail-open 是否 S1 内改 | 不改，留 S2 | **同意不改**，但要求在 S1 内**加日志**（`skip-inject-read-failed`），否则 S5 无从发现 | 补日志 |
| **D5′** | 是否承认"零写入"边界 | 承认（可能写 shm 读标记） | **必须改写为"不修改主库与 WAL、不新增文件"**，并明确"会写 `-shm`"与"会影响 checkpoint 进度"两件事。若 U1 失败，还要加"可能删除 WAL" | **表述收紧** |
| **D6′** | 是否实现纯 JS `scanWal` | 实现 | **实现，但降级为诊断工具**：不作为一致性依据（§5.4），只用于 I3a/I3b 与 status.json。若人力紧张，可推迟到 S3，S1 只用 SQLite 自己的结果 | **降级** |
| **D7′** | 副本目录与权限 | tmpdir + 0700/0600 | **同意**，补充：Windows 上 `mode` 参数被忽略，需用 `icacls` 或接受默认 ACL（`[I]`） | 补平台差异 |
| **D8′** | 测试期是否用 `integrity_check` | 仅测试 | **同意**，补充：`integrity_check` 在 WAL 副本上会读 WAL，必须确保副本能完成恢复（RW 打开） | 补前置 |
| **D9′（新）** | 是否接受"可能陈旧"作为产品语义 | 未提 | **必须显式裁决**。若产品要求"必须最新"，则唯一路径是 `backup()`（接受建 shm 副作用）或推动 meow 协作。这是 S1 与产品目标的根本张力，不能由实现者默认 | **新增，最高优先级** |
| **D10′（新）** | live 分支的存废是否作为独立 gate | 未提 | **是**。U1 结果出来前，S1 只能实现 snapshot + direct；live 作为"条件启用"的第二阶段 | **新增** |

---

## 14. 结论

### 14.1 判定：**CONDITIONAL PASS（维持），但条件性质变了**

V1 的放行条件是"补测试 + 做决策"。V2 的放行条件是：

> **C1（阻断）**：U1a/U1b/U1c 必须先跑，且必须得到"不丢数据、不改变源库"的结论；否则 live 分支从设计中删除。
> **C2（阻断）**：U6 必须先跑，确证只读连接不会回滚 hot journal；否则 direct 分支改为"复制后读"。
> **C3（结构）**：定理必须以"前缀单调"（§3.6）重写，I1 降级为 advisory，I3 拆为 I3a/I3b/I3c。
> **C4（表述）**：所有"只读/零写入"表述按 §12 的七处边界重写，不得保留绝对化措辞。
> **C5（决策）**：D9′（是否接受"可能陈旧"）必须先由产品侧裁决，否则 S1 的成功标准无法定义。

### 14.2 六项审查的最终答复

| # | 问题 | 答复 |
|---|---|---|
| 1 | I1 是否足以证明？ | **不足以**。`[D-1]` 直接排除了"写句柄未关闭时时间戳可信"；`size`/`ino`/`dev` 在关键场景恒定；FAT 2s / DST / SMB 缓存进一步削弱。**但也不需要**——定理 T（§3.6）不含 I1。I1 降为 advisory |
| 2 | I2 仅比头是否足够？ | **不足以判断"世代连续"**，只能判断"同一文件上是否 reset"。须改为方向性判据（含 salt1 回退与跳变上限）+ 启用头自校验。文件身份替换检不出（`[X]`） |
| 3 | I3 各概念关系？ | `quick_check` 只证结构，**不证事务一致性**；`page_count === P` 可能是同源比较（循环论证），需 U4 裁决；一致性真正来源是"WAL 是只追加历史"这一结构事实，不是任何检查 |
| 4 | live 是否改变源状态？ | **会**。`-shm` 必写；可能影响 checkpoint 进度；**且可能在被关闭时删除源库的 WAL**（`[D-3]`+`[D-4]`），后果是数据丢失。U1 未通过前不得实现 |
| 5 | direct 如何识别 hot journal？ | 不能靠 `hdr[18]`。三层判定：文件存在性/大小 → magic+nRec+sectorSize → **SQLite 错误码（权威）**。`MEMORY/OFF` 模式不可检测（`[X]`） |
| 6 | backup 的真实行为？ | 一致性保证最强（`[D-18]`/`[D-19]`），但**前置动作（打开源）就违反零写入**（`[D-2]`）；产物是 WAL 模式单文件；可能永不完成且无法取消。结论"本阶段不用"保留，但**理由重写**，且价值单列（未来"显式导出"场景的唯一正确选择） |

### 14.3 本轮相对 V1 的净变化

| 类型 | 数量 | 内容 |
|---|---|---|
| **推翻** | 3 | I1 的定理地位；`page_count === dbSize` 的证明力；"live 只写 shm 读标记"的轻描淡写 |
| **新增阻断项** | 2 | U1（live 可能删 WAL）；U6（direct 的 hot journal 依据） |
| **新增 `[X]` 边界** | 7 | §12 |
| **修正实现级错误** | 1 | scanWal 校验和种子必须取自 WAL 头前 24 字节（V1 伪码从 0 开始 → 扫描恒为空） |
| **新增判据** | 2 | WAL 头自校验；salt1 方向性（回退/跳变） |
| **新增决策** | 2 | D9′（陈旧语义）；D10′（live 存废为独立 gate） |
| **证据等级重标** | 全部 | V1 的"实测"实为 API 探测；本轮 `[E]` 为零 |

### 14.4 本轮做了什么 / 没做什么

**做了**：阅读 8 份文件与 7 份官方文档/源码；逐条重审 V1 的 6 个问题；重写定理结构；给出 6 个可执行实验方案；修订不变量、决策树、验收标准、决策清单。

**没做**：任何编码；任何建库；任何连库；任何 `PRAGMA`；任何 checkpoint；任何 `git add/commit/push/tag`；任何实验执行。

**请审核**：
1. 是否批准 §10 的 6 个实验（建议先只批 U1 + U6，其余延后）；
2. D9′（"可能陈旧"是否可接受）的裁决；
3. 定理 T 的证明是否接受（若接受，I1 可以从"不变量"名单中移除，S1 的设计文档需要重写第 6 章）。

---

## 附录 A：引用索引

| 编号 | 出处 | 用于 |
|---|---|---|
| `[D-1]` | Microsoft Learn · *File Times* | 时间戳只保证句柄关闭后正确；FAT 精度 2s/10ms/1day；NTFS last access 延迟 1h；FAT 用本地时间 |
| `[D-2]` | `wal.html` §1 缺点第 4 条 | 只读 WAL 库需要 `-shm` 写权限或目录写权限；3.22.0 后的放宽条件 |
| `[D-3]` | `wal.html` §4 | WAL 文件在任何连接打开期间存在；最后连接关闭时删除 |
| `[D-4]` | `wal.html` §6 | 最后连接关闭时做一次 checkpoint 然后删除 WAL 与 shm |
| `[D-5]` | `wal.html` §5 | 只读 WAL 库可读的三个条件（含"已存在且可读"） |
| `[D-6]` | Microsoft `FileSystemInfo.CreationTime` 文档 / Raymond Chen | NTFS 文件系统隧道效应，默认 15 秒窗口，继承创建时间与 8.3 名 |
| `[D-7]` | `fileformat2.html` §4.1 | 帧有效性两条规则；校验和覆盖"WAL 头前 24 字节 + 各帧前 8 字节与内容" |
| `[D-8]` | `fileformat2.html` §4.4 | reset 时 salt-1 递增、salt-2 随机化；旧帧失效；截断可选 |
| `[D-9]` | `fileformat2.html` §4.2 | 校验和算法；magic 0x82→小端、0x83→大端；校验和始终大端存储 |
| `[D-10]` | `fileformat2.html` §4.1 | WAL 头 32 字节字段表（含 salt 语义） |
| `[D-11]` | `fileformat2.html` §4.1 | 帧头 offset 4：提交帧为提交后页数，其余为 0 |
| `[D-12]` | `fileformat.html` §1.3.6 | change counter 语义；**WAL 模式下可能不递增** |
| `[D-13]` | `fileformat.html` §1.3.7 | in-header size 仅在 change counter == version-valid-for 时有效 |
| `[D-14]` | `fileformat.html` §1.3.3 | offset 18/19 语义；write>2 且 read∈{1,2} → 只读；read>2 → 不可读 |
| `[D-15]` | `fileformat.html` §1.1 | hot journal 定义 |
| `[D-16]` | `fileformat.html` §3 | journal 有效性 = 存在 + 有效 header；DELETE/TRUNCATE/PERSIST 三种提交方式 |
| `[D-17]` | `fileformat.html` §3 | rollback journal 头 magic `d9 d5 05 f9 20 a1 63 d7`；offset 8 为 Page Count |
| `[D-18]` | `backup.html` §1 | 备份完成时目标为源在复制开始时的逐位副本 |
| `[D-19]` | `backup.html` §3.1 | 外部写入导致 restart；最终一致；可能永不完成 |
| `[D-20]` | Node 文档 · `node:sqlite` | `backup(sourceDb, path[, options])`；源必须已打开；`rate` 默认 100；外部写入 restart |
| `[D-21]` | Node 文档 · `node:sqlite` | `DatabaseSync` 选项：`readOnly`、`timeout`（v24.0.0）、`open` |
| `[D-22]` | `wal.html` §2.2 | 读者 end mark；checkpoint 必须停在读者 end mark 之前；长读事务阻止 checkpoint |
| `[D-23]` | `wal.html` §6 | checkpoint starvation → WAL 无界增长 |
| `[D-24]` | `wal.html` §1 缺点第 1 条 | WAL 不能用于网络文件系统 |
| `[D-25]` | `libuv/src/win/fs.c` · `fs__stat_handle` | Windows `st_ctim` ← `ChangeTime`；`st_mtim` ← `LastWriteTime`；`st_birthtim` ← `CreationTime`（`[E-api]`：源码阅读） |
| `[D-26]` | `backup.html` §2.2 | `sqlite3_backup_step` 可能返回 `SQLITE_BUSY`，需 busy handler |

## 附录 B：本轮文件变更

```
新增  docs/PHASE1-S1-DESIGN-REVIEW-V2.md   （本文件）
遗留  docs/PHASE1-S1-DESIGN-REVIEW.md      （V1，未 add，按审核意见保留原样）
```

`git status --short`：

```
?? docs/PHASE1-S1-DESIGN-REVIEW-V2.md
?? docs/PHASE1-S1-DESIGN-REVIEW.md
```

无任何已跟踪文件被修改；`lib/`、`index.js`、`test/`、`scripts/`、`.github/`、`V0.1-FROZEN.md` 全部未触碰。

