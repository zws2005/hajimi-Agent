import { parseWebPage } from "../crawler/web-parser";
import type { RawWebPageRecord } from "../crawler/web-page-types";
import type { CrawlSource } from "./types";

export class EmptyWebPageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmptyWebPageError";
  }
}

export function createWebPageSource(
  url: string,
  fetchedAt = new Date().toISOString()
): CrawlSource<RawWebPageRecord> {
  return {
    name: "generic-web-page",
    pageSize: 1,
    maxPages: 1,
    defaultFileName: "page.json",
    buildPageUrl() {
      return url;
    },
    parsePage(html, _pageStart, context) {
      const page = parseWebPage(html, context?.requestedUrl ?? url, {
        finalUrl: context?.finalUrl ?? url,
        fetchedAt
      });
      const extractedNothing =
        !page.title &&
        !page.description &&
        !page.content &&
        page.headings.length === 0 &&
        page.links.length === 0 &&
        page.images.length === 0;
      if (extractedNothing) {
        throw new EmptyWebPageError(
          "页面没有可提取的标题或正文（可能是 JS 动态渲染、反爬验证页或空白页）；请改用 web_fetch 读取，或提供 HTML 页面链接。"
        );
      }
      return {
        items: [page],
        malformedRows: 0
      };
    },
    serialize(items) {
      return `${JSON.stringify(items, null, 2)}\n`;
    }
  };
}
