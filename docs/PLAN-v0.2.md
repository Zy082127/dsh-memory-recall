# memory-recall v0.2 实施计划

| 项 | 值 |
|---|---|
| 基线 | `v0.1.0-frozen`（`000ecf2`，内容与 `V0.1-FROZEN.md` 的 SHA256 逐项一致） |
| 开发分支 | `v0.2-dev` |
| 目标版本 | `0.2.0` |
| 优先级 | 稳定性 > 兼容性 > 召回准确性 |
| 架构约束 | 保持 `pre-step` 钩子 + 只读 SQLite + 静默注入 + 纯函数评分；不引入运行时依赖、不引入构建步骤 |
| 状态 | **等待确认，尚未修改任何代码**（本提交仅含 `docs/`） |

---

## 一、总原则（对 10 条任务的逐条落位）

| 任务要求 | 本计划的落实方式 |
|---|---|
| 不推翻现有架构 | 6 个源文件全部保留，只做增量；`plan()`/`render()`/`bm25()` 签名不变（新增可选参数） |
| v0.1 完整保留 | `main` 不动 + `v0.1.0-frozen` 标签 + 开发只在 `v0.2-dev` |
| 先报告后改码 | 本计划单独提交，等确认 |
| 所有修改有测试 | 每个阶段先写测试再改实现（红→绿），阶段末跑全量回归 |
| 不删除/不覆盖数据 | 数据库只读不变；`state/` 只追加字段、旧文件可读；新增 `.gitattributes` 不重写历史 |
| 兼容性 | 默认参数等于 v0.1 常量，行为等价可回归比对 |

**绝对不做**：不写 meow 的库、不改 meow 的表、不 checkpoint、不删 `-wal`/`-shm`、不在工作区新增文件、不在无测试的情况下改评分公式。

---

## 二、阶段划分

```
Phase 0  基建与基线固化        0 行业务代码改动      产出：可回归的骨架
Phase 1  稳定性 S1–S5          约 180 行              产出：不会静默失效
Phase 2  召回准确性 A1–A9      约 260 行              产出：可解释、可标定
Phase 3  兼容性 C1–C6          约 120 行              产出：可配置、可诊断
Phase 4  回归与验收            测试 + 文档
```

每阶段独立可交付、可回滚；Phase 2 的三处结构性改动（归一化 / 分字段 / 预算）**必须同批上线**，拆开会让阈值失去意义。

---

## Phase 0 · 基建（不改业务逻辑）

| # | 内容 | 文件 |
|---|---|---|
| 0.1 | `.gitattributes`：`* text=auto eol=lf`，固定换行，使冻结哈希在 Windows 可用 | 新增 |
| 0.2 | `scripts/verify-baseline.mjs`：按 `V0.1-FROZEN.md` 表逐文件校验（先 LF 归一），输出 ✅/❌ 与差异字节数 | 新增 |
| 0.3 | 测试骨架：`node --test`、零依赖、`npm test`（`package.json scripts.test`） | 新增 `test/` |
| 0.4 | 测试工具：`test/helpers/tmp.mjs`（临时工作区 + 造 WAL 库 + 造信任标记 + 造 meow session json） | 新增 |
| 0.5 | CI 可选：`.github/workflows/test.yml`（node 22/24 × ubuntu/windows），仅跑测试，不发布 | 新增 |

**Phase 0 验收**：`npm test` 全绿（此时只有基建自测）；`node scripts/verify-baseline.mjs` 在 Windows 上输出 12/12 ✅。

> 说明：0.1 会让 git 在下次 checkout 时以 LF 落地，仓库历史不改写；已 clone 的副本不受影响。

---

## Phase 1 · 稳定性（P0）

### S1 · 解除 shm 闸门与第三方连接生命周期的耦合

问题：`db.js:60` 要求 `-shm` 已存在，而 WAL checkpoint 后 shm 会被删除（分析报告 3.1 实测）。meow 若按调用开闭连接，插件可能整场返回 `no-shm`，且无重试。

方案（两级，A 默认，B 兜底）：

