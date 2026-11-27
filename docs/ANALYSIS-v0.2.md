# memory-recall v0.2 分析报告

| 项 | 值 |
|---|---|
| 分析对象 | `Zy082127/dsh-memory-recall` @ `000ecf2`（main HEAD，2026-11-18） |
| 分析分支 | `v0.2-dev`（自 `000ecf2` 建立，`main` 未改动） |
| 基线标签 | `v0.1.0-frozen` |
| 分析日期 | 2026-11-27 |
| 分析方法 | 全量源码审计 + 冻结哈希逐项核验 + 对真实模块的 7 组行为探针（node 22.22.2 / win32） |
| 代码规模 | 14 个受控文件、1007 行（源码 906 行 + 文档 167 行，其中 `V0.1-FROZEN.md` 117 行） |
| 测试现状 | **0 个测试文件、0 个测试脚本、无 CI、无 lint 配置** |

> 本报告只记录**实测与源码实证**的结论。凡属推断，均标注「推断」并给出可验证路径；凡未核实，明确列入「未验证」。

---

## 一、基线一致性核验（先确认读的就是冻结版）

`V0.1-FROZEN.md` 给出 12 个文件的字节数与 SHA256。初次校验**全部不匹配**，但差异有严格规律：

```
index.js  实际 9739 B / 冻结 9481 B  → 差 258 B，且 index.js 恰好 258 行
db.js     实际 4658 B / 冻结 4535 B  → 差 123 B，且 db.js 恰好 123 行
（其余 10 个文件同样：字节差 == 行数）
```

对全部 12 个文件做 LF 归一（`tr -d '\r'`）后重算：

| 文件 | LF 归一后 SHA256 前缀 | 与冻结记录 |
|---|---|---|
| `package.json` | `d64cd9b2d3c04353…` | ✅ 一致 |
| `cordis.patch.yml` | `ddd5a630f7162071…` | ✅ 一致 |
| `index.js` | `6745602ed62a933b…` | ✅ 一致 |
| `lib/db.js` | `06cee5b49f8e6d17…` | ✅ 一致 |
| `lib/home.js` | `3a642930fb228600…` | ✅ 一致 |
| `lib/trust.js` | `f714509754e0e65b…` | ✅ 一致 |
| `lib/text.js` | `649ce3a32718f6f8…` | ✅ 一致 |
| `lib/recall.js` | `daa663bd453a3c2b…` | ✅ 一致 |
| `lib/state.js` | `a79140ce4423cb80…` | ✅ 一致 |
| `locale/en.json` | `3891e26d954b3433…` | ✅ 一致 |
| `locale/zh.json` | `c9617e3d8e982bec…` | ✅ 一致 |
| `icon.svg` | `18f25b1fc275f477…` | ✅ 一致 |

**结论 1**：仓库内容与 v0.1 冻结基线**逐字节相同**（除去换行符）。字节差 100% 来自本地 `core.autocrlf=true` 的 CRLF 转换，不是代码漂移。

**结论 2（衍生缺陷）**：仓库**无 `.gitattributes`**。在 Windows 上 clone 后，12 个文件的哈希全部与冻结记录不符 → **冻结校验流程在 Windows 上不可用**，也无法区分"文件被改"与"换行被转"。这是 v0.2 必须补的第一项基础设施。

---

## 二、实际架构（与声明的对照）

### 2.1 运行时链路

