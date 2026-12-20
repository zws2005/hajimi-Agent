import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

const STRONG_CHALLENGE_PATTERNS: readonly RegExp[] = [
  /请完成.{0,8}(?:安全|人机|滑块|滑动)?验证|拖动滑块|滑动验证|滑块验证|人机验证/i,
  /verify (?:that )?you are (?:a )?human|checking your browser|just a moment|attention required|access denied|request blocked|unusual traffic/i,
  /enable javascript and cookies|please enable cookies|javascript is required|you need to enable javascript/i,
  /before you continue to youtube/i
];

const CONTEXT_CHALLENGE_PATTERNS: readonly RegExp[] = [
  /安全验证|验证码|captcha/i
];

const LOGIN_WALL_PATTERNS: readonly RegExp[] = [
  /登录后(?:查看|可见|继续|使用|可查看|即可)|请先登录|登录即可|扫码登录/i,
  /sign in to continue|sign in to confirm|log in to continue|you must be logged in|login required/i
];

const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\([^)]*\)/g;
const MARKDOWN_LINK_PATTERN = /\[[^\]]*\]\([^)]*\)/g;
const URL_PATTERN = /https?:\/\/[^\s)\]]+/g;
const BOILERPLATE_PATTERNS: readonly RegExp[] = [
  /版权所有|all rights reserved|copyright\s*(?:©|\(c\))/i,
  /ICP备|公网安备/i,
  /(?:^|\s)地\s*址\s*[:：]/,
  /邮政编码|邮\s*编\s*[:：]/,
  /(?:联系电话|电\s*话|Tel)\s*[:：]?[^\n]{0,40}\d{3,}/i,
  /0\d{2,3}[-－—]\s?\d{7,8}/,
  /(?:邮\s*箱|E-?mail)\s*[:：]?[^\n]{0,60}@/i
];

function letterCount(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

function stripLinksAndUrls(content: string): string {
  return content
    .replace(MARKDOWN_IMAGE_PATTERN, " ")
    .replace(MARKDOWN_LINK_PATTERN, " ")
    .replace(URL_PATTERN, " ");
}

function isLowQualityExtractionResult(result: WebFetchResult): boolean {
  const content = result.content.trim();
  if (!content) return true;
  const withoutLinks = stripLinksAndUrls(content);
  const linkCount = (
    content.match(/!?\[[^\]]*\]\([^)]*\)/g) ?? []
  ).length;
  const proseLetters = letterCount(withoutLinks);
  if (
    linkCount >= 8 &&
    proseLetters < 120 &&
    proseLetters / Math.max(1, content.length) < 0.08
  ) {
    return true;
  }
  const boilerplateSignals = BOILERPLATE_PATTERNS.filter((pattern) =>
    pattern.test(content)
  ).length;
  if (boilerplateSignals >= 2 && content.length < 4_000) {
    const lines = stripLinksAndUrls(content)
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(
        (line) =>
          line.length > 0 &&
          !BOILERPLATE_PATTERNS.some((pattern) => pattern.test(line))
      );
    const remaining = [...new Set(lines)].join(" ").replace(/^#+\s*/gm, "");
    if (letterCount(remaining) < 120) return true;
  }
  return content.length < 600 && proseLetters < 24;
}

export function isBlockedOrChallengeResult(result: WebFetchResult): boolean {
  if (result.status >= 400) return true;
  const content = result.content.replace(/\s+/g, " ").trim();
  if (!content) return false;
  if (
    /^\s*(?:安全验证|人机验证|验证码|just a moment|access denied|attention required|before you continue)/i.test(
      result.title
    ) &&
    content.length < 1_500
  ) {
    return true;
  }
  if (
    content.length < 2_000 &&
    STRONG_CHALLENGE_PATTERNS.some((pattern) => pattern.test(content))
  ) {
    return true;
  }
  if (
    content.length < 500 &&
    CONTEXT_CHALLENGE_PATTERNS.some((pattern) => pattern.test(content))
  ) {
    return true;
  }
  if (
    content.length < 1_200 &&
    LOGIN_WALL_PATTERNS.some((pattern) => pattern.test(content))
  ) {
    return true;
  }
  return false;
}

const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 40_000;

export interface FallbackWebFetchProviderOptions {
  /** Maximum time spent on one provider before trying the next one. */
  providerTimeoutMs?: number;
  /** Maximum time spent across the whole fallback chain. */
  totalTimeoutMs?: number;
}

export class FallbackWebFetchProvider implements WebFetchProvider {
  private readonly providerTimeoutMs: number;
  private readonly totalTimeoutMs: number;

  constructor(
    private readonly providers: readonly WebFetchProvider[],
    options: FallbackWebFetchProviderOptions = {}
  ) {
    if (providers.length === 0) {
      throw new Error(
        "FallbackWebFetchProvider requires at least one provider"
      );
    }
    this.providerTimeoutMs = Math.max(
      1,
      Math.floor(options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS)
    );
    this.totalTimeoutMs = Math.max(
      1,
      Math.floor(options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS)
    );
  }

  get name(): string {
    return this.providers.map((provider) => provider.name).join(",");
  }

  private async fetchWithTimeout(
    provider: WebFetchProvider,
    url: string,
    options: WebFetchOptions,
    timeoutMs: number
  ): Promise<WebFetchResult> {
    const controller = new AbortController();
    const timeoutError = new Error(`timed out after ${timeoutMs}ms`);
    timeoutError.name = "TimeoutError";
    let timedOut = false;
    const abortFromParent = (): void => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) throw abortedError(options.signal);
    options.signal?.addEventListener("abort", abortFromParent, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(timeoutError);
        reject(timeoutError);
      }, timeoutMs);
    });
    timeoutPromise.catch(() => undefined);
    try {
      const fetchPromise = provider.fetch(url, {
        ...options,
        signal: controller.signal
      });
      fetchPromise.catch(() => undefined);
      return await Promise.race([fetchPromise, timeoutPromise]);
    } catch (error) {
      throw timedOut ? timeoutError : error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", abortFromParent);
    }
  }

  async fetch(
    url: string,
    options: WebFetchOptions = {}
  ): Promise<WebFetchResult> {
    const failures: string[] = [];
    const startedAt = Date.now();
    for (let index = 0; index < this.providers.length; index += 1) {
      if (options.signal?.aborted) throw abortedError(options.signal);
      const remainingMs =
        this.totalTimeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        failures.push("fallback chain: total timeout exceeded");
        break;
      }
      const provider = this.providers[index]!;
      try {
        const result = await this.fetchWithTimeout(
          provider,
          url,
          options,
          Math.min(this.providerTimeoutMs, remainingMs)
        );
        const isLast = index === this.providers.length - 1;
        if (isLast) return result;
        if (result.content.trim().length === 0) {
          failures.push(`${provider.name}: empty content`);
          continue;
        }
        if (isBlockedOrChallengeResult(result)) {
          failures.push(`${provider.name}: blocked or challenge page`);
          continue;
        }
        if (isLowQualityExtractionResult(result)) {
          failures.push(`${provider.name}: low-quality extraction`);
          continue;
        }
        return result;
      } catch (error) {
        if (options.signal?.aborted) throw abortedError(options.signal);
        failures.push(
          `${provider.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    throw new Error(
      `All web fetch providers failed: ${failures.join("; ")}`
    );
  }
}
