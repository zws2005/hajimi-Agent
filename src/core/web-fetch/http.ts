import { fetchPage } from "../../crawler/fetch";
import { parseWebPage } from "../../crawler/web-parser";
import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

function boundedMaxChars(value: number | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 40_000;
  return Math.min(200_000, Math.max(1_000, Math.trunc(parsed)));
}

function normalizeMultilineText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function sliceAtLineBoundary(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const cut = value.slice(0, maxChars);
  const lastNewline = cut.lastIndexOf("\n");
  return lastNewline > maxChars * 0.8 ? cut.slice(0, lastNewline) : cut;
}

/**
 * HTTP Provider backed by the existing fetchPage implementation.
 *
 * It supports HTML, JSON, plain text, PDF text, Excel spreadsheet tables and
 * Word documents. Future providers can add browser rendering, caching or proxy
 * behavior without changing WebFetchService.
 */
export class HttpWebFetchProvider implements WebFetchProvider {
  readonly name = "http";

  async fetch(url: string, options: WebFetchOptions = {}): Promise<WebFetchResult> {
    const maxChars = boundedMaxChars(options.maxChars);
    const fetched = await fetchPage(url, {
      ...options,
      allowPdf: true,
      allowSpreadsheet: true,
      allowWord: true
    });
    const contentType = fetched.contentType.toLowerCase();
    const isHtml =
      contentType.includes("text/html") ||
      contentType.includes("application/xhtml+xml") ||
      (!contentType && /^\s*</.test(fetched.html));

    if (isHtml) {
      const page = parseWebPage(fetched.html, url, {
        finalUrl: fetched.finalUrl
      });
      const content = page.content || page.description;
      return {
        provider: this.name,
        requestedUrl: url,
        finalUrl: fetched.finalUrl,
        status: fetched.status,
        contentType: fetched.contentType,
        title: page.title,
        description: page.description,
        author: page.author,
        publishedAt: page.publishedAt,
        language: page.language,
        content: content.slice(0, maxChars),
        headings: page.headings.slice(0, 50).map((heading) => heading.text),
        links: page.links.slice(0, 50),
        ...(page.pagination?.length
          ? { pagination: page.pagination.slice(0, 12) }
          : {}),
        ...(page.pageInfo ? { pageInfo: page.pageInfo } : {}),
        ...(page.breadcrumb?.length ? { breadcrumb: page.breadcrumb.slice(0, 8) } : {}),
        images: page.images.slice(0, 50),
        contentLength: content.length,
        truncated: content.length > maxChars,
        fetchedAt: page.fetchedAt
      };
    }

    const content = normalizeMultilineText(fetched.html);
    return {
      provider: this.name,
      requestedUrl: url,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      contentType: fetched.contentType,
      title: "",
      description: "",
      author: "",
      publishedAt: "",
      language: "",
      content: sliceAtLineBoundary(content, maxChars),
      headings: [],
      links: [],
      images: [],
      contentLength: content.length,
      truncated: content.length > maxChars,
      fetchedAt: new Date().toISOString()
    };
  }
}
