import type {
  SearchOptions,
  SearchProvider,
  SearchResponse,
  SearchResult
} from "./types";

interface FirecrawlSearchItem {
  title?: string;
  url?: string;
  description?: string;
  snippet?: string;
  position?: number;
}

interface FirecrawlSearchResponse {
  success?: boolean;
  error?: string;
  data?: { web?: FirecrawlSearchItem[] } | FirecrawlSearchItem[];
}

interface FirecrawlErrorResponse {
  error?: string;
  details?: string;
}

function errorMessage(payload: FirecrawlErrorResponse): string {
  return payload.error ?? payload.details ?? "";
}

export class FirecrawlSearchProvider implements SearchProvider {
  readonly name = "firecrawl";

  constructor(
    private readonly apiKey = "",
    private readonly endpoint = "https://api.firecrawl.dev/v2/search",
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async search(
    query: string,
    options: SearchOptions = {}
  ): Promise<SearchResponse> {
    const limit = Math.max(1, Math.min(20, options.limit ?? 5));
    const headers: Record<string, string> = {
      "Content-Type": "application/json"
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, limit }),
      signal: options.signal
    });
    const payload = (await response.json().catch(() => ({}))) as
      | FirecrawlSearchResponse
      | FirecrawlErrorResponse;
    if (
      !response.ok ||
      (payload as FirecrawlSearchResponse).success === false
    ) {
      const detail = errorMessage(payload as FirecrawlErrorResponse);
      throw new Error(
        `Firecrawl search HTTP ${response.status}${detail ? `: ${detail}` : ""}`
      );
    }
    const data = (payload as FirecrawlSearchResponse).data;
    const items = Array.isArray(data) ? data : data?.web ?? [];
    const results: SearchResult[] = items
      .filter((item) => item.title && item.url)
      .slice(0, limit)
      .map((item) => ({
        title: item.title!,
        url: item.url!,
        snippet: item.description ?? item.snippet ?? ""
      }));
    return { query, provider: this.name, results };
  }
}