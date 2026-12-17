import type {
  SearchCrossCheck,
  SearchOptions,
  SearchProvider,
  SearchResponse
} from "./types";

const DEFAULT_AUTO_CROSS_CHECK_MIN_RESULTS = 2;
const DEFAULT_CROSS_CHECK_LIMIT = 3;

const QUOTE_PATTERNS = [
  /"([^"\n]+)"/g,
  /“([^”\n]+)”/g,
  /「([^」\n]+)」/g,
  /『([^』\n]+)』/g
];

const PLATFORM_RULES: ReadonlyArray<{
  pattern: RegExp;
  hosts: readonly string[];
}> = [
  { pattern: /知乎|zhihu/i, hosts: ["zhihu.com"] },
  { pattern: /微博|weibo/i, hosts: ["weibo.com", "weibo.cn"] },
  { pattern: /抖音|douyin/i, hosts: ["douyin.com"] },
  { pattern: /小红书|xiaohongshu|rednote/i, hosts: ["xiaohongshu.com", "xhslink.com"] },
  { pattern: /哔哩哔哩|b站|bilibili/i, hosts: ["bilibili.com", "b23.tv"] },
  { pattern: /豆瓣|douban/i, hosts: ["douban.com"] },
  { pattern: /贴吧|tieba/i, hosts: ["tieba.baidu.com"] },
  { pattern: /京东|jingdong|jd\.com/i, hosts: ["jd.com", "3.cn"] },
  { pattern: /淘宝|taobao/i, hosts: ["taobao.com", "tb.cn"] },
  { pattern: /天猫|tmall/i, hosts: ["tmall.com"] },
  { pattern: /github/i, hosts: ["github.com"] },
  { pattern: /youtube|油管/i, hosts: ["youtube.com", "youtu.be"] },
  { pattern: /twitter|推特|x\.com/i, hosts: ["twitter.com", "x.com"] },
  { pattern: /微信公众号|公众号|wechat|weixin/i, hosts: ["mp.weixin.qq.com"] }
];

interface QueryConstraints {
  quotedTerms: string[];
  siteFilters: string[];
  platformHosts: readonly (readonly string[])[];
}

interface QueryCoverage {
  hasConstraints: boolean;
  satisfied: boolean;
  score: number;
}

function extractQuotedTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const pattern of QUOTE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(query)) !== null) {
      const term = match[1]?.trim().toLowerCase();
      if (term) terms.add(term);
    }
  }
  return [...terms];
}

function extractSiteFilters(query: string): string[] {
  const filters = new Set<string>();
  const pattern = /\bsite:([^\s"'“”「」『』]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(query)) !== null) {
    const host = match[1]
      ?.toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "")
      .replace(/^www\./, "");
    if (host) filters.add(host);
  }
  return [...filters];
}

function extractQueryConstraints(query: string): QueryConstraints {
  return {
    quotedTerms: extractQuotedTerms(query),
    siteFilters: extractSiteFilters(query),
    platformHosts: PLATFORM_RULES.filter((rule) => rule.pattern.test(query)).map(
      (rule) => rule.hosts
    )
  };
}

function resultHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function hostMatches(host: string, expected: string): boolean {
  return host === expected || host.endsWith(`.${expected}`);
}

