import type {
  SearchOptions,
  SearchProvider,
  SearchResponse,
  SearchResult
} from "./types";

interface DeepSeekSearchResult {
  rerank_score?: number;
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string | null;
  date?: string | null;
}

interface DeepSeekSearchResponse {
  results?: DeepSeekSearchResult[];
}

interface DeepSeekErrorResponse {
  error?: { message?: string };
}

export class DeepSeekSearchProvider implements SearchProvider {
  readonly name = "deepseek";

  constructor(
    private readonly apiKey: string,
    private readonly endpoint = "https://api.deepseek.com/v1/tools/search",
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async search(
    query: string,
    options: SearchOptions = {}
  ): Promise<SearchResponse> {
    const limit = Math.max(1, Math.min(50, options.limit ?? 5));
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query,
        count: limit,
        need_content: options.includeContent ?? false
      }),
      signal: options.signal
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as DeepSeekErrorResponse;
      const message = detail.error?.message ?? "";
      throw new Error(
        `DeepSeek search HTTP ${response.status}${message ? `: ${message}` : ""}`
      );
    }
    const data = (await response.json()) as DeepSeekSearchResponse;
    const results: SearchResult[] = (data.results ?? [])
      .filter((item) => item.title && item.url)
      .slice(0, limit)
      .map((item) => {
        const snippet = item.snippet?.trim() ?? "";
        const summary = item.summary?.trim() ?? "";
        const primarySnippet = snippet || summary;
        return {
          title: item.title!,
          url: item.url!,
          snippet: primarySnippet,
          ...(summary && summary !== primarySnippet ? { summary } : {}),
          ...(item.content ? { content: item.content } : {}),
          ...(item.site_name ? { siteName: item.site_name } : {}),
          ...(item.date ? { publishedDate: item.date } : {}),
          ...(typeof item.rerank_score === "number"
            ? { score: item.rerank_score }
            : {})
        };
      });
    return { query, provider: this.name, results };
  }
}
