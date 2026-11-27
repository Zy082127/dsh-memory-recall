# Phase 1 · S1 设计审查（第五轮 / V4）

> 对象：`dsh-memory-recall` v0.2 `S1 · SQLite WAL 一致性快照`
> 基线：branch `v0.2-dev` @ `a7c2a7509e3328a6c08914596534fb531409df36`
> 前序：`PHASE1-S1-DESIGN-REVIEW.md`（V1）、`-V2.md`、`-V3.md`、`PHASE1-S1-EXPERIMENT-REPORT.md`
> 本轮性质：**对 V3 的技术修订**。不是新一轮审查，不扩大范围。
> 只读边界：不执行实验、不建库、不连库、不 checkpoint、不改 `lib/`/`test/`/CI/实验脚本、不提交、不推送。
> V3 原文件**保留不动**，本文件为替代版本。
> 日期：2026-11-27

---

## 0. 本轮性质与判定

### 0.1 这是修订，不是重审

V3 的结构、范围、证据分级体系、live 副作用矩阵、跨平台结论**全部保留**。本轮只处理你指出的五处技术问题，以及它们引发的连带修正。

受影响章节：§2.4 / §2.5 / §2.6 / §2.7 / §2.8 / §2.9 / §4.1 / §4.3 / §4.4 / §4.5 / §4.6。
未受影响但需同步的：§3（仅措辞）、§5（仅结论引用）、§6（放行条件）。

### 0.2 五条修订一览

| # | 你的指摘 | 我的判定 | V4 的处理 | 严重性 |
|---|---|---|---|---|
| **1** | 不得把 salt-2 的随机值重复称为"物理上不可能" | **成立**。随机值碰撞不是逻辑矛盾，只是概率极低 | salt-2 从"方向确认器"降为**辅助异常信号**；reason 改名；三处判定理由重写 | 中 |
| **2** | `readAt - copyAt` 不能表示源数据陈旧度的上界 | **成立，且方向完全反了**。它是**下界** | 引入 `copyAge` / `dataAge` 两个概念；`maxAge` 的语义重新定义；§4.3–§4.6 联动重写 | **高** |
| **3** | `delta === 2^31` 应标为方向歧义 | **成立**。模 2³² 下 +2³¹ 与 −2³¹ 同值 | 新增 `wal-ambiguous` 分支；区间边界重划 | 低 |
| **4** | P2 自动 rewind 不得等同源码逐行验证 | **成立**。V3 已在正文标 `[I]`，但 §2.6 的推论写得过实 | 新增 `[D?]` 证据级；§2.6 加显式前提；T-2 标注为"同时验证 P2 存在性" | 中 |
| **5** | `maxAge = null` 时三态语义歧义 | **成立**。V3 §4.3 的 `age ≤ maxAge` 在 null 下会退化为 `age ≤ 0` | 给 2×3 矩阵；`unknown` 的处置改为"跟随 maxAge 是否配置" | 中 |

### 0.3 判定：**CONDITIONAL PASS（维持）**

修订没有推翻架构，但**修订 2 改变了 D9′ 的能力边界**：本设计**无法**保证"数据新鲜"，只能保证"副本新鲜"。这意味着如果产品的真实诉求是前者，snapshot 分支从根上不满足，必须在 live 分支与 `backup()` 之间二选一。这条比 V3 的表述严重得多，必须在裁决 `maxAge` 之前先裁决"产品要的是哪种新鲜"。

### 0.4 证据分级（本轮扩充一级）

| 标记 | 定义 | 可否作定理输入 |
|---|---|---|
| `[D]` | 官方文档明文 **且** 源码逐行可见 | 可以 |
| `[D?]` | 官方文档明文，但**源码未逐行确认**（本轮新增，专用于 P2） | 只能作"待验证前提" |
| `[S]` | 源码逐行可见 | 可以 |
| `[E]` | 合成库实验观察（win32 + NTFS，第三轮） | 可以（限平台） |
| `[I]` | 未验证推论 | 不可以 |
| `[X]` | 无法保证的边界 | 不可以 |

---

## 1. 五条修订的详细分析

### 1.1 修订一：salt-2 的随机性语义

#### V3 的错误表述

§2.5 的"不可能三角"表格与 §2.7 的判定理由中，我把两种组合称为**物理上不可能**：

| 观测 | V3 的说法 | 问题 |
|---|---|---|
| `delta > 0` 且 `salt2` 未变 | "❌ 不可能（reset 必然重随机 salt-2）" | reset 确实会写入一个新随机值，但**新值恰好等于旧值的概率是 2⁻³²**，不是 0 |
| `delta == 0` 且 `salt2` 变了 | "❌ 不可能（salt-2 只在 reset 时变）" | 需要 reset 2³² 次使 salt-1 回绕才可能；概率极低但非零；**而且文件可被外部改写** |

#### 为什么这是错的

`salt-2` 来自 `sqlite3_randomness(4, &salt1)`，是 32 位均匀随机数。任何"两次随机取值必然不同"的断言都只是**概率断言**（独立均匀下碰撞率 2⁻³²），不是逻辑断言。

更要紧的一点：**WAL 是可以被任意改写的普通文件**。任何基于文件内字段的判定，在面对"人为构造"时都不成立。所以：

> 这些检查的定位是"**发现异常痕迹**"，不是"**证明未被篡改**"。
> 用"物理上不可能"来描述它们，是把概率当成了定理。

#### 修订后的定位

| 维度 | V3 | V4 |
|---|---|---|
| 定位 | 方向确认器（含"不可能三角"） | **辅助异常检测信号** |
| 理由 | "reset 必重随机 salt-2 ⟹ 不可能" | "与 reset 的已知行为不符，概率约 2⁻³²；按异常处理" |
| 失败方向 | 误报率被说成 0 | 明确误报率约 2⁻³²（可接受，因为方向是 fail-closed） |
| 对抗场景 | 未讨论 | 明确：可被构造，不构成防篡改保证（`[X]`） |
| 主判据 | 并列 | **salt-1 的 delta 是唯一主判据**；salt-2 只做旁证 |

#### 由此产生的三处连带修正

1. **reason 命名**：`wal-identity` 不再用于"salt-2 异常"，新增 `wal-salt2-anomaly`。因为 `identity` 暗示"已确认是另一个文件"，而实际只是"痕迹可疑"。
2. **`salt-2` 同但 `delta > 0`**：这本来是最强的"头被写了一半"信号，但概率 2⁻³² 意味着它也可能只是碰撞。V4 保留判 `suspect`（方向安全），但 reason 改为 `wal-salt2-anomaly` 并附 `probability: '2^-32'` 的说明。
3. **`delta == 0` 且 `salt2` 异**：这**不能**再叫"文件替换的强信号"。它只说明"salt-1 没动而 salt-2 动了"，可能的成因至少有三种：文件被换（salt-1 恰好相同）、外部改写、读到混合头（若头自校验通过则排除）。V4 保留 fail-closed，reason 用 `wal-salt2-anomaly`，并在 `detail` 里列出这三种可能，不预设结论。

### 1.2 修订二：`age` 的上下界方向（本轮最重要）

#### V3 的错误表述

§4.1 原文：

> **`age = readAt - copyAt`**，且必须声明：`age` 是"数据陈旧程度的**上界**"，不是精确值。真实陈旧度可能更大（因为我们复制到的 WAL 本身就落后于最新提交），但不会更小。

**最后半句是对的，前半句"上界"是错的，而且错得自相矛盾**——同一句话里既说"上界"，又说"真实陈旧度可能更大"。后者恰恰是"下界"的性质。

#### 严格推导

设：

| 符号 | 含义 | 可得性 |
|---|---|---|
| `C` | 副本中的数据在源库**最后一次提交**的真实时刻 | **不可得**（WAL 帧无时间戳） |
| `copyAt` | 我们完成 WAL 复制的时刻 | 可得 |
| `readAt` | 我们读取副本的时刻 | 可得 |
| `copyAge = readAt - copyAt` | 副本从生成到被读的时长 | 可得 |
| `dataAge = readAt - C` | 数据真实陈旧度 | **不可得** |

