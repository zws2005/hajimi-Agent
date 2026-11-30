import type {
  SearchOptions,
  SearchProvider,
  SearchResponse,
  SearchResult
} from "./types";

interface TavilyResult {
  title?: string;
  url?: string;
  content?: string;
  raw_content?: string;
  score?: number;
  published_date?: string | null;
}

interface TavilyResponse {
  answer?: string;
  results?: TavilyResult[];
}

interface TavilyErrorResponse {
  detail?: { error?: string } | string;
}

function errorMessage(payload: TavilyErrorResponse): string {
  if (typeof payload.detail === "string") return payload.detail;
  return payload.detail?.error ?? "";
}

export class TavilySearchProvider implements SearchProvider {
  readonly name = "tavily";

  constructor(
    private readonly apiKey: string,
    private readonly endpoint = "https://api.tavily.com/search",
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async search(
    query: string,
    options: SearchOptions = {}
  ): Promise<SearchResponse> {
    const limit = Math.max(1, Math.min(20, options.limit ?? 5));
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query,
        max_results: limit,
        search_depth: options.searchDepth ?? "basic",
        topic: options.topic ?? "general",
        include_answer: options.includeAnswer ?? true,
        include_raw_content: options.includeContent ?? false,
        ...(options.timeRange ? { time_range: options.timeRange } : {})
      }),
      signal: options.signal
    });
    if (!response.ok) {
      const detail = errorMessage(
        (await response.json().catch(() => ({}))) as TavilyErrorResponse
      );
      throw new Error(
        `Tavily search HTTP ${response.status}${detail ? `: ${detail}` : ""}`
      );
    }
    const data = (await response.json()) as TavilyResponse;
    const results: SearchResult[] = (data.results ?? [])
      .filter((item) => item.title && item.url)
      .slice(0, limit)
      .map((item) => ({
        title: item.title!,
        url: item.url!,
        snippet: item.content ?? "",
        ...(item.raw_content ? { content: item.raw_content } : {}),
        ...(item.published_date
          ? { publishedDate: item.published_date }
          : {}),
        ...(typeof item.score === "number" ? { score: item.score } : {})
      }));
    return {
      query,
      provider: this.name,
      results,
      ...(data.answer ? { answer: data.answer } : {})
    };
  }
}
