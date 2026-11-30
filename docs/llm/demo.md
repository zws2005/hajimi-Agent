# demo：离线 Demo Provider

路径：`src/core/llm/demo.ts`

`DemoCrawlerProvider` 不需要 API Key，用于测试 Agent 循环和工具调用协议。

```ts
import { DemoCrawlerProvider } from "../../src/core/llm";

const response = await new DemoCrawlerProvider().complete({
  messages: [{ role: "user", content: "抓取第一页" }],
  tools: [],
  signal: new AbortController().signal
});

console.log(response.toolCalls);
// [{ id: 'demo-crawl-url-1', name: 'crawl_url', arguments: { url: 'https://example.com', pages: 1 } }]
```

它会发起一次示例 `crawl_url` 工具调用，用于验证 Agent 循环。
