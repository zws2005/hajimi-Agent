import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page
} from "playwright-core";
import { findBrowserExecutable, parseCookieHeader } from "../../comments/browser";
import {
  getLoginSite,
  resolveSiteAuth,
  type LoginSiteId,
  type SiteAuth
} from "../../auth/site-login";
import { parseWebPage } from "../../crawler/web-parser";
import { buildBrowserNetworkOptions } from "../../utils/browser-network";
import { normalizeText } from "../../utils/normalize";
import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const DEFAULT_TIMEOUT_MS = 18_000;
const LOGIN_SITE_IDS: readonly LoginSiteId[] = [
  "douyin",
  "weibo",
  "xiaohongshu",
  "bilibili",
  "zhihu",
  "kuaishou",
  "jd"
];

function boundedMaxChars(value: number | undefined): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 40_000;
  return Math.min(200_000, Math.max(1_000, Math.trunc(parsed)));
}

function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function cleanRenderedText(value: string): string {
  return value
    .replace(/ /g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function resolveSiteAuthForUrl(url: string): SiteAuth | undefined {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
    for (const id of LOGIN_SITE_IDS) {
      const site = getLoginSite(id);
      const loginHost = new URL(site.loginUrl).hostname
        .replace(/^www\./i, "")
        .toLowerCase();
      const parts = loginHost.split(".");
      const rootDomain = parts.length >= 2 ? parts.slice(-2).join(".") : loginHost;
      if (hostname === rootDomain || hostname.endsWith(`.${rootDomain}`)) {
        return resolveSiteAuth(site);
      }
    }
  } catch {
    // Invalid URLs are rejected before reaching the provider.
  }
  return undefined;
}

function chooseContent(
  renderedText: string,
  parsedContent: string,
  description: string
): string {
  if (parsedContent.trim().length >= 120) return parsedContent;
  return renderedText || parsedContent || description;
}

/**
 * Browser Provider backed by headless Chromium via playwright-core.
 *
 * It renders client-side JavaScript pages, reuses existing site login cookies
 * or storage state when available, and returns the rendered DOM metadata plus
 * visible page text. It is intended as a robust fallback for dynamic or
 * anti-bot pages rather than a site-specific scraper.
 */
export class BrowserWebFetchProvider implements WebFetchProvider {
  readonly name = "browser";

  async fetch(
    url: string,
    options: WebFetchOptions = {}
  ): Promise<WebFetchResult> {
    const signal = options.signal;
    if (signal?.aborted) throw abortedError(signal);
    const maxChars = boundedMaxChars(options.maxChars);
    const timeoutMs = Math.min(
      30_000,
      Math.max(3_000, Math.trunc(options.timeoutMs ?? DEFAULT_TIMEOUT_MS))
    );
    let browser: Browser | undefined;
    const closeOnAbort = (): void => {
      void browser?.close().catch(() => undefined);
    };
    signal?.addEventListener("abort", closeOnAbort, { once: true });
    let context: BrowserContext | undefined;
    let page: Page | undefined;
    const network = buildBrowserNetworkOptions();
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: findBrowserExecutable(),
        ...(network.proxy ? { proxy: network.proxy } : {}),
        args: [
          "--no-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-notifications",
          "--mute-audio",
          "--lang=zh-CN",
          "--disable-blink-features=AutomationControlled",
          "--js-flags=--max-old-space-size=384",
          ...network.launchArgs
        ]
      });
      if (signal?.aborted) throw abortedError(signal);
      const auth = resolveSiteAuthForUrl(url);
      context = await browser.newContext({
        userAgent: DESKTOP_UA,
        viewport: { width: 1366, height: 900 },
        locale: "zh-CN",
        extraHTTPHeaders: {
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
          ...(options.headers ?? {})
        },
        ...network.contextOptions,
        ...(auth?.storageState ? { storageState: auth.storageState } : {})
      });
      if (auth?.cookie) {
        await context.addCookies(parseCookieHeader(auth.cookie, url));
      }
      page = await context.newPage();
      let status = 0;
      let contentType = "text/html";
      try {
        const response = await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: timeoutMs
        });
        status = response?.status() ?? 0;
        const responseType = response?.headers()["content-type"];
        if (responseType) contentType = responseType;
      } catch (error) {
        if (signal?.aborted) throw abortedError(signal);
        if (page.url() === "about:blank") throw error;
      }
      if (!signal?.aborted) {
        await page
          .waitForLoadState("networkidle", {
            timeout: Math.min(2_500, Math.max(500, Math.floor(timeoutMs / 4)))
          })
          .catch(() => undefined);
      }
      if (!signal?.aborted) {
        await page.waitForTimeout(450).catch(() => undefined);
        await page
          .evaluate(() => window.scrollTo(0, document.body?.scrollHeight ?? 0))
          .catch(() => undefined);
        await page.waitForTimeout(350).catch(() => undefined);
      }
      if (signal?.aborted) throw abortedError(signal);
      const finalUrl = page.url() || url;
      const html = await page.content();
      const renderedText = cleanRenderedText(
        await page
          .evaluate(() => document.body?.innerText ?? "")
          .catch(() => "")
      );
      const parsed = parseWebPage(html, url, { finalUrl });
      const content = chooseContent(
        renderedText,
        parsed.content,
        parsed.description
      );
      return {
        provider: this.name,
        requestedUrl: url,
        finalUrl,
        status,
        contentType,
        title: parsed.title || normalizeText(renderedText.split("\n")[0]),
        description: parsed.description,
        author: parsed.author,
        publishedAt: parsed.publishedAt,
        language: parsed.language,
        content: content.slice(0, maxChars),
        headings: parsed.headings.slice(0, 50).map((heading) => heading.text),
        links: parsed.links.slice(0, 50),
        ...(parsed.pagination?.length
          ? { pagination: parsed.pagination.slice(0, 12) }
          : {}),
        ...(parsed.pageInfo ? { pageInfo: parsed.pageInfo } : {}),
        ...(parsed.breadcrumb?.length
          ? { breadcrumb: parsed.breadcrumb.slice(0, 8) }
          : {}),
        images: parsed.images.slice(0, 50),
        contentLength: content.length,
        truncated: content.length > maxChars,
        fetchedAt: parsed.fetchedAt
      };
    } finally {
      signal?.removeEventListener("abort", closeOnAbort);
      if (page && context && !signal?.aborted) {
        await page
          .evaluate(() => {
            window.stop();
          })
          .catch(() => undefined);
        try {
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setScriptExecutionDisabled", {
            value: true
          });
        } catch {
          // The page may already be closed or unreachable.
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await context?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
    }
  }
}
