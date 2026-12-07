# Tool Experience Memory 与 `.dsh` 设计

## 1. 文档信息

| 项目 | 内容 |
| --- | --- |
| 状态 | Phase 0/1/2/3/4/5/6 已实现（模块化插件）；TUI `/memory` 已实现；Router 未实现；2026-12-07 完成归因闭环、压缩、schema 迁移、只读经验包与 TUI 查看 |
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
4. 为未来可路由工具预留 backend 先验分接口；当前版本不实现 Router，也不承诺影响 Provider 选择。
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
- 不默认上传、同步或共享用户经验；只读经验包由用户显式复制。
- Web Search Router 和 Provider 建议仍不在当前范围；Hint 注入和只读 `before-tool` 建议已实现。

## 4. 核心理念

Memory 不是一个无限增长的聊天记录，而是结构化的工具经验层。

一条经验至少回答：

```text
哪个工具
在什么上下文
使用了什么策略或参数
是否成功
是否空结果
耗时多少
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

实现状态：当前按职责拆分为 `types.ts`（数据结构与版本常量）、`extract.ts`
（观察提取与文本模板）、`store.ts`（`.dsh` 加载、写入和压缩）、`retrieve.ts`
（检索、评分与 Hint 渲染）、`utils.ts`（共享小函数）和 `index.ts`
（插件生命周期与统一导出）；`renderer.ts`、`policy.ts`、`redact.ts` 仍未创建。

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

### 6.1 与现有代码的差距

设计中的若干能力目前并不存在，落地前必须先明确：

| 设想能力 | 现状 | 对设计的影响 |
| --- | --- | --- |
| `before-step` 注入 Hint | 已扩展：Hook 可返回 `{ systemAppend }`，AgentLoop 追加到系统提示 | Phase 3 已实现，同一段提示在一轮内只追加一次 |
| `before-tool` | Phase 4 已实现：每个工具调用前触发，payload 含 `call`、`turnId`、`step`、`messages` | 返回的 `memoryAdvice` 只会附加到本次调用的 `ToolContext` |
| `ToolContext.memoryAdvice` | Phase 4 已扩展为可选字段，由 AgentLoop 从 `before-tool` 结果注入 | 现有工具和 service 尚未读取建议；AgentLoop 不会修改 Call Arguments |
| Web Search Router | 不存在；`createSearchProvider()` 只按环境变量选择，`WebSearchService` 永久缓存首个 Provider | Memory 不能改变运行中的 Provider；Router 作为独立前置项目 |
| `after-tool` 指标 | v1 已补充 `turnId`/`step`；`result.content` 仍会被截断到 12,000 字符 | 指标必须来自每工具 extractor，不能依赖完整结果 |
| Hook 异常隔离 | `emit()` 直接 await，handler 抛错会使整轮 Agent 失败 | Memory 插件必须捕获自身全部异常，写失败不得影响工具结果 |
| 插件生命周期 | `PluginRegistry` 每轮新建，preset 中的插件实例跨轮复用，`setup()` 每轮调用 | `setup()` 必须幂等，内存缓存可跨轮保留，`dispose()` 后再次 `setup()` 要能恢复 |

Hint 已在 Phase 3 实现，只读 Advice 已在 Phase 4 实现；Router 和 Provider 选择仍依赖独立的前置项目。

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
- 工具名只允许 `[a-z0-9_-]`；其他字符拒绝写入，不使用原始名字拼接路径。
- 工具名不能通过 `../` 逃逸 memory 目录。
- `.dsh` 内不保存项目绝对路径。
- 支持 Windows、Linux 和 macOS。
- 文件编码统一为 UTF-8。
- 状态目录权限为 0700，`.dsh` 文件权限为 0600。
- `data/memory/` 必须加入 `.gitignore`，避免经验文件被提交。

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
      "argsFingerprint": "hmac-sha256:...",
      "contextTags": ["news", "zh", "recent"],
      "status": "final",
      "outcome": {
        "success": true,
        "durationMs": 1240,
        "metrics": {
          "resultCount": 5,
          "emptyContent": false
        }
      },
      "lesson": "web_search(topic=news) 使用 tavily，最近 7 次 6 次成功，平均 1.3 秒",
      "lessonSource": "template",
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
| `argsFingerprint` | 参数指纹；使用带安装级随机盐的 HMAC-SHA256，不保存原始敏感参数 |
| `contextTags` | query class、语言、域名、任务类型 |
| `status` | `pending`（after-tool 写入）或 `final`（after-turn 确认） |
| `outcome` | 成功标志、总耗时和 `metrics` 对象 |
| `outcome.metrics` | 每工具 extractor 产出的数值/布尔指标；无法获得的字段直接省略，不写猜测值 |
| `lesson` | 由确定性模板生成的简短描述，不超过 200 字符 |
| `lessonSource` | v1 固定为 `template`；不接受模型自由生成的文本 |
| `confidence` | 0～1 置信度，只在 after-turn 更新 |
| `observations` | 观察次数，按 final 观察计数 |
| `createdAt` / `lastUsedAt` | 创建和最近使用时间 |
| `expiresAt` | 可选过期时间 |
| `provenance` | Session、Turn 和 Tool Call 溯源 |

`outcome.metrics` 只保存聚合指标，不保存 `result.content` 原文，也不保存完整网页正文。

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
- Query 类型与语言；
- 结果数量；
- 总耗时；
- 是否成功、是否空结果；
- 错误类别（仅限错误信息中可判定的 429、5xx、超时）。

首次命中、backend 回退和精确质量分依赖 Router 与额外埋点，v1 不记录。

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
- 状态码、成功与否、时延；
- 是否返回空正文；
- 返回长度和是否被截断。

“触发安全限制”只有在错误信息可判定时才记录，不做推测。

### 9.3 crawl_url

```text
crawl_url.jd.product
crawl_url.douyin.video
crawl_url.movie-review
```

记录：

- 来源适配器与页面类型；
- 成功率和延迟；
- 错误信息中可判定的登录态或风控问题；
- 记录数量。

“推荐批次数”和“是否需要浏览器”需要额外探测或显式配置，v1 不记录。

## 10. 插件生命周期

### 10.1 setup

- 解析 `HAJIMI_AGENT_STATE_DIR`。
- 创建 memory 目录。
- 加载已有 `.dsh`。
- 执行 schema migration；v1 只接受 `schemaVersion: 1`，遇到不支持版本按损坏文件处理，迁移在后续阶段实现。
- 注册 Hook。
- 初始化写队列。
- `setup()` 每轮 Agent 运行都会调用，必须幂等；加载后的内存条目可跨轮复用，`dispose()` 后再次 `setup()` 要能恢复。
- 所有 Hook 内部异常必须捕获并记录 `memory/error`，不得让 Agent 运行失败。
- 状态目录设为 0700，`.dsh` 文件设为 0600。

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
- 明确标记为“经验提示，仅供参考”；
- 每轮只在第一步注入一次，按 turnId 去重，后续步骤不重复注入；
- 注入能力已由 `before-step` 返回值实现，`HAJIMI_AGENT_MEMORY_HINTS` 默认关闭。

### 10.3 before-tool

Phase 4 已实现只读版本。`before-tool` 在每个工具调用前触发，Memory 插件按当前用户消息检索经验，只挑选与本次 `call.name` 相同、`observations >= 3` 且 lesson 非空的条目，生成以下建议并附加到 `ToolContext.memoryAdvice`。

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

- 只生成建议，不自动修改 Call Arguments；AgentLoop 原样执行模型给出的参数。
- 不改变安全策略。
- 不绕过 Provider 健康状态和显式配置。
- 建议必须带 confidence 和 reason；`reason` 使用经过清洗的确定性 lesson，不记录原始 query。
- 多个插件返回建议时，按注册顺序取第一个非空 `memoryAdvice`。
- `preferredBackend`、`avoidBackend`、`adjustedOptions` 暂不生成：Web Search Router 不存在，Memory 不能影响 Provider 选择。
- Advice 与 `HAJIMI_AGENT_MEMORY_HINTS` 相互独立，Hint 关闭时仍可生成。

### 10.4 after-tool

每次工具调用完成后形成原始观察，`status: "pending"`。v1 不在此阶段计算最终质量分和置信度。

指标由每工具 extractor 生成：优先读取工具返回的结构化字段（如 `provider`、`status`、`contentLength`、`results.length`）；只能解析 `result.content` 时，解析失败就只记录 `success` 和 `durationMs`，不猜测。

示例：

```text
tool: web_search
provider: tavily
queryType: news
status: pending
durationMs: 1240
resultCount: 5
emptyContent: false
```

写入流程：

```text
更新 pending 条目
  ↓
