# core/llm

`core/llm` 是爬虫 Agent 的模型适配层，负责把内部聊天消息和工具 Schema 转换为具体模型服务的请求，并把模型响应转换为统一的 `LlmResponse`。

## 文件

| 文件 | 作用 |
| --- | --- |
| `types.ts` | 公共消息、工具、请求、响应和 Provider 接口 |
| `openai-compatible.ts` | OpenAI Chat Completions 兼容实现 |
| `deepseek.ts` | DeepSeek 适配器 |
| `bailian.ts` | 阿里云百炼适配器 |
| `select-provider.ts` | 按环境变量或参数选择 Provider |
| `demo.ts` | 无 API Key 的离线演示 Provider |
| `index.ts` | 统一导出 |
| `README.md` | 公共接口、适配器注册和流式调用说明 |

## 当前公共接口

```ts
export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  messages: readonly ChatMessage[];
  tools: readonly ToolSchema[];
  signal: AbortSignal;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmResponse {
  content: string;
  toolCalls: readonly ToolCall[];
  usage?: TokenUsage;
}

export interface LlmProvider {
  readonly name: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}
```

OpenAI 兼容接口返回的 `usage` 会被解析为 `TokenUsage`，AgentLoop 再按轮次累加。没有返回用量的 Provider（例如 demo）会省略该字段。

当前 AgentLoop 只依赖 `LlmProvider.complete()`，因此新增 Provider 时只需要实现一个方法。

## 已实现：DeepSeek Provider

```ts
import { DeepSeekProvider } from "../../src/core/llm";

const provider = new DeepSeekProvider({
  apiKey: process.env.DEEPSEEK_API_KEY!
});

const response = await provider.complete({
  messages: [{ role: "user", content: "抓取 https://example.com/article" }],
  tools: [],
  signal: new AbortController().signal
});

console.log(response.content);
console.log(response.toolCalls);
```

支持的环境变量：

```bash
DEEPSEEK_API_KEY
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-chat
```


## 已实现：阿里云百炼 Provider

阿里云百炼通过 DashScope 的 OpenAI Compatible API 调用 Qwen 模型。

```bash
export DASHSCOPE_API_KEY="你的百炼 API Key"
npm run agent -- "抓取 https://example.com/article 并总结"
```

可选变量：

```bash
DASHSCOPE_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
DASHSCOPE_MODEL=qwen-plus
```

也兼容 `BAILIAN_API_KEY`、`BAILIAN_BASE_URL` 和 `BAILIAN_MODEL`。

## 已实现：Provider 选择

`selectProvider()` 的优先级：

1. 显式 `--provider` 或 TUI 中的 `/provider`
2. 存在 `DEEPSEEK_API_KEY` 时选择 `deepseek`
3. 存在 `DASHSCOPE_API_KEY` 时选择 `bailian`
4. 否则使用 `demo`

TUI 中点击标题栏的 `[ 模型: … ]` 按钮或输入 `/provider`
可打开 Provider 选择列表，查看各 Provider 的 Key 配置情况；
点击列表行或按上下键加回车切换；`/provider deepseek`
可直接指定，`/provider auto` 恢复自动选择。

```bash
npm run agent -- --provider bailian --model qwen-plus "抓取 https://example.com/article"
npm run agent -- --provider deepseek "抓取 https://example.com/article"
npm run agent -- --provider demo "抓取第一页"
```

## 已实现：离线 Demo Provider

```ts
import { DemoCrawlerProvider } from "../../src/core/llm";

const provider = new DemoCrawlerProvider();

const response = await provider.complete({
  messages: [{ role: "user", content: "抓取第一页" }],
  tools: [],
  signal: new AbortController().signal
});

console.log(response.toolCalls);
```

Demo Provider 返回固定的 `crawl_url` 工具调用，用于验证 Agent 循环协议，不调用外部模型。

## 规划中：适配器注册

当前版本通过直接实例化 Provider 使用模型：

```ts
const provider = new DeepSeekProvider({ apiKey });
const loop = new AgentLoop({ provider, tools });
```

当需要支持多个模型提供商时，建议增加 `LlmRegistry`，按 Provider 名称注册工厂：

```ts
export type LlmAdapterFactory = () => LlmProvider;

export class LlmRegistry {
  private readonly adapters = new Map<string, LlmAdapterFactory>();

  register(name: string, factory: LlmAdapterFactory): this {
    if (this.adapters.has(name)) {
      throw new Error(`LLM adapter already registered: ${name}`);
    }
    this.adapters.set(name, factory);
    return this;
  }

  create(name: string): LlmProvider {
    const factory = this.adapters.get(name);
    if (!factory) {
      throw new Error(`Unknown LLM adapter: ${name}`);
    }
    return factory();
  }

  names(): string[] {
    return [...this.adapters.keys()];
  }
}
```

使用示例：

```ts
const registry = new LlmRegistry()
  .register("deepseek", () => new DeepSeekProvider({ apiKey }))
  .register("demo", () => new DemoCrawlerProvider());

const provider = registry.create("deepseek");
const loop = new AgentLoop({ provider, tools });
```

**状态：规划中，当前未实现。** 如果加入该能力，需要新增 `src/core/llm/registry.ts`，并为重复注册和未知适配器增加测试。

## 规划中：流式调用

当前 `LlmProvider` 只有非流式 `complete()`。流式调用建议扩展为：

