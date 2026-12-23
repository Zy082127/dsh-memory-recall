# dsh-memory-recall

DSH（DeepSeek Harness）的跨项目记忆召回插件 —— **v0.2（试用中，`v0.2` 分支）**；稳定基线为 V0.1 冻结版（`main`）。

## 它做什么

自动把与当前话题相关的长期记忆召回进上下文，不需要手动检索。

- 按项目组织记忆，跨窗口共享
- 关键词命中 + 相关性排序，挑最相关的一小段注入
- 有预算上限，不会把上下文撑爆
- 显示在聊天区的 client bar 上，召回了几条一目了然

## 目录

```
index.js            插件入口（工具注册、召回逻辑接线）
lib/db.js           记忆库读取
lib/recall.js       召回与排序
lib/text.js         分词、BM25、实体提取
lib/semantic.js     字符 n-gram 向量、同义词扩展
lib/privacy.js      敏感信息脱敏
lib/config.js       用户配置读取与校验
lib/state.js        运行状态
lib/trust.js        信任/权限判断
lib/home.js         数据目录定位
locale/             中英文文案
cordis.patch.yml    宿主 patch（insert 一行）
icon.svg            图标
test/               单元测试与召回回归集（npm test）
```

## v0.2 变化

- **查询增强**：除最新消息外，带上最近 N 条用户消息；提取文件名/标识符/报错名并加权
- **分词**：`camelCase` / `snake_case` 标识符拆子词
- **MMR 去重**：避免召回多条近重复记忆
- **可配置**：`<dsh-home>/storages/memory-recall/config.json`，字段 `enabled / maxItems / maxChars / minRel / mmrLambda / contextTurns`（缺省或越界自动回落/钳制）
- **可解释**：召回日志记录每条的命中词（`matched`）
- **预算摘要**：超预算时先截断最低分条目的正文（至少保留 80 字），放不下才丢弃
- **屏蔽/置顶**：配置 `blockedIds`（永不召回）、`pinnedIds`（相关时得分 ×2）
- **混合检索**：BM25 + 本地字符 n-gram 余弦（`semanticWeight`，0 关闭）；`synonyms` 同义词表扩展查询。无依赖，不是神经 embedding
- **敏感信息脱敏**：注入前把密钥/令牌替换为 `[REDACTED]`
- **跨项目来源标注**：其他项目的记忆标出「（其他项目）」
- **分词/向量缓存**：按 id+updated_at 缓存
- **测试**：`npm test`，含召回回归集（`test/recall.test.js`）

## 安装

```bash
dsh plugin --profile web add link:/path/to/memory-recall
```

或从本仓库直接装：

```bash
dsh plugin --profile web add https://codeload.github.com/Zy082127/dsh-memory-recall/tar.gz/refs/heads/main
```

装完需要重启 DSH 才会注册客户端 UI。

## 配置示例

`<dsh-home>/storages/memory-recall/config.json`（全部可选）：

```json
{
  "enabled": true,
  "maxItems": 3,
  "maxChars": 900,
  "minRel": 0.45,
  "mmrLambda": 0.7,
  "semanticWeight": 0.3,
  "contextTurns": 2,
  "synonyms": { "部署": ["上线", "发布"] },
  "blockedIds": [],
  "pinnedIds": []
}
```

## 试用 v0.2

```bash
dsh plugin --profile web add https://codeload.github.com/Zy082127/dsh-memory-recall/tar.gz/refs/heads/v0.2
```

回退：配置里 `"enabled": false`，或重新安装 `main`。

## 已知限制

- 不写 meow 记忆库（主动写入/合并不在范围内）
- client bar 详情需宿主 UI 支持，未实现
- 混合检索是本地字符 n-gram，不是神经 embedding

## 依赖

- DSH 0.2.x（`0.2.1-rc.2` 上验证通过）
- 记忆库由 `meow-memory` 提供

## 版本

- `main`：V0.1 冻结基线，详见 `V0.1-FROZEN.md`（其 SHA256 仅对应 v0.1 文件）
- `v0.2`：优化版，包版本 0.2.0
