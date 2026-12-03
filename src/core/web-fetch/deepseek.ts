import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

interface DeepSeekFetchResponse {
  title?: string;
  content?: string;
}

interface DeepSeekErrorResponse {
  error?: { message?: string };
}

export class DeepSeekWebFetchProvider implements WebFetchProvider {
  readonly name = "deepseek";

  constructor(
    private readonly apiKey: string,
    private readonly endpoint = "https://api.deepseek.com/v1/tools/fetch",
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
      body: JSON.stringify({ url }),
      signal: options.signal
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as DeepSeekErrorResponse;
      const message = detail.error?.message ?? "";
      throw new Error(
        `DeepSeek fetch HTTP ${response.status}${message ? `: ${message}` : ""}`
      );
    }
    const data = (await response.json()) as DeepSeekFetchResponse;
    const content = data.content ?? "";
    if (!content) {
      throw new Error("DeepSeek fetch returned empty content");
    }
    const maxChars = options.maxChars ?? 40_000;
    return {
      provider: this.name,
      requestedUrl: url,
      finalUrl: url,
      status: response.status,
      contentType: "text/markdown",
      title: data.title ?? "",
      description: "",
      author: "",
      publishedAt: "",
      language: "",
      content: content.slice(0, maxChars),
      headings: [],
      links: [],
      images: [],
      contentLength: content.length,
      truncated: content.length > maxChars,
      fetchedAt: new Date().toISOString()
    };
  }
}
