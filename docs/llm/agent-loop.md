# agent-loop：Agent 循环

路径：`src/core/agent-loop`

`AgentLoop` 执行“调用模型 → 执行工具 → 回填工具结果 → 再调用模型”的循环。

```ts
import { AgentLoop } from "../../src/core/agent-loop";
import { createCrawlerTools } from "../../src/core/agent-loop/crawler-tools";
import { DemoCrawlerProvider } from "../../src/core/llm";

const result = await new AgentLoop({
  provider: new DemoCrawlerProvider(),
  tools: createCrawlerTools(),
  maxSteps: 4
}).run("抓取 https://example.com/article");

console.log(result.output);
console.log(result.steps);
console.log(result.logPath);
```

模型没有工具调用时循环结束。达到 `maxSteps` 仍未结束时，会再调用一次模型但不提供工具，
要求它基于已收集的信息给出最终总结，而不是直接报错。

传入 `history` 时，循环会在调用模型前按完整对话轮次从旧到新裁剪，默认预算约
32,000 字符；最新一轮始终保留，assistant 的工具调用与其 tool 结果不会被拆开。
可通过 `historyCharBudget` 调整或关闭（传入 `Infinity`）该预算。单个工具结果由
`ToolRegistry` 限制在 12,000 字符以内。
