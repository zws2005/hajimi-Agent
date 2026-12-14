import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";
import type { WebImage, WebLink } from "../../crawler/web-page-types";

interface SerperScrapeImage {
  url?: string;
  src?: string;
  imageUrl?: string;
  link?: string;
  alt?: string;
  title?: string;
}

interface SerperScrapeLink {
  url?: string;
  href?: string;
  link?: string;
  text?: string;
  title?: string;
}

interface SerperScrapeResponse {
  text?: string;
  markdown?: string;
  metadata?: Record<string, unknown>;
  images?: Array<string | SerperScrapeImage>;
  links?: Array<string | SerperScrapeLink>;
  message?: string;
  statusCode?: number;
}

function metadataValue(
  metadata: Record<string, unknown>,
  keys: readonly string[]
): unknown {
  for (const key of keys) {
    const value = metadata[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function metadataString(
  metadata: Record<string, unknown>,
  keys: readonly string[]
): string {
  const value = metadataValue(metadata, keys);
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    const first = value.find(
      (item) => typeof item === "string" && item.trim()
    );
    if (typeof first === "string") return first.trim();
  }
  return "";
}

function metadataNumber(
  metadata: Record<string, unknown>,
  keys: readonly string[]
): number | undefined {
  const value = metadataValue(metadata, keys);
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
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

function absoluteUrl(value: string, base: string): string {
  try {
    return new URL(value, base).toString();
  } catch {
    return value;
  }
}

function normalizeImages(
  images: SerperScrapeResponse["images"],
  baseUrl: string
): WebImage[] {
  const output: WebImage[] = [];
  for (const item of images ?? []) {
    const url =
      typeof item === "string"
        ? item
        : item.url ?? item.src ?? item.imageUrl ?? item.link ?? "";
    if (!url || url.startsWith("data:")) continue;
    output.push({
      alt: typeof item === "string" ? "" : item.alt ?? item.title ?? "",
      url: absoluteUrl(url, baseUrl)
    });
    if (output.length >= 50) break;
  }
  return output;
}

function normalizeLinks(
  links: SerperScrapeResponse["links"],
  baseUrl: string
): WebLink[] {
  const output: WebLink[] = [];
  for (const item of links ?? []) {
    const url =
      typeof item === "string"
        ? item
        : item.url ?? item.href ?? item.link ?? "";
    if (!url) continue;
    output.push({
      text: typeof item === "string" ? "" : item.text ?? item.title ?? "",
      url: absoluteUrl(url, baseUrl)
    });
    if (output.length >= 50) break;
  }
  return output;
}

export class SerperWebFetchProvider implements WebFetchProvider {
  readonly name = "serper";

  constructor(
    private readonly apiKey: string,
    private readonly endpoint = "https://scrape.serper.dev",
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
    const response = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        "X-API-KEY": this.apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        url,
        includeMarkdown: true,
        includeImages: true,
        includeLinks: true
      }),
      signal: options.signal
    });
    const payload = (await response.json().catch(() => ({}))) as
      SerperScrapeResponse;
    if (
      !response.ok ||
      (typeof payload.statusCode === "number" && payload.statusCode >= 400)
    ) {
      throw new Error(
        `Serper scrape HTTP ${response.status}${payload.message ? `: ${payload.message}` : ""}`
      );
    }
    const markdown = payload.markdown ?? "";
    const text = payload.text ?? "";
    const content = markdown || text;
    if (!content) {
      throw new Error("Serper scrape returned no content");
    }
    const metadata =
      payload.metadata && typeof payload.metadata === "object"
        ? payload.metadata
        : {};
    const finalUrl =
      metadataString(metadata, [
        "sourceURL",
        "url",
        "canonical",
        "canonicalUrl",
        "og:url"
      ]) || url;
    return {
      provider: this.name,
      requestedUrl: url,
      finalUrl,
      status:
        metadataNumber(metadata, ["statusCode", "status"]) ?? response.status,
      contentType: markdown ? "text/markdown" : "text/plain",
      title:
        metadataString(metadata, ["title", "og:title", "twitter:title"]) ||
        markdownTitle(content),
      description: metadataString(metadata, [
        "description",
        "og:description",
        "twitter:description"
      ]),
      author: metadataString(metadata, [
        "author",
        "article:author",
        "og:article:author",
        "byline"
      ]),
      publishedAt: metadataString(metadata, [
        "publishedTime",
        "published_time",
        "article:published_time",
        "date",
        "pubdate"
      ]),
      language: metadataString(metadata, [
        "language",
        "lang",
        "og:locale"
      ]),
      content: content.slice(0, maxChars),
      headings: markdownHeadings(content),
      links: normalizeLinks(payload.links, finalUrl),
      images: normalizeImages(payload.images, finalUrl),
      contentLength: content.length,
      truncated: content.length > maxChars,
      fetchedAt: new Date().toISOString()
    };
  }
}
