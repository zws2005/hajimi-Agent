import * as cheerio from "cheerio";
import { normalizeText } from "../../utils/normalize";
import type { SearchOptions, SearchProvider, SearchResponse, SearchResult } from "./types";

const DEFAULT_ENDPOINT = "https://www.so.com/s";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

function resolveHttpUrl(raw: string | undefined, base: string): string {
  const value = normalizeText(raw);
  if (!value) return "";
  try {
    const url = new URL(value, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

export class SoSearchProvider implements SearchProvider {
  readonly name = "so";

  constructor(
    private readonly endpoint = DEFAULT_ENDPOINT,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
  ) {}

  async search(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
    const limit = Math.max(1, Math.min(10, options.limit ?? 5));
    const url = new URL(this.endpoint);
    url.searchParams.set("q", query);

    const response = await this.fetchWithTimeout(url, options.signal);
    if (!response.ok) {
      throw new Error(`So search HTTP ${response.status}`);
    }

    const $ = cheerio.load(await response.text());
    const results: SearchResult[] = [];
    $(".res-list").each((_index, element) => {
      if (results.length >= limit) return;
      const item = $(element);
      const link = item.find("h3 a[href]").first();
      const title = normalizeText(link.text() || item.find("h3").first().text());
      const href =
        resolveHttpUrl(link.attr("data-mdurl"), url.toString()) ||
        resolveHttpUrl(link.attr("href"), url.toString());
      if (!title || !href) return;
      const snippet = normalizeText(
        item.find(".res-desc").first().text() ||
          item.find(".res-list-summary").first().text() ||
          item.find(".mh-desc").first().text() ||
          item.find(".g-txt-inner").first().text()
      );
      results.push({ title, url: href, snippet });
    });

    return { query, provider: this.name, results };
  }

  private async fetchWithTimeout(
    url: URL,
    signal?: AbortSignal
  ): Promise<Response> {
    if (signal?.aborted) throw abortError(signal.reason);

    const controller = new AbortController();
    const timeoutMs = Math.max(1, this.requestTimeoutMs);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return await this.fetchImpl(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7"
        },
        signal: controller.signal
      });
    } catch (error) {
      if (timedOut) {
        throw new Error(`So search timed out after ${timeoutMs}ms`);
      }
      if (signal?.aborted) throw abortError(signal.reason);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
