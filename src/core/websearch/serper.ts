import type {
  SearchOptions,
  SearchProvider,
  SearchResponse,
  SearchResult
} from "./types";

interface SerperOrganicResult {
  title?: string;
  link?: string;
  snippet?: string;
  date?: string;
  source?: string;
  position?: number;
}

interface SerperAnswerBox {
  answer?: string;
  snippet?: string;
}

interface SerperKnowledgeGraph {
  description?: string;
}

interface SerperSearchResponse {
  organic?: SerperOrganicResult[];
  news?: SerperOrganicResult[];
  answerBox?: SerperAnswerBox;
  knowledgeGraph?: SerperKnowledgeGraph;
  message?: string;
  statusCode?: number;
}

function timeRangeFilter(
  range: SearchOptions["timeRange"]
): Record<string, string> {
  if (!range) return {};
  return { tbs: `qdr:${range[0]}` };
}

export class SerperSearchProvider implements SearchProvider {
  readonly name = "serper";

  constructor(
    private readonly apiKey: string,
    private readonly endpoint = "https://google.serper.dev/search",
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
        "X-API-KEY": this.apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        q: query,
        num: limit,
        ...timeRangeFilter(options.timeRange)
      }),
      signal: options.signal
    });
    const payload = (await response.json().catch(() => ({}))) as
      SerperSearchResponse;
    if (
      !response.ok ||
      (typeof payload.statusCode === "number" && payload.statusCode >= 400)
    ) {
      throw new Error(
        `Serper search HTTP ${response.status}${payload.message ? `: ${payload.message}` : ""}`
      );
    }
    const items = payload.organic?.length
      ? payload.organic
      : payload.news ?? [];
    const results: SearchResult[] = items
      .filter((item) => item.title && item.link)
      .slice(0, limit)
      .map((item) => ({
        title: item.title!,
        url: item.link!,
        snippet: item.snippet ?? "",
        ...(item.source ? { siteName: item.source } : {}),
        ...(item.date ? { publishedDate: item.date } : {})
      }));
    const answer =
      payload.answerBox?.answer ??
      payload.answerBox?.snippet ??
      payload.knowledgeGraph?.description;
    return {
      query,
      provider: this.name,
      results,
      ...(answer ? { answer } : {})
    };
  }
}
