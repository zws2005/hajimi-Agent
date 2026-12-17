import * as cheerio from "cheerio";
import { normalizeText } from "../utils/normalize";
import type {
  RawWebPageRecord,
  WebHeading,
  WebImage,
  WebLink
} from "./web-page-types";

const MAX_CONTENT_CHARS = 120_000;
const MAX_HEADINGS = 120;
const MAX_LINKS = 300;
const MAX_IMAGES = 120;

export interface WebPageProfile {
  id: string;
  label: string;
  matches(url: URL): boolean;
  contentSelectors: readonly string[];
}

const SITE_CHROME_TOKENS = new Set([
  "header",
  "site-header",
  "top-header",
  "header-top",
  "header-bar",
  "topbar",
  "top-bar",
  "main-top",
  "nav",
  "nav-ul",
  "nav-list",
  "nav-bar",
  "navbar",
  "navigation",
  "main-nav",
  "top-nav",
  "menu",
  "main-menu",
  "sub-menu",
  "menu-list",
  "sidebar",
  "side-bar",
  "sidebar-nav",
  "footer",
  "site-footer",
  "footer-content",
  "footer-nav",
  "breadcrumb",
  "breadcrumbs",
  "current-location",
  "crumb",
  "crumbs",
  "copyright"
]);

const PAGINATION_TEXT_PATTERN =
  /^(?:首页|第一页|上一页|上页|下一页|下页|尾页|末页|最后一页|<<?上一页|下一页>>?|«|»|‹|›|prev(?:ious)?|next|first|last|\d+)$/i;

const PAGINATION_CLASS_PATTERN =
  /(?:^|[-_])(?:page|pager|paging|pagination|paginate|first|prev|previous|next|last)(?:$|[-_])/i;

const CONTENT_PROFILES: readonly WebPageProfile[] = [
  {
    id: "wikipedia",
    label: "Wikipedia",
    matches: (url) => /(^|\.)wikipedia\.org$/i.test(url.hostname),
    contentSelectors: ["#mw-content-text", "main", "article"]
  },
  {
    id: "github",
    label: "GitHub",
    matches: (url) => url.hostname === "github.com" || url.hostname.endsWith(".github.com"),
    contentSelectors: ["#readme", "article", "main"]
  },
  {
    id: "generic",
    label: "通用网页",
    matches: () => true,
    contentSelectors: ["article", "main", "[role='main']", ".article-content", ".post-content"]
  }
];

export function detectWebPageProfile(url: URL): WebPageProfile {
  return CONTENT_PROFILES.find((profile) => profile.matches(url)) ?? CONTENT_PROFILES.at(-1)!;
}

function metaContent(
  $: cheerio.CheerioAPI,
  selectors: readonly string[]
): string {
  for (const selector of selectors) {
    const value = normalizeText($(selector).first().attr("content"));
    if (value) return value;
  }
  return "";
}