已知关系：副本内容是源库在某个时刻 `t*` 的状态（`t* = ` 最后一个被复制的提交帧对应的提交时刻），且

```
t* ≤ copyAt        （复制只能读到过去的内容；WAL 只追加，不会读到未来的帧）
```

因此：

```
dataAge = readAt - t*  ≥  readAt - copyAt = copyAge
```

> **结论：`copyAge` 是 `dataAge` 的下界，不是上界。**
> 即 `dataAge ≥ copyAge`，且 `dataAge` 的上界**在本设计内不可得**。

#### 这个错误造成的实际后果

V3 §4.3 用 `age ≤ maxAge` 判 `fresh`，隐含承诺"数据不超过 maxAge 旧"。**这个承诺做不到。**

反例（具体数字）：

```
09:00  meow 最后一次写入（C = 09:00）
09:01  我们复制 WAL（copyAt = 09:01），此时 WAL 中最后一个提交是 09:00 的
14:00  我们读取副本（readAt = 14:00）

copyAge = 14:00 - 09:01 = 4h59m
dataAge = 14:00 - 09:00 = 5h00m
```

若 `maxAge = 5min`：`copyAge = 4h59m > 5min` → 判 `stale` → 拒绝。**这次是对的，但是碰巧对的**。

再看：

```
09:00  meow 最后写入（C = 09:00）
13:59  我们复制 WAL（copyAt = 13:59）
14:00  我们读取（readAt = 14:00）

copyAge = 1min      → 判 fresh ✅
dataAge = 5h00m     → 数据实际已陈旧 5 小时
```

**`copyAge = 1min` 完全无法阻止一个 5 小时前的数据被当作 fresh 使用。** 这就是上下界搞反的代价。

#### 修订后的语义

| 概念 | 定义 | 可得 | 含义 |
|---|---|---|---|
| **`copyAge`** | `readAt - copyAt` | ✅ | **副本年龄**：这个快照文件本身有多旧 |
| **`dataAge`** | `readAt - C` | ❌ | **数据年龄**：里面的记忆内容有多旧 |
| 关系 | `dataAge ≥ copyAge` | — | `copyAge` 只给下界 |

因此：

> `maxAge` 约束的是 **`copyAge`（副本年龄 / cache freshness）**，**不是** `dataAge`（数据年龄 / data freshness）。
> 本设计**无法**提供 `dataAge` 的上界。

#### 这条修订改变的能力边界

| 产品诉求 | 本设计能否满足 | 说明 |
|---|---|---|
| "不要用一个搁置很久的快照文件" | ✅ | `copyAge` 正好度量这个 |
| "记忆内容不超过 N 秒旧" | ❌ | 需要 `dataAge`，不可得 |
| "读到的必须是源库当前最新状态" | ❌ | 只有 live 分支（同一读事务）能做到 |

**这是我必须提前说明的一点**：如果 D9′ 的真实诉求是第三种，那么 snapshot 分支从根上不满足，`maxAge` 调多小都没用——调小只会让"有数据但不敢用"变成常态，而不是让数据变新。

#### 有没有办法近似 `dataAge`

有三个候选，都不理想：

| 方法 | 可行性 | 问题 |
|---|---|---|
| 读 `memory.db` 里各表 `updated_at` 的 max | 可实现（`MAX(updated_at)` 四表并集） | ①是业务字段，可能不维护；②时区/时钟不可信；③删除操作不更新时间戳 |
| 读 WAL 最后一个提交帧的时间 | **不可行** | 帧头只有 pgno/dbSize/salt/checksum，无时间（`[D-8]`） |
| 读主库文件的 `mtime` | 部分可行 | checkpoint 时更新，但**只反映"最近一次回填"**，不反映提交；且受 `[D-1]`（句柄未关则不准）限制 |

> V4 的建议：**不实现 `dataAge` 的近似**。理由：三个近似都会给出"看起来精确但其实不可信"的数字，比诚实地报告"只能给出副本年龄"更危险。若产品必须知道数据新鲜度，正确路径是推动 meow 提供"最后写入时刻"的显式信号（S6/S7 议题）。

### 1.3 修订三：`delta === 2^31` 的方向歧义

V3 的区间划分：

```
0                    → same
1 … K                → advanced
K+1 … 2^31-1         → suspect (burst)
2^31 … 2^32-1        → suspect (identity, "回退")
```

问题：`delta == 2^31` 恰好落在"正向"与"负向"的**分界点上**，被归入了"回退/identity"。

但模 2³² 算术中，`delta = 2^31` 同时等价于：

- 前进 `2^31`（正增量），
- 后退 `2^31`（即 `delta - 2^32 = -2^31`，负增量）。

**两者数值相同，方向不可判定。** 这是 RFC 1982《Serial Number Arithmetic》§3.2 明确规定的无定义区间：

> The comparison is undefined if the two serial numbers are exactly 2^(SERIAL_BITS-1) apart.

因此把 `delta == 2^31` 说成"回退"是**过度解读**：它既可能是"前进 2³¹ 次 reset"（每次 reset 需写满约 4 MB，合计约 8 PB），也可能是"回退 2³¹"。

> 注意这里的"不可能"与 salt-2 的"不可能"**性质不同**：
> - salt-2 是**随机值**，碰撞是概率事件（2⁻³²），所以不能说"不可能"；
> - `delta == 2^31` 需要 2³¹ 次 reset，是**资源上不可行**（8 PB 写入），属于工程判断而非概率判断。
>
> 但无论哪种，**方向本身不可判定**才是关键，所以 reason 用 `wal-ambiguous`，不声称方向。

修订：

| `delta` | 方向 | 判定 | reason |
|---|---|---|---|
| `0` | 无变化 | `same`（需 `salt2` 相同） | — |
| `1 … K` | 正向 | `advanced` | `wal-reset` |
| `K+1 … 2^31-1` | 正向但过大 | `suspect` | `wal-reset-burst` |
| **`2^31`** | **方向歧义** | `suspect` | **`wal-ambiguous`** |
| `2^31+1 … 2^32-1` | 负向 | `suspect` | `wal-identity` |

三者都 fail-closed，区别只在 reason 与诊断叙述。加这一行的价值不是"更安全"（安全性不变），而是**不再声称一个我们不知道的事实**。

### 1.4 修订四：P2 保持待验证

#### V3 的实际状态

V3 在 §2.2 写了：

> **`[I]` 诚实标注**：P2 对应的 `walFrames()` 代码体在本次抓取的源码中被截断，**未能逐行确认**。

标注是有的，但同一份文档的 §2.6 又写：

> 因此 P2 的"无读者"条件不成立，**写者永远不 rewind**。
> **reset 不发生 ⟹ WAL 从未被清空 ⟹ …**

这两段合起来读，会让读者以为 P2 已经被确认。**标注在 A 处、结论在 B 处当已知用**，这是 V3 的表达缺陷。

#### 修订

1. 新增证据级 `[D?]`：官方文档明文，但源码未逐行确认。P2 标记为 `[D?]`。
2. §2.6 的推论加显式前提条件 `若 P2 成立`，并把结论降级为条件命题。
3. §2.9 的 T-2 用例说明改为"**本用例同时是 P2 存在性的验证**"。
4. §6 的阻断项 B1 保持包含 T-2，并写明"若 T-2 第二步 `delta === 0`，则 P2 不存在，`K` 的物理含义与 §2.6 的推论都需重估"。

`[D?]` 的依据构成（必须同时列出，让读者自己判断强度）：

| 来源 | 内容 | 强度 |
|---|---|---|
| `[D-10]` `wal.html` §2.2 | "if the entire WAL has been transferred into the database and synced and if no readers are making use of the WAL, then the writer will rewind the WAL back to the beginning" | 文档明文 |
| `wal.c` · `WalCkptInfo` 结构体注释 | 同义描述（"the writer will first reset the WAL back to the beginning and start writing new content beginning at frame 1"） | 源码注释 |
| `wal.c` · `walFrames()` | **未取得完整函数体**，未能确认 `walRestartHdr` 的调用位置与条件 | **缺失** |

> 三条里缺了最关键的一条（实际调用代码），所以只能是 `[D?]`，不能是 `[D]`。