function resultText(result: {
  title: string;
  url: string;
  snippet: string;
  summary?: string;
  content?: string;
}): string {
  return [result.title, result.url, result.snippet, result.summary, result.content]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

function evaluateCoverage(
  constraints: QueryConstraints,
  response: SearchResponse,
  options: SearchOptions
): QueryCoverage {
  const hostGroups = [
    ...constraints.siteFilters.map((site) => [site]),
    ...constraints.platformHosts
  ];
  const hasConstraints =
    constraints.quotedTerms.length > 0 || hostGroups.length > 0;
  if (!hasConstraints) return { hasConstraints, satisfied: true, score: 0 };

  const requestedLimit = Math.max(1, Math.floor(options.limit ?? 5));
  const minGroupMatches = Math.min(2, requestedLimit);
  const matchesHostGroup = (
    result: SearchResponse["results"][number],
    group: readonly string[]
  ): boolean => {
    const host = resultHost(result.url);
    return group.some((expected) => hostMatches(host, expected));
  };
  const matchesQuotedTerms = (
    result: SearchResponse["results"][number]
  ): boolean => {
    const text = resultText(result);
    return constraints.quotedTerms.every((term) => text.includes(term));
  };

  const fullMatches = response.results.filter(
    (result) =>
      hostGroups.every((group) => matchesHostGroup(result, group)) &&
      matchesQuotedTerms(result)
  ).length;
  let score = fullMatches * 100;
  for (const group of hostGroups) {
    score += response.results.filter((result) =>
      matchesHostGroup(result, group)
    ).length;
  }
  for (const term of constraints.quotedTerms) {
    score += response.results.filter((result) =>
      resultText(result).includes(term)
    ).length;
  }

  return {
    hasConstraints,
    satisfied: fullMatches >= minGroupMatches,
    score
  };
}

function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export interface FallbackSearchProviderOptions {
  /** Automatically cross-check when the primary response has fewer results than this. */
  autoCrossCheckMinResults?: number;
  /** Maximum results requested from the cross-check provider. */
  crossCheckLimit?: number;
}

export class FallbackSearchProvider implements SearchProvider {
  private readonly autoCrossCheckMinResults: number;
  private readonly crossCheckLimit: number;

  constructor(
    private readonly providers: readonly SearchProvider[],
    options: FallbackSearchProviderOptions = {}
  ) {
    if (providers.length === 0) {
      throw new Error("FallbackSearchProvider requires at least one provider");
    }
    this.autoCrossCheckMinResults = Math.max(
      0,
      Math.floor(
        options.autoCrossCheckMinResults ??
          DEFAULT_AUTO_CROSS_CHECK_MIN_RESULTS
      )
    );
    this.crossCheckLimit = Math.max(
      1,
      Math.floor(options.crossCheckLimit ?? DEFAULT_CROSS_CHECK_LIMIT)
    );
  }

  get name(): string {
    return this.providers.map((provider) => provider.name).join(",");
  }

  async search(
    query: string,
    options: SearchOptions = {}
  ): Promise<SearchResponse> {
    const failures: string[] = [];
    const constraints = extractQueryConstraints(query);
    let bestEffort: SearchResponse | undefined;
    let bestEffortIndex = -1;
    let bestEffortScore = -1;

    const finalize = async (
      response: SearchResponse,
      providerIndex: number
    ): Promise<SearchResponse> => {
      const reason = this.crossCheckReason(response, options);
      if (reason) {
        const crossCheck = await this.runCrossCheck(
          query,
          options,
          providerIndex,
          reason
        );
        if (crossCheck) return { ...response, crossCheck };
      }
      return response;
    };

    for (let index = 0; index < this.providers.length; index += 1) {
      if (options.signal?.aborted) throw abortedError(options.signal);
      const provider = this.providers[index]!;
      const isLast = index === this.providers.length - 1;
      try {
        const response = await provider.search(query, options);
        if (response.results.length > 0) {
          const coverage = evaluateCoverage(constraints, response, options);
          if (
            coverage.hasConstraints &&
            !coverage.satisfied &&
            options.crossCheck !== true
          ) {
            if (coverage.score > bestEffortScore) {
              bestEffort = response;
              bestEffortIndex = index;
              bestEffortScore = coverage.score;
            }
            if (!isLast) continue;
            if (bestEffort && bestEffort !== response) {
              return await finalize(bestEffort, bestEffortIndex);
            }
            return await finalize(response, index);
          }
          return await finalize(response, index);
        }
        if (isLast) {
          if (bestEffort) {
            return await finalize(bestEffort, bestEffortIndex);
          }
          return await finalize(response, index);
        }
        failures.push(`${provider.name}: no results`);
      } catch (error) {
        if (options.signal?.aborted) throw abortedError(options.signal);
        if (isAbortError(error)) throw error;
        failures.push(
          `${provider.name}: ${error instanceof Error ? error.message : String(error)}`
        );
        if (isLast && bestEffort) {
          return await finalize(bestEffort, bestEffortIndex);
        }
      }
    }
    throw new Error(`All search providers failed: ${failures.join("; ")}`);
  }

  private crossCheckReason(
    response: SearchResponse,
    options: SearchOptions
  ): "requested" | "few-results" | undefined {
    if (this.providers.length < 2) return undefined;
    if (options.crossCheck === true) return "requested";
    const requestedLimit = options.limit ?? 5;
    if (
      this.autoCrossCheckMinResults > 0 &&
      response.results.length <
        Math.min(this.autoCrossCheckMinResults, requestedLimit)
    ) {
      return "few-results";
    }
    return undefined;
  }

  private async runCrossCheck(
    query: string,
    options: SearchOptions,
    primaryIndex: number,
    reason: "requested" | "few-results"
  ): Promise<SearchCrossCheck | undefined> {
    const after = this.providers.slice(primaryIndex + 1);
    const candidates =
      reason === "requested"
        ? [...after, ...this.providers.slice(0, primaryIndex)]
        : after;
    if (candidates.length === 0) return undefined;

    const failures: string[] = [];
    const crossCheckOptions: SearchOptions = {
      ...options,
      limit: Math.min(options.limit ?? 5, this.crossCheckLimit),
      crossCheck: false
    };
    for (const provider of candidates) {
      if (options.signal?.aborted) throw abortedError(options.signal);
      try {
        const response = await provider.search(query, crossCheckOptions);
        if (response.results.length > 0) {
          return {
            provider: response.provider || provider.name,
            results: response.results,
            reason
          };
        }
        failures.push(`${provider.name}: no results`);
      } catch (error) {
        if (options.signal?.aborted) throw abortedError(options.signal);
        if (isAbortError(error)) throw error;
        failures.push(
          `${provider.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (reason !== "requested") return undefined;
    return {
      provider: candidates.map((provider) => provider.name).join(","),
      results: [],
      reason,
      error: failures.join("; ")
    };
  }
}