```
DSH pre-step
  └─ ctx.on('agent/pre-step', handler, { prepend: true })      index.js:122
       ├─ decision = await next()          ← 先让下游（含 meow）跑完
       ├─ 门 0：factory.verified          自检五契约         index.js:128
       ├─ 门 1：decision.kind === 'enter'                     index.js:129
       ├─ 门 2：subagent / 无 user 消息 / 无 workspace 或 sid   index.js:132-142
       ├─ 门 3：checkTrust()   fail-closed                    index.js:147
       ├─ 门 4：openReadOnly() 需 -shm 已存在                  index.js:154
       ├─ 门 5：dream_skip.skip_inject                        index.js:161
       ├─ 门 6：去重（meow injected + 自己 state + 历史扫描）   index.js:167-183
       ├─ loadEntries()  四层 active                          index.js:186
       ├─ plan()  BM25 → 权重 → 相对地板 → 条数 → 字符预算      index.js:194
       ├─ createUserMessage() + 五项契约复检                    index.js:216-223
       ├─ splice 到最后一条 user 消息之前                       index.js:225-228
       └─ 先写 state 再返回 rewritten                         index.js:231-245
```

数据面**完全只读**：`new DatabaseSync(dbPath, { readOnly: true })`（`db.js:63`），不 import meow 模块、不调 meow 写接口。插件自有写入只有 `<DSH_HOME>/storages/memory-recall/`（`sessions/*.json` + `recall.log`），日志只记 id/分数/字符数/耗时，**实测确认不含记忆正文与用户消息**（`state.js:47-60`）。

### 2.2 评分公式（v0.1 的实际算法）

```
score = BM25(query, docText)              text.js:89  (k1=1.2, b=0.75, 语料=本轮候选集)
      × LEVEL_WEIGHT[level]                recall.js:6   rules 1.15 / lesson 1.10 / fact 1.00 / topic 0.95
      × importanceWeight(1..5)             recall.js:15  0.8 .. 1.6
      × recencyWeight(updated_at)          recall.js:9   0.7 .. 1.0（90 天半衰）
      × projectWeight                      recall.js:20  全局 1.0 / 命中当前项目 1.15

入选：score ≥ top × minRel(0.45)，且同层 ≤ 2 条，总 ≤ 3 条，渲染 ≤ 900 字符
```

`docText = title + content + keywords`（`text.js:78-80`）——**三字段平权拼接**，这是下文 P1-2 的根因。

### 2.3 架构评价

骨架是成立的，且比同类实现克制：

- 注入点选在 `agent/pre-step` 的 `next()` 之后、`decision.messages` 上做不可变重写，**不碰宿主 session 存储**；卸载时 `ctx.effect(() => () => closeAll())` 收尾干净。
- 四道 fail-closed 门（工厂 / 信任 / shm / 契约）意味着**任何不确定都退化为"不注入"**，不会污染上下文。这个取向必须保留到 v0.2。
- `plan()` 是纯函数（不碰 IO），`render()` 独立可测——**这是 v0.1 留下的最好资产**，v0.2 的测试基建可以直接围绕它建。

因此：**不推翻架构**。v0.2 只在既有分层内做增量：`db.js` 加连接韧性、`text.js` 加分字段、`recall.js` 改归一化与权重、`index.js` 加 Config 与可见性。

---

## 三、必须修正的三处认知偏差

### 3.1 「方案 A 绝不创建 shm/wal」——只在闸门生效时成立

`db.js:2-5` 注释称"绝不创建 shm / wal"。实测（探针 WAL 生命周期）：

| 步骤 | db | -wal | -shm |
|---|---|---|---|
| 写入并保持连接打开 | ✅ | ✅ | ✅ |
| 只读连接建立（shm 已存在） | ✅ | ✅ | ✅ |
| 写连接关闭（WAL checkpoint） | ✅ | ❌ 删除 | ❌ 删除 |
| **冷启动只读连接（无 shm 时强行打开）** | ✅ | **✅ 被创建** | **✅ 被创建** |
| 冷启动只读连接关闭 | ✅ | ✅ 残留 | ✅ 残留 |

**结论**：WAL 库上的只读连接本身**就会创建 `-wal` / `-shm`**，并在关闭后残留。闸门（`db.js:60` 要求 `-shm` 已存在）是唯一阻止这件事发生的东西——它是必要的，不是保守的。

这也**回答了冻结记录 §五.6「shm 变化归因不明」**：只读连接在 WAL 库上映射共享内存索引，必然触碰 `-shm`；`-wal` 的创建则完全由闸门拦住。

