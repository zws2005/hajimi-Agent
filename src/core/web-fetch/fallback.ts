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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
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

export class FallbackWebFetchProvider implements WebFetchProvider {
  constructor(private readonly providers: readonly WebFetchProvider[]) {
    if (providers.length === 0) {
      throw new Error(
        "FallbackWebFetchProvider requires at least one provider"
      );
    }
  }

  get name(): string {
    return this.providers.map((provider) => provider.name).join(",");
  }

  async fetch(
    url: string,
    options: WebFetchOptions = {}
  ): Promise<WebFetchResult> {
    const failures: string[] = [];
    for (let index = 0; index < this.providers.length; index += 1) {
      if (options.signal?.aborted) throw abortedError(options.signal);
      const provider = this.providers[index]!;
      try {
        const result = await provider.fetch(url, options);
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
        return result;
      } catch (error) {
        if (options.signal?.aborted) throw abortedError(options.signal);
        if (isAbortError(error)) throw error;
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
