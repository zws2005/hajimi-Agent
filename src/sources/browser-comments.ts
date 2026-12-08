import * as cheerio from "cheerio";
import type { Page } from "playwright-core";
import { commentsToCsv } from "../comments/comment-csv";
import type { CommentRecord, CommentSource } from "../comments/comment-types";
import { captureBrowserResponses } from "../comments/browser";
import { dedupeComments } from "../comments/common";
import {
  canLaunchInteractiveLogin,
  ensureSiteAuth,
  getLoginSite,
  interactiveLogin,
  type LoginSiteId,
  type SiteAuth
} from "../auth/site-login";
import type { CrawlSource } from "./types";

export interface BrowserCommentParseContext {
  itemId: string;
  itemUrl: string;
  title: string;
  fetchedAt: string;
}

export interface BrowserCommentSourceOptions {
  name: string;
  source: CommentSource;
  defaultFileName: string;
  loginSite: LoginSiteId;
  itemId: string;
  responsePatterns: readonly RegExp[];
  parse: (
    body: string,
    context: BrowserCommentParseContext
  ) => CommentRecord[];
  prepare?: (page: Page, pageIndex: number) => Promise<void>;
  mobile?: boolean;
  pageSize?: number;
  defaultPages?: number;
  maxPages?: number;
  waitForResponseMs?: number;
  errorMessage: string;
}

export function normalizeEpoch(value: unknown): string {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return typeof value === "string" ? value.trim() : "";
  }
  const milliseconds = number < 10_000_000_000 ? number * 1000 : number;
  return new Date(milliseconds).toISOString();
}

export function stripHtml(value: string): string {
  if (!value) return "";
  return cheerio
    .load(`<div>${value}</div>`)("div")
    .text()
    .replace(/\s+/g, " ")
    .trim();
}

export function extractPageTitle(html: string, suffix?: RegExp): string {
  const $ = cheerio.load(html);
  const title =
    $("meta[property='og:title']").attr("content")?.trim() ||
    $("title").text().trim() ||
    $("h1").first().text().trim();
  return suffix ? title.replace(suffix, "").trim() : title;
}

async function defaultPrepare(page: Page): Promise<void> {
  await page.evaluate(() => {
    const list = document.querySelector<HTMLElement>(
      '[data-e2e*="comment-list"], [class*="comment-list"], [class*="commentList"], .comments, #comments'
    );
    if (list) list.scrollTop = list.scrollHeight;
    window.scrollTo(0, document.body.scrollHeight);
  });
  await page.mouse.wheel(0, 1_200);
}

async function capture(
  url: string,
  options: BrowserCommentSourceOptions,
  auth: SiteAuth,
  pages: number,
  delayMs: number,
  onProgress?: (message: string) => void,
  signal?: AbortSignal
) {
  return captureBrowserResponses({
    url,
    responsePatterns: options.responsePatterns,
    pages,
    delayMs,
    cookie: auth.cookie,
    storageState: auth.storageState,
    mobile: options.mobile,
    waitForResponseMs: options.waitForResponseMs ?? 15_000,
    onProgress,
    signal,
    prepare: options.prepare ?? defaultPrepare
  });
}

function parseCaptured(
  captured: Awaited<ReturnType<typeof captureBrowserResponses>>,
  options: BrowserCommentSourceOptions,
  itemUrl: string,
  title: string
): { items: CommentRecord[]; malformedRows: number } {
  const fetchedAt = new Date().toISOString();
  const items: CommentRecord[] = [];
  let malformedRows = 0;
  for (const response of captured.responses) {
    try {
      items.push(
        ...options.parse(response.body, {
          itemId: options.itemId,
          itemUrl,
          title,
          fetchedAt
        })
      );
    } catch {
      malformedRows += 1;
    }
  }
  return { items, malformedRows };
}

export function createBrowserCommentSource(
  rawUrl: string,
  options: BrowserCommentSourceOptions
): CrawlSource<CommentRecord> {
  return {
    name: options.name,
    pageSize: options.pageSize ?? 20,
    defaultPages: options.defaultPages ?? 3,
    maxPages: options.maxPages ?? 30,
    defaultFileName: options.defaultFileName,
    stopOnEmptyPage: true,
    buildPageUrl() {
      return rawUrl;
    },
    parsePage() {
      throw new Error(`${options.name} 通过浏览器收集器解析`);
    },
    async collect(collectOptions) {
      const site = getLoginSite(options.loginSite);
      const loginOptions = {
        onProgress: collectOptions.onProgress,
        signal: collectOptions.signal
      };
      let auth = await ensureSiteAuth(site, loginOptions);
      const runCapture = async (currentAuth: SiteAuth) => {
        const captured = await capture(
          rawUrl,
          options,
          currentAuth,
          collectOptions.pages,
          collectOptions.delayMs,
          collectOptions.onProgress,
          collectOptions.signal
        );
        const title = extractPageTitle(captured.html);
        return {
          captured,
          title,
          ...parseCaptured(captured, options, rawUrl, title)
        };
      };

      let result = await runCapture(auth);
      if (
        result.items.length === 0 &&
        !auth.interactive &&
        canLaunchInteractiveLogin()
      ) {
        collectOptions.onProgress?.(
          `[login] 未获取到${site.displayName}评论，登录状态可能已失效，重新登录后重试`
        );
        const storageState = await interactiveLogin(site, loginOptions);
        auth = { storageState, interactive: true };
        result = await runCapture(auth);
      }

      const items = dedupeComments(result.items).slice(
        0,
        collectOptions.pages * collectOptions.pageSize
      );
      if (items.length === 0) {
        throw new Error(options.errorMessage);
      }
      return {
        items,
        malformedRows: result.malformedRows,
        pagesFetched: Math.min(
          collectOptions.pages,
          Math.max(1, result.captured.responses.length)
        ),
        finalUrl: result.captured.finalUrl
      };
    },
    serialize(items, serializeOptions) {
      return commentsToCsv(items, serializeOptions);
    }
  };
}