### 1.5 修订五：`maxAge = null` 的三态语义

#### V3 的歧义

§4.3 定义：

```
fresh   : age ≤ maxAge
stale   : age > maxAge
unknown : copyAt 缺失 / 无法解析 / 时钟回拨  → 按 stale 处理
```

§4.6 又说：

> `maxAge` 缺省为 `null` → 语义 = "不限制，但必须记录 age，且 status 里可见"

两者冲突：

- 若 `maxAge = null`，`age ≤ null` 在 JS 中会把 `null` 转为 `0`，几乎恒为 `false` → 全部 `stale`；
- 若按 §4.6 的"不限制"字面理解，则 `unknown` 是否也被放行？§4.3 说 `unknown` 按 `stale` 处理，但 `stale` 在 null 下又"不限制"——**循环定义**。

#### 修订：显式的 2×3 矩阵

| `maxAge` | `copyAge` 可计算 | 状态 | 是否阻断 | `status` 字段 |
|---|---|---|---|---|
| 未配置（`null`） | 是 | `fresh`（`policy: 'unbounded'`） | 否 | `copyAgeMs` 必填、`policy: 'unbounded'` |
| 未配置（`null`） | 否（`copyAt` 缺失/时钟回拨） | `unknown` | **否**（见下） | `ageUnknown: true`、`policy: 'unbounded'` |
| 已配置 | 是，`copyAge ≤ maxAge` | `fresh` | 否 | `copyAgeMs`、`maxAgeMs` |
| 已配置 | 是，`copyAge > maxAge` | `stale` | **是** | `copyAgeMs`、`maxAgeMs`、`overdueMs` |
| 已配置 | 否 | `unknown` | **是**（按 `stale` 处理） | `ageUnknown: true` |

关键判定规则（消除歧义）：

> **`maxAge = null` 只豁免"超龄"检查，但 `unknown` 的处置跟随"是否配置了 maxAge"：**
> - 配置了 → `unknown` 视为 `stale`（因为我们连"多老"都不知道，不能声称它在限内）；
> - 未配置 → `unknown` 放行，但**必须**写 `ageUnknown: true`，且 `policy: 'unbounded'`，让 S5 能看出"这条是在不知道年龄的情况下放行的"。

为什么未配置时 `unknown` 可以放行：`maxAge = null` 的语义是"调用方明确表示不关心年龄"。既然不关心，算不出来也不构成拒绝理由。但**不关心年龄 ≠ 不需要可观测**，所以标记必填。

配套的代码形态（避免 `null` 参与比较）：

```js
function classifyAge(copyAt, readAt, maxAgeMs, clockSuspect) {
  const policy = (maxAgeMs === null || maxAgeMs === undefined) ? 'unbounded' : 'bounded';

  // 先判 unknown，再做数值比较 —— 顺序不能反
  if (copyAt == null || !Number.isFinite(copyAt) || clockSuspect) {
    return { state: policy === 'unbounded' ? 'unknown' : 'unknown', blocking: policy !== 'unbounded',
             policy, ageUnknown: true };
  }

  const copyAgeMs = readAt - copyAt;
  if (copyAgeMs < 0) {                       // 时钟回拨
    return { state: 'unknown', blocking: policy !== 'unbounded', policy, ageUnknown: true };
  }

  if (policy === 'unbounded') {
    return { state: 'fresh', blocking: false, policy, copyAgeMs };
  }
  if (copyAgeMs <= maxAgeMs) {
    return { state: 'fresh', blocking: false, policy, copyAgeMs, maxAgeMs };
  }
  return { state: 'stale', blocking: true, policy, copyAgeMs, maxAgeMs, overdueMs: copyAgeMs - maxAgeMs };
}
```

> 注意 `state` 在"未配置 + 无法计算"时仍返回 `'unknown'`（而不是硬改成 `fresh`）：**状态描述事实，`blocking` 描述策略**。两者分开，才不会出现"把不知道说成新鲜"的表述。

---

## 2. 修订后的 salt 判定规范（替代 V3 §2）

### 2.1 时间顺序（不变，重申）

| 符号 | 读取时刻 | 位置 | 语义 |
|---|---|---|---|
| `H_a` | `t_a ≤ t_db0` | 窗口**左**边界 | 旧世代 |
| `H_b` | `t_b ≥ t_w1` | 窗口**右**边界 | 新世代 |

```
时间轴：  t_a ──── t_db0 ... t_db1 ──── t_w0 ... t_w1 ──── t_b
           │                                                │
          H_a                                              H_b
        （旧）                                            （新）
```

"前进"永远是 `H_b` 相对 `H_a` 前进。函数参数名用 `before / after`，不用 `H_a / H_b`。

### 2.2 salt-1 的语义与三条 reset 路径

#### 源码（`[S-1]`）

```c
static void walRestartHdr(Wal *pWal, u32 salt1){
  volatile WalCkptInfo *pInfo = walCkptInfo(pWal);
  u32 *aSalt = pWal->hdr.aSalt;          /* Big-endian salt values */
  pWal->nCkpt++;
  pWal->hdr.mxFrame = 0;
  sqlite3Put4byte((u8*)&aSalt[0], 1 + sqlite3Get4byte((u8*)&aSalt[0]));   // salt-1 += 1
  memcpy(&pWal->hdr.aSalt[1], &salt1, 4);                                  // salt-2 = 随机
  walIndexWriteHdr(pWal);
  AtomicStore(&pInfo->nBackfill, 0);
  ...
}
```

`sqlite3Put4byte` / `sqlite3Get4byte` 按大端读写，所以 `+1` 是**数值意义的 +1**（`[S-4]`）。

#### 结论

> `[S]` **salt-1 只在 WAL reset 时递增；普通 PASSIVE checkpoint 与 RESTART checkpoint 都不直接改 salt。**

#### 三条触发路径

| # | 路径 | 何时改 salt | 证据级 | 观测难点 |
|---|---|---|---|---|
| **P1** | `PRAGMA wal_checkpoint(TRUNCATE)` | **立即**（同步调用 `walRestartHdr`） | `[S-2]` | 随后 `sqlite3OsTruncate(fd, 0)` 把 `-wal` 截成 0 字节 → 读不到头，必须再写一个事务让头出现 |
| **P2** | 写者在 `nBackfill >= mxFrame` 且无读者时自动 rewind | 在写者**下一次写入**时 | **`[D?]`** | 需精确控制"回填完成 + 无读者 + 再写" |
| **P3** | `PRAGMA wal_checkpoint(RESTART)` | **不立即改**；只为 P2 创造条件 | `[S-2]` | 单独测 P3 会得到 `delta == 0`，易被误判为"PASSIVE 也不改 salt" |

`[S-2]` 的关键分支结构（易看漏）：

```c
}else if( eMode>=SQLITE_CHECKPOINT_RESTART ){
  ...
  if( rc==SQLITE_OK ){
    if( eMode==SQLITE_CHECKPOINT_TRUNCATE ){    // ← 只有 TRUNCATE 进来
      walRestartHdr(pWal, salt1);
      rc = sqlite3OsTruncate(pWal->pWalFd, 0);
    }
    walUnlockExclusive(pWal, WAL_READ_LOCK(1), WAL_NREADER-1);
  }
}
```

#### P2 的待验证状态（`[D?]`）

| 依据 | 内容 | 是否足够 |
|---|---|---|
| `[D-10]` `wal.html` §2.2 | 写者在"全部回填 + 无读者"时 rewind WAL 到开头 | 文档明文 |
| `wal.c` · `WalCkptInfo` 注释 | 同义描述 | 源码注释 |
| `wal.c` · `walFrames()` | **未取得完整函数体**，`walRestartHdr` 的调用点与条件未确认 | **缺失** |

> P2 **不构成已确认事实**。任何依赖 P2 的推论（包括 §2.6 的"delta 恒为 0"）都必须带前提"若 P2 成立"。
> T-2 用例的首要目的就是验证 P2 是否存在，而不是验证判据。

### 2.3 salt-2 的定位（重写）

#### 事实