| 级 | 做法 | 代价 |
|---|---|---|
| A | `no-shm` 时 15ms 后**重试一次**（只重试一次，避免拖慢 pre-step） | 无 |
| B | 仍无 shm → **快照路径**：`-shm` 不存在 ⟹ 无活跃写者 ⟹ WAL 已 checkpoint ⟹ 主库自洽。把 `memory.db` 复制到 `os.tmpdir()/memory-recall/<hash>/` 后只读打开 | 一次文件复制（按 size+mtime 缓存，仅变化时重算） |

关键点：B 路径**不在工作区写任何文件**（副本在系统临时目录），彻底消除"插件是否改动过记忆库"的质疑，同时让召回不再依赖 meow 的连接时机。临时副本在 `closeAll()` 时清理。

```
db.js 改动：openReadOnly() 内新增
  1) reason 细分：no-db / no-shm / snapshot-unavailable / open-failed（带 errno）
  2) tryOpen(dbPath) → 失败且 reason==='no-shm' → sleep(15) → 再 tryOpen
  3) 仍失败 → openSnapshot(dbPath)（复制后打开，readOnly）
  4) 返回 { ok, conn, path, mode: 'live' | 'snapshot' }
```

### S2 · 连接缓存按库状态失效

缓存项加 `{ mtimeMs, size, shmMtimeMs, mode }`；每次取用前 `stat` 对比，不一致则 `close` 旧句柄并重开。`stat` 失败（库被删）→ 关闭并返回 `no-db`。

### S3 · 只读加固

`readOnly: true` 之外补 `PRAGMA query_only = 1`；保留 `busy_timeout = 200`。测试断言：连接上执行 `INSERT` 必抛错。

### S4 · fail-closed 演练（把 §五.1 的三项变成测试）

| 用例 | 构造 | 期望 |
|---|---|---|
| 库不可读 | 造库后 `chmod 000` 或改名为损坏文件 | `apply` 不抛、不注入、日志 `skip db:*` |
| 信任标记异常 | 标记 JSON 缺 `path` / `trustedAt` 非数字 / 路径不匹配 | `trust.trusted === false`，`reason` 精确 |
| 工厂失效 | fake `@deepseek-ai/dsh-llm` 返回未冻结对象 / 抛错 / 缺失导出 | `factory.verified === false`，全程静默 |

### S5 · 让"没召回"可见

不引入 UI 依赖，两件事：
1. 注入消息的 `summary` 带条数（已有）+ 本轮 `minCal` 判定结果（如 `召回 2 条历史记忆`，不变，保证兼容）。
2. `<stateDir>/status.json`：每轮覆盖写 `{ at, sid, action: 'inject'|'skip'|'empty', reason, ids, cal[] }`，供用户/诊断脚本一条命令看清最近一轮为什么没召回。写入沿用 `state.js` 的原子写与 0600。

**Phase 1 验收**：新增 ≥ 22 个测试；S1 的两条路径（snapshot / live）都有 fixture 用例；**回归断言**：跑完一轮 recall 后，工作区目录树的 hash 与 mtime 完全不变（证明零写入）。

---

## Phase 2 · 召回准确性（P1）

> 顺序有依赖：**A1 必须建立在 A2/A3/A5 的归一化之上**，否则又回到"调常数"。

### A5+A1 · 先归一化，再设地板

```
BM25 保留（只用于粗排与解释），新增校准分：
  cov  = Σ_{t∈Q∩D} idf(t) / Σ_{t∈Q} idf(t)                      ∈ [0,1]  语料无关（比值）
  sat  = bm25 / (bm25 + 6)                                       ∈ [0,1)  压掉量纲
  cal  = 0.65·cov + 0.35·sat                                     ∈ [0,1]

权重改为有界加法乘子（替代四路乘法，A5）：
  m    = clamp(1 + 0.12·Δlevel + 0.10·Δimp + 0.05·Δrec + 0.05·Δproj, 0.85, 1.35)
  Δx   ∈ [-1, +1] 为各维度的归一化居中值

最终：final = cal × m
门槛作用在 cal 上（不是 final），因此 minCal 与库大小、条数无关。
```

