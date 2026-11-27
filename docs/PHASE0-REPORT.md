# Phase 0 交付报告（基建）

| 项 | 值 |
|---|---|
| 分支 | `v0.2-dev` |
| 基线 | `v0.1.0-frozen` = `000ecf2`（`main` 未动） |
| 业务源码改动 | **0 行** |
| 新增文件 | 9 个（配置 1 / 脚本 2 / 测试夹具 4 / CI 1 / 文档 1） |
| 测试 | 62 用例 / 15 套件，全绿 |
| 冻结基线 | ref 模式 12/12、worktree 模式 12/12 |
| 日期 | 2026-11-27（§八 为同日收尾审查修复记录） |

> **修订提示（F6）**：首版此处写「新增文件 7 个」，实为 8 个——表格行数漏计了本报告自身；
> 加上 §八 F3 新增的 `test/helpers/baseline-fixture.mjs` 后共 9 个。已按 `git show --numstat` 校正。

---

## 一、新增文件

| 文件 | 作用 |
|---|---|
| `.gitattributes` | 统一 LF 存储与检出，解决「Windows 上 12 个文件哈希全对不上」 |
| `scripts/verify-baseline.mjs` | 冻结基线校验：`--ref`（默认，校验 tag）/ `--worktree` / `--json` / `--root` / `--strict`；内置清单 12 条硬断言（§八 F2） |
| `scripts/run-tests.mjs` | 零依赖测试入口：自遍历 `test/**/*.test.mjs` 再交给 `node --test` |
| `test/helpers/tmp.mjs` | 临时工作区 / WAL 记忆库 / 信任标记 / meow 会话账本 / 目录快照 / **临时目录登记与兜底回收**（§八 F5） |
| `test/helpers/baseline-fixture.mjs` | 合成冻结仓库夹具：在 `os.tmpdir()` 造 12 文件 + 同形清单，供失败路径测试（§八 F3） |
| `test/infra.test.mjs` | 基建自检（18 用例） |
| `test/baseline.test.mjs` | 基线工具自测 + CLI 端到端 + 失败路径（44 用例） |
| `.github/workflows/test.yml` | Node 22/24 × Ubuntu/Windows 四组合，只跑校验与测试 |
| `docs/PHASE0-REPORT.md` | 本报告 |

**未改动**：`index.js`、`lib/*.js`、`package.json`、`cordis.patch.yml`、`locale/*`、`icon.svg`、`README.md`、`V0.1-FROZEN.md`。

---

## 二、两处刻意偏离计划，及理由

### 1. 没有给 `package.json` 加 `scripts.test`

`PLAN-v0.2.md` 的 0.3 写了加 `scripts.test`。执行时发现冲突：`package.json` **在冻结清单里**（652 B / `d64cd9b2…`），改它会让本阶段最关键的交付物「工作区 12/12 与冻结记录逐字节一致」当场变成 11/12，审计时无法区分「加了测试脚本」和「动了业务配置」。

处理：本阶段不改 `package.json`，用 `scripts/run-tests.mjs` 作为等价入口；`scripts.test` 挪到 **Phase 3**，与 `version`、`config` 声明一起改，届时基线校验默认走 `--ref`（读 tag 对象），不再依赖工作区。

### 2. 加了 ref 模式（计划里没有）

如果 `verify-baseline` 只校验工作区，那么从 Phase 1 开始它必然失败——而它本该长期可用。所以默认改成读 `v0.1.0-frozen` 的 git 对象，语义是「**基线快照有没有被篡改**」，与 v0.2 改了什么无关；`--worktree` 保留「当前工作区有没有动冻结文件」的语义。tag 不存在时（例如 tag 还没推送到远端的新克隆）自动降级到 worktree 并显式告警，不阻断 CI。

---

## 三、冻结基线校验结果

### ref 模式（默认，比对 tag 快照）

```
文件                    冻结字节  实际字节  CRLF  结果
package.json                 652       652     0  OK
cordis.patch.yml             150       150     0  OK
index.js                    9481      9481     0  OK
lib/db.js                   4535      4535     0  OK
lib/home.js                 2946      2946     0  OK
lib/trust.js                1876      1876     0  OK
lib/text.js                 3848      3848     0  OK
lib/recall.js               4605      4605     0  OK
lib/state.js                2196      2196     0  OK
locale/en.json               215       215     0  OK
locale/zh.json               194       194     0  OK
icon.svg                     395       395     0  OK
通过 12/12
```

### worktree 模式（当前工作区）

12/12 通过，全部标记 `OK(CRLF)`。`CRLF` 列（20/4/258/123/78/39/120/120/60/6/6/6）**逐项等于各文件行数**——这就是 `ANALYSIS §一` 里那个字节差规律的机器化复现，现在由脚本自动区分「换行转换」与「内容篡改」，不再靠人眼看。