### 3.2 「绝对分数地板 5.5–6」——不可移植

同一对（query, doc），只改变候选集规模：

| 候选规模 | 命中分 |
|---|---|
| 1 | 1.209 |
| 5 | 4.823 |
| 20 | 9.008 |
| 100 | 14.689 |
| 300 | 18.564 |

**15 倍漂移，全部来自 IDF 的语料依赖**（`text.js:114` 的 `n` 是本轮候选数）。任何固定常数阈值都会表现为：小库永不召回、大库什么都召回。冻结记录 §七.1 的方向正确，但**必须先归一化再设阈值**，否则是把一个 bug 换成一个更难查的 bug。

### 3.3 「层级权重偏低」——实际是方向反了

`LEVEL_WEIGHT.topic = 0.95 < fact = 1.00`（`recall.js:6`）。同正文、同关键词、同重要度，仅改层级：

```
lesson 0.4065 > fact 0.3696 > topic 0.3511
```

不是"偏低"，是 **topic 被系统性排在 fact 之后**，与「让讲清来龙去脉的记忆优先」的目标相反。

---

## 四、缺陷清单（按优先级，全部可复现）

### P0 — 稳定性

**S1｜shm 闸门与 meow 的连接生命周期强耦合（最高风险）**
WAL checkpoint 后 `-shm` 被删除（见 3.1）。若 meow 采用"每次调用开/关连接"的模式，则两步之间 `-shm` 不存在 → 本插件当轮返回 `no-shm`，`index.js:156` 直接 return，**无重试、无升级、用户不可见**。整场会话可能一次都不召回，而日志里只有一行 `skip db:no-shm`。
现状能跑通 6/6（冻结记录 §四）的原因**推断**为：`prepend: true` 先注册，但 `await next()` 会执行下游 handler，meow 的 hook 在该窗口内开库并保持连接，正好为闸门创造条件。这个顺序依赖是隐式的、无测试保护的。

**S2｜连接缓存永不失效**
`connections` 以 workspace 字符串为键（`db.js:17,56-57`），命中即返回，**不校验 db 的 mtime/size、不校验 `-shm` 是否还在**。库被 meow 重建、或被移动到别处后，插件继续用旧句柄读旧快照，直到进程重启。`closeAll()` 仅在卸载时调用（`index.js:120`）。

**S3｜只读打开缺少 `PRAGMA query_only`**
只有打开标志 `readOnly: true`（`db.js:63`），未设 `query_only`。打开标志保护文件，`query_only` 保护语句层。加固成本一行，符合"零写入"承诺。

**S4｜三项 fail-closed 全部未演练**
冻结记录 §五.1 自认：数据库不可读 / 信任标记异常 / 工厂失效，**只有静态代码路径**。四道门中三道无任何测试证据。

**S5｜静默失败不可观测**
所有 skip 原因只进 `<stateDir>/recall.log`（`state.js:47`）。用户与模型都看不到"这一轮为什么没召回"。这是"插件好像没工作"无法自查的根因，也是冻结记录 §六最后一行「静默不可见」的实际后果。

### P1 — 召回准确性

**A1｜无绝对地板，闲聊可入选**
实测 `现在这个项目怎么样` → 注入 2 条（2.796 / 1.678），两条都是被"项目""现在"这类泛词带进来的。相对地板 `top × 0.45`（`recall.js:96`）只会砍掉与 Top1 差距过大的项，对"整体都低但都不为 0"毫无防御。

**A2｜三字段平权，标题撞词被高估**
`docText()` 把 title / content / keywords 拼成一个字符串（`text.js:79`），标题里的词与正文里的词权重完全相同。实测：

```
T（"dsh-memory-recall" 只出现在标题，正文无关） score = 0.726  ← 胜出
B（"dsh-memory-recall" 出现在正文）              score = 0.686
```

