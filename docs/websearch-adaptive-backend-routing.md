# Web Search Backend 扩展与自适应路由设计

## 1. 文档信息

| 项目 | 内容 |
| --- | --- |
| 状态 | 设计稿，尚未实现 |
| 目标 | 接入 Serper，并根据检索质量和工具调用精准度动态调整 Web Search backend 优先级 |
| 相关模块 | `src/core/websearch`、`src/core/agent-loop`、`src/app/runtime.ts` |
| 现有 backend | Bing、DuckDuckGo、Tavily、DeepSeek Tools Search |
| 新增 backend | Serper Google Search |

本文档只定义方案，不代表以下能力和配置已经进入运行代码。

## 2. 设计目标

1. 增加 Serper Search Provider，保持现有 `SearchProvider` 接口不变。
2. Web Search 在多个 backend 之间自动选择，而不是始终固定使用一个 Provider。
3. 根据实际检索质量调整 backend 优先级。
4. 根据 Agent 工具调用过程调整优先级，例如：
   - 第一次调用即命中可用结果；
   - 在数秒内返回高质量结果；
   - 查询无效、重复调用或没有命中；
   - 某个 Provider 经常超时、限流或返回空结果。
5. 区分“Provider 质量问题”和“Agent 查询构造问题”，避免错误归因。
6. 保留显式指定 Provider 的能力。
7. 为缓存、代理、浏览器 Search 等未来 Provider 保留扩展点。

## 3. 非目标

- 不在第一版引入复杂机器学习排序模型。
- 不根据用户隐私或敏感画像选择 Provider。
- 不允许一次普通搜索无限调用所有 Provider。
- 不绕过 Provider 的限流、计费或访问控制。
- 不把 Provider API Key、Cookie 或完整原始响应写入路由状态。

## 4. 当前架构

```text
AgentLoop
  └── web_search Tool
        └── WebSearchService
              └── SearchProvider
                    ├── BingSearchProvider
                    ├── DuckDuckGoSearchProvider
                    ├── TavilySearchProvider
                    └── DeepSeekSearchProvider
```

当前 `WebSearchService` 在创建时选择一个 Provider，同一次搜索不会根据结果质量切换 backend。

## 5. 建议架构

```text
AgentLoop
  └── web_search Tool
        └── WebSearchService
              ├── ProviderRegistry
              ├── QueryClassifier
              ├── AdaptiveSearchRouter
              │     ├── Provider capabilities
              │     ├── Provider health
              │     ├── Historical quality
              │     └── Tool-call telemetry
              └── SearchProvider[]
                    ├── Bing
                    ├── DuckDuckGo
                    ├── Tavily
                    ├── DeepSeek
                    └── Serper
```

建议新增：

```text
src/core/websearch/
├── serper.ts
├── registry.ts
├── router.ts
├── quality.ts
├── telemetry.ts
├── state-store.ts
└── README.md
```

### 5.1 ProviderRegistry

负责登记 Provider 的：

- 名称；
- 是否可用；
- 需要的 API Key；
- 支持的能力；
- 成本等级；
- 超时和限流参数；
- Provider 工厂。

### 5.2 AdaptiveSearchRouter

负责：

- 过滤不满足查询能力的 Provider；
- 根据当前分数排序；
- 执行首选 Provider；
- 在允许的条件下回退；
- 记录结果质量和调用延迟；
- 更新历史评分。

### 5.3 SearchQualityEvaluator

负责把一次搜索响应转换为可比较的质量分。它不直接依赖 Provider 名称。

### 5.4 Telemetry

负责记录工具调用和 Provider 响应的过程指标，用于后续路由学习。

## 6. Serper Provider

### 6.1 官方接口

| 项目 | 值 |
| --- | --- |
| Endpoint | `POST https://google.serper.dev/search` |
| 鉴权 | `X-API-KEY: <SERPER_API_KEY>` |
| Content-Type | `application/json` |

建议请求体：

