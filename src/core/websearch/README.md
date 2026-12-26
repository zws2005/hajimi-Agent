# core/websearch

Web Search 工具和 Provider 适配层。

## Provider

| Provider | 是否需要 Key | 默认 |
| --- | --- | --- |
| `bing` | 否 | 是 |
| `duckduckgo` | 否 | 可选 |
| `tavily` | 是 | 仅显式选择 |
| `deepseek` | 是 | 仅显式选择 |
| `firecrawl` | 否（建议配置） | 仅显式选择 |
| `serper` | 是 | 仅显式选择 |
| `so` | 否 | 可选（建议兜底，也接受别名 `360`） |

选择规则：

```text
WEB_SEARCH_PROVIDER 显式指定（可用逗号配置降级链，如 firecrawl,tavily）
  ↓
duckduckgo / tavily / deepseek / firecrawl / serper / bing / so
  ↓
未指定时默认 bing
```

配置多个 Provider 时按顺序尝试；前一个报错或返回空结果时自动切换到下一个，
全部失败则抛出包含各 Provider 错误信息的异常。默认只使用主后端；当主后端结果
少于 2 条时会自动调用后续 Provider 做交叉验证，结果放在响应的 `crossCheck`
字段中。来源互相冲突或关键事实不确定时，可在 `web_search` 中传
`crossCheck: true` 主动获取第二个后端的结果进行对比核实，默认不会对每次搜索都
查询多个后端。`tavily` 和 `deepseek` 缺少
对应 Key 时会在使用时报错；`deepseek` 搜索优先读取 `DEEPSEEK_SEARCH_API_KEY`，
其次 `DEEPSEEK_TOOLS_API_KEY`，最后回退到 `DEEPSEEK_API_KEY`；`serper` 同样必须配置 `SERPER_API_KEY`；
`firecrawl` 未配置 Key 时以匿名低限速方式调用；`so`（别名 `360`）无需 Key，
单次请求默认 10 秒超时，适合放在降级链最后兜底。`deepseek` 返回的
`snippet` 与 `summary` 会分别保留，避免相同摘要重复占用工具结果字符上限。

可用环境变量：

```bash
WEB_SEARCH_PROVIDER=bing
TAVILY_API_KEY=
DEEPSEEK_API_KEY=
DEEPSEEK_SEARCH_API_KEY=
DEEPSEEK_TOOLS_API_KEY=
FIRECRAWL_API_KEY=
SERPER_API_KEY=
# 可选端点覆盖
TAVILY_SEARCH_ENDPOINT=https://api.tavily.com/search
DEEPSEEK_SEARCH_ENDPOINT=https://api.deepseek.com/v1/tools/search
FIRECRAWL_SEARCH_ENDPOINT=https://api.firecrawl.dev/v2/search
SERPER_SEARCH_ENDPOINT=https://google.serper.dev/search
SO_SEARCH_ENDPOINT=https://www.so.com/s
```

## Agent 工具

`createWebSearchPlugin()` 注册工具 `web_search`：

```ts
import { createWebSearchPlugin } from "../../src/core/websearch";

const plugin = createWebSearchPlugin();
```

调用参数：

```json
{ "query": "人工智能最新进展", "maxResults": 5, "crossCheck": false }
```

`crossCheck: true` 会在主后端结果之外再查询一个可用后端，响应中增加
`crossCheck` 对比结果；结果很少时自动触发，正常情况保持默认关闭。

返回：

```json
{
  "query": "人工智能最新进展",
  "provider": "bing",
  "results": [
    { "title": "...", "url": "...", "snippet": "..." }
  ]
}
```

## Trace

Web Search 通过 AppRuntime 记录以下事件：

```text
websearch/start
websearch/provider
websearch/request
websearch/response
websearch/error
```

TUI 执行 `/trace` 或 `npm run trace` 可以查看最新 trace 文件最近 20 行。

## 直接调用

```ts
import { WebSearchService } from "../../src/core/websearch";

const service = new WebSearchService();
const response = await service.search("人工智能最新进展", { limit: 5 });
console.log(response);
```
