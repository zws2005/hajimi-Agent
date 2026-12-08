import { PresetRegistry, type AgentPreset } from "../core/presets";
import { createToolExperienceMemoryPlugin } from "../core/plugins/tool-experience-memory";
import {
  createWebFetchPlugin,
  type WebFetchService
} from "../core/web-fetch";
import { createWebSearchPlugin, type WebSearchService } from "../core/websearch";
import { CRAWLER_AGENT_SYSTEM_PROMPT, RESEARCH_AGENT_SYSTEM_PROMPT } from "./prompt";

export const crawlerPreset: AgentPreset = {
  id: "crawler",
  name: "爬虫任务",
  description: "描述想采集的内容即可，缺少网址时自动搜索并抓取",
  systemPrompt: CRAWLER_AGENT_SYSTEM_PROMPT,
  plugins: [
    createToolExperienceMemoryPlugin(),
    createWebSearchPlugin(),
    createWebFetchPlugin()
  ]
};

export const researchPreset: AgentPreset = {
  id: "research",
  name: "联网研究",
  description: "在爬虫工具之外增加互联网搜索",
  systemPrompt: RESEARCH_AGENT_SYSTEM_PROMPT,
  plugins: [
    createToolExperienceMemoryPlugin(),
    createWebSearchPlugin(),
    createWebFetchPlugin()
  ]
};

export interface AppPresetOptions {
  webSearchService?: WebSearchService;
  webFetchService?: WebFetchService;
  onWebSearchTrace?: (type: string, data?: Record<string, unknown>) => void;
  onWebFetchTrace?: (type: string, data?: Record<string, unknown>) => void;
  onToolMemoryTrace?: (type: string, data?: Record<string, unknown>) => void;
  memoryStateDirectory?: string;
}

export function createAppPresetRegistry(options: AppPresetOptions = {}): PresetRegistry {
  const crawler: AgentPreset = {
    ...crawlerPreset,
    plugins: [
      createToolExperienceMemoryPlugin({
        stateDirectory: options.memoryStateDirectory,
        onTrace: options.onToolMemoryTrace
      }),
      createWebSearchPlugin({
        service: options.webSearchService,
        onTrace: options.onWebSearchTrace
      }),
      createWebFetchPlugin({
        service: options.webFetchService,
        onTrace: options.onWebFetchTrace
      })
    ]
  };
  const research: AgentPreset = {
    ...researchPreset,
    plugins: [
      createToolExperienceMemoryPlugin({
        stateDirectory: options.memoryStateDirectory,
        onTrace: options.onToolMemoryTrace
      }),
      createWebSearchPlugin({
        service: options.webSearchService,
        onTrace: options.onWebSearchTrace
      }),
      createWebFetchPlugin({
        service: options.webFetchService,
        onTrace: options.onWebFetchTrace
      })
    ]
  };
  return new PresetRegistry([crawler, research]);
}

let cachedRegistry: PresetRegistry | undefined;

export function getAppPresetRegistry(options: AppPresetOptions = {}): PresetRegistry {
  cachedRegistry ??= createAppPresetRegistry(options);
  return cachedRegistry;
}