```json
{
  "q": "搜索关键词",
  "gl": "cn",
  "hl": "zh-cn",
  "num": 5,
  "page": 1
}
```

主要请求字段：

| 字段 | 说明 |
| --- | --- |
| `q` | 查询词 |
| `gl` | 国家/地区 |
| `hl` | 界面语言 |
| `num` | 结果数 |
| `page` | 页码 |
| `tbs` | 可选时间筛选 |

### 6.2 响应映射

Serper 通常返回：

- `organic`
- `answerBox`
- `knowledgeGraph`
- `peopleAlsoAsk`
- `relatedSearches`
- `news`（视查询和接口而定）

建议映射为统一的 `SearchResponse`：

```ts
{
  query,
  provider: "serper",
  answer?: answerBox.answer
    ?? answerBox.snippet
    ?? knowledgeGraph.description,
  results: organic.map((item, index) => ({
    title: item.title,
    url: item.link,
    snippet: item.snippet,
    publishedDate: item.date,
    sourceRank: index + 1
  }))
}
```

`organic` 没有统一 relevance score 时，应由 Router 使用排名、查询覆盖、站点质量和内容可用性计算内部质量分。

### 6.3 配置

```dotenv
SERPER_API_KEY=
WEB_SEARCH_PROVIDER=serper
# 可选
SERPER_SEARCH_ENDPOINT=https://google.serper.dev/search
SERPER_GL=cn
SERPER_HL=zh-cn
```

`WEB_SEARCH_PROVIDER=auto` 时允许 Router 使用 Serper；显式
`WEB_SEARCH_PROVIDER=serper` 时跳过自适应选择。

## 7. Provider 能力声明

| Provider | 通用网页 | 新闻 | 正文 | Answer | 需要 Key | 典型成本 |
| --- | --- | --- | --- | --- | --- | --- |
| Bing | 是 | 有限 | 否 | 否 | 否 | 免费/不稳定 |
| DuckDuckGo | 是 | 有限 | 否 | 否 | 否 | 免费 |
| Tavily | 是 | 是 | 可配置 | 是 | 是 | 按请求计费 |
| DeepSeek Search | 是 | 是 | 可配置 | 否 | 是 | 按成功请求计费 |
| Serper | 是 | 可通过新闻接口扩展 | 否 | 富结果 | 是 | 按查询/额度计费 |

Router 应先按能力过滤。例如查询要求正文，则不能选择只返回摘要的 Provider，除非后续附加 Web Fetch。

## 8. Query 分类

建议在进入 Router 前识别：

| 类型 | 示例 | 倾向能力 |
| --- | --- | --- |
| `general` | 一般知识、人物 | 稳定通用搜索 |
| `news` | 最近发布、最新消息 | 新闻、新鲜度 |
| `technical` | API、GitHub、报错 | 技术站点覆盖、正文 |
| `local` | 附近、地区、城市 | 地区参数 |
| `navigational` | 明确站点或产品名 | Top1 精准命中 |
| `factual` | 数字、日期、定义 | Answer/Knowledge |

Query 分类结果用于：

- 选择 Provider；
- 设置 `topic`、`gl`、`hl`、`timeRange`；
- 对质量指标赋予不同权重。

分类应由简单规则开始，不要求第一版使用模型。

## 9. 质量评分

### 9.1 基础指标

对一次搜索结果计算 0～1 的归一化指标：

| 指标 | 说明 | 建议权重 |
| --- | --- | --- |
| `top1_relevance` | Top1 标题、摘要、URL 与 query 的相关性 | 0.25 |
| `hit_at_3` | 前三个结果中至少一个高质量命中 | 0.20 |
| `query_coverage` | query 关键词/短语在结果中的覆盖 | 0.15 |
| `authority` | 域名或站点质量 | 0.10 |
| `freshness` | 时间敏感查询的新鲜度 | 0.10 |
| `content_availability` | 是否有可用摘要或正文 | 0.10 |
| `diversity` | 结果来源多样性、去重率 | 0.05 |
| `answer_presence` | Answer/Knowledge 对事实型查询的价值 | 0.05 |

