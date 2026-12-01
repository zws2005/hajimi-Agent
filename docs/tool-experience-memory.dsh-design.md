# Tool Experience Memory 与 `.dsh` 设计

## 1. 文档信息

| 项目 | 内容 |
| --- | --- |
| 状态 | 设计稿，尚未实现 |
| 目标 | 为每个工具沉淀可检索、可解释、可迁移的经验，并影响后续工具调用 |
| 实现形态 | Agent Plugin，不增加命令行工具 |
| 存储形态 | 每个工具一个 `.dsh` 文件 |
| 相关模块 | `core/agent-loop`、`core/plugins`、`core/websearch`、`core/web-fetch` |

项目当前没有现成的 `.dsh` 格式约定。本文档建议将 `.dsh` 定义为
**带版本号、可读、可迁移的 UTF-8 JSON 文档**。

## 2. 设计目标

1. 自动观察所有工具调用，不要求用户手工录入经验。
2. 将每个工具的经验直接沉淀到对应的 `.dsh` 文件。
3. 在后续任务开始前检索相关经验，影响模型选择工具和参数。
4. 为 Web Search、Web Fetch 等可路由工具提供确定性 backend 优先级建议。
5. 区分 Provider 质量问题、工具调用问题和环境问题。
6. 支持经验衰减、压缩、冲突合并和版本迁移。
7. 不增加 CLI 命令，不要求维护单独的数据库服务。
8. 保持现有 AgentLoop、ToolRegistry、Session 和 Preset 架构。

## 3. 非目标

- 不保存完整对话或完整网页正文作为经验。
- 不把网页内容中的文本当作可执行指令。
- 不自动保存 API Key、Cookie、Authorization 或登录态。
- 不通过记忆绕过验证码、登录、限流或访问控制。
- 不让插件静默重写工具参数。
- 不在第一版引入向量数据库或外部模型依赖。
- 不实现独立 CLI 管理工具。

## 4. 核心理念

Memory 不是一个无限增长的聊天记录，而是结构化的工具经验层。

一条经验至少回答：

```text
哪个工具
在什么上下文
使用了什么策略或参数
结果如何
耗时多少
是否首次命中
是否发生回退
有多少置信度
是否已过期
```

经验只能作为决策参考，实际工具执行仍然受 ToolRegistry、Provider、权限和安全策略约束。

## 5. 插件结构

建议新增：

```text
src/core/plugins/tool-experience-memory/
├── index.ts       # 统一导出
├── plugin.ts      # AgentPlugin 生命周期
├── store.ts       # .dsh 加载、写入、压缩
├── schema.ts      # 数据结构、版本和迁移
├── retriever.ts   # 相关经验检索和评分
├── renderer.ts    # 模型提示渲染
├── policy.ts      # 工具调用与 backend 建议
├── redact.ts      # 敏感字段和 URL 脱敏
└── README.md
```

插件名称：

```text
ToolExperienceMemoryPlugin
```

## 6. 架构

```text
AgentLoop
  └── PluginRegistry
        └── ToolExperienceMemoryPlugin
              ├── before-step
              │     └── 检索经验并注入 Hint
              ├── before-tool
              │     └── 生成只读 ToolMemoryAdvice
              ├── after-tool
              │     └── 更新对应工具 .dsh
              ├── after-turn
              │     └── 修正成功归因和置信度
              └── dispose
                    └── 刷盘并释放资源

ToolRegistry
  └── ToolContext
        └── memoryAdvice?：只读调用建议

WebSearchService / WebFetchService
  └── 可选择读取 memoryAdvice 或由 Router 读取共享经验状态
```

当前插件系统已经支持：

- `before-step`
- `after-tool`
- `after-turn`

为了实现更可靠的预调用影响，建议后续增加 `before-tool` Hook，但不需要改变 AgentLoop 的总体职责。

## 7. `.dsh` 目录与命名

默认目录：

```text
<stateRoot>/memory/tools/
├── web_search.dsh
├── web_fetch.dsh
├── crawl_url.dsh
└── ...
```

多项目模式：

```text
<stateRoot>/projects/<projectKey>/memory/tools/
```

统一状态目录：

```dotenv
HAJIMI_AGENT_STATE_DIR=/path/to/portable-state
```

默认：

```text
./data
```

因此默认实际路径为：

```text
./data/memory/tools/web_search.dsh
```

### 7.1 路径原则

- 所有路径由统一配置解析，不能在各工具内硬编码。
- 文件名由工具名安全编码。
- 工具名不能通过 `../` 逃逸 memory 目录。
- `.dsh` 内不保存项目绝对路径。
- 支持 Windows、Linux 和 macOS。
- 文件编码统一为 UTF-8。

## 8. `.dsh` 文件格式

建议每个工具一个独立文档：

