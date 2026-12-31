import * as cheerio from "cheerio";
import { normalizeText } from "../utils/normalize";
import type {
  RawWebPageRecord,
  WebHeading,
  WebImage,
  WebLink,
  WebPageInfo
} from "./web-page-types";

const MAX_CONTENT_CHARS = 120_000;
const MAX_HEADINGS = 120;
const MAX_LINKS = 300;
const MAX_IMAGES = 120;
const MAX_TABLES = 30;
const MAX_TABLE_CHARS = 60_000;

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

function extractNodeText(
  $: cheerio.CheerioAPI,
  node: cheerio.Cheerio<cheerio.Element>
): string {
  let text = normalizeText(node.text());
  if (!/(?:\.{2,}|…)/.test(text)) return text;
  let expanded = false;
  node.find("a[title], [title]").each((_, titled) => {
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
  return text;
}

function spanValue(raw: string | undefined, max: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return Math.min(parsed, max);
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function extractTableMarkdown(
  $: cheerio.CheerioAPI,
  $table: cheerio.Cheerio<cheerio.Element>
): string {
  if ($table.find("table").length > 0) return "";
  const owner = $table[0];
  const rows = $table
    .find("tr")
    .toArray()
    .filter((element) => {
      const closest = $(element).closest("table");
      return closest.length > 0 && closest[0] === owner;
    });
  if (rows.length < 2) return "";
  const grid: string[][] = [];
  const hasHeaderCell = rows.some(
    (row) => $(row).children("th").length > 0
  );
  let cellChars = 0;
  let cellCount = 0;
  let maxColumns = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    grid[rowIndex] ??= [];
    let column = 0;
    for (const cell of $(rows[rowIndex]!).children("td, th").toArray()) {
      while (grid[rowIndex]![column] !== undefined) column += 1;
      const $cell = $(cell);
      const text = escapeTableCell(extractNodeText($, $cell));
      cellChars += text.length;
      cellCount += 1;
      const rowSpan = spanValue($cell.attr("rowspan"), 200);
      const colSpan = spanValue($cell.attr("colspan"), 50);
      for (let dr = 0; dr < rowSpan; dr += 1) {
        grid[rowIndex + dr] ??= [];
        for (let dc = 0; dc < colSpan; dc += 1) {
          const targetColumn = column + dc;
          grid[rowIndex + dr]![targetColumn] ??=
            dc === 0 ? text : "";
        }
      }
      column += colSpan;
      maxColumns = Math.max(maxColumns, column);
    }
  }
  const matrix = grid
    .map((row) => {
      const width = Math.max(row.length, maxColumns);
      return Array.from({ length: width }, (_, index) => row[index] ?? "");
    })
    .filter((row) => row.some((cell) => cell.length > 0));
  if (matrix.length < 2 || maxColumns < 2) return "";
  if (!hasHeaderCell && cellCount > 0 && cellChars / cellCount > 800) {
    return "";
  }
  const formatRow = (row: readonly string[]): string =>
    `| ${row.join(" | ")} |`;
  const lines = [
    formatRow(matrix[0]!),
    `| ${Array.from({ length: matrix[0]!.length }, () => "---").join(" | ")} |`
  ];
  for (const row of matrix.slice(1)) {
    lines.push(formatRow(row));
  }
  const markdown = lines.join("\n");
  if (markdown.length <= MAX_TABLE_CHARS) return markdown;
  const kept: string[] = lines.slice(0, 2);
  let used = kept.join("\n").length;
  let omitted = 0;
  for (const line of lines.slice(2)) {
    if (used + line.length + 1 > MAX_TABLE_CHARS - 60) {
      omitted += 1;
      continue;
    }
    kept.push(line);
    used += line.length + 1;
  }
  if (omitted > 0) {
    kept.push(`\n[表格过长，另有 ${omitted} 行未显示]`);
  }
  return kept.join("\n");
}

function replaceTablesWithMarkdown(
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<cheerio.AnyNode>
): Map<string, string> {
  const tables = new Map<string, string>();
  let index = 0;
  root.find("table").each((_, element) => {
    if (tables.size >= MAX_TABLES) return;
    const $table = $(element);
    const markdown = extractTableMarkdown($, $table);
    if (!markdown) return;
    const key = `table-${index}`;
    index += 1;
    tables.set(key, markdown);
    $table.replaceWith(`<div data-hajimi-table="${key}"></div>`);
  });
  return tables;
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

  const tableMarkdown = replaceTablesWithMarkdown($, root);
  const blocks: string[] = [];
  const seen = new Set<string>();
  root
    .find("h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, td, th, [data-hajimi-table]")
    .each((_, element) => {
      const node = $(element);
      const tableKey = node.attr("data-hajimi-table");
      if (tableKey) {
        const markdown = tableMarkdown.get(tableKey);
        if (markdown) blocks.push(markdown);
        return;
      }
      const text = extractNodeText($, node);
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

function positiveInteger(text: string | undefined): number | undefined {
  const match = text?.match(/\d+/);
  if (!match) return undefined;
  const value = Number(match[0]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function findNavigationLink(
  $: cheerio.CheerioAPI,
  pagination: readonly WebLink[],
  baseUrl: string,
  labelPattern: RegExp,
  classPattern: RegExp
): string | undefined {
  for (const link of pagination) {
    if (labelPattern.test(link.text)) return link.url;
  }
  for (const element of $("a[href]").toArray()) {
    const $link = $(element);
    const href = normalizeText($link.attr("href"));
    if (!href || /^(?:#|javascript:|mailto:)/i.test(href)) continue;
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
    if (!labelPattern.test(label) && !classPattern.test(classAndId)) continue;
    const url = absoluteUrl(href, baseUrl);
    if (url) return url;
  }
  return undefined;
}

function deriveUrlTemplate(firstUrl: string, secondUrl: string, baseUrl: string): string | undefined {
  let first: URL;
  let second: URL;
  let base: URL;
  try {
    first = new URL(firstUrl);
    second = new URL(secondUrl);
    base = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (
    first.origin !== base.origin ||
    second.origin !== base.origin ||
    first.origin !== second.origin
  ) {
    return undefined;
  }
  const firstParts = first.href.split(/(\d+)/);
  const secondParts = second.href.split(/(\d+)/);
  if (firstParts.length !== secondParts.length) return undefined;
  for (let index = 0; index < firstParts.length; index += 2) {
    if (firstParts[index] !== secondParts[index]) return undefined;
  }
  const differing: number[] = [];
  for (let index = 1; index < firstParts.length; index += 2) {
    if (firstParts[index] !== secondParts[index]) differing.push(index);
  }
  if (differing.length !== 1 || firstParts[differing[0]!] === secondParts[differing[0]!]) {
    return undefined;
  }
  const parts = [...firstParts];
  parts[differing[0]!] = "{page}";
  return parts.join("");
}

function pageNumberFromTemplate(url: string | undefined, template: string | undefined): number | undefined {
  if (!url || !template) return undefined;
  const [prefix, suffix] = template.split("{page}");
  if (prefix === undefined || suffix === undefined) return undefined;
  if (!url.startsWith(prefix) || !url.endsWith(suffix)) return undefined;
  const middle = url.slice(prefix.length, url.length - suffix.length);
  if (middle === "") return 1;
  if (!/^\d+$/.test(middle)) return undefined;
  return positiveInteger(middle);
}

function extractPageInfo(
  $: cheerio.CheerioAPI,
  finalUrl: string,
  pagination: readonly WebLink[]
): WebPageInfo | undefined {
  const nextUrl = findNavigationLink(
    $,
    pagination,
    finalUrl,
    /下一页|下页|next|›|»/i,
    /(?:^|[-_])(?:next|pagination-next|page-next)(?:$|[-_])/i
  );
  const lastUrl = findNavigationLink(
    $,
    pagination,
    finalUrl,
    /尾页|末页|最后一页|last|final/i,
    /(?:^|[-_])(?:last|pagination-last|page-last)(?:$|[-_])/i
  );
  const prevUrl = findNavigationLink(
    $,
    pagination,
    finalUrl,
    /上一页|上页|prev/i,
    /(?:^|[-_])(?:prev|previous|pagination-prev|page-prev)(?:$|[-_])/i
  );

  let urlTemplate: string | undefined;
  for (const [first, second] of [
    [nextUrl, lastUrl],
    [prevUrl, nextUrl],
    [finalUrl, nextUrl]
  ] as const) {
    if (!first || !second) continue;
    urlTemplate = deriveUrlTemplate(first, second, finalUrl);
    if (urlTemplate) break;
  }

  const paginationTexts: string[] = [];
  const seenTexts = new Set<string>();
  for (const selector of [
    ".pages_count",
    ".page_jump",
    ".pagination",
    ".paging",
    ".pager",
    ".page_nav",
    ".page-nav",
    ".page-info",
    "[class*='pagination']",
    "[class*='paging']",
    "[class*='page-nav']"
  ]) {
    $(selector).each((_, element) => {
      const text = normalizeText($(element).text());
      if (!text || seenTexts.has(text)) return;
      seenTexts.add(text);
      paginationTexts.push(text);
    });
  }
  const text = paginationTexts.join(" | ").slice(0, 1200);

  let currentPage = positiveInteger(
    normalizeText($(".curr_page, .current-page, .page-numbers.current").first().text())
  );
  let totalPages = positiveInteger(
    normalizeText($(".all_pages, .total-pages, .page-count").first().text())
  );
  const fraction =
    text.match(/(?:页码|page)\s*(\d+)\s*\/\s*(\d+)/i) ??
    text.match(/(?:^|[^\d/])(\d+)\s*\/\s*(\d+)(?:[^\d/]|$)/);
  const pageOf =
    text.match(/page\s*(\d+)\s*of\s*(\d+)/i) ??
    text.match(/第\s*(\d+)\s*页[^0-9]{0,12}共\s*(\d+)\s*页/);
  if (fraction) {
    currentPage ??= positiveInteger(fraction[1]);
    totalPages ??= positiveInteger(fraction[2]);
  }
  if (pageOf) {
    currentPage ??= positiveInteger(pageOf[1]);
    totalPages ??= positiveInteger(pageOf[2]);
  }
  totalPages ??= positiveInteger(text.match(/(?:共|总)\s*(\d+)\s*页/)?.[1]);

  const pageSize =
    positiveInteger(normalizeText($(".per_count, .page-size, .per-page").first().text())) ??
    positiveInteger(
      text.match(/(?:每页|per\s*page)\s*(\d+)/i)?.[1] ??
        text.match(/(\d+)\s*(?:条|项|记录)\s*\/\s*页/)?.[1]
    );
  const totalItems =
    positiveInteger(
      normalizeText($(".all_count, .total-count, .total-items").first().text()).match(
        /(?:总共|共|总计|合计)\s*(?:约|有)?\s*(\d+)\s*(?:条|项|记录)/
      )?.[1] ??
        text.match(/(?:总共|共|总计|合计)\s*(?:约|有)?\s*(\d+)\s*(?:条|项|记录)/)?.[1] ??
        text.match(/(?:total|of)\s*(\d+)\s*(?:items?|results?|records?)/i)?.[1]
    );

  currentPage ??= pageNumberFromTemplate(finalUrl, urlTemplate);
  if (!totalPages && lastUrl && urlTemplate) {
    totalPages = pageNumberFromTemplate(lastUrl, urlTemplate);
  }

  const info: WebPageInfo = {};
  if (currentPage !== undefined) info.currentPage = currentPage;
  if (totalPages !== undefined) info.totalPages = totalPages;
  if (pageSize !== undefined) info.pageSize = pageSize;
  if (totalItems !== undefined) info.totalItems = totalItems;
  if (urlTemplate) info.urlTemplate = urlTemplate;
  return info.totalPages !== undefined ||
    info.totalItems !== undefined ||
    info.pageSize !== undefined ||
    info.urlTemplate !== undefined
    ? info
    : undefined;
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
  const pageInfo = extractPageInfo($, finalUrl, pagination);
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
    ...(pageInfo ? { pageInfo } : {}),
    breadcrumb,
    images,
    extractor: profile.id,
    fetchedAt: options.fetchedAt ?? new Date().toISOString()
  };
}