质量总分：

```text
qualityScore =
  0.25 * top1_relevance +
  0.20 * hit_at_3 +
  0.15 * query_coverage +
  0.10 * authority +
  0.10 * freshness +
  0.10 * content_availability +
  0.05 * diversity +
  0.05 * answer_presence
```

### 9.2 最低可用结果

以下结果不应获得完整质量分：

- 标题或 URL 为空；
- 结果与 query 只有单个弱词重合；
- 全部结果来自同一页面；
- 全是导航、广告或错误页；
- 时间敏感查询只返回过期结果；
- Provider 返回空数组。

### 9.3 质量速度

“短时间检索命中”应同时满足：

```text
usefulHit = qualityScore >= 0.55
            AND resultCount >= 1
            AND top1 is usable
```

再根据时延计算速度分：

| 首次可用结果时延 | 速度分 |
| --- | --- |
| <= 1.5 秒 | 1.00 |
| <= 3 秒 | 0.85 |
| <= 6 秒 | 0.60 |
| <= 10 秒 | 0.30 |
| > 10 秒 | 0 |
| 超时/失败 | 0 |

短时间命中应提高该 Provider 在当前 Query 类型下的优先级，但不能只凭速度快永久提升低质量 Provider。

## 10. 工具调用精准度

工具调用精准度描述 Agent 是否正确使用搜索工具。它不能完全等同于 Provider 质量。

### 10.1 过程指标

| 指标 | 说明 |
| --- | --- |
| `firstCallHit` | 第一次 `web_search` 即得到可用结果 |
| `timeToUsefulResultMs` | 从工具调用到首次可用结果的时间 |
| `argumentValidity` | query、topic、limit 等参数是否有效 |
| `querySpecificity` | query 是否包含足够上下文 |
| `duplicateQueryCount` | 相同 query 的重复调用次数 |
| `retryCount` | 因失败或空结果触发的重试次数 |
| `resultUtilization` | 模型是否真正引用了返回结果 |
| `unnecessaryFallback` | 已有高质量结果却继续调用其他 Provider |
| `toolBudgetUsage` | 本次任务使用的搜索调用次数 |

### 10.2 工具精准度公式

建议初始版本使用规则分：

```text
toolPrecision =
  0.30 * firstCallHit
  + 0.20 * speedScore
  + 0.20 * argumentValidity
  + 0.15 * querySpecificity
  + 0.10 * resultUtilization
  - 0.10 * min(duplicateQueryCount, 3) / 3
  - 0.10 * min(retryCount, 3) / 3
  - 0.10 * unnecessaryFallback
```

最终值限制在 `[0, 1]`。

### 10.3 归因规则

必须避免把 Agent 的错误全部归因给 Provider：

- query 为空、过短、重复：惩罚工具调用策略，不对 Provider 做大幅扣分。
- 所有 Provider 都空结果：优先标记“查询可能无效”。
- 某 Provider 高质量命中，其他失败：提高成功 Provider 分数。
- 某 Provider 返回高质量结果，但 Agent 没使用：Provider 不扣分，降低工具策略分。
- 某 Provider 连续超时、429 或 5xx：降低 Provider 健康分。
- Agent 使用正确 query 但 Provider 连续返回无关结果：降低 Provider 与该 Query 类型的匹配分。

## 11. 动态优先级

### 11.1 Provider 最终评分

```text
providerScore =
  0.35 * qualityEwma
  + 0.20 * toolPrecisionEwma
  + 0.15 * speedEwma
  + 0.10 * reliabilityEwma
  + 0.10 * queryTypeAffinity
  + 0.05 * capabilityMatch
  + 0.05 * costEfficiency
  - failurePenalty
  - healthPenalty
```

各项均在 `[0, 1]`。

### 11.2 EWMA 更新

