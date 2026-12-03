import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

interface TavilyExtractResult {
  url?: string;
  raw_content?: string;
  published_date?: string | null;
  images?: string[];
}

interface TavilyExtractResponse {
  results?: TavilyExtractResult[];
  failed_results?: Array<{ url?: string; error?: string }>;
}

interface TavilyErrorResponse {
  detail?: { error?: string } | string;
}

function errorMessage(payload: TavilyErrorResponse): string {
  if (typeof payload.detail === "string") return payload.detail;
  return payload.detail?.error ?? "";
}

function markdownTitle(content: string): string {
  return content.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
}

export class TavilyWebFetchProvider implements WebFetchProvider {
  readonly name = "tavily";

  constructor(
    private readonly apiKey: string,
    private readonly endpoint = "https://api.tavily.com/extract",
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async fetch(
    url: string,
    options: WebFetchOptions = {}
  ): Promise<WebFetchResult> {
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        urls: [url],
        extract_depth: "basic",
        include_images: true,
        include_favicon: false,
        include_published_date: true,
        format: "markdown",
        include_usage: true
      }),
      signal: options.signal
    });
    if (!response.ok) {
      const detail = errorMessage(
        (await response.json().catch(() => ({}))) as TavilyErrorResponse
      );
      throw new Error(
        `Tavily extract HTTP ${response.status}${detail ? `: ${detail}` : ""}`
      );
    }
    const data = (await response.json()) as TavilyExtractResponse;
    const result = data.results?.[0];
    const content = result?.raw_content ?? "";
    if (!content) {
      const failure = data.failed_results?.[0];
      throw new Error(
        `Tavily extract returned no content${failure?.error ? `: ${failure.error}` : ""}`
      );
    }
    const maxChars = options.maxChars ?? 20_000;
    return {
      provider: this.name,
      requestedUrl: url,
      finalUrl: result?.url ?? url,
      status: response.status,
      contentType: "text/markdown",
      title: markdownTitle(content),
      description: "",
      author: "",
      publishedAt: result?.published_date ?? "",
      language: "",
      content: content.slice(0, maxChars),
      headings: [],
      links: [],
      images: (result?.images ?? [])
        .filter((image): image is string => typeof image === "string")
        .filter(Boolean)
        .slice(0, 100)
        .map((imageUrl) => ({ alt: "", url: imageUrl })),
      contentLength: content.length,
      truncated: content.length > maxChars,
      fetchedAt: new Date().toISOString()
    };
  }
}