| 项 | 内容 | 来源 |
|---|---|---|
| 生成 | `sqlite3_randomness(4, &salt1)`，32 位均匀随机 | `[S-2]` |
| 写入 | `memcpy(&pWal->hdr.aSalt[1], &salt1, 4)`，**不做字节序转换** | `[S-1]` |
| 官方用途 | 防止新旧帧同时有效（尤其 salt-1 回绕后） | `[D-3]` |
| 字节序 | 与 WAL 文件字节序一致，可能不同于本机（`[D-4]`） | `[D-4]` |

#### 定位：辅助异常信号，不是方向判据

| 维度 | 说明 |
|---|---|
| **能力** | 在 salt-1 变化之外提供一条独立线索；把"文件替换"的发现面从"仅 salt-1 变小"扩大到另外两种组合 |
| **机制** | reset 时 `(salt1, salt2)` 同时变化。若只变其一，与已知机制不符 |
| **强度** | **概率性**（碰撞率约 2⁻³²），**非逻辑必然**；且文件可被外部改写，不构成防篡改 |
| **不做什么** | 不参与大小比较（字节序语义无意义）；不作为"身份证明"；不单独支撑任何 `reason` 的结论性措辞 |

#### 两种组合的正确叙述

| 组合 | V3 的错误说法 | V4 的正确说法 |
|---|---|---|
| `delta > 0`，`salt2` 未变 | "❌ 不可能" | "与 reset 机制不符。成因可能是 ①salt-2 碰撞（约 2⁻³²）②头只被写了一半 ③外部改写。按异常处理，fail-closed" |
| `delta == 0`，`salt2` 变了 | "❌ 不可能；文件被替换的强信号" | "salt-1 未动而 salt-2 动了。成因可能是 ①文件被换成 salt-1 相同的另一份库 ②外部改写 ③salt-1 回绕 2³² 次（需 2³² 次 reset，资源上不可行）。**不能据此断定是文件替换**，按异常处理，fail-closed" |

### 2.4 uint32 与半区间边界

`salt-1` 是 4 字节无符号整数，`+1` 在 `0xFFFFFFFF` 处回绕到 0：

```
0xFFFFFFFF + 1 = 0x00000000      （合法的一次 reset）
```

因此判据必须用**模差**，不能用大小比较：

```
delta = ((after.salt1 - before.salt1) >>> 0)      // mod 2^32 无符号
```

> JS 实现陷阱：`Math.abs(a-b)` 会破坏模语义；`|0` 会引入符号；必须用 `>>> 0`。

#### 半区间边界的方向歧义

模 2³² 下，`delta` 与 `delta - 2^32` 等价。取绝对值较小的解释，分界点为 `2^31`：

| `delta` | 等价负增量 | 方向 |
|---|---|---|
| `0` | `0` | 无变化 |
| `1 … 2^31-1` | `-(2^32-1) … -(2^31+1)` | **正向**（小增量） |
| **`2^31`** | **`-2^31`** | **歧义**：+2³¹ 与 −2³¹ 同值，不可判定 |
| `2^31+1 … 2^32-1` | `-2^31+1 … -1` | **负向** |

`[D-12]` RFC 1982 §3.2：

> The comparison is **undefined** if the two serial numbers are exactly 2^(SERIAL_BITS-1) apart.

修订：`delta == 2^31` 单独成类，reason 用 `wal-ambiguous`，**仍然 fail-closed**（两个方向都要求 2³¹ 次 reset，不具备现实可行性；无论哪个方向都说明异常），但**不声称方向**。

### 2.5 修订后的判定表

前置：`H_a`、`H_b` 的状态均为 `ok`（通过魔数、尺寸、头自校验）。否则走 §2.6 的状态机。

| # | `magic` / `pageSize` | `delta` | `salt2` | 判定 | reason | 理由（不再用"不可能"） |
|---|---|---|---|---|---|---|
| 1 | 与 `H_b` 不同 | — | — | `suspect` | `wal-identity` | `magic` 由平台字节序决定、`pageSize` 在 WAL 模式下不可改（`[D-13]`）——这是**格式约束**，属逻辑必然，非概率判断 |
| 2 | 相同 | `0` | 相同 | `same` | — | 与"窗口内无 reset"一致 |
| 3 | 相同 | `0` | 不同 | `suspect` | `wal-salt2-anomaly` | 与 reset 机制不符（见 §2.3） |
| 4 | 相同 | `1 … K` | 不同 | `advanced` | `wal-reset` | 与"发生 1…K 次 reset"完全一致 |
| 5 | 相同 | `1 … K` | 相同 | `suspect` | `wal-salt2-anomaly` | 与 reset 机制不符（salt-2 应已重随机） |
| 6 | 相同 | `K+1 … 2^31-1` | 任意 | `suspect` | `wal-reset-burst` | 正增量过大，超出防御性上限 |
| 7 | 相同 | **`2^31`** | 任意 | `suspect` | **`wal-ambiguous`** | 方向不可判定（RFC 1982） |
| 8 | 相同 | `2^31+1 … 2^32-1` | 任意 | `suspect` | `wal-identity` | 负增量方向；salt-1 单调，只能解释为不同文件或篡改 |

与 V3 的差异：

| 行 | V3 | V4 | 修的是什么 |
|---|---|---|---|
| 3 | `wal-identity`（"文件替换的强信号"） | `wal-salt2-anomaly` | 不预设结论（修订一） |
| 5 | `wal-header-inconsistent`（"不可能"） | `wal-salt2-anomaly` | 不再称"不可能"（修订一） |
| **7** | **无此行**（`2^31` 被并入"回退"） | **新增** | 方向歧义单列（修订三） |
| 8 | `2^31 … 2^32-1` → `wal-identity` | `2^31+1 … 2^32-1` → `wal-identity` | 边界让给歧义行（修订三） |

### 2.6 修订后的伪代码

