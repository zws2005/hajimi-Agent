# core/websearch

Web Search 工具和 Provider 适配层。

## Provider

| Provider | 是否需要 Key | 默认 |
| --- | --- | --- |
| `bing` | 否 | 是 |
| `duckduckgo` | 否 | 可选 |
| `tavily` | 是 | 有 Key 时优先 |
| `deepseek` | 是 | 仅显式选择 |

选择规则：

```text
WEB_SEARCH_PROVIDER 显式指定
  ↓
deepseek → DEEPSEEK_API_KEY
  ↓
tavily → TAVILY_API_KEY
  ↓
存在 TAVILY_API_KEY → tavily
  ↓
默认 bing
```

可用环境变量：

```bash
WEB_SEARCH_PROVIDER=bing
TAVILY_API_KEY=
DEEPSEEK_API_KEY=
# 可选端点覆盖
TAVILY_SEARCH_ENDPOINT=https://api.tavily.com/search
DEEPSEEK_SEARCH_ENDPOINT=https://api.deepseek.com/v1/tools/search
```

## Agent 工具

`createWebSearchPlugin()` 注册工具 `web_search`：

```ts
import { createWebSearchPlugin } from "../../src/core/websearch";

const plugin = createWebSearchPlugin();
```

调用参数：

```json
{ "query": "人工智能最新进展", "maxResults": 5 }
```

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