```ts
export type LlmStreamEvent =
  | { type: "text-delta"; text: string }
  | { type: "tool-call"; call: ToolCall }
  | { type: "done"; response: LlmResponse };

export interface StreamingLlmProvider extends LlmProvider {
  stream(request: LlmRequest): AsyncIterable<LlmStreamEvent>;
}
```

使用示例：

```ts
const provider: StreamingLlmProvider = new DeepSeekProvider({ apiKey });

for await (const event of provider.stream(request)) {
  if (event.type === "text-delta") {
    process.stdout.write(event.text);
  } else if (event.type === "tool-call") {
    console.log("tool:", event.call.name);
  } else if (event.type === "done") {
    console.log("final:", event.response.content);
  }
}
```

流式实现需要处理：

- SSE 或分块 JSON 解析。
- 文本增量与工具调用增量。
- 连接中断、取消和超时。
- 最终消息持久化与 UI 增量输出分离。
- 流式失败时保留已输出内容，并记录错误。

**状态：规划中，当前未实现。** 当前 AgentLoop 在模型返回完整响应后统一处理工具调用。

## 与 AgentLoop 的关系

当前调用链：

```text
AgentLoop
  → provider.complete(request)
  → LlmResponse
  → 执行 toolCalls
  → 继续下一轮
```

未来加入流式调用后，建议保持 `complete()` 作为非流式基线，同时增加 `stream()`，避免破坏现有 Provider 和测试。

## 内部文件依赖图

### LLM 包内部依赖

```mermaid
graph TD
  README["README.md<br/>文档"] -.说明.-> IDX
  IDX["index.ts<br/>公共出口"] --> TYPES["types.ts<br/>公共类型"]
  IDX --> OPENAI["openai-compatible.ts<br/>OpenAI 兼容层"]
  IDX --> DEEPSEEK["deepseek.ts<br/>DeepSeek 适配器"]
  IDX --> BAILIAN["bailian.ts<br/>百炼适配器"]
  IDX --> SELECT["select-provider.ts<br/>Provider 选择"]
  IDX --> DEMO["demo.ts<br/>Demo 适配器"]
  OPENAI --> TYPES
  DEEPSEEK --> OPENAI
  BAILIAN --> OPENAI
  SELECT --> DEEPSEEK
  SELECT --> BAILIAN
  SELECT --> DEMO
  DEMO --> TYPES
```

依赖方向：

```text
types.ts
  ↑
  ├── openai-compatible.ts
  │     ↑
  │     ├── deepseek.ts
  │     └── bailian.ts
  └── demo.ts
        ↑
  select-provider.ts
        ↑
      index.ts
```

- `types.ts` 是最底层，不依赖同包其他文件。
- `deepseek.ts` 和 `bailian.ts` 依赖共享的 `openai-compatible.ts`。
- `demo.ts` 只依赖 `types.ts`。
- `select-provider.ts` 依赖三个 Provider，并对外提供统一选择入口。
- `index.ts` 只负责统一导出，不包含业务逻辑。
- `README.md` 不参与编译和运行时依赖。

### Core 跨模块依赖

```mermaid
graph TD
  LLM_TYPES["core/llm/types.ts"]
  LLM_INDEX["core/llm/index.ts"]
  DEEPSEEK["core/llm/deepseek.ts"]
  DEMO["core/llm/demo.ts"]
  AGENT_TYPES["core/agent/types.ts"]
  AGENT_TOOLS["core/agent/tools.ts"]
  SESSION_TYPES["core/session/types.ts"]
  AGENT_LOOP["core/agent-loop/index.ts"]
  AGENT_CLI["cli/agent-cli.ts"]

  LLM_INDEX --> LLM_TYPES
  LLM_INDEX --> DEEPSEEK
  LLM_INDEX --> DEMO
  DEEPSEEK --> LLM_TYPES
  DEMO --> LLM_TYPES
  AGENT_TYPES --> LLM_TYPES
  AGENT_TOOLS --> LLM_TYPES
  SESSION_TYPES --> LLM_TYPES
  AGENT_LOOP --> LLM_INDEX
  AGENT_LOOP --> LLM_TYPES
  AGENT_CLI --> LLM_INDEX
```

依赖方向：

```text
                ┌── agent/types.ts ───┐
                ├── agent/tools.ts ───┤
                ├── session/types.ts ─┼──→ core/llm/types.ts
                └── agent-loop ───────┘
                         │
                         └──────────────→ core/llm/index.ts
                                               │
                              ┌────────────────┼────────────────┐
                              ↓                ↓                ↓
                         types.ts         deepseek.ts        demo.ts
```

### 分层规则

1. `core/llm/types.ts` 是最底层类型模块。
2. `deepseek.ts` 和 `demo.ts` 是同级适配器，不能互相依赖。
3. `core/llm/index.ts` 只做公共导出。
4. `agent`、`session`、`agent-loop` 可以依赖 LLM 类型或 Provider 抽象。
5. LLM 层不能反向依赖 `agent`、`session` 或 `agent-loop`，否则会形成循环依赖。
6. 外部代码优先从 `core/llm/index.ts` 导入；内部只使用类型时可直接导入 `core/llm/types.ts`，避免引入运行时依赖。

## 设计约束

- 公共接口只暴露内部需要的消息、工具和响应结构。
- DeepSeek 特有字段不能泄漏到 AgentLoop。
- Provider 必须接收 `AbortSignal`。
- 工具调用参数统一解析为 `Record<string, unknown>`。
- 规划中的适配器注册和流式接口在实现前不应被业务代码依赖。
