import { createHash } from "node:crypto";

export type PageQualityKind =
  | "ok"
  | "login"
  | "captcha"
  | "empty"
  | "navigation"
  | "error";

export type SourceTier =
  | "official"
  | "primary"
  | "secondary"
  | "ugc"
  | "unknown";

export interface PageQualityAssessment {
  kind: PageQualityKind;
  reason: string;
  retryable: boolean;
}

const STRONG_CHALLENGE_PATTERNS: readonly RegExp[] = [
  /请完成.{0,8}(?:安全|人机|滑块|滑动)?验证|拖动滑块|滑动验证|滑块验证|人机验证/i,
  /verify (?:that )?you are (?:a )?human|checking your browser|just a moment|attention required|access denied|request blocked|unusual traffic/i,
  /enable javascript and cookies|please enable cookies|javascript is required|you need to enable javascript/i,
  /before you continue to youtube/i
];

const CONTEXT_CHALLENGE_PATTERNS: readonly RegExp[] = [/安全验证|验证码|captcha/i];

const LOGIN_WALL_PATTERNS: readonly RegExp[] = [
  /登录后(?:查看|可见|继续|使用|可查看|即可|解锁)|请先登录|登录即可|扫码登录|账号登录|密码登录/i,
  /sign in to continue|sign in to confirm|sign in to view|log in to continue|log in to view|you must be logged in|login required/i
];

const CAPTCHA_TITLE_PATTERN =
  /^(?:安全验证|人机验证|验证码|just a moment|access denied|attention required|before you continue|verify you are human)(?:\s*[-_|–—:：].*)?$/i;

const LOGIN_TITLE_PATTERN =
  /^(?:(?:用户|账号|会员)?(?:登录|登陆)|sign\s*in|log\s*in)(?:\s*[-_|–—:：].*)?$/i;

const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\([^)]*\)/g;
const MARKDOWN_LINK_PATTERN = /\[[^\]]*\]\([^)]*\)/g;
const URL_PATTERN = /https?:\/\/[^\s)\]]+/g;
const MARKDOWN_TABLE_PATTERN =
  /(?:^|\n)[ \t]*\|[^\n]*\|[ \t]*\n[ \t]*\|(?:[ \t]*:?-{2,}[ \t]*\|)+/;

const OFFICIAL_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)gov(?:\.[a-z]{2})?$/i,
  /(?:^|\.)mil(?:\.[a-z]{2})?$/i,
  /(?:^|\.)edu(?:\.[a-z]{2})?$/i,
  /(?:^|\.)ac\.[a-z]{2}$/i,
  /(?:^|\.)int$/i,
  /(?:^|\.)go\.jp$/i,
  /(?:^|\.)gouv\.[a-z]{2}$/i,
  /(?:^|\.)gob\.[a-z]{2}$/i,
  /(?:^|\.)gc\.ca$/i,
  /(?:^|\.)europa\.eu$/i,
  /(?:^|\.)un\.org$/i
];

const UGC_HOST_SUFFIXES: readonly string[] = [
  "zhihu.com",
  "weibo.com",
  "weibo.cn",
  "douyin.com",
  "xiaohongshu.com",
  "xhslink.com",
  "bilibili.com",
  "b23.tv",
  "douban.com",
  "tieba.baidu.com",
  "tiktok.com",
  "reddit.com",
  "quora.com",
  "twitter.com",
  "x.com",
  "facebook.com",
  "instagram.com",
  "threads.net",
  "pinterest.com",
  "youtube.com",
  "youtu.be",
  "linkedin.com",
  "medium.com",
  "substack.com",
  "blogspot.com",
  "wordpress.com",
  "fandom.com",
  "baijiahao.baidu.com",
  "toutiao.com",
  "zhidao.baidu.com",
  "wenku.baidu.com",
  "jianshu.com",
  "csdn.net",
  "360doc.com"
];

const SECONDARY_HOST_SUFFIXES: readonly string[] = [
  "wikipedia.org",
  "wikimedia.org",
  "baike.baidu.com",
  "baike.sogou.com",
  "baike.com",
  "britannica.com",
  "sohu.com",
  "sina.com.cn",
  "163.com",
  "qq.com",
  "ifeng.com",
  "thepaper.cn",
  "people.com.cn",
  "xinhuanet.com",
  "news.cn",
  "huanqiu.com",
  "chinanews.com.cn",
  "cctv.com"
];

const SOURCE_TIER_RANK: Record<SourceTier, number> = {
  official: 0,
  primary: 1,
  secondary: 2,
  ugc: 3,
  unknown: 4
};

