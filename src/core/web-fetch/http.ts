import { fetchPage } from "../../crawler/fetch";
import { parseWebPage } from "../../crawler/web-parser";
import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

const TABLE_CONTENT_MAX_CHARS = 16_000;

function isMarkdownTableLine(value: string): boolean {
  const line = value.trim();
  return line.startsWith("|") && line.endsWith("|");
}

function isMarkdownTableSeparator(value: string): boolean {
  return /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(value.trim());
}

function containsMarkdownTable(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (
      isMarkdownTableLine(lines[index]!) &&
      isMarkdownTableSeparator(lines[index + 1]!)
    ) {
      return true;
    }
  }
  return false;
}

function effectiveMaxChars(content: string, maxChars: number): number {
  if (!containsMarkdownTable(content)) return maxChars;
  return Math.min(200_000, Math.max(maxChars, TABLE_CONTENT_MAX_CHARS));
}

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
      const limit = effectiveMaxChars(content, maxChars);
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
        content: sliceAtLineBoundary(content, limit),
        headings: page.headings.slice(0, 50).map((heading) => heading.text),
        links: page.links.slice(0, 50),
        ...(page.pagination?.length
          ? { pagination: page.pagination.slice(0, 12) }
          : {}),
        ...(page.pageInfo ? { pageInfo: page.pageInfo } : {}),
        ...(page.breadcrumb?.length ? { breadcrumb: page.breadcrumb.slice(0, 8) } : {}),
        images: page.images.slice(0, 50),
        contentLength: content.length,
        truncated: content.length > limit,
        fetchedAt: page.fetchedAt
      };
    }

    const content = normalizeMultilineText(fetched.html);
    const limit = effectiveMaxChars(content, maxChars);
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
      content: sliceAtLineBoundary(content, limit),
      headings: [],
      links: [],
      images: [],
      contentLength: content.length,
      truncated: content.length > limit,
      fetchedAt: new Date().toISOString()
    };
  }
}
