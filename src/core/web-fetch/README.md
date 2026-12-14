# core/web-fetch

只读网页读取 Tool 和 Provider 适配层。

## 模块

| 文件 | 职责 |
| --- | --- |
| `types.ts` | 请求选项、响应结构和 Provider 接口 |
| `http.ts` | 复用现有 `fetchPage` 的 HTTP Provider |
| `service.ts` | Provider 选择、URL 校验和参数约束 |
| `plugin.ts` | 注册 `web_fetch` Agent 工具和 Trace |
| `index.ts` | 统一导出 |

Provider：

| Provider | 环境变量 | 说明 |
| --- | --- | --- |
| `http` | `WEB_FETCH_PROVIDER=http` | 默认，复用 `fetchPage` |
| `tavily` | `WEB_FETCH_PROVIDER=tavily` + `TAVILY_API_KEY` | Tavily Extract |
| `deepseek` | `WEB_FETCH_PROVIDER=deepseek` + `DEEPSEEK_API_KEY` | DeepSeek Tools Fetch |
| `firecrawl` | `WEB_FETCH_PROVIDER=firecrawl` + `FIRECRAWL_API_KEY` | Firecrawl Scrape |
| `serper` | `WEB_FETCH_PROVIDER=serper` + `SERPER_API_KEY` | Serper Scrape，返回正文、Markdown、图片和链接 |

`WEB_FETCH_PROVIDER` 支持逗号分隔的降级链（如 `firecrawl,tavily`），按顺序
尝试，前一个报错或返回空正文时自动切换，全部失败则抛出汇总错误。

```text
TAVILY_EXTRACT_ENDPOINT=https://api.tavily.com/extract
DEEPSEEK_FETCH_ENDPOINT=https://api.deepseek.com/v1/tools/fetch
FIRECRAWL_FETCH_ENDPOINT=https://api.firecrawl.dev/v2/scrape
SERPER_FETCH_ENDPOINT=https://scrape.serper.dev
```

`http` 后端沿用项目的 `fetchPage`，支持 HTML、JSON 和纯文本，并返回页面
`links` 与 `images`（最多各 50 条）。Tavily、DeepSeek、Firecrawl 和
Serper 后端返回 Markdown；Tavily 会请求并映射图片链接，Serper 会按需请求
并映射图片与链接，DeepSeek 与 Firecrawl 当前不返回图片。Agent 工具：

```json
{ "url": "https://example.com/article", "maxChars": 40000 }
```

`web_fetch` 结果上限为 60,000 字符，避免长正文在工具层被过早截断；默认
`maxChars` 为 40,000。工具结果包含 `images` 数组：

```json
[{ "alt": "封面", "url": "https://example.com/cover.png" }]
```

Trace：

```text
webfetch/start
webfetch/provider
webfetch/response
webfetch/error
```

所有 Provider 实现统一接口，后续可继续新增 Browser、Proxy、Cache Provider：

```ts
interface WebFetchProvider {
  readonly name: string;
  fetch(url: string, options?: WebFetchOptions): Promise<WebFetchResult>;
}
```