```js
// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────
const WAL_MAGIC_BE = 0x377f0683;
const WAL_MAGIC_LE = 0x377f0682;
const RESET_DELTA_LIMIT = 64;      // 防御性上限；超过视为异常而非正常 reset
const HALF = 0x80000000;           // 2^31：方向歧义分界（RFC 1982 §3.2）

// ─────────────────────────────────────────────────────────────
// 读 WAL 头（含自校验：[D-5] Checksum-1/2 覆盖前 24 字节）
// ─────────────────────────────────────────────────────────────
function readWalHeader(fd) {
  const buf = readExactly(fd, 0, 32);
  if (buf === null) return { state: 'absent' };
  if (buf.length < 32) return { state: 'short', size: buf.length };

  const magic = buf.readUInt32BE(0);
  if (magic !== WAL_MAGIC_BE && magic !== WAL_MAGIC_LE) {
    return { state: 'bad-magic', magic: '0x' + magic.toString(16) };
  }
  if (!verifyHeaderChecksum(buf)) return { state: 'bad-header-checksum' };

  return {
    state: 'ok',
    magic,
    pageSize: buf.readUInt32BE(8),
    ckptSeq: buf.readUInt32BE(12),
    salt1: buf.readUInt32BE(16),   // 数值语义有效，可做模差
    salt2: buf.readUInt32BE(20),   // 仅相等性有意义；禁止比大小（字节序语义无意义）
  };
}

// ─────────────────────────────────────────────────────────────
// 世代判定：before = H_a（旧），after = H_b（新）
// 注意：salt2 只是辅助异常信号，不是方向判据（见 §2.3）
// ─────────────────────────────────────────────────────────────
function generationDelta(before, after) {
  // 1) 身份：magic 与 pageSize 是同一文件的不变量
  if (before.magic !== after.magic || before.pageSize !== after.pageSize) {
    return { verdict: 'suspect', reason: 'wal-identity',
             detail: `magic ${before.magic}->${after.magic}, pageSize ${before.pageSize}->${after.pageSize}` };
  }

  // 2) 模差（必须 >>> 0）
  const delta = ((after.salt1 - before.salt1) >>> 0);
  const salt2Same = (after.salt2 === before.salt2);
  const ckptSeqDelta = ((after.ckptSeq - before.ckptSeq) >>> 0);

  // 3) 无变化
  if (delta === 0) {
    if (salt2Same) {
      return { verdict: 'same', delta, ckptSeqDelta };
    }
    // salt-1 未动而 salt-2 动了：与 reset 机制不符。
    // 可能成因：文件被换成 salt-1 相同的另一份库 / 外部改写 /
    //          salt-1 回绕 2^32 次（需 2^32 次 reset，资源上不可行）。
    // 不预设"文件替换"结论。
    return { verdict: 'suspect', reason: 'wal-salt2-anomaly', delta, ckptSeqDelta,
             detail: 'salt-1 unchanged but salt-2 changed' };
  }

  // 4) 方向歧义（RFC 1982）：+2^31 与 -2^31 同值，不可判定
  if (delta === HALF) {
    return { verdict: 'suspect', reason: 'wal-ambiguous', delta, ckptSeqDelta,
             detail: 'delta == 2^31: direction undefined' };
  }

  // 5) 正向
  if (delta < HALF) {
    if (delta <= RESET_DELTA_LIMIT) {
      if (!salt2Same) return { verdict: 'advanced', reason: 'wal-reset', delta, ckptSeqDelta };
      // reset 时 salt-2 会重随机；未变说明与机制不符，可能是 2^-32 碰撞或头被半写
      return { verdict: 'suspect', reason: 'wal-salt2-anomaly', delta, ckptSeqDelta,
               detail: 'salt-1 advanced but salt-2 unchanged (possible 2^-32 collision or partial header write)' };
    }
    return { verdict: 'suspect', reason: 'wal-reset-burst', delta, ckptSeqDelta };
  }

  // 6) 负向（delta > 2^31）
  return { verdict: 'suspect', reason: 'wal-identity', delta, ckptSeqDelta,
           detail: 'salt-1 appears to go backwards' };
}

// ─────────────────────────────────────────────────────────────
// 状态机：处理 absent / 单边缺失
// ─────────────────────────────────────────────────────────────
function judgeGenerations(ha, hb, walCopiedOk) {
  const A_OK = ha.state === 'ok';
  const B_OK = hb.state === 'ok';

  if (A_OK && !B_OK) return { verdict: 'suspect', reason: 'wal-vanished' };
  if (!A_OK && !B_OK) return { verdict: 'none', reason: 'no-wal-both-sides' };
  if (!A_OK && B_OK) return { verdict: 'suspect', reason: 'wal-appeared' };
  if (!walCopiedOk) return { verdict: 'suspect', reason: 'wal-copy-failed' };
  return generationDelta(ha, hb);
}
```

`ckptSeq` 的用法（V3 已降级，此处明确）：它与 `salt1` 在同一次 `walRestartHdr` 调用中递增（`[S-1]`），不是独立判据。唯一用途是交叉校验：若 `ckptSeqDelta !== delta`，说明两个字段不是同一次写入的结果 → 头部可疑。**V4 建议不把它放进判定表**（避免第四种 reason），只在 `status` 里记录，供 S5 诊断。

### 2.7 测试设计（V4 修订版）

> 只设计不执行。全部在 `os.tmpdir()` 合成库上进行，遵守三重沙箱断言。

#### 夹具（修正：TRUNCATE 而非 RESTART；必须先读头再 close）

```js
function readWalHeaderOf(dbPath) {
  return readWalHeader(openReadOnlyFd(dbPath + '-wal'));
}

// P1：TRUNCATE 会同步 reset 并把 -wal 截成 0，必须再写一个事务让头出现
function forceResetTruncate(dbPath) {
  const c = new DatabaseSync(dbPath);
  c.exec('PRAGMA journal_mode = WAL');
  c.exec('PRAGMA wal_autocheckpoint = 0');
  c.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  c.exec('BEGIN IMMEDIATE');
  c.prepare('INSERT INTO t(x) VALUES (?)').run(-1);
  c.exec('COMMIT');
  // 顺序关键：close 会做最后一次 checkpoint 并删除 -wal（第三轮 U1a 已证实）
  const after = readWalHeaderOf(dbPath);
  c.close();
  return after;
}

// P2：RESTART 只准备，不改 salt；由下一个写者完成 rewind（待验证路径）
function forceResetViaWriter(dbPath) {
  const c = new DatabaseSync(dbPath);
  c.exec('PRAGMA journal_mode = WAL');
  c.exec('PRAGMA wal_autocheckpoint = 0');
  c.exec('PRAGMA wal_checkpoint(RESTART)');
  const before = readWalHeaderOf(dbPath);       // 期望 delta === 0
  c.exec('BEGIN IMMEDIATE');
  c.prepare('INSERT INTO t(x) VALUES (?)').run(-2);
  c.exec('COMMIT');
  const after = readWalHeaderOf(dbPath);        // 若 P2 成立：salt-1 +1
  c.close();
  return { before, after };
}
```

#### 用例

| # | 用例 | 构造 | 期望 | 判别什么 |
|---|---|---|---|---|
| **T-1** | P1 正向递增 | 记 `H_a` → `forceResetTruncate()` → 记 `H_b` | `advanced` / `wal-reset`，`delta === 1`，`salt2` 不同 | 基本方向 |
| **T-2** | **P2 存在性**（`[D?]` 验证） | `forceResetViaWriter()`：RESTART 前后 `delta === 0`；写入后 `delta === 1` | 两步分别断言 | **P2 是否存在**；若第二步 `delta === 0`，P2 不成立 |
| **T-2b** | 连续 3 次 reset | 连续 3 次 `forceResetTruncate()` | `advanced`，`delta === 3` | 累加 |
| **T-3** | 仅 append | 记 `H_a` → 写 10 事务 → 记 `H_b` | `same` | append 不改 salt |
| **T-4** | **PASSIVE 不改 salt** | 记 `H_a` → `wal_checkpoint(PASSIVE)` → 记 `H_b` | `same` | 核心结论；失败则 §2.2 解读错误 |
| **T-4b** | **RESTART 本身不改 salt** | 记 `H_a` → `wal_checkpoint(RESTART)` → 记 `H_b`（不写） | `same` | "RESTART 只是准备"这一易错点 |
| **T-5** | 负向（模拟替换） | 复制 WAL，把 `salt1` 改为 `H_a.salt1 - 1`（重算头校验和） | `suspect` / `wal-identity` | 负向分支 |
| **T-6** | **uint32 回绕** | 改 `salt1 = 0xFFFFFFFF`（重算校验和）→ 触发 1 次 reset → `H_b.salt1 === 0` | `advanced`，`delta === 1`（**不得 suspect**） | 回绕方向 |
| **T-6b** | 朴素比较反例 | 同 T-6，用 `(hb.salt1 > ha.salt1)` 判定 | 结果为 `false`（错） | 留作反例，防止实现回退 |
| **T-7** | **`delta === 2^31`** | 把 `salt1` 改为 `H_a.salt1 + 0x80000000`（重算校验和） | `suspect` / **`wal-ambiguous`**（**不得** `wal-identity`） | 方向歧义分支（修订三） |
| **T-8** | `salt-1` 同、`salt-2` 异 | 只改 `salt2`（重算校验和） | `suspect` / **`wal-salt2-anomaly`** | 辅助信号（修订一） |
| **T-9** | `salt-1` 进、`salt-2` 未变 | `salt1 += 1`，`salt2` 不动（重算校验和） | `suspect` / **`wal-salt2-anomaly`**，`detail` 含 "2^-32" | 辅助信号（修订一） |
| **T-9b** | salt-2 碰撞（真的） | 无法直接构造"reset 后随机值恰好相同"；改为**连续 reset 并记录**，观测 `salt2` 序列是否出现重复 | 记录统计，不做断言 | 验证 2⁻³² 的量级（可选，成本高） |
| **T-10** | 头校验和损坏 | 改 `salt1` 但**不**重算校验和 | `readWalHeader` → `bad-header-checksum` | 头自校验 |
| **T-11** | 整库替换 | 另一个库的 db+wal 覆盖当前目录 | `suspect`（大概率）；若新库 `salt1` 恰好更大且 `delta ≤ K`，**漏检** | `[X]` 实证；**断言须允许通过** |
| **T-12** | `pageSize` 变化 | 篡改 `pageSize` | `suspect` / `wal-identity` | 表第 1 行 |
| **T-13** | `wal-vanished` | 记 `H_a` → 关闭所有连接（删 WAL）→ 记 `H_b` | `suspect` / `wal-vanished` | 状态机 |
| **T-14** | `wal-appeared` | 记 `H_a`（无 WAL）→ 新建 WAL → 记 `H_b` | `suspect` / `wal-appeared` | 状态机 |
| **T-15** | `delta` 恰好 `K` | 触发 64 次 reset | `advanced`（`delta === K` 命中上界） | 边界包含性 |
| **T-16** | `delta` 恰好 `K+1` | 触发 65 次 reset | `suspect` / `wal-reset-burst` | 边界包含性 |

