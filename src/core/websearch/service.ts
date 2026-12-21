import { BingSearchProvider } from "./bing";
import { DeepSeekSearchProvider } from "./deepseek";
import { DuckDuckGoSearchProvider } from "./duckduckgo";
import { FallbackSearchProvider } from "./fallback";
import { FirecrawlSearchProvider } from "./firecrawl";
import { SerperSearchProvider } from "./serper";
import { SoSearchProvider } from "./so";
import { TavilySearchProvider } from "./tavily";
import type { SearchOptions, SearchProvider, SearchResponse } from "./types";

function createSingleSearchProvider(
  name: string,
  env: NodeJS.ProcessEnv
): SearchProvider {
  if (name === "duckduckgo" || name === "ddg") {
    return new DuckDuckGoSearchProvider();
  }
  if (name === "tavily") {
    if (!env.TAVILY_API_KEY) throw new Error("缺少 TAVILY_API_KEY");
    return new TavilySearchProvider(
      env.TAVILY_API_KEY,
      env.TAVILY_SEARCH_ENDPOINT
    );
  }
  if (name === "deepseek") {
    const apiKey =
      env.DEEPSEEK_SEARCH_API_KEY?.trim() ||
      env.DEEPSEEK_TOOLS_API_KEY?.trim() ||
      env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(
        "缺少 DEEPSEEK_SEARCH_API_KEY、DEEPSEEK_TOOLS_API_KEY 或 DEEPSEEK_API_KEY"
      );
    }
    return new DeepSeekSearchProvider(
      apiKey,
      env.DEEPSEEK_SEARCH_ENDPOINT
    );
  }
  if (name === "firecrawl") {
    return new FirecrawlSearchProvider(
      env.FIRECRAWL_API_KEY,
      env.FIRECRAWL_SEARCH_ENDPOINT
    );
  }
  if (name === "serper") {
    if (!env.SERPER_API_KEY) throw new Error("缺少 SERPER_API_KEY");
    return new SerperSearchProvider(
      env.SERPER_API_KEY,
      env.SERPER_SEARCH_ENDPOINT
    );
  }
  if (name === "bing") return new BingSearchProvider();
  if (name === "so" || name === "360") {
    return new SoSearchProvider(env.SO_SEARCH_ENDPOINT?.trim() || undefined);
  }
  throw new Error(`未知 Web Search Provider: ${name}`);
}

export function createSearchProvider(env: NodeJS.ProcessEnv = process.env): SearchProvider {
  const configured = env.WEB_SEARCH_PROVIDER?.trim().toLowerCase() ?? "";
  const names = configured
    ? configured
        .split(",")
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean)
    : ["bing"];
  if (names.length === 0) names.push("bing");
  const providers = names.map((name) =>
    createSingleSearchProvider(name, env)
  );
  return providers.length === 1
    ? providers[0]!
    : new FallbackSearchProvider(providers);
}

export class WebSearchService {
  private provider?: SearchProvider;

  constructor(provider?: SearchProvider) {
    this.provider = provider;
  }

  private currentProvider(): SearchProvider {
    this.provider ??= createSearchProvider();
    return this.provider;
  }

  get name(): string {
    return this.currentProvider().name;
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
    const cleaned = query.trim();
    if (!cleaned) throw new Error("搜索关键词不能为空");
    return this.currentProvider().search(cleaned, {
      ...options,
      limit: Math.max(1, Math.min(50, options.limit ?? 5))
    });
  }
}