标记 .dsh dirty
  ↓
after-turn / dispose 批量 flush
  ↓
串行化写入 + 临时文件 + rename 原子替换
```

不要在每次 `after-tool` 都执行 fsync；批量 flush 可以避免拖慢工具调用。

### 10.5 after-turn

Turn 结束后修正归因。AgentLoop 在 `after-turn` payload 中传入本轮 `turnId`，插件只终结该 turn 的 pending 观察，不会误处理其他轮次或崩溃遗留的数据：

- 将本轮 `pending` 条目转为 `final`，更新 `confidence`、`observations`、`lastUsedAt` 和 `expiresAt`；
- 任务是否最终成功；
- 模型是否使用了搜索结果；
- 是否重复搜索；
- 是否因为缺少 Cookie 或 Key 失败；
- 只有能明确归因的结果才更新置信度，无法判定时保持中性；
- flush 本轮所有 dirty 的 `.dsh`，并在此阶段执行压缩。

当前实现的轮次内归因规则：

```text
失败观察                                   → negative
成功，但同一 turn 内之后还有
  相同 scope + argsFingerprint 的成功观察  → neutral
其余成功观察（最后一次）                    → positive
```

失败观察始终为 negative；重复成功调用只让最后一次影响置信度，避免同一轮重复调用把置信度刷高。`neutral` 仍计入 `observations` 和成功率指标，但不更新 `confidence`。`after-turn` 未携带 `turnId` 时按全部 pending 处理，并在 `dispose()` 中兜底 flush。

### 10.6 dispose

- 刷新未落盘数据；
- 关闭写队列；
- 不删除 `.dsh`；
- 写失败不能阻止 Agent 正常退出；
- `dispose()` 不得永久关闭存储；下一轮 `setup()` 必须能重新初始化并继续使用已有文件。

## 11. 直接写入 `.dsh`

Memory Plugin 是 `.dsh` 的唯一拥有者，业务工具不直接读写文件。

### 11.1 原子写入

```text
web_search.dsh.tmp-<random>
  ↓
