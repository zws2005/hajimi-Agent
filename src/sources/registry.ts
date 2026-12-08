import type { CommentRecord } from "../comments/comment-types";
import type { RawWebPageRecord } from "../crawler/web-page-types";
import {
  createDouyinVideoCommentSource,
  extractDouyinVideoId
} from "./douyin-video-comments";
import {
  createJdProductCommentSource,
  extractJdProductId
} from "./jd-product-comments";
import {
  createMovieReviewPageSource,
  isSupportedMovieReviewUrl
} from "./movie-review-pages";
import {
  createWeiboPostCommentSource,
  extractWeiboPostId
} from "./weibo-post-comments";
import {
  createXiaohongshuNoteCommentSource,
  extractXiaohongshuNoteId
} from "./xiaohongshu-note-comments";
import {
  createBilibiliVideoCommentSource,
  extractBilibiliVideoId
} from "./bilibili-video-comments";
import {
  createZhihuCommentSource,
  extractZhihuContentId
} from "./zhihu-comments";
import {
  createKuaishouVideoCommentSource,
  extractKuaishouVideoId
} from "./kuaishou-video-comments";
import {
  createDoubanMovieCommentSource,
  extractDoubanSubjectId
} from "./douban-movie-comments";
import { createWebPageSource } from "./web-page";
import type { CrawlSource } from "./types";

export type CrawlSourceKind =
  | "web-page"
  | "jd-product-comments"
  | "douyin-video-comments"
  | "weibo-post-comments"
  | "xiaohongshu-note-comments"
  | "bilibili-video-comments"
  | "zhihu-answer-comments"
  | "kuaishou-video-comments"
  | "douban-movie-comments"
  | "movie-review-page";

export type ResolvedCrawlSource =
  | {
      kind: "web-page";
      url: string;
      extension: "json";
      source: CrawlSource<RawWebPageRecord>;
    }
  | {
      kind:
        | "jd-product-comments"
        | "douyin-video-comments"
        | "weibo-post-comments"
        | "xiaohongshu-note-comments"
        | "bilibili-video-comments"
        | "zhihu-answer-comments"
        | "kuaishou-video-comments"
        | "douban-movie-comments"
        | "movie-review-page";
      url: string;
      extension: "csv";
      source: CrawlSource<CommentRecord>;
    };

export function normalizeCrawlUrl(raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new Error("网址不能为空");
  }

  const candidate = /^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error(`无效网址: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`只支持 HTTP/HTTPS 网址，收到: ${url.protocol}`);
  }
  if (!url.hostname) {
    throw new Error(`网址缺少主机名: ${raw}`);
  }
  return url.toString();
}

export function resolveCrawlSource(rawUrl: string): ResolvedCrawlSource {
  const url = normalizeCrawlUrl(rawUrl);
  const parsed = new URL(url);
  if (isSupportedMovieReviewUrl(url)) {
    return {
      kind: "movie-review-page",
      url,
      extension: "csv",
      source: createMovieReviewPageSource(url)
    };
  }
  const jdProductId = extractJdProductId(url);
  if (jdProductId) {
    return {
      kind: "jd-product-comments",
      url,
      extension: "csv",
      source: createJdProductCommentSource(url, jdProductId)
    };
  }
  const douyinVideoId = extractDouyinVideoId(url);
  if (douyinVideoId || parsed.hostname === "v.douyin.com") {
    return {
      kind: "douyin-video-comments",
      url,
      extension: "csv",
      source: createDouyinVideoCommentSource(url, douyinVideoId)
    };
  }
  const weiboPostId = extractWeiboPostId(url);
  if (weiboPostId) {
    return {
      kind: "weibo-post-comments",
      url,
      extension: "csv",
      source: createWeiboPostCommentSource(url, weiboPostId)
    };
  }
  const xiaohongshuNoteId = extractXiaohongshuNoteId(url);
  if (xiaohongshuNoteId) {
    return {
      kind: "xiaohongshu-note-comments",
      url,
      extension: "csv",
      source: createXiaohongshuNoteCommentSource(url, xiaohongshuNoteId)
    };
  }
  const bilibiliVideoId = extractBilibiliVideoId(url);
  if (bilibiliVideoId) {
    return {
      kind: "bilibili-video-comments",
      url,
      extension: "csv",
      source: createBilibiliVideoCommentSource(url, bilibiliVideoId)
    };
  }
  const zhihuContentId = extractZhihuContentId(url);
  if (zhihuContentId) {
    return {
      kind: "zhihu-answer-comments",
      url,
      extension: "csv",
      source: createZhihuCommentSource(url, zhihuContentId)
    };
  }
  const kuaishouVideoId = extractKuaishouVideoId(url);
  if (kuaishouVideoId) {
    return {
      kind: "kuaishou-video-comments",
      url,
      extension: "csv",
      source: createKuaishouVideoCommentSource(url, kuaishouVideoId)
    };
  }
  const doubanSubjectId = extractDoubanSubjectId(url);
  if (doubanSubjectId) {
    return {
      kind: "douban-movie-comments",
      url,
      extension: "csv",
      source: createDoubanMovieCommentSource(url, doubanSubjectId)
    };
  }
  return {
    kind: "web-page",
    url,
    extension: "json",
    source: createWebPageSource(url)
  };
}
