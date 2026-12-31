# core/web-fetch

只读网页读取 Tool 和 Provider 适配层。

## 模块

| 文件 | 职责 |
| --- | --- |
| `types.ts` | 请求选项、响应结构和 Provider 接口 |
| `http.ts` | 复用现有 `fetchPage` 的 HTTP Provider |
| `browser.ts` | 使用 headless Chromium 渲染动态页面的 Browser Provider |
| `service.ts` | Provider 选择、URL 校验和参数约束 |
| `plugin.ts` | 注册 `web_fetch` Agent 工具和 Trace |
| `index.ts` | 统一导出 |

Provider：

| Provider | 环境变量 | 说明 |
| --- | --- | --- |
| `http` | `WEB_FETCH_PROVIDER=http` | 默认，复用 `fetchPage` |
| `browser` | `WEB_FETCH_PROVIDER=browser` | 使用本地 Chromium 渲染 JS 动态页面，并自动复用 `data/auth` 或站点 Cookie/Storage State |
| `tavily` | `WEB_FETCH_PROVIDER=tavily` + `TAVILY_API_KEY` | Tavily Extract |
| `deepseek` | `WEB_FETCH_PROVIDER=deepseek` + `DEEPSEEK_FETCH_API_KEY`（或 `DEEPSEEK_TOOLS_API_KEY` / `DEEPSEEK_API_KEY`） | DeepSeek Tools Fetch |
| `firecrawl` | `WEB_FETCH_PROVIDER=firecrawl` + `FIRECRAWL_API_KEY` | Firecrawl Scrape |
| `serper` | `WEB_FETCH_PROVIDER=serper` + `SERPER_API_KEY` | Serper Scrape，返回正文、Markdown、图片和链接 |

`WEB_FETCH_PROVIDER` 支持逗号分隔的降级链（如 `tavily,firecrawl,serper,browser`），按顺序
尝试，前一个报错、返回空正文或返回可识别的登录/人机验证/拦截页时自动切换，全部失败则抛出汇总错误。

```text
TAVILY_EXTRACT_ENDPOINT=https://api.tavily.com/extract
DEEPSEEK_FETCH_API_KEY=
DEEPSEEK_TOOLS_API_KEY=
DEEPSEEK_FETCH_ENDPOINT=https://api.deepseek.com/v1/tools/fetch
FIRECRAWL_FETCH_ENDPOINT=https://api.firecrawl.dev/v2/scrape
SERPER_FETCH_ENDPOINT=https://scrape.serper.dev
```

`http` 后端沿用项目的 `fetchPage`，支持 HTML、JSON、纯文本、PDF 文本提取
（通过本机 `pdftotext`，扫描件等无文本 PDF 会返回明确错误）、`.xlsx`/`.xls`
表格附件解析（通过 SheetJS 读取各工作表，转为按工作表分节的 Markdown 表格，
支持多工作表、合并单元格展开和格式化后的单元格文本）以及 `.docx`/`.doc`
Word 文档解析（新版 `.docx` 通过 mammoth 转为保留标题和表格结构的 HTML，
旧版 `.doc` 通过 word-extractor 提取正文），并返回页面
`links` 与 `images`（最多各 50 条）。Tavily、DeepSeek、Firecrawl 和
Serper 后端返回 Markdown；Tavily 会请求并映射图片链接，Serper 会按需请求
并映射图片与链接，DeepSeek 与 Firecrawl 当前不返回图片。`browser` 后端
使用本地 `playwright-core` Chromium 渲染页面，等待网络空闲并读取渲染后的
文本、链接和图片；对知乎、抖音、微博、B站、小红书、快手、京东等已有登录
配置的站点会自动复用 Cookie/Storage State。它通常放在降级链末尾，作为动态
页面和人机验证页面的兜底。Agent 工具：

```json
{ "url": "https://example.com/article", "maxChars": 40000 }
```

`web_fetch` 结果上限为 60,000 字符，避免长正文在工具层被过早截断；默认
`maxChars` 为 40,000。工具结果包含 `images` 数组；紧凑模式同样会附带过滤后
的页面图片链接，供 `image_read` 视觉工具继续读取图片中的文字或图表：

```json
[{ "alt": "封面", "url": "https://example.com/cover.png" }]
```

## 图片视觉读取

`src/core/image-read` 注册 `image_read` 工具，可读取 HTTP/HTTPS 图片链接或
`data:image` URI，并调用当前配置的 OpenAI 兼容视觉模型识别文字、数字、表格
和图表：

```json
{
  "url": "https://example.com/chart.png",
  "question": "读取图中 2025 年的具体数值",
  "referer": "https://example.com/article"
}
```

默认复用 `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL` / `DEEPSEEK_BASE_URL`；未配置
DeepSeek 时尝试百炼 `DASHSCOPE_API_KEY`。也可用 `IMAGE_READ_API_KEY`、
`IMAGE_READ_BASE_URL`、`IMAGE_READ_MODEL` 单独指定视觉模型。下载图片时限制
大小和超时，并在服务端返回 403 时自动去掉 `Referer` 重试一次。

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