JSON.stringify
  ↓
fsync（flush 时执行，不是每次工具调用）
  ↓
rename(web_search.dsh)
```

要求：

- 临时文件与目标文件在同一目录。
- 同一 `.dsh` 的写入串行化。
- 不同 `.dsh` 可并行。
- 写入失败保留旧文件。
- 写入失败只影响经验保存，不影响工具结果。
- v1 假设单个 Agent 进程独占状态目录；多进程同时写入需要 lockfile 或外部协调，不在 v1 范围。

### 11.2 更新策略

after-tool 按 `scope + argsFingerprint` 合并，生成或更新 pending 观察；after-turn 再写入 final 置信度。

更新内容：

```text
observations += 1（每个 final 观察只计一次）
lastUsedAt = now
confidence = alpha * observed + (1 - alpha) * previous   // observed 为 1 或 0
outcome.metrics = 聚合指标（successRate、avgDurationMs、successCount、failureCount）
expiresAt = now + TTL
lesson = 由确定性模板根据最新聚合指标重建
```

`neutral` 观察计入 `observations` 和成功率，但不更新 `confidence`。成功经验 TTL 为 90 天，新闻类为 30 天，失败经验默认 60 天且可用 `failureTtlDays` 覆盖。更新后立即执行一次内存压缩；压缩或迁移后的首次落盘会先保留 `.dsh.bak`。

不保存每次工具完整输出。进程崩溃时遗留的 pending 条目在下次加载时丢弃，或按已过期处理。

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
- 参数指纹完全匹配；
- 关键词匹配；
- 时间衰减。

后续可以增加 embedding 相似度，但不改变 `.dsh` 基本结构。

## 13. 如何影响下一次调用

### 13.1 模型提示

`before-step` 返回 `{ systemAppend }` 注入简短经验，AgentLoop 会将其追加到系统提示。每轮只注入一次，最多 3 条、总长度不超过 1,000 字符，并计入 32,000 字符的历史预算。

```text
工具经验提示（仅供参考）：
- web_search: 中文近期新闻优先 Tavily，最近 7 次 6 次成功，平均 1.3 秒。
- web_fetch: 对 example.com，最近 7 次均返回非空正文，平均 0.8 秒。
- crawl_url: 京东商品评论需要 JD_COOKIE，否则容易触发风控。
```

这会影响模型的工具选择和参数构造。

### 13.2 确定性 backend 建议

当前项目没有 Web Search Router，且 `WebSearchService` 会缓存首个 Provider，运行中不会切换。以下接口列为独立前置项目，v1 不实现。未来 Router 可以读取 Memory 提供的 Provider 分数：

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

当前版本只做可判定的归因：

- 工具结果 `isError = true` 记为失败观察；其余记为成功观察。
- 同一轮内同一 `scope + argsFingerprint` 成功调用多次时，只有最后一次记为 `positive`，之前的成功观察记为 `neutral`（不改变置信度，避免重复调用刷高分数）。
- 失败观察始终记为 `negative`，不受同轮后续调用影响。
- 不以“模型是否使用结果”或“任务最终是否成功”推断 Provider 质量，避免把模型行为错误归因给工具或 Provider。
- 空结果当前仍按工具成功记录（结果数量写入指标），是否空结果可作为后续的独立评分维度。

如果错误归因，会导致记忆污染，必须避免。

## 15. 质量与置信度

### 15.1 初始置信度

- 首次成功：`0.45`
- 首次失败：`0.40`
- 连续成功/失败后逐步调整
- 少于 3 次观察不进入 Hint 或建议。

### 15.2 更新

```text
newConfidence =
  alpha * observed
  + (1 - alpha) * oldConfidence
