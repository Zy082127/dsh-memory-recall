# Phase 0 交付报告（基建）

| 项 | 值 |
|---|---|
| 分支 | `v0.2-dev` |
| 基线 | `v0.1.0-frozen` = `000ecf2`（`main` 未动） |
| 业务源码改动 | **0 行** |
| 新增文件 | 7 个（配置 1 / 脚本 2 / 测试 3 / CI 1） |
| 测试 | 36 用例 / 11 套件，全绿 |
| 冻结基线 | ref 模式 12/12、worktree 模式 12/12 |
| 日期 | 2026-11-27 |

---

## 一、新增文件

| 文件 | 作用 |
|---|---|
| `.gitattributes` | 统一 LF 存储与检出，解决「Windows 上 12 个文件哈希全对不上」 |
| `scripts/verify-baseline.mjs` | 冻结基线校验：`--ref`（默认，校验 tag）/ `--worktree` / `--json` / `--root` / `--strict` |
| `scripts/run-tests.mjs` | 零依赖测试入口：自遍历 `test/**/*.test.mjs` 再交给 `node --test` |
| `test/helpers/tmp.mjs` | 临时工作区 / WAL 记忆库 / 信任标记 / meow 会话账本 / 目录快照 |
| `test/infra.test.mjs` | 基建自检（15 用例） |
| `test/baseline.test.mjs` | 基线工具自测 + CLI 端到端（21 用例） |
| `.github/workflows/test.yml` | Node 22/24 × Ubuntu/Windows 四组合，只跑校验与测试 |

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
# tests 36
# suites 11
# pass 36
# fail 0
# duration_ms ~1.8s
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
| 清单解析 | 4 | 12 条、字段类型、关键哈希、不误吞其他表格行 |
| LF 归一 | 3 | CRLF→LF 同哈希、CRLF 计数、纯 LF 不变 |
| 单文件判定 | 5 | ok / ok-crlf / hash-mismatch / missing / size-mismatch |
| 端到端 | 4 | worktree 12/12、ref 12/12、坏 ref 降级不崩、篡改必被抓 |
| CLI | 5 | `--json`、默认、`--help`、未知参数退出 2、坏 `--root` 退出 2 |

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
- **前置条件**：`v0.1.0-frozen` 目前只在本地（本机无 GitHub 凭据，未推送）。推送前 CI 的 ref 步骤会自动降级到 worktree 并告警，不会红。

推送命令（需你执行）：

```
git push origin v0.1.0-frozen v0.2-dev
```

---

## 七、边界确认

- 未进入 Phase 1：`lib/db.js`、`lib/recall.js` 等业务文件一个字节未动（worktree 校验 12/12 即证据）。
- 未触碰任何真实 meow 数据库：所有 fixture 都在 `os.tmpdir()`，用例结束即清理。
- 未删除/覆盖任何已有文件。
- 未合并到 `main`，`main` 仍为 `000ecf2`。
- 未发布任何包。
