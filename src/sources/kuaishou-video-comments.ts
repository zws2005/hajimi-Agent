import type { Page } from "playwright-core";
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

export function extractKuaishouVideoId(rawUrl: string): string | undefined {
  const url = new URL(rawUrl);
  if (!/(^|\.)kuaishou\.com$/i.test(url.hostname)) return undefined;
  const match = url.pathname.match(
    /\/(?:short-video|photo|f)\/([0-9A-Za-z_-]+)/
  );
  return match?.[1];
}

function commentListFromPayload(root: Record<string, unknown>): unknown[] {
  const data = asRecord(root.data);
  const modern = asRecord(data.commentList);
  const vision = asRecord(data.visionCommentList);
  const visionList = asRecord(vision.commentList);
  const candidates = [
    modern.comments,
    visionList.comments,
    vision.comments,
    data.comments,
    root.comments
  ];
  return (
    candidates.find((candidate): candidate is unknown[] =>
      Array.isArray(candidate)
    ) ?? []
  );
}

function normalizeKuaishouComment(
  value: unknown,
  context: BrowserCommentParseContext,
  depth = 0
): CommentRecord[] {
  const item = asRecord(value);
  const content = firstString(item, ["content", "text"]);
  if (!content) return [];
  const record: CommentRecord = {
    source: "kuaishou-video",
    itemId: context.itemId,
    itemUrl: context.itemUrl,
    itemTitle: context.title,
    commentId: firstString(item, ["commentId", "comment_id", "id"]),
    author: firstString(item, ["authorName", "author_name", "userName"]),
    content,
    rating: null,
    createdAt: normalizeEpoch(item.timestamp ?? item.create_time ?? item.time),
    location: firstString(item, ["ipLocation", "ip_location", "location"]),
    likes: parseCount(item.likedCount ?? item.like_count ?? item.likes),
    replyCount: parseCount(
      item.replyCount ?? item.subCommentCount ?? item.sub_comment_count
    ),
    images: [],
    extraJson: JSON.stringify(item),
    fetchedAt: context.fetchedAt
  };
  const replies = Array.isArray(item.subComments)
    ? item.subComments
    : Array.isArray(item.sub_comments)
      ? item.sub_comments
      : [];
  if (depth >= 1) return [record];
  return [
    record,
    ...replies.flatMap((reply) =>
      normalizeKuaishouComment(reply, context, depth + 1)
    )
  ];
}

export function parseKuaishouComments(
  text: string,
  context: BrowserCommentParseContext
): CommentRecord[] {
  const root = asRecord(parseJsonPayload(text));
  return commentListFromPayload(root).flatMap((item) =>
    normalizeKuaishouComment(item, context)
  );
}

async function openComments(page: Page): Promise<void> {
  for (const selector of [
    '[class*="comment-icon"]',
    '[class*="commentIcon"]',
    '[aria-label="评论"]'
  ]) {
    const clicked = await page
      .locator(selector)
      .first()
      .click({ timeout: 1_000 })
      .then(() => true)
      .catch(() => false);
    if (clicked) break;
  }
  await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
  });
  await page.mouse.wheel(0, 1_200);
}

export function createKuaishouVideoCommentSource(
  rawUrl: string,
  videoId: string
) {
  return createBrowserCommentSource(rawUrl, {
    name: "kuaishou-video-comments",
    source: "kuaishou-video",
    defaultFileName: "kuaishou-video-comments.csv",
    loginSite: "kuaishou",
    itemId: videoId,
    responsePatterns: [
      /\/graphql/i,
      /\/rest\/wd\/photo\/comment\/list/i,
      /\/rest\/n\/[^/]*comment/i
    ],
    parse: parseKuaishouComments,
    prepare: openComments,
    errorMessage:
      "快手评论未返回。请确认视频公开、登录状态有效且未被风控拦截。"
  });
}