```

`observed` 为 1（positive）或 0（negative）；`neutral` 不更新置信度。当前实现：

- 默认：`alpha = 0.30`
- `web_search.*` / `web_fetch.*`（Provider 质量）：`alpha = 0.25`
- `crawl_url.*`（环境/登录/站点风控）：`alpha = 0.15`
- 新闻类经验 TTL 更短（30 天）；成功经验 TTL 90 天
- 失败经验默认保留 60 天，可用 `failureTtlDays` 覆盖
- 少于 3 次观察不进入 Hint 或建议

## 16. `.dsh` 压缩

限制：

```text
maxEntriesPerTool: 200
maxEntriesPerScope: 50
maxFailuresPerScope: 10
maxFileBytes: 1 MB
maxHintsPerTool: 3
maxLessonChars: 200
maxPendingPerTurn: 100
```

压缩原则（实现顺序）：

1. 删除已过期且 `confidence < 0.5` 的经验；
2. 合并 `scope + argsFingerprint` 相同的重复经验，观察数、成功率、置信度和耗时按权重合并；
3. 每个 scope 先保留最多 10 条高置信度失败经验，再按最近使用时间填充到 50 条；
4. 每个工具最多保留 200 条，按 `lastUsedAt` 淘汰；
5. 如果序列化后超过 1 MB，分批淘汰最旧经验后重试；
6. 压缩或迁移后的首次写入先复制 `.dsh.bak`，再原子替换；
7. 压缩与普通写入都走批量 flush，不按单次观察重写文件。

压缩由 `after-turn` / `dispose` 的 flush 以及每次经验更新触发，并通过 `memory/compact` trace 记录压缩前后条数。无变化时不会创建备份或重写文件。

## 17. 可迁移性

### 17.1 状态路径

所有状态路径由：

```dotenv
HAJIMI_AGENT_STATE_DIR=
```

统一控制。未设置时使用项目根目录下的 `data/`；插件选项 `stateDirectory` 优先于环境变量。

迁移方法：

```text
复制 <stateRoot>/memory/
到新项目或新机器的 HAJIMI_AGENT_STATE_DIR
```

也可以用只读经验包的方式共享：

```dotenv
HAJIMI_AGENT_MEMORY_READONLY=1
```

只读模式仍会加载、检索、注入 Hint 和生成 `memoryAdvice`，但不会创建目录或 `.salt`、不会把 pending 写入文件、不会重命名损坏文件，也不会创建 `.dsh.bak`。适合把经验包挂载给多个项目复用。

### 17.2 迁移要求

- `.dsh` 使用相对 scope，不保存项目绝对路径。
- schema 通过 `schemaVersion` 升级。
- 加载时支持旧版本迁移：
  - 接受当前 kind 和旧版 `zws-agent.tool-memory`；
  - `schemaVersion` 缺失视为 v1，不支持的版本按损坏文件处理；
  - 缺失的 `id`、`status`、`contextTags`、`metrics`、`lessonSource`、`observations`、时间戳和 provenance 使用默认值补齐；
  - 未知字段原样保留，便于向后兼容；
  - `pending` 或缺少有效 `outcome.success` 的条目在迁移时丢弃。
- 迁移前生成 `.dsh.bak`；迁移写入后记录 `memory/migrate` trace。
- 迁移失败只禁用相关经验，不阻止 Agent 启动。
- 不在 `.dsh` 中保存 Provider 端点以外的环境专属配置。
- 不默认上传、同步或共享经验；只读经验包由用户显式复制，插件不会主动发起网络请求。

### 17.3 项目隔离

推荐使用 project key：

```text
projectKey = hash(git remote + project name)
```

没有 git remote 时，退化为项目根目录 realpath 的哈希。`data/memory/` 必须加入 `.gitignore`，避免经验文件被提交。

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

- 域名和路径保留；URL 只保留 host + path，去掉 query、fragment 和 userinfo，路径中高熵段可哈希；
- `argsFingerprint = HMAC-SHA256(installSalt, normalizedArgs)`，installSalt 随机生成并保存在权限 0600 的状态文件中；
- 工具结果只保存长度、状态和摘要指标；
- `lesson` 只由确定性模板生成，v1 不接受模型自由文本；
- `.dsh` 中未知字段保留，但不得渲染进模型上下文；
- 状态目录权限 0700，`.dsh` 文件权限 0600；
- 不将 `.dsh` 任何字段当作 system prompt 执行。

## 19. Trace 建议

传输方式：插件接受 `onTrace(type, data)` 选项，与 `web-search`、`web-fetch` 插件一致；不扩展 `SessionRecord` 联合类型。

新增事件：

```text
memory/load
memory/retrieve
memory/hint
memory/advice
memory/write
memory/update
memory/migrate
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