`minCal` **不预设数值**：用 fixture 语料标定（正样本 ≥ 12 条、负样本 ≥ 12 条，含实测误召的"现在这个项目怎么样"），要求负样本全拒、正样本召回率 ≥ 80%，标定结果写进 `docs/CALIBRATION-v0.2.md` 并固化为测试常量。

### A2+A3 · 分字段打分，标题不再与正文同权

```
bodyScore = bm25(query, tokenize(content))
headScore = bm25(query, tokenize(title))
kwScore   = bm25(query, tokenize(keywords.join(' ')))
bm25'     = 1.0·bodyScore + 0.35·headScore + 0.25·kwScore      // 权重可标定
```

**硬门槛（解决"标题撞词"）**：`covBody > 0` —— 正文至少命中一个实词（非停用词）才具备入选资格；仅标题命中 → 剔除，而不是降权。这条同时保证「模型看到的那段文字里确实有它被召回的理由」。

**渲染（可解释性）**：`render()` 输出补上标题：
```
[项目 : 层级] [id] 日期 · 标题
正文…
```
（格式变更需同步回归测试；`source.kind` 与消息结构不变，只改文本）

### A4 · 层级权重回到正向

```
rules 1.15 > lesson 1.10 > topic 1.05 > fact 1.00
```
（topic 由 0.95 → 1.05；数值进入标定文档，不再散落在代码常量）

### A6 · 时间戳单位自适应

```js
const ms = updated_at < 1e11 ? updated_at * 1000 : updated_at   // 秒 → 毫秒
```
渲染日期与 recency 一致走同一函数；用例覆盖 `0`（缺失，权重 0.7、不渲染日期）、秒、毫秒、未来时间。

### A7 · 查询头尾采样

```js
// 超长时取头 300 + 尾 300，保住"粘贴材料 + 末尾提问"的问句
if (len > 600) text = text.slice(0, 300) + ' ' + text.slice(-300)
```
用例：报告 4/A7 的 835 字样本，断言尾部 `wal`/`只读` 仍在 token 集中。

### A8 · 超预算改为截断，而不是整轮放弃

单条超预算时，正文按字符预算截断并加 `…（已截断）` 标记；截断后仍超则放弃该条并继续尝试下一条（原逻辑是整轮放弃）。可配 `allowTruncate`（默认开）。用例：1000+ 字符 topic 在 900 预算下命中且带截断标记。

### A9 · 一次性召回 → 主题级补召回（默认关闭，见决策点 D3）

```
state 增加 injectedKeys: string[]（查询指纹：取 top-5 实词排序后 hash）
新增配置 recallMode: 'once'（默认，等价 v0.1）| 'per-topic'
per-topic 时：同指纹不重复；不同指纹允许追加，每会话上限 maxInjectionsPerSession（默认 3）
仍受 skip_inject、总字符预算、去重三路约束
```

### A2 附 · 至少一个实词命中正文（已并入 A2 硬门槛）

**Phase 2 验收**：
- 归一化后，同一 (query, doc) 在候选规模 1/5/20/100/300 下 `cal` 漂移 **< 0.05**（对照 v0.1 的 15 倍漂移）
- 报告 4/A1 的"现在这个项目怎么样" → **0 条**
- 标题撞词样本 T → **不入选**；正文命中样本 B → 入选
- 长 topic 样本 → 入选且带截断标记
- `recallMode:'once'` 下，v0.1 的 6 类样本召回结果与基线**逐条一致**（行为等价证明）

---

## Phase 3 · 兼容性与可维护性（P2）

