import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

interface FirecrawlMetadata {
  title?: string;
  description?: string;
  language?: string;
  sourceURL?: string;
  url?: string;
  statusCode?: number;
  author?: string;
  publishedTime?: string;
}

interface FirecrawlScrapeData {
  markdown?: string;
  metadata?: FirecrawlMetadata;
}

interface FirecrawlScrapeResponse {
  success?: boolean;
  error?: string;
  data?: FirecrawlScrapeData;
}

interface FirecrawlErrorResponse {
  error?: string;
  details?: string;
}

function errorMessage(payload: FirecrawlErrorResponse): string {
  return payload.error ?? payload.details ?? "";
}

function markdownTitle(content: string): string {
  return content.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
}

function markdownHeadings(content: string): string[] {
  return [...content.matchAll(/^#{1,6}\s+(.+)$/gm)]
    .map((match) => match[1]?.trim() ?? "")
    .filter(Boolean)
    .slice(0, 50);
}

export class FirecrawlWebFetchProvider implements WebFetchProvider {
  readonly name = "firecrawl";

  constructor(
    private readonly apiKey = "",
    private readonly endpoint = "https://api.firecrawl.dev/v2/scrape",
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async fetch(
    url: string,
    options: WebFetchOptions = {}
  ): Promise<WebFetchResult> {
    const maxChars = Math.min(
      200_000,
      Math.max(1_000, options.maxChars ?? 40_000)
    );
    const headers: Record<string, string> = {
      "Content-Type": "application/json"
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        url,
        formats: ["markdown"],
        onlyMainContent: true
      }),
      signal: options.signal
    });
    const payload = (await response.json().catch(() => ({}))) as
      | FirecrawlScrapeResponse
      | FirecrawlErrorResponse;
    if (
      !response.ok ||
      (payload as FirecrawlScrapeResponse).success === false
    ) {
      const detail = errorMessage(payload as FirecrawlErrorResponse);
      throw new Error(
        `Firecrawl scrape HTTP ${response.status}${detail ? `: ${detail}` : ""}`
      );
    }
    const data = (payload as FirecrawlScrapeResponse).data;
    const content = data?.markdown ?? "";
    if (!content) {
      throw new Error("Firecrawl scrape returned no content");
    }
    const metadata = data?.metadata ?? {};
    return {
      provider: this.name,
      requestedUrl: url,
      finalUrl: metadata.sourceURL ?? metadata.url ?? url,
      status: metadata.statusCode ?? response.status,
      contentType: "text/markdown",
      title: metadata.title ?? markdownTitle(content),
      description: metadata.description ?? "",
      author: metadata.author ?? "",
      publishedAt: metadata.publishedTime ?? "",
      language: metadata.language ?? "",
      content: content.slice(0, maxChars),
      headings: markdownHeadings(content),
      links: [],
      images: [],
      contentLength: content.length,
      truncated: content.length > maxChars,
      fetchedAt: new Date().toISOString()
    };
  }
}