更严重的是**渲染只输出 `content`，不输出 `title`**（`recall.js:43`）：模型收到 T 这条时，正文里**根本看不到** `dsh-memory-recall` 这个词。于是"为什么召回它"对模型完全不可解释，只会变成噪音。

**A3｜标题长度污染 BM25 长度归一**
同正文、仅标题长度不同：短标题 `0.5350` vs 20 字标题 `0.3328`（**1.6 倍**）。` avgLen` 与 `docLen` 被标题长度污染（`text.js:96,115`），标题写详细反而更难被召回。

**A4｜topic 层级权重方向错误** — 见 3.3。

**A5｜权重叠乘不可控**
四个独立乘子：level 0.95–1.15（1.21×）、importance 0.8–1.6（**2.0×**）、recency 0.7–1.0、project 1.0–1.15。乘积区间约 **1.9×**，且**重要度一项就能盖过层级 + 项目 + 时效三项之和**。这意味着"高重要但弱相关"的条目可以稳定压过"强相关"的条目，且因为分数不归一，任何阈值都无法纠正。

**A6｜`updated_at` 单位假设未验证（会写进提示词）**
代码按毫秒处理（`recall.js:11` 除以 `86_400_000`）。若某版本 meow 写的是**秒**，实测后果：

```
毫秒：score 0.4973，渲染日期 2026-11-27
秒  ：score 0.3481，渲染日期 1970-01-22   ← 直接进入模型上下文
```

recency 权重恒为 0.7（全部条目同龄），同时提示词里出现 1970 年的日期。

**A7｜查询取头部 500 字符，问句常被截掉**
`String(queryText).slice(0, 500)`（`recall.js:74`）。实测"粘贴 800 字日志 + 末尾提问"：

```
原长 835 → 截断后 222 token；尾部问句的 token「wal」「只读」全部丢失
```

用户粘贴材料后再提问是常见用法，此时召回**对准的是材料而不是问题**。

**A8｜单条超预算整轮放弃 → 长篇 topic 记忆被系统性排除**
`recall.js:110-119`：砍到 1 条仍超 900 字符则返回空。实测一条 1000+ 字符的 topic → **0 条**。topic 类记忆天然更长，于是"讲清来龙去脉"的记忆反而永远进不来。**这比层级权重更能解释冻结记录 §六「真正对口的 topic 被 fact 挤掉」**。

**A9｜会话级一次性**
`historyAlreadyHasOurs`（`index.js:172-183`）一旦为真即整场会话退出。冻结记录 §四记录的 17 次 `already-in-history` 就是此机制。设计如此，但与"长会话换话题补召回"目标直接冲突。

### P2 — 兼容性与可维护性

**C1｜无 Config，参数全是代码常量**（`index.js:15-18`），改一个阈值需改代码 + 重装。且 `locale/*.json` 写 "off by default until self-check passes"，与 `ENABLED = true`（自检通过即工作）语义不一致。

**C2｜`.dsh-meow` 硬编码，与信任门的数据源解耦**
数据库路径固定 `workspace/.dsh-meow/memory.db`（`db.js:37`），但信任标记按 `resolveMeowHome()` 解析（`index.js:65`，支持 `MEOW_MEMORY_HOME` / 指针文件）。一旦用户设了 `MEOW_MEMORY_HOME`：信任门查 A 目录、数据库读 B 目录 → 必然失败，且失败原因看起来毫无关联。
附带：`home.js:45 dbPathFor()` 是**死代码**（全仓库仅出现 1 次即定义处），恰好写的就是这条硬编码路径，说明作者知道该统一而未做。

**C3｜schema 盲读，无能力探测**
四层 SELECT 固定列名（`db.js:13-14`），meow 改列名/表名即 `read-fact-failed` 静默失效（`db.js:84`）。`dream_skip`（`db.js:106`）是 meow 内部表，未核实其存在与语义，读不到一律视为"未关闭"。