| # | 内容 | 默认值（= v0.1 常量，保证等价） |
|---|---|---|
| C1 | 声明 `Config`：`enabled` `maxItems` `maxChars` `minCal` `maxPerLevel` `recallMode` `maxInjectionsPerSession` `allowTruncate` `shmRetryMs` `snapshotFallback` | `true` `3` `900` 标定值 `2` `once` `3` `true` `15` `true` |
| C2 | 统一库路径：`resolveMeowHome()` → 支持 `MEOW_MEMORY_HOME` / 指针文件 / 默认；`dbPathFor()` 由死代码变为**唯一**路径来源，或删除（二选一，见 D4） | 与 v0.1 相同的默认路径 |
| C3 | schema 能力探测：`PRAGMA table_info(<level>)` 取列集合，缺列则降级（缺 `keywords` 按空数组、缺 `updated_at` 按 0 并记一次 warn），缺表则 `read-<level>-absent` 跳过该层而不是整体失败 | 行为等价 |
| C4 | 合并 session json 的一次读取（`readMeowSession()` 同时返回 `injected` + `currentProject`） | 等价 |
| C5 | 文档：修正 README 的 client bar 描述（按 D1 结论）、补 `docs/CHANGELOG` 与 v0.2 冻结记录 | — |
| C6 | 版本号 `0.2.0` + `cordis.patch.yml` 补 config 段（若 C1 引入） | — |

**Phase 3 验收**：`enabled:false` 时零注入零读库；`maxChars` 生效；缺列 fixture 下仍能召回其余层；`MEOW_MEMORY_HOME` 指向自定义目录时可正常召回（当前必然失败，此项为已知缺陷的修复证明）。

---

## Phase 4 · 回归与验收

### 4.1 测试矩阵

| 层 | 文件 | 用例数（目标） | 类型 |
|---|---|---|---|
| 纯函数 | `test/text.test.mjs` | 18 | 分词（CJK/emoji/NFKC/停用词/边界）、BM25 单调性、空查询 |
| 纯函数 | `test/recall.test.mjs` | 26 | 归一化稳定性、层级序、字段权重、预算截断、地板、渲染格式、指纹 |
| IO | `test/db.test.mjs` | 16 | WAL 生命周期、shm 缺失快照路径、缓存失效、只读断言、缺列降级、损坏库 |
| IO | `test/trust.test.mjs` | 8 | 标记缺字段/路径不匹配/目录缺失/大小写/junction |
| IO | `test/state.test.mjs` | 8 | 原子写、损坏恢复、日志轮转、0600/0700 |
| 集成 | `test/apply.test.mjs` | 14 | 四道门、注入位置紧邻、去重三路、once/per-topic、异常吞噬 |
| 回归 | `test/golden.test.mjs` | 1×N | 固定语料 + 固定查询 → 快照比对 |

零依赖，全部 `node:test` + `node:assert`；`node --test --experimental-test-coverage` 目标：`lib/*.js` 行覆盖 ≥ 90%、`index.js` ≥ 80%。

### 4.2 性能预算

| 场景 | 目标 |
|---|---|
| 500 条候选、中等查询 | p95 < 30ms（v0.1 实测 9–23ms） |
| 快照复制（库 5MB） | 首轮 < 40ms，后续按 mtime 命中缓存 ~0ms |
| 单轮 state 写入 | < 2ms |

### 4.3 数据与文件安全回归（硬断言）

- 跑完 100 轮：`memory.db` 的 size/mtime/hash **不变**
- 工作区目录树文件清单**不变**（快照模式只在 tmpdir 生成副本）
- `state/` 只新增文件，旧格式（仅 `injected`/`injectedAt`）可读

### 4.4 需要你提供的验收数据

`memory-recall-v0.1-acceptance.md`（v4）与样本 A/B/C 的原始查询/命中记录**不在仓库内**。要做"精确命中率 17% → 目标"的真实对比，需要这份材料；否则 Phase 2 只能用手工构造的 24 条 fixture（正负各半）标定，结论强度会下降。见决策点 D5。

---

## 三、文件改动地图

| 文件 | Phase | 改动性质 |
|---|---|---|
| `.gitattributes` | 0 | 新增 |
| `scripts/verify-baseline.mjs` | 0 | 新增 |
| `test/**` | 0–4 | 新增 |
| `lib/db.js` | 1, 3 | 改（重试/快照/缓存失效/query_only/schema 探测） |
| `lib/state.js` | 1, 2 | 改（status.json、injectedKeys，向后兼容读取） |
| `lib/text.js` | 2 | 改（分字段入口，`bm25` 签名不变） |
| `lib/recall.js` | 2 | 改（归一化、权重、门槛、截断、渲染标题） |
| `lib/home.js` | 3 | 改（路径统一；`dbPathFor` 去留） |
| `lib/trust.js` | 3 | 小改（junction 场景的路径比较，视测试结果） |
| `index.js` | 1–3 | 改（Config、status、重试接线、指纹记账） |
| `package.json` | 0, 3 | 改（`scripts.test`、版本、config 声明） |
| `cordis.patch.yml` | 3 | 改（config 段） |
| `README.md` / `docs/*` | 3–4 | 改/新增 |

