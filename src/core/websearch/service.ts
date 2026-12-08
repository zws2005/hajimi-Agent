import { BingSearchProvider } from "./bing";
import { DeepSeekSearchProvider } from "./deepseek";
import { DuckDuckGoSearchProvider } from "./duckduckgo";
import { FirecrawlSearchProvider } from "./firecrawl";
import { TavilySearchProvider } from "./tavily";
import type { SearchOptions, SearchProvider, SearchResponse } from "./types";

export function createSearchProvider(env: NodeJS.ProcessEnv = process.env): SearchProvider {
  const forced = env.WEB_SEARCH_PROVIDER?.trim().toLowerCase();
  if (forced === "duckduckgo" || forced === "ddg") return new DuckDuckGoSearchProvider();
  if (forced === "tavily") {
    if (!env.TAVILY_API_KEY) throw new Error("缺少 TAVILY_API_KEY");
    return new TavilySearchProvider(
      env.TAVILY_API_KEY,
      env.TAVILY_SEARCH_ENDPOINT
    );
  }
  if (forced === "deepseek") {
    if (!env.DEEPSEEK_API_KEY) throw new Error("缺少 DEEPSEEK_API_KEY");
    return new DeepSeekSearchProvider(
      env.DEEPSEEK_API_KEY,
      env.DEEPSEEK_SEARCH_ENDPOINT
    );
  }
  if (forced === "firecrawl") {
    return new FirecrawlSearchProvider(
      env.FIRECRAWL_API_KEY,
      env.FIRECRAWL_SEARCH_ENDPOINT
    );
  }
  if (forced === "bing") return new BingSearchProvider();
  if (forced) {
    throw new Error(`未知 Web Search Provider: ${forced}`);
  }
  return new BingSearchProvider();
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
