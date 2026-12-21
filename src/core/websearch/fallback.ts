import type {
  SearchCrossCheck,
  SearchOptions,
  SearchProvider,
  SearchResponse
} from "./types";

const DEFAULT_AUTO_CROSS_CHECK_MIN_RESULTS = 2;
const DEFAULT_CROSS_CHECK_LIMIT = 3;

const LOGIN_GATE_PATTERNS = [
  /请(?:先)?登录(?:后)?(?:查看|继续|浏览|阅读)/,
  /登录(?:后)?(?:查看|继续|浏览|阅读|展开)/,
  /sign\s*in\s+to\s+(?:continue|view|see)/i,
  /log\s*in\s+to\s+(?:continue|view|see)/i,
  /(?:must|need to)\s+(?:sign in|log in)/i
];

const INTERACTION_TERMS_PATTERN =
  /(赞同了回答|赞同了该回答|赞同|点赞|喜欢|收藏|回答|文章|视频|动态|评论|转发)/g;
const INTERACTION_TERM_TEST =
  /赞同|点赞|喜欢|收藏|回答|文章|视频|动态|评论|转发|获赞|高赞/;
const QUERY_NOISE_PATTERN =
  /知乎|微博|抖音|小红书|哔哩哔哩|b站|豆瓣|贴吧|京东|淘宝|天猫|github|youtube|油管|twitter|推特|zhihu|weibo|douyin|xiaohongshu|bilibili|douban|tieba|taobao|tmall|回答|赞同|获赞|高赞|点赞|喜欢|收藏|评论|转发|最高|最多|排行|排名|赞数|什么|如何|怎么|为什么|领域|涉及|哪些|哪个|？|\?/i;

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

function extractRawQuotedTerms(query: string): string[] {
  const terms: string[] = [];
  for (const pattern of QUOTE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(query)) !== null) {
      const term = match[1]?.trim();
      if (term && !terms.includes(term)) terms.push(term);
    }
  }
  return terms;
}

