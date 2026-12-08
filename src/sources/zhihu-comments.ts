import {
  asRecord,
  firstString,
  parseCount,
  parseJsonPayload
} from "../comments/common";
import type { CommentRecord } from "../comments/comment-types";
import {
  createBrowserCommentSource,
  normalizeEpoch,
  stripHtml,
  type BrowserCommentParseContext
} from "./browser-comments";

export function extractZhihuContentId(rawUrl: string): string | undefined {
  const url = new URL(rawUrl);
  if (!/(^|\.)zhihu\.com$/i.test(url.hostname)) return undefined;
  const answer = url.pathname.match(/\/answer\/(\d+)/);
  if (answer) return answer[1];
  const article = url.pathname.match(/^\/p\/(\d+)/);
  return article?.[1];
}

function normalizeZhihuComment(
  value: unknown,
  context: BrowserCommentParseContext,
  depth = 0
): CommentRecord[] {
  const item = asRecord(value);
  const content = stripHtml(firstString(item, ["content", "text"]));
  if (!content) return [];
  const author = asRecord(item.author);
  const record: CommentRecord = {
    source: "zhihu-answer",
    itemId: context.itemId,
    itemUrl: context.itemUrl,
    itemTitle: context.title,
    commentId: firstString(item, ["id", "comment_id"]),
    author: firstString(author, ["name", "nickname"]),
    content,
    rating: null,
    createdAt: normalizeEpoch(item.created_time ?? item.created_at),
    location: firstString(item, ["ip_location", "location"]),
    likes: parseCount(item.like_count ?? item.likes),
    replyCount: parseCount(
      item.reply_count ?? item.child_comment_count ?? item.replyCount
    ),
    images: [],
    extraJson: JSON.stringify(item),
    fetchedAt: context.fetchedAt
  };
  const replies = Array.isArray(item.child_comments)
    ? item.child_comments
    : [];
  if (depth >= 1) return [record];
  return [
    record,
    ...replies.flatMap((reply) =>
      normalizeZhihuComment(reply, context, depth + 1)
    )
  ];
}

export function parseZhihuComments(
  text: string,
  context: BrowserCommentParseContext
): CommentRecord[] {
  const root = asRecord(parseJsonPayload(text));
  const data = root.data;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(asRecord(data).data)
      ? (asRecord(data).data as unknown[])
      : Array.isArray(root.comments)
        ? root.comments
        : [];
  return list.flatMap((item) => normalizeZhihuComment(item, context));
}

export function createZhihuCommentSource(
  rawUrl: string,
  contentId: string
) {
  return createBrowserCommentSource(rawUrl, {
    name: "zhihu-answer-comments",
    source: "zhihu-answer",
    defaultFileName: "zhihu-answer-comments.csv",
    loginSite: "zhihu",
    itemId: contentId,
    responsePatterns: [
      /\/api\/v4\/(?:answers|articles)\/[^/]+\/comments/i,
      /\/api\/v4\/comments\/[^/]+\/child_comments/i
    ],
    parse: parseZhihuComments,
    errorMessage:
      "知乎评论未返回。请确认回答/文章公开、登录状态有效且未被风控拦截。"
  });
}