**T-2 的定位变更**（修订四）：它的主要目的从"验证判据"变成"**验证 P2 是否存在**"。若 T-2 第二步失败，则：

- `[D?]` 降为"文档与实现不一致"；
- §2.6 的"delta 恒为 0"推论失去依据；
- `K` 的物理含义需要重新推导（可能 reset 只在显式 TRUNCATE 时发生，频率更低）。

**T-7 的构造注意**：`H_a.salt1 + 0x80000000` 可能溢出 uint32，构造时要 `>>> 0`；且必须重算 WAL 头校验和（`[D-5]`），否则会被 `bad-header-checksum` 拦在前面，测不到判定表。

**T-11 的诚实性**：整库替换的检出是**概率性的**。断言必须写成"允许 `suspect` 或 `same`"，并在报告里标注"此用例漏检属已知边界"，否则会写出一个必然失败的测试。

---

## 3. live 分支副作用（沿用 V3 §3，仅措辞同步）

> 完整矩阵与证据引用见 V3 §3.1–§3.5。此处只保留实现契约所需的部分，并把"零写入"的表述按修订后的口径统一。

### 3.1 五操作 × 三文件（`[E]`，win32 + NTFS）

| 操作 | 主库 | `-wal` | `-shm` |
|---|---|---|---|
| **O1** 只读打开（空闲） | 不变 | 不变 | 不变 |
| **O2** 第一次 SELECT | 不变 | 不变 | **改变**（写读标记） |
| **O3** 只读关闭 | 不变 | 不变 | 不变 |
| **O4** 写连接关闭 | **改变**（checkpoint 回填） | **被删除** | **被删除** |
| **O5** 删后再次读取 | 不变 | **被创建（0 字节）** | **被创建（32 768 字节）** |

### 3.2 可承诺的最强表述（统一口径）

> **不修改主库字节、不修改 `-wal` 字节。**
> **但会写 `-shm`（O2），并在 `-shm`/`-wal` 缺失时创建它们且不清理（O5，Windows + NTFS 上观察到）。**

V3 中"零写入在原理上不成立"的表述保留，但**不得**再简写为"零写入不成立"或"只读连接会重建文件"——后者缺平台限定。

### 3.3 与修订一的关系

O2/O5 的判定不依赖 salt；它们是文件层面的观察，不受本轮修订影响。

---

## 4. 修订后的 D9′ 产品语义（替代 V3 §4）

### 4.1 三个时间、两个年龄（核心修正）

| 符号 | 定义 | 可得 | 说明 |
|---|---|---|---|
| `C` | 副本中数据在源库最后一次提交的真实时刻 | ❌ | WAL 帧不含时间戳（`[D-8]`） |
| `copyAt` | 完成 WAL 复制的时刻 | ✅ | 我们记录 |
| `readAt` | 读取副本的时刻 | ✅ | 我们记录 |
| **`copyAge`** | `readAt - copyAt` | ✅ | **副本年龄**：快照文件本身多旧 |
| **`dataAge`** | `readAt - C` | ❌ | **数据年龄**：记忆内容多旧 |

**关系（V4 修正的核心）**：

```
t* ≤ copyAt          （复制只能读到过去的内容）
dataAge = readAt - t* ≥ readAt - copyAt = copyAge
⟹  dataAge ≥ copyAge
```

> **`copyAge` 是 `dataAge` 的下界，不是上界。**
> 本设计**无法**给出 `dataAge` 的上界。

#### 两个具体反例（证明"用 copyAge 判新鲜"会失效）

| 场景 | `C` | `copyAt` | `readAt` | `copyAge` | `dataAge` | 若 `maxAge=5min` |
|---|---|---|---|---|---|---|
| A | 09:00 | 09:01 | 14:00 | 4h59m | 5h00m | 判 `stale`（**碰巧对**） |
| B | 09:00 | 13:59 | 14:00 | **1min** | **5h00m** | 判 `fresh`（**错**） |

场景 B 是关键：**`copyAge` 再小，也不能保证数据不旧**。

### 4.2 快照元数据字段（修订版）

```jsonc
{
  "schema": 2,
  "workspaceRealpath": "C:\\...\\.dsh-meow",
  "mode": "snapshot",                    // snapshot | live | direct

  "copyAt": 1795759873251,               // epoch ms，复制完成时刻
  "copyAtMonotonic": "123456.789",       // process.hrtime 相对值；仅同进程有效
  "copyDurationMs": 37,
  "copyAgeMs": 1000,                     // readAt - copyAt，读取时计算
  "agePolicy": "bounded",                // bounded | unbounded
  "maxAgeMs": 300000,                    // 未配置时为 null
  "ageUnknown": false,
  "overdueMs": 0,

  "dbSha256": "fa9c2bbd…",
  "walSha256": "ae350a67…",
  "walSize": 469712,

  "generation": {
    "salt1": 1643875248, "salt2": 3410427061, "ckptSeq": 0,
    "delta": 0, "verdict": "same", "reason": null
  },
  "boundary": {
    "lastCommitFrame": 114, "dbPagesAtLastCommit": 7,
    "pageCount": 7, "quickCheck": "ok"
  },
  "sourceFingerprint": { "db": { "size": 28672, "mtimeNs": "…", "ino": "…", "dev": "…" } }
}
```

`schema` 从 1 升到 2 的理由：新增 `copyAgeMs` / `agePolicy` / `ageUnknown` / `overdueMs` 四个字段，且 `maxAgeMs` 的语义从"数据年龄上限"改为"副本年龄上限"。**旧的 `schema:1` 快照必须被视为不可复用**（S2 缓存层不得跨 schema 复用）。

> **注意**：JSON 里**没有** `dataAge` 字段，因为算不出来。不写一个"看起来存在但不可信"的字段。

### 4.3 状态机（含 `maxAge = null` 矩阵）

| `maxAge` | `copyAge` 可计算 | `state` | `blocking` | 必填字段 |
|---|---|---|---|---|
| `null`（unbounded） | 是 | `fresh` | `false` | `copyAgeMs`、`agePolicy:'unbounded'` |
| `null`（unbounded） | 否 | `unknown` | **`false`** | `ageUnknown:true`、`agePolicy:'unbounded'` |
| 已配置（bounded） | 是，`≤ maxAge` | `fresh` | `false` | `copyAgeMs`、`maxAgeMs` |
| 已配置（bounded） | 是，`> maxAge` | `stale` | **`true`** | `copyAgeMs`、`maxAgeMs`、`overdueMs` |
| 已配置（bounded） | 否 | `unknown` | **`true`** | `ageUnknown:true` |

三条判读规则：

1. **`state` 描述事实**（能不能算出、算出来多大），**`blocking` 描述策略**（要不要拒绝）。两者不得合并成一个字段。
2. **`maxAge = null` 只豁免"超龄"检查**，不改变 `unknown` 的事实。`unknown` 在 unbounded 下 `blocking = false`，但必须留 `ageUnknown: true`。
3. **`copyAge < 0`**（时钟回拨）归入 `unknown`，不归入 `fresh`。

### 4.4 超期处置（不变，措辞同步）

| 状态 | 允许动作 | 必留痕迹 |
|---|---|---|
| `fresh` | 正常使用 | `copyAgeMs` |
| `stale` | a) 重新取快照 → b) 跳过本轮 → c) 显式标注降级（需产品开启） | `status.snapshotRefreshed` / `status.skipped='copy-age-overdue'` / 内容前加 `[stale: 3h]` |
| `unknown`（bounded） | 同 `stale` | `status.skipped='copy-age-unknown'` |
| `unknown`（unbounded） | 正常使用 | `ageUnknown: true` |