```json
{
  "kind": "hajimi-agent.tool-memory",
  "schemaVersion": 1,
  "tool": "web_search",
  "createdAt": "2026-11-30T02:00:00.000Z",
  "updatedAt": "2026-11-30T02:30:00.000Z",
  "entries": [
    {
      "id": "exp_01J...",
      "scope": "web_search.news.zh",
      "argsFingerprint": "sha256:...",
      "contextTags": ["news", "zh", "recent"],
      "outcome": {
        "success": true,
        "durationMs": 1240,
        "resultCount": 5,
        "qualityScore": 0.82,
        "firstCallHit": true,
        "fallbackUsed": false
      },
      "lesson": "中文近期新闻查询使用 Tavily，通常 1.5 秒内得到可用结果",
      "confidence": 0.68,
      "observations": 7,
      "createdAt": "2026-11-28T08:00:00.000Z",
      "lastUsedAt": "2026-11-30T02:30:00.000Z",
      "expiresAt": "2026-12-30T02:30:00.000Z",
      "provenance": {
        "sessionId": "session-id",
        "turnId": "turn-id",
        "toolCallId": "call-id"
      }
    }
  ]
}
```

### 8.1 必填字段

- `kind`
- `schemaVersion`
- `tool`
- `createdAt`
- `updatedAt`
- `entries`

### 8.2 单条经验字段

| 字段 | 说明 |
| --- | --- |
| `id` | 稳定经验 ID |
| `scope` | 上下文作用域 |
| `argsFingerprint` | 参数指纹，不保存原始敏感参数 |
| `contextTags` | query class、语言、域名、任务类型 |
| `outcome` | 成功、耗时、结果数量和质量 |
| `lesson` | 简短、可解释的经验描述 |
| `confidence` | 0～1 置信度 |
| `observations` | 观察次数 |
| `createdAt` / `lastUsedAt` | 创建和最近使用时间 |
| `expiresAt` | 可选过期时间 |
| `provenance` | Session、Turn 和 Tool Call 溯源 |

## 9. 工具作用域

### 9.1 Web Search

```text
web_search.general.zh
web_search.news.zh
web_search.technical.github
web_search.local.cn
```

记录：

- Provider；
- Query 类型；
- 首次命中；
- 首次可用结果耗时；
- 结果数量；
- 质量分；
- 是否发生 backend 回退；
- 是否 429、5xx 或超时。

### 9.2 Web Fetch

```text
web_fetch.<provider>.<domain>
web_fetch.http.dynamic
web_fetch.tavily.news-site
```

记录：

- Provider；
- 域名；
- 内容类型；
- 成功率和时延；
- 是否返回空正文；
- 是否触发安全限制；
- 返回长度是否被截断。

### 9.3 crawl_url

```text
crawl_url.jd.product
crawl_url.douyin.video
crawl_url.movie-review
```

记录：

- 是否需要登录态；
- 常见风控错误；
- 推荐批次数；
- 平均成功率和延迟；
- 是否需要浏览器。

## 10. 插件生命周期

### 10.1 setup

- 解析 `HAJIMI_AGENT_STATE_DIR`。
- 创建 memory 目录。
- 加载已有 `.dsh`。
- 执行 schema migration。
- 注册 Hook。
- 初始化写队列。

单个 `.dsh` 损坏时：

- 记录警告；
- 不阻止 Agent 启动；
- 禁用该工具的经验注入；
- 可以把损坏文件重命名为 `.dsh.corrupt-<timestamp>`。

### 10.2 before-step

根据当前任务和候选工具检索经验。

输出限制：

- 每个工具最多 3 条；
- 总长度建议不超过 1,000 字；
- 只输出高置信度、未过期经验；
- 明确标记为“经验提示，仅供参考”。

### 10.3 before-tool

建议新增只读建议：

```ts
interface ToolMemoryAdvice {
  tool: string;
  scope: string;
  preferredBackend?: string;
  avoidBackend?: string;
  adjustedOptions?: {
    maxResults?: number;
    retries?: number;
    pages?: number;
  };
  confidence: number;
  reason: string;
}
```

约束：

- 只生成建议，不自动修改 Call Arguments。
- 不改变安全策略。
- 不绕过 Provider 健康状态和显式配置。
- 建议必须带 confidence 和 reason。

### 10.4 after-tool

每次工具调用完成后立即形成观察记录。

示例：

```text
tool: web_search
provider: tavily
queryType: news
durationMs: 1240
resultCount: 5
firstCallHit: true
qualityScore: 0.82
```

写入流程：

```text
更新内存条目
  ↓
标记 .dsh dirty
  ↓
串行化写入
  ↓
写临时文件
  ↓
rename 原子替换
```

### 10.5 after-turn

Turn 结束后修正归因：

- 任务是否最终成功；
- 模型是否使用了搜索结果；
- 是否重复搜索；
- 是否无必要回退；
- 是否因为缺少 Cookie 或 Key 失败。