function extractFallbackEntity(query: string): string | undefined {
  const tokens = query
    .split(/\s+/)
    .map((token) => token.replace(/[，。,.!?！？:：;；"“”「」『』()（）]/g, ""))
    .filter(Boolean);
  for (const token of tokens) {
    if (token.length < 2 || token.length > 30) continue;
    if (/^site:/i.test(token) || /^\d+(?:\.\d+)?/.test(token)) continue;
    if (QUERY_NOISE_PATTERN.test(token)) continue;
    return token;
  }
  return undefined;
}

function buildSimplifiedQuery(
  query: string,
  constraints: QueryConstraints
): string | undefined {
  const rawQuoted = extractRawQuotedTerms(query);
  const entity =
    rawQuoted.find((term) => !INTERACTION_TERM_TEST.test(term)) ??
    rawQuoted[0] ??
    extractFallbackEntity(query);
  if (!entity) return undefined;

  let platformTerm = "";
  if (constraints.siteFilters.length === 0) {
    for (const rule of PLATFORM_RULES) {
      const match = query.match(rule.pattern);
      if (match) {
        platformTerm = match[0];
        break;
      }
    }
  }

  const interactionTerms: string[] = [];
  INTERACTION_TERMS_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INTERACTION_TERMS_PATTERN.exec(query)) !== null) {
    const term = match[1];
    if (term && !interactionTerms.includes(term)) interactionTerms.push(term);
  }
  if (
    /(?:获赞|高赞|赞数|最高赞|赞同|点赞)/.test(query) &&
    !interactionTerms.includes("赞同")
  ) {
    interactionTerms.unshift("赞同");
  }

  const pieces = [`"${entity}"`];
  for (const site of constraints.siteFilters) pieces.push(`site:${site}`);
  if (platformTerm && !pieces.some((piece) => piece.toLowerCase().includes(platformTerm.toLowerCase()))) {
    pieces.push(platformTerm);
  }
  for (const term of interactionTerms) {
    if (!pieces.includes(term)) pieces.push(term);
  }
  if (pieces.length < 2) return undefined;
  const simplified = pieces.join(" ").replace(/\s+/g, " ").trim();
  const original = query.replace(/\s+/g, " ").trim();
  if (!simplified || simplified.toLowerCase() === original.toLowerCase()) {
    return undefined;
  }
  return simplified;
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

function matchesHostGroupByUrl(url: string, group: readonly string[]): boolean {
  const host = resultHost(url);
  return group.some((expected) => hostMatches(host, expected));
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
  ): boolean => matchesHostGroupByUrl(result.url, group);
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

function isRestrictedResult(result: SearchResponse["results"][number]): boolean {
  const text = resultText(result);
  return LOGIN_GATE_PATTERNS.some((pattern) => pattern.test(text));
}

function areAllResultsRestricted(response: SearchResponse): boolean {
  return (
    response.results.length > 0 &&
    response.results.every((result) => isRestrictedResult(result))
  );
}

function arePlatformResultsRestricted(
  constraints: QueryConstraints,
  response: SearchResponse
): boolean {
  if (constraints.platformHosts.length === 0 || response.results.length === 0) {
    return false;
  }
  const platformResults = response.results.filter((result) =>
    constraints.platformHosts.some((group) =>
      matchesHostGroupByUrl(result.url, group)
    )
  );
  return (
    platformResults.length > 0 &&
    platformResults.every((result) => isRestrictedResult(result))
  );
}

function isLoginLimited(
  constraints: QueryConstraints,
  response: SearchResponse
): boolean {
  return (
    areAllResultsRestricted(response) ||
    arePlatformResultsRestricted(constraints, response)
  );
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
    let restrictedBest: { response: SearchResponse; index: number } | undefined;
    let pendingSimplifiedQuery: string | undefined;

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
      const providerQuery =
        index > 0 && pendingSimplifiedQuery ? pendingSimplifiedQuery : query;
      try {
        let response = await provider.search(providerQuery, options);
        if (
          providerQuery !== query &&
          (response.results.length === 0 ||
            isLoginLimited(constraints, response))
        ) {
          const originalResponse = await provider.search(query, options);
          if (
            originalResponse.results.length > 0 &&
            (!isLoginLimited(constraints, originalResponse) ||
              response.results.length === 0)
          ) {
            response = originalResponse;
          }
        }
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
            if (!isLast) {
              if (isLoginLimited(constraints, response)) {
                pendingSimplifiedQuery =
                  buildSimplifiedQuery(query, constraints) ??
                  pendingSimplifiedQuery;
              }
              continue;
            }
            if (bestEffort && bestEffort !== response) {
              return await finalize(bestEffort, bestEffortIndex);
            }
            return await finalize(response, index);
          }
          if (
            isLoginLimited(constraints, response) &&
            options.crossCheck !== true
          ) {
            restrictedBest ??= { response, index };
            if (!isLast) {
              pendingSimplifiedQuery = buildSimplifiedQuery(query, constraints);
              continue;
            }
            return restrictedBest.response;
          }
          return await finalize(response, index);
        }
        if (isLast) {
          if (bestEffort) {
            return await finalize(bestEffort, bestEffortIndex);
          }
          if (restrictedBest) {
            return restrictedBest.response;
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
        if (isLast && restrictedBest) {
          return restrictedBest.response;
        }
      }
    }
    throw new Error(`All search providers failed: ${failures.join("; ")}`);
  }

  private crossCheckReason(
    response: SearchResponse,
    options: SearchOptions
  ): "requested" | "few-results" | "restricted-results" | undefined {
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
    if (areAllResultsRestricted(response)) {
      return "restricted-results";
    }
    return undefined;
  }

  private async runCrossCheck(
    query: string,
    options: SearchOptions,
    primaryIndex: number,
    reason: "requested" | "few-results" | "restricted-results"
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