**禁止**：把 `stale` 或 `unknown` 当作 `fresh` 注入而不留任何记录。

> 术语同步：V3 的 reason `snapshot-stale` 改为 `copy-age-overdue`，避免与"数据陈旧"混淆。

### 4.5 fail-closed 清单（第 10 条已修正）

| # | 条件 | reason | 来源 |
|---|---|---|---|
| 1 | `generationDelta` 返回 `suspect`（任意 reason） | `wal-identity` / `wal-salt2-anomaly` / `wal-ambiguous` / `wal-reset-burst` | §2.5 |
| 2 | `H_a` 或 `H_b` 头自校验失败 | `wal-header-corrupt` | §2.6 |
| 3 | `H_a` 有、`H_b` 无 | `wal-vanished` | §2.6 |
| 4 | `H_a` 无、`H_b` 有 | `wal-appeared` | §2.6 |
| 5 | `quick_check` 非 `ok` | `snapshot-corrupt` | I3a |
| 6 | `pageCount !== dbPagesAtLastCommit` | `snapshot-boundary-mismatch` | I3b |
| 7 | hot journal 且只读连接返回 776 | `journal-hot-confirmed` | U6 `[E]` |
| 8 | `SQLITE_BUSY` / `SQLITE_LOCKED` | `source-busy` | — |
| 9 | 副本目录无 `ok` 标记 | `snapshot-incomplete` | V2 §6.4 |
| **10** | **`copyAge` 超限（`blocking === true` 的 `stale` / `unknown`）** | **`copy-age-overdue` / `copy-age-unknown`** | **§4.3** |

第 10 条的修正要点：

- V3 写的是"age 为 stale 或 unknown → fail-closed"，未区分 `maxAge` 是否配置；
- V4 改为"`blocking === true` 时 fail-closed"，而 `blocking` 由 §4.3 的矩阵决定；
- 因此 `maxAge = null` 时第 10 条**不触发**（这是 V3 的歧义点，现已消除）。

### 4.6 `maxAge` 裁决（理由修正）

V3 的 T1 方案写"与用户感知的上下文新鲜度对齐"——这个理由**不成立**，因为 `copyAge` 不度量数据新鲜度（§4.1）。

修正后的方案表：

| 方案 | `maxAge` | 约束的对象 | 优点 | 代价 |
|---|---|---|---|---|
| **T0 严格** | `0` | — | 等价于禁用 snapshot 分支 | 无 shm 时完全不可用 |
| **T1 缓存卫生** | `≈ 1 个进程生命周期`（如 30 min） | **副本文件寿命** | 防止"拿着 3 天前的快照反复用"；与数据新鲜度无关 | 与用户对"记忆陈旧"的感知**不对齐** |
| **T2 短** | `30 s` | 副本文件寿命 | 副本极少复用，接近每次重取 | 复制成本高 |
| **T3 长** | `1 h` | 副本文件寿命 | 成本最低 | 副本可能长期驻留 |

**关键说明（必须让裁决者看到）**：

> 这四个方案**都不能**保证"数据不超过 N 秒旧"。它们只能限制"我们不会用一个太旧的副本文件"。
> 若产品的真实诉求是**数据新鲜**，则应：
> - 优先走 **live 分支**（同一读事务，永远是最新提交）；
> - 或改用 `sqlite.backup()`（官方保证 "up-to-date snapshot"，但会创建 shm）；
> - 而不是把 `maxAge` 调小——调小只会让"有数据但不敢用"成为常态。

**建议的默认行为（供裁决，不是写死）**：

```
maxAge = null   →  policy = 'unbounded'
                  必须记录 copyAgeMs 与 ageUnknown
                  status 中 policy 字段可见
```

理由：在没有产品数据前，硬编码一个数字会让 S1 的行为无法解释；`null` 至少保证可观测。

### 4.7 能力边界（V4 新增，必须写进 README）

> 本设计保证的是 **副本年龄**（`copyAge`），不是 **数据年龄**（`dataAge`）。
> `dataAge ≥ copyAge`，且 **`dataAge` 的上界不可得**。
> 因此"记忆内容不超过 N 秒旧"这个承诺，**snapshot 分支无法提供**。

---

## 5. 跨平台边界（沿用 V3 §5，结论不变）

| # | 结论 | 外推风险 | 依据 |
|---|---|---|---|
| 1 | O4 写连接关闭删 wal/shm 且无视只读连接 | **最高**（POSIX unlink vs NTFS delete-pending） | `[E]` win32 |
| 2 | O5 删后读取重建 shm + 0 字节 wal | **高**（POSIX 下 mmap 的文件被 unlink 后仍可用） | `[E]` win32 |
| 3 | O3 只读关闭无副作用 | 中 | `[E]` win32 |
| 4 | `errcode 776` / journal magic / WAL 恢复 | **无风险**（格式与错误码跨平台） | `[D]` |

Linux CI 计划 L0–L4 见 V3 §5.2，**本轮不改 CI、不执行**。

新增一条与修订二相关的说明：

> `copyAge` 的语义是**逻辑时间差**，与平台无关；但 `copyAt` 的精度受系统时钟影响（`Date.now()` 分辨率）。这一条在 Windows 与 Linux 上一致，不需要跨平台验证。

---

## 6. 结论与放行条件

### 6.1 判定：**CONDITIONAL PASS（维持）**

| 维度 | 状态 |
|---|---|
| 五条技术问题 | ✅ 全部修订，且区分了"逻辑必然"与"概率性异常" |
| salt 判定规范 | ✅ 8 行判定表 + 完整伪代码 + 16 条测试 |
| D9′ 规格 | ✅ 完整，含 `maxAge=null` 矩阵 |
| D9′ 能力边界 | ⚠ **新增限制**：只能保证副本年龄，不能保证数据年龄 |
| P2 存在性 | ⚠ `[D?]`，待 T-2 验证 |
| 跨平台 | ⚠ 未验证 |

### 6.2 放行条件

| # | 条件 | 类型 |
|---|---|---|
| **B1** | T-4 + T-4b + **T-2** 必须跑：验证 PASSIVE 与 RESTART 都不改 salt；**同时验证 P2 是否存在** | **阻断** |
| **B2** | T-6 + **T-7** 必须跑：回绕处 `delta === 1`；`delta === 2^31` 返回 `wal-ambiguous` 而非 `wal-identity` | **阻断** |
| **C1** | D9′ 的 `maxAge` 裁决，**且必须先回答"产品要的是副本新鲜还是数据新鲜"** | 条件 |
| **C2** | T-1/T-3/T-5/T-8/T-9 至少各跑一次（覆盖判定表 5 行） | 条件 |
| **C3** | Linux L0 跑通（仅为代码可移植性） | 条件 |

### 6.3 本轮相对 V3 的净变化

| 类型 | 数量 | 内容 |
|---|---|---|
| **推翻** | 2 | salt-2 的"不可能"论证；`copyAge` 是"上界"的结论 |
| **新增判定行** | 1 | `delta === 2^31` → `wal-ambiguous` |
| **重命名 reason** | 4 | `wal-header-inconsistent`→`wal-salt2-anomaly`；`snapshot-stale`→`copy-age-overdue`；新增 `wal-ambiguous`、`copy-age-unknown` |
| **新增证据级** | 1 | `[D?]`（文档明文、源码未确认） |
| **新增字段** | 4 | `copyAgeMs` / `agePolicy` / `ageUnknown` / `overdueMs` |
| **schema 升级** | 1 | `1 → 2`，旧快照不可复用 |
| **新增测试** | 3 | T-6b / T-7 / T-15 / T-16（净 +4） |
| **新增能力边界** | 1 | §4.7：不能保证数据年龄 |

### 6.4 停止点

本轮无实验、无建库、无连库、无 checkpoint、无提交。等审核。

---

## 附录 A：引用索引

