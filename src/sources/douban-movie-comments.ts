import * as cheerio from "cheerio";
import { commentsToCsv } from "../comments/comment-csv";
import { parseCount } from "../comments/common";
import type { CommentRecord } from "../comments/comment-types";
import type { CrawlSource } from "./types";

const DOUBAN_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

export function extractDoubanSubjectId(rawUrl: string): string | undefined {
  const url = new URL(rawUrl);
  if (!/(^|\.)movie\.douban\.com$/i.test(url.hostname)) return undefined;
  return url.pathname.match(/\/subject\/(\d+)/)?.[1];
}

function doubanTitle(html: string): string {
  const $ = cheerio.load(html);
  return (
    $("meta[property='og:title']").attr("content")?.trim() ||
    $("#content h1").first().text().trim() ||
    $("title").text().replace(/\s*-\s*豆瓣.*$/i, "").trim()
  );
}

export function parseDoubanComments(
  html: string,
  rawUrl: string,
  subjectId: string,
  fetchedAt = new Date().toISOString()
): CommentRecord[] {
  const $ = cheerio.load(html);
  const title = doubanTitle(html);
  const comments: CommentRecord[] = [];
  $(".comment-item").each((index, element) => {
    const item = $(element);
    const content = item
      .find(".comment-content .short, .comment-content, .short")
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    if (!content) return;
    const ratingClass =
      item.find(".comment-info [class*='allstar']").attr("class") ||
      item.find(".comment-info .rating").attr("class") ||
      "";
    const stars = ratingClass.match(/allstar(\d+)/)?.[1];
    comments.push({
      source: "douban-movie",
      itemId: subjectId,
      itemUrl: rawUrl,
      itemTitle: title,
      commentId:
        item.attr("data-cid") ||
        `${subjectId}-${index + 1}`,
      author: item.find(".comment-info a").first().text().trim(),
      content,
      rating: stars ? Number(stars) / 10 : null,
      createdAt:
        item.find(".comment-time").attr("title") ||
        item.find(".comment-time").text().trim(),
      location: "",
      likes: parseCount(item.find(".votes.vote-count").text().trim()),
      replyCount: null,
      images: [],
      extraJson: JSON.stringify({
        dom: item.text().replace(/\s+/g, " ").trim()
      }),
      fetchedAt
    });
  });
  return comments;
}

export function createDoubanMovieCommentSource(
  rawUrl: string,
  subjectId: string
): CrawlSource<CommentRecord> {
  const baseUrl = `https://movie.douban.com/subject/${subjectId}/comments`;
  const cookie = process.env.DOUBAN_COOKIE?.trim();
  const headers: Record<string, string> = {
    "User-Agent": DOUBAN_USER_AGENT,
    "Accept-Language": "zh-CN,zh;q=0.9",
    Referer: `https://movie.douban.com/subject/${subjectId}/`
  };
  if (cookie && cookie.includes("=")) headers.Cookie = cookie;
  return {
    name: "douban-movie-comments",
    headers,
    pageSize: 20,
    defaultPages: 3,
    maxPages: 20,
    defaultFileName: "douban-movie-comments.csv",
    stopOnEmptyPage: true,
    buildPageUrl(pageIndex, pageSize = 20) {
      return `${baseUrl}?start=${pageIndex * pageSize}&limit=${pageSize}&status=P&sort=new_score`;
    },
    parsePage(html) {
      const items = parseDoubanComments(html, rawUrl, subjectId);
      return {
        items,
        malformedRows: items.length === 0 ? 1 : 0
      };
    },
    serialize(items, options) {
      return commentsToCsv(items, options);
    }
  };
}