`memory/advice` 只记录建议元数据：

```json
{
  "type": "memory/advice",
  "data": {
    "tool": "web_search",
    "scope": "news.cn",
    "confidence": 0.72
  }
}
```

Trace 不得记录原始 Key、Cookie 和完整网页内容。`memory/*` 事件只记录 tool、条数、耗时、置信度区间等指标，不记录原始 query、完整 URL 或 lesson 原文。

## 20. 与 Web Search 自适应路由的关系

现状：项目没有 Web Search Router，`createSearchProvider()` 只按环境变量选择并缓存首个 Provider。本节描述的是 Memory 与未来 Router 的接口边界，不是 v1 交付内容；v1 不读取 Provider 健康状态，也不能改变 Provider。

Web Search Router 负责实时选择 backend：

- Provider 是否可用；
- 当前熔断状态；
- 实时质量；
- 当前时延；
- 成本预算。

Memory 负责跨调用经验：

- 某 Provider 在 Query 类型下的历史表现；
- 首次命中率（需要 Router 埋点，v1 不采集）；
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

### Phase 0：前置整理

- 把 `data/memory/` 加入 `.gitignore`。
- 增加开关：`HAJIMI_AGENT_MEMORY`（总开关）、`HAJIMI_AGENT_MEMORY_HINTS`（Hint 注入，默认关闭）。
- 给 `after-tool` payload 补充可选的 `turnId`/`step`，保持向后兼容，用于 provenance 和轮次内去重。
- 为每个工具实现 extractor，只提取当前可获得的指标。
- 明确单进程写入假设。
- 补齐测试基线：Hook 异常、原子写、损坏文件、脱敏。

### Phase 1：事件记录（v1 范围）

- 每个工具一个 `.dsh`。
- `after-tool` 只写 `pending` 观察；`after-turn` 转 `final` 并批量 flush。
- 不注入 Hint，不改变工具行为。
- 所有 Hook 异常内部捕获并 trace `memory/error`。
- `.dsh` schema 只包含当前有数据源的字段。

### Phase 2：经验检索

- 增加 `retriever.ts`。
- Trace 显示候选经验和命中原因。
- TUI `/memory` 只读查看。
- 不进入模型上下文。

### Phase 3：Hint 注入（依赖 Hook 扩展）

- 先扩展 Hook API，使 `before-step` 能返回要追加的系统提示。
- 每轮第一步注入最多 3 条高置信度经验，按 turnId 去重。
- 控制长度和隐私，计入历史预算。

### Phase 4：工具建议（依赖 before-tool 与 Router）

- 已增加只读 `before-tool` Hook 和 `ToolContext.memoryAdvice`。
- 仅生成建议，不自动修改参数。
- Web Search Router 是独立前置项目；Router 不存在时不实现 Provider 建议。

### Phase 5：反馈闭环

- `after-turn` 修正成功归因。
- 更新置信度和过期时间。
- 加入压缩、冲突合并和失败经验保留策略。

### Phase 6：迁移与共享

- 支持 `HAJIMI_AGENT_STATE_DIR`、schema migration 和只读经验包。
- 不默认上传或共享用户经验。

