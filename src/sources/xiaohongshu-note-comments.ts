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
  type BrowserCommentParseContext
} from "./browser-comments";

export function extractXiaohongshuNoteId(rawUrl: string): string | undefined {
  const url = new URL(rawUrl);
  if (!/(^|\.)xiaohongshu\.com$/i.test(url.hostname)) return undefined;
  const match = url.pathname.match(
    /\/(?:explore|discovery\/item|note)\/([0-9A-Za-z]+)/
  );
  return match?.[1];
}

function noteImages(item: Record<string, unknown>): string[] {
  const pictures = Array.isArray(item.pictures)
    ? item.pictures
    : Array.isArray(item.image_list)
      ? item.image_list
      : [];
  return pictures
    .map((picture) =>
      firstString(asRecord(picture), [
        "url_default",
        "urlDefault",
        "url_pre",
        "url",
        "src"
      ])
    )
    .filter(Boolean);
}

function normalizeNoteComment(
  value: unknown,
  context: BrowserCommentParseContext,
  depth = 0
): CommentRecord[] {
  const item = asRecord(value);
  const content = firstString(item, ["content", "text", "note"]);
  if (!content) return [];
  const user = asRecord(item.user_info ?? item.user);
  const record: CommentRecord = {
    source: "xiaohongshu-note",
    itemId: context.itemId,
    itemUrl: context.itemUrl,
    itemTitle: context.title,
    commentId: firstString(item, ["id", "comment_id"]),
    author: firstString(user, ["nickname", "name", "user_name"]),
    content,
    rating: null,
    createdAt: normalizeEpoch(item.create_time ?? item.time ?? item.created_at),
    location: firstString(item, ["ip_location", "location"]),
    likes: parseCount(item.like_count ?? item.liked_count ?? item.likes),
    replyCount: parseCount(
      item.sub_comment_count ?? item.reply_count ?? item.replyCount
    ),
    images: noteImages(item),
    extraJson: JSON.stringify(item),
    fetchedAt: context.fetchedAt
  };
  const replies = Array.isArray(item.sub_comments) ? item.sub_comments : [];
  if (depth >= 1) return [record];
  return [
    record,
    ...replies.flatMap((reply) =>
      normalizeNoteComment(reply, context, depth + 1)
    )
  ];
}

export function parseXiaohongshuComments(
  text: string,
  context: BrowserCommentParseContext
): CommentRecord[] {
  const root = asRecord(parseJsonPayload(text));
  const data = root.data;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(asRecord(data).comments)
      ? (asRecord(data).comments as unknown[])
      : Array.isArray(root.comments)
        ? root.comments
        : [];
  return list.flatMap((item) => normalizeNoteComment(item, context));
}

export function createXiaohongshuNoteCommentSource(
  rawUrl: string,
  noteId: string
) {
  return createBrowserCommentSource(rawUrl, {
    name: "xiaohongshu-note-comments",
    source: "xiaohongshu-note",
    defaultFileName: "xiaohongshu-note-comments.csv",
    loginSite: "xiaohongshu",
    itemId: noteId,
    responsePatterns: [
      /\/api\/sns\/web\/v[12]\/comment\/page/i,
      /\/api\/sns\/web\/v[12]\/comment\/sub\/page/i
    ],
    parse: parseXiaohongshuComments,
    errorMessage:
      "小红书评论未返回。请确认笔记公开、登录状态有效且未被风控拦截。"
  });
}