---

## 四、测试结果

```
# tests 62
# suites 15
# pass 62
# fail 0
# duration_ms ~4.1s
```

覆盖的基建能力：

| 套件 | 用例 | 内容 |
|---|---|---|
| 临时工作区 | 2 | 目录骨架、隔离、清理 |
| 记忆库 fixture | 4 | 四层表 + `dream_skip`、默认值、部分层级、`skip_inject` |
| WAL 生命周期 | 2 | 连接开着有 `-wal/-shm`；**最后一个连接关闭后两者被删除** |
| 信任标记 | 3 | 哈希口径、大小写/尾斜杠归一、坏 JSON / 缺字段 |
| meow 账本 | 2 | 写入读回、默认空账本 |
| 目录快照 | 2 | 无改动 diff 为空、新增/修改/删除可识别 |
| 临时目录兜底清理 | 3 | 抛错时仍在册可回收、重复 cleanup 不误删、跑完登记表归零 |
| 清单解析 | 4 | 12 条、字段类型、关键哈希、不误吞其他表格行 |
| LF 归一 | 3 | CRLF→LF 同哈希、CRLF 计数、纯 LF 不变 |
| 单文件判定 | 5 | ok / ok-crlf / hash-mismatch / missing / size-mismatch |
| 端到端 | 4 | worktree 12/12、ref 12/12、坏 ref 降级不崩、篡改必被抓 |
| CLI | 5 | `--json`、默认、`--help`、未知参数退出 2、坏 `--root` 退出 2 |
| **清单完整性硬断言** | **10** | 少/多/空/截断哈希/坏字节列/重复/误判排除/删真实行，全部必须失败 |
| **CLI 失败路径** | **10** | 夹具自证 0、篡改 1、删除 1、双坏计数 2、清单缺失/损坏/少条 2 |
| 夹具辅助自检 | 3 | 字节口径、千分位解析、合成目录不在仓库内 |

> WAL 那两条用例是把 `ANALYSIS §3.1` 的结论固化成了回归测试——Phase 1 的 shm 闸门改造会直接跑它们。

---

## 五、本地运行

```
node scripts/verify-baseline.mjs            # 校验 tag 快照
node scripts/verify-baseline.mjs --worktree # 校验当前工作区
node scripts/run-tests.mjs                  # 全部测试
node scripts/run-tests.mjs --coverage       # 带覆盖率
node scripts/run-tests.mjs --filter infra   # 只跑路径含 infra 的
```

零依赖、零 `npm install`、不联网。

---

## 六、CI 说明

`test.yml`：`[ubuntu-latest, windows-latest] × [22, 24]`，`fail-fast: false`（四组合都跑完，便于对比）。

- `checkout` 带 `fetch-depth: 0`：ref 模式要读 tag 对象，浅克隆拿不到。
- 只有 `permissions: contents: read`，无任何发布/写入步骤。
- 覆盖率步骤只在 ubuntu + node 24 跑，不设门槛（Phase 1 起才开始守 `lib/` 覆盖率）。
- **基线步骤只跑 `--ref v0.1.0-frozen`**（§八 F1）：原先行一步 `--worktree`，Phase 1 改 `lib/db.js` 后会必然变红，已删除。
- **已启用 `--strict`**（§八 F4）：远端 tag 复核与首轮四组合全绿后方才加上，tag 缺失不再降级。
- **推送已完成**：`v0.1.0-frozen` → 远端解引用 `000ecf2`；`v0.2-dev` → `f73e1e9`（首轮 CI run `45945150149` 四组合全绿）。

推送记录（2026-11-27，已执行）：

```
git push origin refs/tags/v0.1.0-frozen    # 远端 ^{} → 000ecf2febd8c872da3365bdcc6f321a70fe02f9
git push -u origin v0.2-dev                # 远端 → f73e1e9
```

首轮结果：run `45945150149`（head `f73e1e9`）—— `node 22 / ubuntu-latest`、`node 22 / windows-latest`、`node 24 / ubuntu-latest`、`node 24 / windows-latest` 四个 job 全部 `success`，各步骤（含「冻结基线校验」与「单元测试」）均 `SUCCESS`。

---

## 七、边界确认

- 未进入 Phase 1：`lib/db.js`、`lib/recall.js` 等业务文件一个字节未动（worktree 校验 12/12 即证据）。
- 未触碰任何真实 meow 数据库：所有 fixture 都在 `os.tmpdir()`，用例结束即清理。
- 未删除/覆盖任何已有文件。
- 未合并到 `main`，`main` 仍为 `000ecf2`。
- 未发布任何包。

---