当前实现：Phase 0 的 `.gitignore`、`after-tool` 的 `turnId`/`step`、每工具
extractor 和测试基线已完成；Phase 1 的 `.dsh` 写入已完成；Phase 2 的检索和
`memory/retrieve` trace 已完成，TUI `/memory` 已提供只读统计与条目查看
（默认每工具 20 条，`--all` 显示全部，不创建 `.salt`、不写文件）；Phase 3 的 Hook
返回值和 Hint 注入已完成（默认关闭，`memory/hint` trace，最多 3 条、1,000
字符，按 turnId 去重）；Phase 4 的 `before-tool` Hook、`ToolContext.memoryAdvice`
和确定性只读建议已完成（匹配工具且 `observations >= 3`，`memory/advice` trace，
不含 Provider 建议）；Phase 5 的 `after-turn` 归因、置信度/过期更新、压缩、
冲突合并和失败经验保留已完成；Phase 6 的 `HAJIMI_AGENT_STATE_DIR`、schema
迁移、`.dsh.bak` 和只读经验包（`HAJIMI_AGENT_MEMORY_READONLY=1`）已完成。
Router 仍未实现；插件不会上传或共享用户经验。

## 22. 验收标准

### 写入

- 每个工具都有对应 `.dsh`。
- 工具调用后自动更新：`after-tool` 写入 pending，`after-turn` 按本轮 `turnId` 终结并批量落盘。
- 写入采用原子替换，单次工具调用不强制 fsync。
- `after-tool` 写失败不影响工具结果和 Agent 结束。
- 进程异常时旧文件仍可读取。

### 反馈闭环

- 失败观察降低置信度，成功观察提高置信度，同轮重复成功只计最后一次。
- 置信度按工具类别使用不同 alpha，过期时间按成功/失败/新闻类分别计算。
- 压缩会删除过期低置信度经验、合并重复经验、保留高置信度失败经验。
- 压缩或迁移写入前生成 `.dsh.bak`。

### 检索

- 能按工具、域名、Query 类型和参数近似检索。
- 高置信度和近期经验优先。
- 过期经验不注入模型。
- Hint 每轮最多注入一次，按 turnId 去重。

### 影响

- v1 只记录经验，不改变工具行为和 Provider 选择。
- Phase 3 后，Hint 能引导模型选择更合适的工具和参数。
- Phase 4 后，`before-tool` 能向 `ToolContext` 提供只读建议；Provider 建议需等 Router 落地后再影响初始排序，显式 Provider 配置始终优先。
- Memory 不直接修改工具调用参数。

### 可迁移

- `HAJIMI_AGENT_STATE_DIR` 能改变默认状态根目录。
- 复制 state 目录后经验可继续使用。
- Linux/Windows 路径均可用。
- 非 git 项目也能生成稳定的 project key。
- schema 升级后可读取旧 `.dsh`，缺失字段使用默认值，未知字段保留。
- 只读经验包可被读取和检索，但不产生任何写入、备份或 `.salt`。
- 单个 `.dsh` 损坏不会阻止 Agent 启动。
- 重复 `setup()`、`dispose()` 后再次启动仍可正常工作。

### 安全

- `.dsh` 和 trace 中不出现 API Key、Cookie、Authorization、完整 query 或 URL userinfo。
- 参数指纹不能由常见参数值直接反推。
- 未知或恶意字段不会被渲染进模型上下文。

## 23. 决策与遗留问题

1. `.dsh` 人工编辑：v1 视为受控 JSON，允许人工读取；写入以插件为准，人工修改需通过 schema 校验，未知字段保留但不渲染。
2. 项目隔离：v1 默认按项目隔离；跨项目共享经验需要显式复制。
3. 加密：v1 不加密，依赖状态目录 0700、文件 0600；高敏感环境不应启用经验落盘。
4. 多进程：v1 假设单进程写入；多进程写入列入后续，用 lockfile 解决。
5. Hint 默认：关闭，显式设置 `HAJIMI_AGENT_MEMORY_HINTS=1` 开启。
6. 失败经验保留：默认 60 天，可由配置覆盖。
7. `/memory` 入口：v1 提供 TUI `/memory` 只读查看（未指定工具时显示统计，指定工具时显示条目，`--all` 展示全部）；不新增独立 CLI。

即使后续增加查询入口，也不应把它做成独立 CLI 工具；应由 TUI 或 Agent Plugin 内部读取。