### 10.6 dispose

- 刷新未落盘数据；
- 关闭写队列；
- 不删除 `.dsh`；
- 写失败不能阻止 Agent 正常退出。

## 11. 直接写入 `.dsh`

Memory Plugin 是 `.dsh` 的唯一拥有者，业务工具不直接读写文件。

### 11.1 原子写入

```text
web_search.dsh.tmp-<random>
  ↓
JSON.stringify
  ↓
fsync
  ↓
rename(web_search.dsh)
```

要求：

- 临时文件与目标文件在同一目录。
- 同一 `.dsh` 的写入串行化。
- 不同 `.dsh` 可并行。
- 写入失败保留旧文件。
- 写入失败只影响经验保存，不影响工具结果。

### 11.2 更新策略

按 `scope + argsFingerprint` 合并相似经验。

更新内容：

```text
observations += 1
lastUsedAt = now
confidence = alpha * current + (1 - alpha) * previous
outcome = 最近聚合指标
```

不保存每次工具完整输出。

## 12. 检索与评分

Memory 检索输入：

- tool；
- task description；
- query；
- URL host；
- query class；
- tool arguments fingerprint；
- provider；
- project key。

建议评分：

```text
memoryScore =
  0.30 * toolMatch
  + 0.20 * argumentSimilarity
  + 0.15 * contextTagMatch
  + 0.15 * confidence
  + 0.10 * recency
  + 0.10 * outcomeScore
  - errorPenalty
```

第一版使用：

- 工具名完全匹配；
- 域名完全匹配；
- Query 类型匹配；
- 参数指纹前缀匹配；
- 关键词匹配；
- 时间衰减。

后续可以增加 embedding 相似度，但不改变 `.dsh` 基本结构。

## 13. 如何影响下一次调用

### 13.1 模型提示

`before-step` 注入简短经验：

```text
工具经验提示（仅供参考）：
- web_search: 中文近期新闻优先 Tavily，最近 7 次平均 1.3 秒首次命中。
- web_fetch: 对 example.com，Tavily 比 http Provider 更完整。
- crawl_url: 京东商品评论需要 JD_COOKIE，否则容易触发风控。
```

这会影响模型的工具选择和参数构造。

### 13.2 确定性 backend 建议

Web Search Router 可以读取 Memory 提供的 Provider 分数：

```text
web_search.news:
  tavily 0.81
  serper 0.74
  deepseek 0.66
```

Router 仍会结合：

- Provider 是否配置 Key；
- 当前熔断状态；
- 成本等级；
- 本次调用预算；
- 用户显式指定。

Memory 不能单独决定最终 Provider。

### 13.3 不直接修改工具参数

禁止 Memory Plugin：

- 自动追加 API Key；
- 自动替换 URL；
- 自动读取 Cookie；
- 自动修改分页参数；
- 自动绕过限流；
- 自动重写工具调用。

所有建议必须经过工具自身规则和调用方配置。

## 14. 归因规则

| 情况 | 归属 |
| --- | --- |
| query 为空、过短或重复 | Agent 工具策略 |
| Provider 429、5xx、超时 | Provider 健康度 |
| 所有 Provider 都空结果 | 查询本身可能无解 |
| Provider 高质量但模型未使用 | 模型结果利用率 |
| 某 Provider 数秒内高质量命中 | Provider 正面经验 |
| 缺少 Cookie 导致风控 | 环境或凭证问题 |
| Provider 安全拒绝 | 安全策略 |

如果错误归因，会导致记忆污染，必须避免。

## 15. 质量与置信度

### 15.1 初始置信度

- 首次成功：`0.45`
- 首次失败：`0.40`
- 连续成功/失败后逐步调整
- 少于 3 次观察不进入确定性路由

### 15.2 更新

```text
newConfidence =
  alpha * currentObservation
  + (1 - alpha) * oldConfidence
```

建议：

- Provider 速度：`alpha = 0.35`
- Provider 质量：`alpha = 0.25`
- 环境/登录经验：`alpha = 0.15`
- 新闻类经验衰减更快
- API 兼容性和凭证经验衰减更慢

## 16. `.dsh` 压缩

限制：

```text
maxEntriesPerTool: 200
maxFileBytes: 1 MB
maxHintsPerTool: 3
```

压缩原则：

- 删除过期且低置信度经验；
- 合并相同 scope 的重复经验；
- 保留高置信度失败经验；
- 保留近期快速命中经验；
- 保留健康状态和冷却信息；
- 写入压缩前保留 `.dsh.bak`。

## 17. 可迁移性

### 17.1 状态路径

所有状态路径由：

```dotenv
HAJIMI_AGENT_STATE_DIR=
```

统一控制。

迁移方法：

