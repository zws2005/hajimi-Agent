import {
  asRecord,
  firstString,
  parseCount,
  parseJsonPayload,
  stringArray
} from "../comments/common";
import type { CommentRecord } from "../comments/comment-types";
import {
  createBrowserCommentSource,
  normalizeEpoch,
  stripHtml,
  type BrowserCommentParseContext
} from "./browser-comments";

export function extractWeiboPostId(rawUrl: string): string | undefined {
  const url = new URL(rawUrl);
  if (!/(^|\.)weibo\.(com|cn)$/i.test(url.hostname)) return undefined;
  const match =
    url.pathname.match(/\/detail\/([A-Za-z0-9]+)/) ??
    url.pathname.match(/\/status\/([A-Za-z0-9]+)/) ??
    url.pathname.match(/^\/\d+\/([A-Za-z0-9]+)/);
  return match?.[1];
}

function weiboImages(item: Record<string, unknown>): string[] {
  const direct = stringArray(item.pic ?? item.images);
  if (direct.length > 0) return direct;
  const ids = Array.isArray(item.pic_ids) ? item.pic_ids : [];
  return ids
    .map((id) => (typeof id === "string" ? `https://wx1.sinaimg.cn/large/${id}.jpg` : ""))
    .filter(Boolean);
}

function normalizeWeiboComment(
  value: unknown,
  context: BrowserCommentParseContext,
  depth = 0
): CommentRecord[] {
  const item = asRecord(value);
  const content = stripHtml(
    firstString(item, ["text_raw", "text", "content"])
  );
  if (!content) return [];
  const user = asRecord(item.user);
  const record: CommentRecord = {
    source: "weibo-post",
    itemId: context.itemId,
    itemUrl: context.itemUrl,
    itemTitle: context.title,
    commentId: firstString(item, ["idstr", "id", "comment_id"]),
    author: firstString(user, ["screen_name", "name", "nickname"]),
    content,
    rating: null,
    createdAt: normalizeEpoch(
      item.created_at ?? item.created_time ?? item.time
    ),
    location: firstString(item, ["source", "region_name", "location"]),
    likes: parseCount(item.like_counts ?? item.like_count ?? item.likes),
    replyCount: parseCount(
      item.total_number ?? item.comments_count ?? item.reply_count
    ),
    images: weiboImages(item),
    extraJson: JSON.stringify(item),
    fetchedAt: context.fetchedAt
  };
  const replies = Array.isArray(item.comments) ? item.comments : [];
  if (depth >= 1) return [record];
  return [
    record,
    ...replies.flatMap((reply) => normalizeWeiboComment(reply, context, depth + 1))
  ];
}

export function parseWeiboComments(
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
  return list.flatMap((item) => normalizeWeiboComment(item, context));
}

export function createWeiboPostCommentSource(
  rawUrl: string,
  postId: string
) {
  return createBrowserCommentSource(rawUrl, {
    name: "weibo-post-comments",
    source: "weibo-post",
    defaultFileName: "weibo-post-comments.csv",
    loginSite: "weibo",
    itemId: postId,
    responsePatterns: [
      /\/ajax\/statuses\/buildComments/i,
      /\/comments\/hotflow/i,
      /\/ajax\/statuses\/show/i
    ],
    parse: parseWeiboComments,
    errorMessage:
      "微博评论未返回。请确认帖子公开、登录状态有效且该帖子允许评论。"
  });
}