import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fetchPage, HttpError, NonTextResponseError } from "./fetch";
import {
  EmptyWebPageError,
  normalizeCrawlUrl,
  resolveCrawlSource,
  type ResolvedCrawlSource,
  type CrawlSource,
  type CrawlSourceKind
} from "../sources";
import { WebFetchService } from "../core/web-fetch/service";
import type { WebFetchResult } from "../core/web-fetch/types";
import { normalizeText } from "../utils/normalize";
import type { CommentRecord } from "../comments/comment-types";
import type { RawWebPageRecord } from "./web-page-types";

export interface CrawlOptions {
  pages?: number;
  pageSize?: number;
  delayMs?: number;
  outputPath?: string;
  compact?: boolean;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
}

export interface CrawlResult<T> {
  items: T[];
  outputPath: string;
  malformedRows: number;
  sourceName: string;
  finalUrl?: string;
  pagesFetched: number;
}

export interface UrlCrawlResult {
  kind: CrawlSourceKind;
  requestedUrl: string;
  finalUrl?: string;
  title?: string;
  outputPath: string;
  rowCount: number;
  malformedRows: number;
  sourceName: string;
  preview?: string;
}

function report(options: CrawlOptions, message: string): void {
  if (options.onProgress) {
    options.onProgress(message);
  } else {
    console.log(message);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("crawl cancelled");
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("crawl cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function writeCrawlOutput<T>(
  source: CrawlSource<T>,
  items: readonly T[],
  outputPath: string,
  compact: boolean
): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.tmp`;
  await writeFile(temporaryPath, source.serialize(items, { compact }), "utf8");
  await rename(temporaryPath, outputPath);
}

function configuredWebFetchFallback(): boolean {
  const configured = process.env.WEB_FETCH_PROVIDER?.trim().toLowerCase();
  if (!configured) return false;
  return configured
    .split(",")
    .map((name) => name.trim())
    .some((name) => Boolean(name && name !== "http"));
}

function shouldRetryWithWebFetch(error: unknown): boolean {
  if (error instanceof NonTextResponseError || error instanceof EmptyWebPageError) {
    return true;
  }
  return (
    error instanceof HttpError &&
    (error.status === 403 || error.status === 429 || error.status >= 500)
  );
}

function webFetchResultToRecord(result: WebFetchResult): RawWebPageRecord {
  let siteName = "";
  try {
    siteName = new URL(result.finalUrl).hostname;
  } catch {
    // Keep siteName empty when the provider returns a malformed URL.
  }
  return {
    url: result.requestedUrl,
    finalUrl: result.finalUrl,
    title: normalizeText(result.title),
    description: normalizeText(result.description),
    siteName,
    author: normalizeText(result.author),
    publishedAt: normalizeText(result.publishedAt),
    language: normalizeText(result.language),
    canonicalUrl: result.finalUrl,
    content: result.content,
    headings: result.headings.map((text) => ({ level: 0, text })),
    links: result.links,
    ...(result.pagination?.length ? { pagination: result.pagination } : {}),
    ...(result.pageInfo ? { pageInfo: result.pageInfo } : {}),
    ...(result.breadcrumb?.length ? { breadcrumb: result.breadcrumb } : {}),
    images: result.images,
    extractor: result.provider,
    fetchedAt: result.fetchedAt
  };
}

export function createPageOutputPath(
  rawUrl: string,
  extension: "csv" | "json"
): string {
  const url = new URL(normalizeCrawlUrl(rawUrl));
  const timestamp = new Date().toISOString().replace(/[-:.]/g, "");
  const stem = `${url.hostname}${url.pathname}`
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return path.join(process.cwd(), "data", "pages", `${stem || "page"}-${timestamp}.${extension}`);
}

export async function crawlSource<T>(
  source: CrawlSource<T>,
  options: CrawlOptions = {}
): Promise<CrawlResult<T>> {
  throwIfAborted(options.signal);
  const pages = Math.min(
    source.maxPages,
    Math.max(1, options.pages ?? source.defaultPages ?? source.maxPages)
  );
  const pageSize = Math.max(1, options.pageSize ?? source.pageSize);
  const delayMs = Math.max(0, options.delayMs ?? 1_500);
  const defaultOutput = path.join(
    process.cwd(),
    "data",
    source.defaultFileName ?? "crawl-output.txt"
  );
  const outputPath = path.resolve(options.outputPath ?? defaultOutput);

  if (source.collect) {
    report(options, `[crawl] source: ${source.name} (browser/API collector)`);
    const collected = await source.collect({
      pages,
      pageSize,
      delayMs,
      onProgress: (message) => report(options, message),
      signal: options.signal
    });
    throwIfAborted(options.signal);
    if (collected.items.length === 0) {
      throw new Error(
        `No rows found by source "${source.name}"; the page may be blocked, require login, or its layout changed`
      );
    }
    await writeCrawlOutput(
      source,
      collected.items,
      outputPath,
      options.compact === true
    );
    report(options, `[crawl] wrote ${collected.items.length} rows to ${outputPath}`);
    return {
      items: collected.items,
      outputPath,
      malformedRows: collected.malformedRows,
      sourceName: source.name,
      finalUrl: collected.finalUrl,
      pagesFetched: collected.pagesFetched
    };
  }

  if (!source.buildPageUrl || !source.parsePage) {
    throw new Error(`source "${source.name}" has no paged parser or collector`);
  }

  const items: T[] = [];
  let malformedRows = 0;
  let finalUrl: string | undefined;
  let pagesFetched = 0;

  report(options, `[crawl] source: ${source.name} (${pages} pages, ${pageSize}/page)`);

  for (let pageIndex = 0; pageIndex < pages; pageIndex += 1) {
    throwIfAborted(options.signal);
    const url = source.buildPageUrl(pageIndex, pageSize);
    report(options, `[crawl] page ${pageIndex + 1}/${pages}: ${url}`);

    const fetched = await fetchPage(url, {
      headers: source.headers,
      signal: options.signal
    });
    throwIfAborted(options.signal);
    finalUrl ??= fetched.finalUrl;
    pagesFetched += 1;
    const parsed = source.parsePage(fetched.html, pageIndex * pageSize, {
      requestedUrl: url,
      finalUrl: fetched.finalUrl,
      status: fetched.status
    });
    malformedRows += parsed.malformedRows;

    if (parsed.items.length === 0) {
      if (source.stopOnEmptyPage) {
        report(options, `[crawl] page ${pageIndex + 1} is empty; stopping pagination`);
        break;
      }
      throw new Error(
        `No rows found by source "${source.name}" on page ${pageIndex + 1}; the page may be blocked or its layout changed`
      );
    }

    items.push(...parsed.items);
    report(options, `[crawl] parsed ${parsed.items.length} rows`);

    if (pageIndex < pages - 1 && delayMs > 0) {
      await wait(delayMs, options.signal);
    }
  }

  throwIfAborted(options.signal);
  await writeCrawlOutput(
    source,
    items,
    outputPath,
    options.compact === true
  );

  report(
    options,
    `[crawl] wrote ${items.length} rows to ${outputPath}` +
      (malformedRows > 0 ? ` (${malformedRows} malformed rows skipped)` : "")
  );

  return {
    items,
    outputPath,
    malformedRows,
    sourceName: source.name,
    finalUrl,
    pagesFetched
  };
}

function firstPagePreview(items: readonly unknown[]): { title?: string; preview?: string } {
  const first = items[0];
  if (!first || typeof first !== "object") return {};
  const record = first as Partial<RawWebPageRecord> &
    Partial<CommentRecord>;
  const previewSource =
    record.content || record.description || "";
  return {
    title: record.title || record.itemTitle,
    preview: previewSource ? previewSource.slice(0, 500) : undefined
  };
}

async function collectResolvedSource(
  resolved: ResolvedCrawlSource,
  options: CrawlOptions
): Promise<CrawlResult<unknown>> {
  switch (resolved.kind) {
    case "web-page":
      return crawlSource(resolved.source, options);
    case "jd-product-comments":
      return crawlSource(resolved.source, options);
    case "douyin-video-comments":
      return crawlSource(resolved.source, options);
    case "weibo-post-comments":
      return crawlSource(resolved.source, options);
    case "xiaohongshu-note-comments":
      return crawlSource(resolved.source, options);
    case "bilibili-video-comments":
      return crawlSource(resolved.source, options);
    case "zhihu-answer-comments":
      return crawlSource(resolved.source, options);
    case "kuaishou-video-comments":
      return crawlSource(resolved.source, options);
    case "douban-movie-comments":
      return crawlSource(resolved.source, options);
    case "movie-review-page":
      return crawlSource(resolved.source, options);
  }
}

/**
 * Crawl exactly one user-supplied URL. The source registry decides whether a
 * known site adapter or the generic page extractor should handle it.
 */
export async function crawlUrl(
  rawUrl: string,
  options: CrawlOptions = {}
): Promise<UrlCrawlResult> {
  throwIfAborted(options.signal);
  const resolved = resolveCrawlSource(rawUrl);
  const outputPath =
    options.outputPath ??
    createPageOutputPath(resolved.url, resolved.extension);
  let result: CrawlResult<unknown>;
  try {
    result = await collectResolvedSource(resolved, {
      ...options,
      outputPath
    });
  } catch (error) {
    if (
      resolved.kind !== "web-page" ||
      !configuredWebFetchFallback() ||
      !shouldRetryWithWebFetch(error)
    ) {
      throw error;
    }
    throwIfAborted(options.signal);
    report(options, "[crawl] native extraction failed; retrying with web_fetch provider");
    let fetched: WebFetchResult;
    try {
      fetched = await new WebFetchService().fetch(resolved.url, {
        maxChars: 200_000,
        signal: options.signal
      });
    } catch (fallbackError) {
      if (options.signal?.aborted) {
        throw new Error("crawl cancelled");
      }
      const original = error instanceof Error ? error.message : String(error);
      const fallback =
        fallbackError instanceof Error
          ? fallbackError.message
          : String(fallbackError);
      throw new Error(
        `原生抓取失败（${original}）；web_fetch 回退也失败（${fallback}）`
      );
    }
    throwIfAborted(options.signal);
    const record = webFetchResultToRecord(fetched);
    await writeCrawlOutput(
      resolved.source,
      [record],
      outputPath,
      options.compact === true
    );
    report(
      options,
      `[crawl] wrote 1 row to ${outputPath} (via ${fetched.provider})`
    );
    result = {
      items: [record],
      outputPath,
      malformedRows: 0,
      sourceName: `web-fetch:${fetched.provider}`,
      finalUrl: fetched.finalUrl,
      pagesFetched: 1
    };
  }
  const page = firstPagePreview(result.items);
  return {
    kind: resolved.kind,
    requestedUrl: resolved.url,
    finalUrl: result.finalUrl,
    title: page.title,
    outputPath: result.outputPath,
    rowCount: result.items.length,
    malformedRows: result.malformedRows,
    sourceName: result.sourceName,
    preview: page.preview
  };
}