| 编号 | 出处 | 用于 |
|---|---|---|
| `[D-1]` | `fileformat2.html` §4.1 WAL Header 表 | salt-1/salt-2 字段定义（"with each checkpoint" 措辞不精确） |
| `[D-2]` | `fileformat2.html` §4.4 WAL Reset | reset 时 salt-1 递增、salt-2 随机化 |
| `[D-3]` | `wal.c` 头注释 | salt 用于防止新旧帧同时有效 |
| `[D-4]` | `walformat.html` §2.1 | `aSalt` 字节序为 WAL 文件字节序 |
| `[D-5]` | `fileformat2.html` §4.1 | 头 Checksum-1/2 覆盖前 24 字节 |
| `[D-6]` | `fileformat2.html` §4.2 | magic 0x83→BE、0x82→LE；校验和始终 BE 存储 |
| `[D-7]` | `walformat.html` §2.1 | `read-mark[0..4]`（解释 O2 改 shm） |
| `[D-8]` | `fileformat2.html` §4.1 帧头 | 帧头无时间戳字段（`dataAge` 不可得的依据） |
| `[D-9]` | `fileformat.html` §3 | rollback journal magic 与三种提交方式 |
| `[D-10]` | `wal.html` §2.2 | 写者在"全量回填 + 无读者"时 rewind（**P2 的文档依据，`[D?]`**） |
| `[D-12]` | RFC 1982 §3.2 *Serial Number Arithmetic* | 相差 2^(n-1) 时比较无定义（`delta == 2^31` 的依据） |
| `[D-13]` | `wal.html` §1 缺点第 3 条 | "It is not possible to change the page_size after entering WAL mode"（判定表第 1 行的依据） |
| `[S-1]` | `wal.c` · `walRestartHdr()` | `1 + Get4byte(&aSalt[0])`；`memcpy(&aSalt[1], &salt1, 4)`；`nCkpt++` |
| `[S-2]` | `wal.c` · `walCheckpoint()` | `walRestartHdr` 仅 TRUNCATE 分支调用 |
| `[S-4]` | `wal.c` · `sqlite3Put4byte` / `sqlite3Get4byte` | 大端读写，`+1` 为数值 +1 |
| `[S-5]` | `wal.c` · `pWal->nCkpt++` | ckptSeq 与 salt 同步递增 |
| `[E-*]` | `PHASE1-S1-EXPERIMENT-REPORT.md` | O1–O5 的行为数据（win32 + NTFS） |

## 附录 B：修改清单（V3 → V4，逐节）

| V3 章节 | 修改 | 类型 | 对应修订 |
|---|---|---|---|
| §0.2 判定表 | 新增 V4 五行修订概览 | 新增 | — |
| §0.4 证据分级 | 新增 `[D?]` 级 | 新增 | 修订四 |
| §2.2 | P2 从 `[I]` 改为 `[D?]`，补"三条依据缺一"的说明 | 修正 | 修订四 |
| §2.2 | 三条 reset 路径表加"证据级"列 | 新增 | 修订四 |
| §2.3（原 §2.5 作用 2） | "不可能三角"→"异常组合表"；去掉所有"物理上不可能"；`wal-identity`→`wal-salt2-anomaly` | **重写** | **修订一** |
| §2.4 | 半区间边界单列 `delta === 2^31` 为方向歧义；引 RFC 1982 | **修正** | **修订三** |
| §2.5 | 判定表 7 行 → 8 行；reason 重命名；理由列不再用"不可能" | **重写** | 修订一 + 三 |
| §2.6 | 伪代码：新增 `delta === HALF` 分支；salt2 注释改为"辅助信号"；补 `ckptSeq` 不入选判定表的理由 | **重写** | 修订一 + 三 |
| §2.6（原 §2.6 推论） | "delta 恒为 0"改为条件命题（`若 P2 成立`） | **修正** | 修订四 |
| §2.7（原 §2.9） | 新增 T-6b / T-7 / T-15 / T-16；T-2 定位改为"验证 P2 存在性"；T-9 的 detail 含概率说明 | 新增 | 修订一 + 三 + 四 |
| §4.1 | **`copyAge` 是下界不是上界**；引入 `copyAge` / `dataAge` 两概念；给两个数值反例 | **重写** | **修订二** |
| §4.2 | `schema:1→2`；新增 `copyAgeMs` / `agePolicy` / `ageUnknown` / `overdueMs`；明确不写 `dataAge` 字段 | 新增 | 修订二 + 五 |
| §4.3 | 新增 2×3 矩阵；`unknown` 的 blocking 跟随 maxAge 是否配置；`state` 与 `blocking` 分离 | **重写** | **修订五** |
| §4.4 | `snapshot-stale` → `copy-age-overdue`；新增 `copy-age-unknown` | 修正 | 修订二 + 五 |
| §4.5 第 10 条 | 从"age 为 stale/unknown"改为"`blocking === true`"，消除 null 下的歧义 | **修正** | 修订五 |
| §4.6 | 删除"与用户感知对齐"的错误理由；新增"四个方案都不能保证数据新鲜"的说明 | **修正** | 修订二 |
| §4.7 | **新增**：能力边界（不能保证 dataAge） | 新增 | 修订二 |
| §3 | 五操作矩阵保留；"零写入"表述统一为"不修改主库与 WAL，但会写/创建 shm" | 措辞 | — |
| §5 | 结论不变；新增"`copyAge` 与平台无关"说明 | 补充 | 修订二 |
| §6.2 | B1 纳入 T-2；B2 纳入 T-7；C1 增加"先回答要哪种新鲜" | 修正 | 全部 |

## 附录 C：未解决问题

| # | 问题 | 阻塞什么 | 建议 |
|---|---|---|---|
| **P2-1** | P2（写者自动 rewind）是否存在，源码未逐行确认 | `K` 的物理含义、§2.6 推论、T-2 的期望值 | T-2 实验；或取得 `walFrames()` 完整源码 |
| **P2-2** | `salt-1` 是否真的单调（除回绕外） | 判定表第 8 行的理由 | 已在源码层面确认 `+1`，但未排除其他写 salt 的路径；可用 T-2b 间接验证 |
| **P2-3** | 产品要的是"副本新鲜"还是"数据新鲜" | **D9′ 的整个规格是否有意义** | 必须由产品方裁决；若答案是后者，snapshot 分支不满足 |
| **P2-4** | `dataAge` 是否有可信近似 | 是否能给出"数据陈旧"提示 | V4 建议不做（三个近似都不可信）；如产品坚持，需先定义"可信"的标准 |
| **P2-5** | Linux 上 O4/O5 的行为是否与 Windows 一致 | live 分支的跨平台表述 | Linux L0/L1（V3 §5.2） |
| **P2-6** | `maxAge` 的具体取值 | S1 的默认行为 | 依赖 P2-3 的答案 |
| **P2-7** | `salt-2` 碰撞（2⁻³²）导致的误报率是否可接受 | 判定表第 3/5 行的实际噪声 | 属可接受范围（方向 fail-closed），但应在 S5 观测中统计 |

## 附录 D：本轮文件变更

```
新增  docs/PHASE1-S1-DESIGN-REVIEW-V4.md   （本文件）
保留  docs/PHASE1-S1-DESIGN-REVIEW-V3.md   （未改动，作为对照）
保留  docs/PHASE1-S1-DESIGN-REVIEW-V2.md
保留  docs/PHASE1-S1-DESIGN-REVIEW.md
保留  docs/PHASE1-S1-EXPERIMENT-REPORT.md
保留  scripts/experiments/s1-probe.mjs
```

`git status --short`（见正文末尾"实际执行结果"一节，或下）：

```
?? docs/PHASE1-S1-DESIGN-REVIEW-V4.md
?? docs/PHASE1-S1-DESIGN-REVIEW-V3.md
?? docs/PHASE1-S1-DESIGN-REVIEW-V2.md
?? docs/PHASE1-S1-DESIGN-REVIEW.md
?? docs/PHASE1-S1-EXPERIMENT-REPORT.md
?? scripts/experiments/
```

`git diff --stat` 为空。`lib/`、`index.js`、`test/`、`scripts/*.mjs`（既有）、`.github/`、`V0.1-FROZEN.md` 全部未触碰。V3 文件字节级未修改。