function letterCount(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

function stripLinksAndUrls(content: string): string {
  return content
    .replace(MARKDOWN_IMAGE_PATTERN, " ")
    .replace(MARKDOWN_LINK_PATTERN, " ")
    .replace(URL_PATTERN, " ");
}

function hostnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function hostMatches(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export function canonicalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.+|gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
    }
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const params = [...url.searchParams.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    );
    const search = params.length
      ? `?${params.map(([key, value]) => `${key}=${value}`).join("&")}`
      : "";
    return `${url.protocol}//${url.host.toLowerCase()}${pathname}${search}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "");
  }
}

export function contentFingerprint(text: string): string {
  const normalized = text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[“”"'‘’]/g, "")
    .trim();
  if (!normalized) return "";
  return createHash("sha1").update(normalized).digest("hex").slice(0, 16);
}

export function classifySourceTier(url: string): SourceTier {
  const host = hostnameOf(url);
  if (!host) return "unknown";
  if (OFFICIAL_HOST_PATTERNS.some((pattern) => pattern.test(host))) {
    return "official";
  }
  if (UGC_HOST_SUFFIXES.some((suffix) => hostMatches(host, suffix))) {
    return "ugc";
  }
  if (SECONDARY_HOST_SUFFIXES.some((suffix) => hostMatches(host, suffix))) {
    return "secondary";
  }
  return "primary";
}

export function sourceTierRank(tier: SourceTier): number {
  return SOURCE_TIER_RANK[tier];
}

function isNavigationContent(content: string, proseLetters: number): boolean {
  const markdownLinks = content.match(/(?<!!)\[[^\]]*\]\([^)]*\)/g) ?? [];
  const linkOnlyLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) =>
      /^(?:[-*+]\s*)?(?:\d+\.\s*)?\[[^\]]*\]\([^)]*\)$/.test(line)
    ).length;
  if (
    markdownLinks.length >= 4 &&
    proseLetters < 120 &&
    proseLetters / Math.max(1, content.length) < 0.12
  ) {
    return true;
  }
  return linkOnlyLines >= 5 && proseLetters < 160;
}

export interface PageQualityInput {
  title?: string;
  url?: string;
  content?: string;
  status?: number;
}

export function classifyPageQuality(
  input: PageQualityInput
): PageQualityAssessment {
  const title = (input.title ?? "").replace(/\s+/g, " ").trim();
  const rawContent = input.content ?? "";
  const content = rawContent.replace(/\s+/g, " ").trim();
  const status = input.status ?? 200;

  if (status >= 400) {
    return {
      kind: status === 403 || status === 429 ? "captcha" : "error",
      reason: `HTTP ${status}`,
      retryable: true
    };
  }
  if (
    (CAPTCHA_TITLE_PATTERN.test(title) || CAPTCHA_TITLE_PATTERN.test(content.slice(0, 80))) &&
    content.length < 1_500
  ) {
    return {
      kind: "captcha",
      reason: "验证码或访问拦截页面",
      retryable: true
    };
  }
  if (
    content.length < 2_000 &&
    STRONG_CHALLENGE_PATTERNS.some((pattern) => pattern.test(content))
  ) {
    return {
      kind: "captcha",
      reason: "验证码或访问拦截页面",
      retryable: true
    };
  }
  if (
    content.length < 500 &&
    CONTEXT_CHALLENGE_PATTERNS.some((pattern) => pattern.test(content))
  ) {
    return {
      kind: "captcha",
      reason: "验证码或访问拦截页面",
      retryable: true
    };
  }
  if (
    (LOGIN_TITLE_PATTERN.test(title) || LOGIN_TITLE_PATTERN.test(content.slice(0, 80))) &&
    content.length < 1_500
  ) {
    return {
      kind: "login",
      reason: "登录页或登录墙",
      retryable: true
    };
  }
  if (
    content.length < 1_200 &&
    LOGIN_WALL_PATTERNS.some((pattern) => pattern.test(content))
  ) {
    return {
      kind: "login",
      reason: "登录页或登录墙",
      retryable: true
    };
  }

  const normalizedContent = rawContent.replace(/\r\n?/g, "\n").trim();
  if (MARKDOWN_TABLE_PATTERN.test(normalizedContent)) {
    return { kind: "ok", reason: "", retryable: false };
  }
  const withoutLinks = stripLinksAndUrls(normalizedContent);
  const proseLetters = letterCount(withoutLinks);
  if (normalizedContent && isNavigationContent(normalizedContent, proseLetters)) {
    return {
      kind: "navigation",
      reason: "导航页或目录页",
      retryable: true
    };
  }
  if (!normalizedContent || (proseLetters < 24 && normalizedContent.length < 600)) {
    return {
      kind: "empty",
      reason: "空壳页或几乎没有正文",
      retryable: true
    };
  }
  return { kind: "ok", reason: "", retryable: false };
}

export function qualityGuidance(kind: PageQualityKind): string {
  switch (kind) {
    case "login":
      return "检测到登录页或登录墙，未包含目标正文；不要据此作答，请更换查询词或改用其他来源，不要重复抓取同一 URL。";
    case "captcha":
      return "检测到验证码或访问拦截页，未包含目标正文；请更换查询词或改用其他来源，不要重复抓取同一 URL。";
    case "empty":
      return "检测到空壳页，几乎没有正文；请更换查询词或改用其他来源，不要重复抓取同一 URL。";
    case "navigation":
      return "检测到导航页或目录页，以栏目链接为主；不要在该页继续计数，请改用具体内容页、调整查询词或换来源。";
    case "error":
      return "页面抓取失败或返回错误状态；请更换查询词或改用其他来源。";
    default:
      return "";
  }
}

export interface SearchResultQualityInput {
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
}

/** Search snippets only expose restriction pages reliably; empty/nav checks need full content. */
export function classifySearchResultQuality(
  input: SearchResultQualityInput
): PageQualityAssessment {
  const title = (input.title ?? "").replace(/\s+/g, " ").trim();
  const body = [input.snippet, input.summary, input.content]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (
    CAPTCHA_TITLE_PATTERN.test(title) ||
    STRONG_CHALLENGE_PATTERNS.some((pattern) => pattern.test(title) || pattern.test(body))
  ) {
    return {
      kind: "captcha",
      reason: "搜索结果指向验证码或访问拦截页",
      retryable: true
    };
  }
  if (
    LOGIN_TITLE_PATTERN.test(title) ||
    LOGIN_WALL_PATTERNS.some((pattern) => pattern.test(title) || pattern.test(body))
  ) {
    return {
      kind: "login",
      reason: "搜索结果指向登录页或登录墙",
      retryable: true
    };
  }
  return { kind: "ok", reason: "", retryable: false };
}