function absoluteUrl(value: string, baseUrl: string): string {
  if (!value) return "";
  try {
    const url = new URL(value, baseUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : "";
  } catch {
    return "";
  }
}

function extractContent(
  $: cheerio.CheerioAPI,
  profile: WebPageProfile
): string {
  let selected = $();
  for (const selector of [...profile.contentSelectors, "body"]) {
    const candidate = $(selector).first();
    if (candidate.length > 0) {
      selected = candidate;
      break;
    }
  }

  if (selected.length === 0) {
    return "";
  }

  const root = selected.clone();
  root
    .find("script, style, noscript, template, svg, canvas, iframe, form")
    .remove();
  root
    .find(
      [
        "nav, footer, aside, [aria-hidden='true'], .advertisement, .ads, .cookie, .sidebar",
        "[role='navigation'], [role='banner'], [role='contentinfo'], [role='complementary'], [role='search']"
      ].join(", ")
    )
    .remove();
  root.find("[class], [id]").each((_, element) => {
    const node = $(element);
    if (
      node.find("article, main, [role='main'], .article-content, .post-content")
        .length > 0
    ) {
      return;
    }
    const attributes = `${node.attr("class") ?? ""} ${node.attr("id") ?? ""}`;
    const normalizedAttributes = attributes.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
    const rawTokens = normalizedAttributes.split(/\s+/).filter(Boolean);
    const tokens = [
      ...rawTokens,
      ...rawTokens.flatMap((token) => token.split(/[^a-z0-9]+/)).filter(Boolean)
    ];
    if (tokens.some((token) => SITE_CHROME_TOKENS.has(token))) {
      node.remove();
    }
  });

  const blocks: string[] = [];
  const seen = new Set<string>();
  root.find("h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, td, th").each((_, element) => {
    const node = $(element);
    let text = normalizeText(node.text());
    if (/(?:\.{2,}|…)/.test(text)) {
      let expanded = false;
      node.find("a[title], [title]").each((__, titled) => {
        if (expanded) return;
        const fullTitle = normalizeText($(titled).attr("title"));
        const shortText = normalizeText($(titled).text());
        if (!fullTitle || fullTitle === shortText) return;
        if (shortText && text.includes(shortText)) {
          text = normalizeText(text.replace(shortText, fullTitle));
          expanded = true;
          return;
        }
        const prefix = shortText.replace(/(?:\.{2,}|…)+\s*$/, "");
        const start = prefix ? text.indexOf(prefix) : -1;
        if (start >= 0) {
          let end = start + prefix.length;
          while (end < text.length && /[.…]/.test(text[end]!)) end += 1;
          text = normalizeText(text.slice(0, start) + fullTitle + text.slice(end));
          expanded = true;
        }
      });
    }
    if (text.length < 2 || seen.has(text)) return;
    seen.add(text);
    blocks.push(text);
  });

  let content = blocks.join("\n\n");
  if (!content) {
    content = normalizeText(root.text());
  }
  return content.slice(0, MAX_CONTENT_CHARS);
}


function extractBreadcrumb(
  $: cheerio.CheerioAPI,
  baseUrl: string
): WebLink[] {
  const container = $(
    "[class*='breadcrumb'], [class*='current-location'], [id*='breadcrumb'], .location-path, .position"
  ).first();
  if (container.length === 0) return [];
  const breadcrumb: WebLink[] = [];
  const seen = new Set<string>();
  container.find("a[href]").each((_, element) => {
    if (breadcrumb.length >= 8) return;
    const $link = $(element);
    const text = normalizeText($link.text());
    const url = absoluteUrl(normalizeText($link.attr("href")), baseUrl);
    if (!text || !url || seen.has(url)) return;
    seen.add(url);
    breadcrumb.push({ text, url });
  });
  return breadcrumb;
}

function extractPagination(
  $: cheerio.CheerioAPI,
  baseUrl: string
): WebLink[] {
  const pagination: WebLink[] = [];
  const seen = new Set<string>();
  $("a[href]").each((_, element) => {
    if (pagination.length >= 12) return;
    const $link = $(element);
    const href = normalizeText($link.attr("href"));
    if (!href || /^(?:#|javascript:|mailto:)/i.test(href)) return;
    const label =
      normalizeText($link.text()) ||
      normalizeText($link.attr("aria-label")) ||
      normalizeText($link.attr("title"));
    const classAndId = [
      normalizeText($link.attr("class")),
      normalizeText($link.attr("id")),
      normalizeText($link.attr("rel"))
    ]
      .filter(Boolean)
      .join(" ");
    let ancestorMatches = false;
    let parent = $link.parent();
    for (let depth = 0; depth < 3 && parent.length > 0; depth += 1) {
      const marker = `${parent.attr("class") ?? ""} ${parent.attr("id") ?? ""}`;
      if (PAGINATION_CLASS_PATTERN.test(marker)) {
        ancestorMatches = true;
        break;
      }
      parent = parent.parent();
    }
    if (
      !PAGINATION_TEXT_PATTERN.test(label) &&
      !PAGINATION_CLASS_PATTERN.test(classAndId) &&
      !ancestorMatches
    ) {
      return;
    }
    const url = absoluteUrl(href, baseUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    pagination.push({ text: label, url });
  });
  return pagination;
}

/**
 * Extract the fields needed by 哈吉米-Agent from an arbitrary HTML page.
 * Site-specific parsing can still be added as a CrawlSource when a page needs
 * a stricter schema or pagination contract.
 */
export function parseWebPage(
  html: string,
  requestedUrl: string,
  options: {
    finalUrl?: string;
    fetchedAt?: string;
    profile?: WebPageProfile;
  } = {}
): RawWebPageRecord {
  const finalUrl = options.finalUrl || requestedUrl;
  const $ = cheerio.load(html);
  const url = new URL(finalUrl);
  const profile = options.profile ?? detectWebPageProfile(url);
  const content = extractContent($, profile);

  const title =
    metaContent($, [
      "meta[property='og:title']",
      "meta[name='twitter:title']",
      "meta[name='title']"
    ]) ||
    normalizeText($("h1").first().text()) ||
    normalizeText($("title").text());
  const description = metaContent($, [
    "meta[property='og:description']",
    "meta[name='twitter:description']",
    "meta[name='description']"
  ]);
  const siteName =
    metaContent($, ["meta[property='og:site_name']", "meta[name='application-name']"]) ||
    url.hostname;
  const author = metaContent($, [
    "meta[name='author']",
    "meta[property='article:author']",
    "meta[name='byl']"
  ]);
  const publishedAt = metaContent($, [
    "meta[property='article:published_time']",
    "meta[name='date']",
    "meta[name='publishdate']",
    "meta[name='pubdate']"
  ]);
  const language =
    normalizeText($("html").attr("lang")) ||
    metaContent($, ["meta[property='og:locale']"]);
  const canonicalUrl = absoluteUrl(
    normalizeText($("link[rel='canonical']").first().attr("href")),
    finalUrl
  );

  const headings: WebHeading[] = [];
  $("h1, h2, h3, h4, h5, h6").each((_, element) => {
    if (headings.length >= MAX_HEADINGS) return;
    const text = normalizeText($(element).text());
    if (!text) return;
    headings.push({
      level: Number($(element).prop("tagName")?.slice(1) ?? 1),
      text
    });
  });

  const links: WebLink[] = [];
  const seenLinks = new Set<string>();
  $("a[href]").each((_, element) => {
    if (links.length >= MAX_LINKS) return;
    const resolved = absoluteUrl(normalizeText($(element).attr("href")), finalUrl);
    if (!resolved || seenLinks.has(resolved)) return;
    seenLinks.add(resolved);
    links.push({ text: normalizeText($(element).text()), url: resolved });
  });
  const pagination = extractPagination($, finalUrl);
  const breadcrumb = extractBreadcrumb($, finalUrl);

  const images: WebImage[] = [];
  const seenImages = new Set<string>();
  const resolveImageUrl = (raw: string | undefined): string => {
    const value = normalizeText(raw);
    if (!value) return "";
    if (value.startsWith("data:image/")) {
      if (value.startsWith("data:image/svg") || value.length > 500_000) return "";
      return value;
    }
    return absoluteUrl(value, finalUrl);
  };
  const imageAttributes = [
    "data-src",
    "data-original",
    "data-lazy-src",
    "data-actualsrc",
    "src"
  ];
  $("img[src], img[data-src], img[data-original], img[data-lazy-src], img[data-actualsrc], img[srcset], img[data-srcset]").each((_, element) => {
    if (images.length >= MAX_IMAGES) return;
    const $image = $(element);
    let resolved = "";
    for (const attribute of imageAttributes) {
      resolved = resolveImageUrl($image.attr(attribute));
      if (resolved) break;
    }
    if (!resolved) {
      const srcset = normalizeText(
        $image.attr("srcset") ?? $image.attr("data-srcset")
      );
      for (const candidate of srcset.split(",").reverse()) {
        resolved = resolveImageUrl(candidate.trim().split(/\s+/)[0]);
        if (resolved) break;
      }
    }
    if (!resolved || seenImages.has(resolved)) return;
    seenImages.add(resolved);
    images.push({ alt: normalizeText($image.attr("alt")), url: resolved });
  });

  return {
    url: requestedUrl,
    finalUrl,
    title,
    description,
    siteName,
    author,
    publishedAt,
    language,
    canonicalUrl,
    content,
    headings,
    links,
    pagination,
    breadcrumb,
    images,
    extractor: profile.id,
    fetchedAt: options.fetchedAt ?? new Date().toISOString()
  };
}