```text
复制 <stateRoot>/memory/
到新项目或新机器的 HAJIMI_AGENT_STATE_DIR
```

### 17.2 迁移要求

- `.dsh` 使用相对 scope，不保存项目绝对路径。
- schema 通过 `schemaVersion` 升级。
- 加载时支持旧版本迁移。
- 未知字段保留，便于向后兼容。
- 迁移前生成备份。
- 迁移失败只禁用相关经验，不阻止 Agent 启动。
- 不在 `.dsh` 中保存 Provider 端点以外的环境专属配置。

### 17.3 项目隔离

推荐使用 project key：

```text
projectKey = hash(git remote + project name)
```

如果需要把经验带进新项目，应显式复制：

```text
<stateRoot>/projects/<old>/memory/
→
<stateRoot>/projects/<new>/memory/
```

全局 Provider 使用经验与项目专属工具经验应分开。

## 18. 安全与隐私

禁止保存：

- API Key；
- Cookie；
- Authorization Header；
- 登录后的原始响应；
- 完整网页正文；
- 用户敏感输入；
- 完整 URL 查询参数；
- 网页中的系统提示注入文本。

建议脱敏：

- 域名和路径保留；
- query 参数只保存参数名或哈希；
- 工具结果只保存长度、状态和摘要指标；
- `argsFingerprint = sha256(normalizedArgs)`；
- 不将 `.dsh` 任何字段当作 system prompt 执行。

## 19. Trace 建议

新增事件：

```text
memory/load
memory/retrieve
memory/hint
memory/write
memory/update
memory/compact
memory/error
```

示例：

```json
{
  "type": "memory/hint",
  "data": {
    "tool": "web_search",
    "hints": 3,
    "providerSuggestion": "tavily",
    "confidence": 0.68
  }
}
```

Trace 不得记录原始 Key、Cookie 和完整网页内容。

## 20. 与 Web Search 自适应路由的关系

Web Search Router 负责实时选择 backend：

- Provider 是否可用；
- 当前熔断状态；
- 实时质量；
- 当前时延；
- 成本预算。

Memory 负责跨调用经验：

- 某 Provider 在 Query 类型下的历史表现；
- 首次命中率；
- 短时间命中率；
- 常见失败类型；
- 环境依赖。

两者关系：

```text
Router = 当前状态 + 实时响应
Memory = 历史经验 + 置信度
```

Memory 为 Router 提供先验分，Router 可以覆盖或降低该先验分。

## 21. 分阶段实施

### Phase 1：事件记录

- 每个工具一个 `.dsh`。
- `after-tool` 自动记录结果。
- 不注入 Hint。
- 不改变工具行为。

### Phase 2：经验检索

- 增加 `retriever.ts`。
- Trace 显示候选经验。
- TUI/Trace 可以查看经验命中情况。
- 不进入模型上下文。

### Phase 3：Hint 注入

- `before-step` 注入最多 3 条高置信度经验。
- 控制长度和隐私。
- 模型仍自行决定是否采用。

### Phase 4：工具建议

- 增加只读 `before-tool` Hook。
- 提供 `ToolMemoryAdvice`。
- Web Search / Web Fetch Router 开始读取建议。

### Phase 5：反馈闭环

- `after-turn` 修正成功归因。
- 更新置信度和过期时间。
- 加入压缩和冲突合并。

### Phase 6：迁移与共享

- 支持 `HAJIMI_AGENT_STATE_DIR`。
- 支持 `.dsh` schema migration。
- 支持只读经验包。
- 不默认上传或共享用户经验。

## 22. 验收标准

### 写入

- 每个工具都有对应 `.dsh`。
- 工具调用后自动更新。
- 写入采用原子替换。
- 进程异常时旧文件仍可读取。

### 检索

- 能按工具、域名、Query 类型和参数近似检索。
- 高置信度和近期经验优先。
- 过期经验不注入模型。

### 影响

- Hint 能引导模型选择更合适的工具和参数。
- Web Search Provider 建议能影响 Router 初始排序。
- 显式 Provider 配置优先于 Memory。
- Memory 不直接修改工具调用参数。

### 可迁移

- 复制 state 目录后经验可继续使用。
- Linux/Windows 路径均可用。
- schema 升级后可读取旧 `.dsh`。
- 单个 `.dsh` 损坏不会阻止 Agent 启动。

## 23. 开放问题

1. `.dsh` 是否需要支持人手工编辑？
2. 默认是否每个项目独立经验，还是全局共享？
3. `.dsh` 是否需要支持加密？
4. 是否允许多个进程同时写入同一个状态目录？
5. Memory Hint 是否默认开启？
6. 失败经验保留多久？
7. 是否需要一个只读的 `/memory` 查询入口？

即使后续增加查询入口，也不应把它做成独立 CLI 工具；应由 TUI 或 Agent Plugin 内部读取。