**不动**：`locale/*.json`（仅按需补键）、`icon.svg`。

---

## 四、回滚与版本策略

- **回滚单位 = 阶段**。每阶段一个独立 commit（或小 PR），`v0.2-dev` 上可单独 revert。
- `main` 在 v0.2 验收通过前**保持 `000ecf2` 不变**；不 force push，不改写历史。
- 双保险关停：`enabled:false`（配置）+ 卸载插件。二者都不触碰记忆库。
- 版本：`0.2.0-dev` → 验收后 `0.2.0` 并打 `v0.2.0` 标签；`0.1.0` 永久保留可用。

---

## 五、风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 归一化后阈值需重标定，标定数据不足 | 可能过严（不召回）或过松（噪音） | 24 条 fixture + 负样本必拒；`minCal` 写进配置，可现场微调不必改码 |
| 分字段打分改变排序，与 v0.1 结果不一致 | 用户感知"变了" | `recallMode:'once'` + golden 测试锁死；变更点写入 CHANGELOG，附前后对照 |
| 快照复制在超大库上开销 | pre-step 变慢 | size 上限（默认 32MB）超限则不启用快照，退回 `no-shm` + 明确日志 |
| `per-topic` 增加 token 消耗 | 成本上升 | 默认关闭；开启时受 `maxInjectionsPerSession` 与字符预算双重硬约束 |
| meow schema 变更 | 静默失效 | C3 schema 探测 + 一次性 warn + `status.json` 可诊断 |
| 无法推送远端（本机无 GitHub 凭据） | 分支只在本地 | 见下节；需要你提供凭据或自行推送 |

---

## 六、需要你确认的 6 个决策点

| # | 决策 | 我的建议 |
|---|---|---|
| **D1** | README 的 "client bar 显示召回条数" —— 是宿主对 `form:'notice'` 的自动渲染，还是 v0.1 缺失的功能？ | 若宿主自动渲染 → 只改 README 措辞；若不是 → v0.2 不做 UI，改为 `status.json` + 日志自查（不引入 UI 依赖） |
| **D2** | 快照兜底（S1-B）是否默认开启？ | **默认开启**，32MB 上限。这是唯一能根治"静默整场失效"的方案 |
| **D3** | `recallMode` 默认值 | **默认 `once`**（行为等价 v0.1），`per-topic` 作为可选开启。等真实数据再改默认，符合"不擅自推翻" |
| **D4** | `dbPathFor()` 死代码 | **改为唯一路径来源**（保留函数，让它真正被 `openReadOnly` 使用），不删除 |
| **D5** | 是否提供 `memory-recall-v0.1-acceptance.md` v4 + 样本 A/B/C 原始记录 | 强烈建议提供；否则命中率对比只能用合成 fixture，结论降级 |
| **D6** | Phase 2 的 `minCal` 与字段权重是否接受"由 fixture 标定、写入 CALIBRATION 文档"，而不是现在拍数字 | 建议接受。现在拍 0.35/0.6 之类都是猜，违反"不根据猜测修改" |

---

## 七、执行顺序（确认后）

```
1. Phase 0 提交（基建，零业务改动）→ 你复核测试骨架
2. Phase 1 提交（稳定性）→ 零写入回归断言 + fail-closed 演练报告
3. Phase 2 提交（准确性）→ 归一化漂移对比表 + 标定文档 + 前后召回对照
4. Phase 3 提交（兼容性）→ 配置等价性证明
5. Phase 4 全量回归 → 验收报告 → 打 v0.2.0
```

**当前状态：等待确认。`v0.2-dev` 上只有本报告与 `PLAN-v0.2.md`，未修改任何源码。**