**C4｜同一 JSON 每轮读两次**（`index.js:32-41` 与 `44-53` 各自 `readFileSync` 同一个 `sessions/<sid>.json`）。

**C5｜无 `.gitattributes`** — 见 3.1 结论 2。

**C6｜README 与代码不符**
README 称"显示在聊天区的 client bar 上，召回了几条一目了然"，但代码中**没有任何 UI/client 注册**，只有 `source.summary`（`index.js:218`）。需确认这是宿主对 `form:'notice'` 的自动渲染，还是 v0.1 未实现的功能。

---

## 五、测试覆盖现状（0%）

**25 个导出符号，0 个测试，无 `scripts.test`，无 CI，无 lint。**

| 模块 | 行数 | 导出 | 可测性 | 现覆盖 |
|---|---|---|---|---|
| `lib/text.js` | 120 | `tokenize` `docText` `bm25` | 纯函数，零依赖 | 0 |
| `lib/recall.js` | 120 | `render` `plan` | 纯函数，零依赖 | 0 |
| `lib/home.js` | 78 | 7 个 | 纯函数（除 `readHomePointer` 读文件） | 0 |
| `lib/trust.js` | 39 | `checkTrust` | 需 fixture 目录 | 0 |
| `lib/state.js` | 60 | 4 个 | 需 临时目录 | 0 |
| `lib/db.js` | 123 | 5 个 | 需 SQLite fixture | 0 |
| `index.js` | 258 | `name` `passesFactoryContract` `apply` | 需 fake ctx + fake factory | 0 |

关键空白（与冻结记录 §五逐条对应）：

1. 四道 fail-closed 门 —— 无测试（§五.1）
2. `empty` 分支 —— 无测试。**实测：仅"零 token 查询"可触发**（`你好`→0 条、`😀😀`→0 条），说明它防不住任何噪音，§五.2 的"从未触发"其实是"真实查询都有 token"
3. 预算放弃路径 —— 无测试（实测可稳定复现 A8）
4. 去重三路（meow / 自有 state / 历史扫描）—— 无测试
5. Windows 路径、大小写、`rename` 原子性 —— 无测试（§五.8）
6. 注入位置（必须紧邻目标 user 消息之前）—— 无测试

> 备注：Windows 大小写问题经实测**未复现**——`realpathSync` 在本机（node 22.22.2 / win32）返回**保留输入大小写**的路径，因此 `db.js:54` 的 `startsWith` 判定对大小写变体均通过。风险仍存在于"工作区本身是 junction/symlink"的场景（`resolve` 保留链接路径、`realpath` 解析到目标 → 判定失败 → `db-outside-workspace`），该场景列入 v0.2 测试用例，不预先修改代码。

---

## 六、结论

1. 代码与冻结基线**完全一致**，无漂移；`main` 保持原样，已打 `v0.1.0-frozen` 并开 `v0.2-dev`。
2. 架构成立且克制，**不需要推翻**：只读 + fail-closed + 纯函数评分 + 不可变消息重写，这四条在 v0.2 全部保留。
3. 真正的召回质量问题**不在调参**，而在三处结构性缺陷：
   - 分数不归一 → 任何阈值都不可移植（3.2）
   - 字段平权 + 标题不计入渲染 → 高分条目对模型不可解释（A2）
   - 超预算整轮放弃 → 长 topic 记忆被结构性排除（A8）
4. 最大的稳定性风险不是评分，而是 **shm 闸门与第三方连接生命周期的隐式耦合**（S1/S2），它会让插件"安静地完全不工作"。
5. 测试从 0 开始，但可测面很干净（540 行纯逻辑 + 可 fixture 化的 IO 层），建 `node --test` 零依赖基建即可覆盖。

**v0.2 的取舍**：先修"会不会坏"（S1–S5），再修"准不准"（A1–A9，且必须先归一化后调权），最后补"能不能配"（C1–C6）。具体实施见 `PLAN-v0.2.md`。