```text
newEwma = alpha * currentObservation + (1 - alpha) * oldEwma
```

建议：

- 质量：`alpha = 0.25`
- 速度：`alpha = 0.35`
- 可靠性：`alpha = 0.20`
- 工具精准度：`alpha = 0.30`

近期结果权重大于历史结果，但不会因为一次异常成功或失败完全改变排序。

### 11.3 冷启动

| Provider | 初始分数 |
| --- | --- |
| Bing | 0.55 |
| DuckDuckGo | 0.55 |
| Tavily | 0.65 |
| DeepSeek | 0.65 |
| Serper | 0.65 |

没有 Key 的 Provider 直接排除。

### 11.4 查询域隔离

路由状态不能所有查询共用一张总榜，应至少按：

- `general`
- `news`
- `technical`
- `local`
- `factual`

分别保存 Provider 分数。某个 Provider 在新闻查询中表现好，不代表在技术文档查询中也应优先。

## 12. 回退策略

建议采用有界回退：

```text
1. 选择当前最高分 Provider
2. 执行搜索
3. 成功且达到最低质量线：返回
4. 超时、429、5xx、空结果或质量过低：尝试下一个 Provider
5. 最多尝试 2 个 Provider
6. 全部失败：返回明确错误
```

回退条件：

- 网络超时；
- 限流；
- Provider 认证或余额错误；
- 空结果；
- `qualityScore < 0.35`；
- 结果全部重复或无效。

不应回退：

- 用户显式指定了 Provider；
- 已达到工具调用预算；
- 已有可用的高质量结果；
- Provider 返回内容违规或安全拒绝。

## 13. 健康分和熔断

每个 Provider 维护：

```text
successRate
timeoutRate
rateLimitRate
emptyResultRate
p50LatencyMs
p95LatencyMs
lastFailureAt
cooldownUntil
```

建议熔断：

- 连续 3 次 429：冷却 60 秒；
- 连续 3 次 5xx：冷却 30 秒；
- 连续 5 次超时：冷却 60 秒；
- 认证错误：禁用到配置变更或进程重启；
- 余额错误：禁用并记录需要用户处理。

## 14. 缓存

缓存键：

```text
normalizedQuery
+ queryType
+ limit
+ topic
+ timeRange
+ locale
```

建议：

- 普通查询：5～15 分钟；
- 新闻查询：1～5 分钟；
- 明确要求最新结果：不读缓存；
- 缓存命中不直接增加 Provider 质量分，但可标记 `cacheHit`。

## 15. Trace 事件

建议新增：

```text
websearch/route
websearch/provider/candidate
websearch/attempt/start
websearch/attempt/result
websearch/quality
websearch/fallback
websearch/router/update
```

示例：

```json
{
  "type": "websearch/route",
  "data": {
    "queryType": "technical",
    "selected": "serper",
    "candidates": ["serper", "tavily", "deepseek"],
    "scores": {
      "serper": 0.74,
      "tavily": 0.69,
      "deepseek": 0.66
    }
  }
}
```

质量事件：

```json
{
  "type": "websearch/quality",
  "data": {
    "provider": "serper",
    "qualityScore": 0.81,
    "toolPrecision": 0.76,
    "timeToUsefulResultMs": 1240,
    "hitAt3": true,
    "fallbackUsed": false
  }
}
```

Trace 中不得记录 API Key。

## 16. 状态持久化

第一阶段：进程内状态，重启后重置。

第二阶段：保存轻量 JSON：

```text
data/search-router-state.json
```

保存内容：

- 按 Provider 和 Query 类型的 EWMA；
- 健康状态；
- 冷却截止时间；
- 最近更新时间；
- 统计样本数。

不保存：

- 用户原始 query；
- API Key；
- 完整搜索结果；
- 用户输入中的敏感内容。

## 17. 配置建议

