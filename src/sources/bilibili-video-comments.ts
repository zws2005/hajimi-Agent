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

export function extractBilibiliVideoId(rawUrl: string): string | undefined {
  const url = new URL(rawUrl);
  if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return undefined;
  const match =
    url.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i) ??
    url.pathname.match(/\/video\/av(\d+)/i);
  return match?.[1];
}

function bilibiliImages(content: Record<string, unknown>): string[] {
  const pictures = Array.isArray(content.pictures) ? content.pictures : [];
  return pictures
    .map((picture) => firstString(asRecord(picture), ["img_src", "url", "src"]))
    .filter(Boolean);
}

function normalizeBilibiliReply(
  value: unknown,
  context: BrowserCommentParseContext,
  depth = 0
): CommentRecord[] {
  const item = asRecord(value);
  const contentRecord = asRecord(item.content);
  const content = firstString(contentRecord, ["message", "content"]);
  if (!content) return [];
  const member = asRecord(item.member);
  const record: CommentRecord = {
    source: "bilibili-video",
    itemId: context.itemId,
    itemUrl: context.itemUrl,
    itemTitle: context.title,
    commentId: firstString(item, ["rpid_str", "rpid", "id"]),
    author: firstString(member, ["uname", "name", "nickname"]),
    content,
    rating: null,
    createdAt: normalizeEpoch(item.ctime ?? item.create_time),
    location: firstString(item, ["location", "ip_location"]),
    likes: parseCount(item.like ?? item.like_count),
    replyCount: parseCount(item.rcount ?? item.reply_count),
    images: bilibiliImages(contentRecord),
    extraJson: JSON.stringify(item),
    fetchedAt: context.fetchedAt
  };
  const replies = Array.isArray(item.replies) ? item.replies : [];
  if (depth >= 1) return [record];
  return [
    record,
    ...replies.flatMap((reply) =>
      normalizeBilibiliReply(reply, context, depth + 1)
    )
  ];
}

export function parseBilibiliComments(
  text: string,
  context: BrowserCommentParseContext
): CommentRecord[] {
  const root = asRecord(parseJsonPayload(text));
  if (root.code !== undefined && Number(root.code) !== 0) return [];
  const data = asRecord(root.data);
  const lists = [data.replies, data.top_replies, root.replies];
  return lists
    .filter((list): list is unknown[] => Array.isArray(list))
    .flatMap((list) =>
      list.flatMap((item) => normalizeBilibiliReply(item, context))
    );
}

export function createBilibiliVideoCommentSource(
  rawUrl: string,
  videoId: string
) {
  return createBrowserCommentSource(rawUrl, {
    name: "bilibili-video-comments",
    source: "bilibili-video",
    defaultFileName: "bilibili-video-comments.csv",
    loginSite: "bilibili",
    itemId: videoId,
    responsePatterns: [/\/x\/v2\/reply/i],
    parse: parseBilibiliComments,
    errorMessage:
      "B站评论未返回。请确认视频公开、登录状态有效且未被风控拦截。"
  });
}