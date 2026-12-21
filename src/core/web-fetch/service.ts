import { normalizeCrawlUrl } from "../../sources";
import { BrowserWebFetchProvider } from "./browser";
import { DeepSeekWebFetchProvider } from "./deepseek";
import { FallbackWebFetchProvider } from "./fallback";
import { FirecrawlWebFetchProvider } from "./firecrawl";
import { HttpWebFetchProvider } from "./http";
import { SerperWebFetchProvider } from "./serper";
import { TavilyWebFetchProvider } from "./tavily";
import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

function createSingleWebFetchProvider(
  name: string,
  env: NodeJS.ProcessEnv
): WebFetchProvider {
  if (name === "http") return new HttpWebFetchProvider();
  if (name === "browser") return new BrowserWebFetchProvider();
  if (name === "tavily") {
    if (!env.TAVILY_API_KEY) throw new Error("缺少 TAVILY_API_KEY");
    return new TavilyWebFetchProvider(
      env.TAVILY_API_KEY,
      env.TAVILY_EXTRACT_ENDPOINT
    );
  }
  if (name === "deepseek") {
    const apiKey =
      env.DEEPSEEK_FETCH_API_KEY?.trim() ||
      env.DEEPSEEK_TOOLS_API_KEY?.trim() ||
      env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(
        "缺少 DEEPSEEK_FETCH_API_KEY、DEEPSEEK_TOOLS_API_KEY 或 DEEPSEEK_API_KEY"
      );
    }
    return new DeepSeekWebFetchProvider(
      apiKey,
      env.DEEPSEEK_FETCH_ENDPOINT
    );
  }
  if (name === "firecrawl") {
    return new FirecrawlWebFetchProvider(
      env.FIRECRAWL_API_KEY,
      env.FIRECRAWL_FETCH_ENDPOINT
    );
  }
  if (name === "serper") {
    if (!env.SERPER_API_KEY) throw new Error("缺少 SERPER_API_KEY");
    return new SerperWebFetchProvider(
      env.SERPER_API_KEY,
      env.SERPER_FETCH_ENDPOINT
    );
  }
  throw new Error(`未知 Web Fetch Provider: ${name}`);
}

export function createWebFetchProvider(
  env: NodeJS.ProcessEnv = process.env
): WebFetchProvider {
  const configured = env.WEB_FETCH_PROVIDER?.trim().toLowerCase() ?? "";
  const names = configured
    ? configured
        .split(",")
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean)
    : ["http"];
  if (names.length === 0) names.push("http");
  if (names.length > 1 && names.includes("browser") && !names.includes("http")) {
    names.unshift("http");
  }
  const providers = names.map((name) =>
    createSingleWebFetchProvider(name, env)
  );
  return providers.length === 1
    ? providers[0]!
    : new FallbackWebFetchProvider(providers);
}

export class WebFetchService {
  private provider?: WebFetchProvider;

  constructor(provider?: WebFetchProvider) {
    this.provider = provider;
  }

  private currentProvider(): WebFetchProvider {
    this.provider ??= createWebFetchProvider();
    return this.provider;
  }

  get name(): string {
    return this.currentProvider().name;
  }

  async fetch(
    rawUrl: string,
    options: WebFetchOptions = {}
  ): Promise<WebFetchResult> {
    const url = normalizeCrawlUrl(rawUrl);
    const maxChars = Math.min(
      200_000,
      Math.max(1_000, Math.trunc(options.maxChars ?? 40_000))
    );
    return this.currentProvider().fetch(url, { ...options, maxChars });
  }
}