```dotenv
# 固定 Provider：bing / duckduckgo / tavily / deepseek / serper
# auto 表示启用自适应路由
WEB_SEARCH_PROVIDER=auto

SERPER_API_KEY=
TAVILY_API_KEY=
DEEPSEEK_API_KEY=

# 自适应路由开关和边界
WEB_SEARCH_ADAPTIVE=true
WEB_SEARCH_MAX_ATTEMPTS=2
WEB_SEARCH_MIN_QUALITY=0.35
WEB_SEARCH_USEFUL_QUALITY=0.55
WEB_SEARCH_PREFER_FAST_HIT_MS=3000
WEB_SEARCH_STATE_PATH=data/search-router-state.json
```

`WEB_SEARCH_PROVIDER` 为固定值时，完全跳过自动路由，保证可复现。

## 18. 分阶段实施

### Phase 1：Serper Provider

- 新增 `SerperSearchProvider`；
- 使用 `X-API-KEY`；
- 映射 `organic / answerBox / knowledgeGraph`；
- 增加单元测试；
- 不改变现有固定 Provider 行为。

### Phase 2：可观测性

- 添加质量指标和工具调用 telemetry；
- 只记录，不根据指标改变优先级；
- Trace 支持 `websearch/quality`；
- 验证指标能否区分“Provider 差”和“query 差”。

### Phase 3：影子路由

- Router 计算候选优先级并记录“如果启用会选择谁”；
- 实际仍使用显式 Provider；
- 对比 Router 推荐结果和实际结果。

### Phase 4：自适应路由

- 支持 `WEB_SEARCH_PROVIDER=auto`；
- 启用 EWMA 排序和有界回退；
- 增加熔断、缓存和成本控制；
- 默认关闭，显式开启。

### Phase 5：稳定化

- 按 Query 类型校准权重；
- 加入离线评测集；
- 设置最小样本数；
- 只有统计样本足够时才让历史分数覆盖冷启动先验。

## 19. 验收标准

### Serper

- `X-API-KEY` 鉴权正确；
- `q / gl / hl / num` 参数正确；
- `organic` 正确映射为 `SearchResult[]`；
- Answer/Knowledge 正确映射为 `answer`；
- 401、429、5xx 有明确错误。

### 工具调用精度

- 第一次调用命中时 `firstCallHit=true`；
- 3 秒内高质量命中时 `speedScore` 提升；
- 重复相同 query 时记录 `duplicateQueryCount`；
- Agent 未引用已返回结果时，不错误惩罚 Provider。

### 自适应路由

- 显式 Provider 不受自动路由影响；
- 连续失败的 Provider 会降低优先级；
- 同 Query 类型下，高质量且快速命中的 Provider 会提高优先级；
- 最多只尝试配置数量的 Provider；
- 所有回退和评分变化可在 Trace 中查看；
- 无有效结果时返回明确失败，不伪造结果。

## 20. 风险

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 质量指标误判 | 错误降低优质 Provider | 先影子运行，人工复核 |
| 查询本身无解 | 所有 Provider 被错误扣分 | 全局失败归因到 query |
| 冷启动抖动 | 前几次排序不稳定 | 最小样本数 + 先验分 |
| 付费接口成本 | 自动回退增加费用 | 成本上限、最大尝试数 |
| 限流 | 搜索结果不稳定 | 熔断和冷却 |
| 结果结构差异 | 质量不可比 | 统一 `SearchResult` 和归一化指标 |
| 隐私 | 状态保存敏感 query | 只保存聚合指标，不保存原始 query |

## 21. 待确认问题

1. `auto` 是否应包含免费 Provider，还是只允许用户启用过的付费 Provider？
2. 默认最大尝试次数是 1 还是 2？
3. 新闻查询是否默认优先 Serper 或 Tavily？
4. 是否允许 Serper 新闻接口作为独立能力？
5. 路由状态是否需要跨进程持久化？
6. 每次 Agent 任务的搜索预算上限是多少？
7. 质量评分是否允许在小样本下使用模型辅助判断？