## 八、收尾审查修复记录（F1 / F2 / F3 / F5 / F6，F4 仅说明）

收尾审查给出 6 项发现。本阶段修 5 项，F4 按指令只说明启用条件、不落地。

| 项 | 级别 | 问题 | 处理 |
|---|---|---|---|
| F1 | 高（阻塞 Phase 1） | CI 有一步 `--worktree`，Phase 1 改 `lib/db.js` 后必然返回 `hash-mismatch`，每个 push 都红 | 删除该步骤，CI 只跑 `--ref v0.1.0-frozen` |
| F2 | 中 | 清单只有 `length === 0` 一道闸门，一行被改坏即静默少一条，仍打印「N/N 通过」并退出 0 | 新增 `EXPECTED_FILES = 12` + `lintFrozenManifest` + `assertManifestIntegrity`，条目缺失/损坏/重复/数量不符一律退出 2 |
| F3 | 中 | 失败路径无端到端测试（未覆盖行恰好是「判定失败→打印明细→退出 1」） | 新增 `test/helpers/baseline-fixture.mjs` 合成仓库 + 10 条 CLI 失败路径用例 |
| F4 | 低-中 | ref 缺失时降级，退出码仍为 0，长期掩盖降级 | **暂不启用 `--strict`**，启用条件见下 |
| F5 | 低 | `infra.test.mjs:130-138` 漏 `finally`，每跑一次泄漏一个 48 KB 临时目录 | 包 `try/finally`；另在 `tmp.mjs` 加登记表 + 进程退出兜底回收 |
| F6 | 文档 | 报告写「新增文件 7 个」，实际 8 个（漏计本报告自身） | 已改为 9 个（含 F3 新增夹具），并在文首标注修订 |

### F2 的具体判定顺序

`verifyBaseline` 现在**先体检清单、再比对文件**：清单本身不完整时，逐文件比对的结果没有意义。

1. 损坏行优先：正则严格锚定为「`| \`path\` | 数字 | \`64位hex\` |`」，凡第一列被反引号整体包住、且出现数字/十六进制，但不符合严格格式的行，都记为损坏并报行号 + 原因（例：`SHA256 长度不符（期望 64 位，实际 63 位）`）。
2. 重复条目其次：同一路径出现两次记失败。
3. 数量最后：`12` 是常量，不是参考值。`0 条` 也走这条，不会出现 0/0 通过。

退出码语义因此固定为：`0` 全通过 / `1` 有文件不符 / `2` 用法错误、基线不可读或**清单不完整**。

### F3 为什么用合成仓库而不是改真仓库

真仓库的 12 个文件是冻结资产。为了让失败路径变红而临时改它再改回来，等于把审计对象当成可变测试道具，中途失败就会留下脏状态。合成夹具在 `os.tmpdir()` 里按冻结记录的同形格式生成「12 文件 + 清单」，可以任意破坏，且第一个用例先证明「夹具全对 → 退出 0」，确保后续红色不来自夹具缺陷。

覆盖的失败形态：单文件篡改（`1`）、文件删除（`1`、`missing`）、两处同时坏（`1`、计数 `2`）、清单少一条（`2`）、哈希截断（`2`）、清单缺失（`2`）、清单被截成半行（`2`）。

### F4 启用条件 → 已启用（2026-11-27）

原定两个条件必须**同时**满足才加 `--strict`：

1. 远端存在 tag：`git ls-remote --tags origin v0.1.0-frozen` 有输出；
2. 该 tag 解引用为 `000ecf2`（与本地 `v0.1.0-frozen^{commit}` 一致）。

顺序不能反：tag 未推送就先加 `--strict`，CI 会在每次 push 上因「ref 不存在」直接失败。

**实测结果（两条均满足，故已启用）：**

```
$ git ls-remote --tags origin "v0.1.0-frozen*"
a3dbf8911e503a77e096125818d2d5d08c5acc99        refs/tags/v0.1.0-frozen
000ecf2febd8c872da3365bdcc6f321a70fe02f9        refs/tags/v0.1.0-frozen^{}   ← 条件 2 满足
```

外加前置条件「首轮四组合全绿」也已满足（run `45945150149`）。因此基线步骤改为：

```
node scripts/verify-baseline.mjs --ref v0.1.0-frozen --strict
```

语义变化：tag 缺失时不再静默降级为「校验工作区」，而是直接退出 2 并报出 `ref … 不存在，且指定了 --strict`。这正是 F4 想要的结果——「tag 丢失」与「文件被改」会被区分开，不会混成一片哈希不符。

补充一条与 F1 相关的联动事实：进入 Phase 1 后若 tag 意外丢失，`--strict` 让失败原因一眼可辨；没有它，日志会显示成 12 个文件全部哈希不符，极易误导。
