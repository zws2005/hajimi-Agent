import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserCommentParseContext } from "../src/sources/browser-comments";
import { parseWeiboComments } from "../src/sources/weibo-post-comments";
import { parseXiaohongshuComments } from "../src/sources/xiaohongshu-note-comments";
import { parseBilibiliComments } from "../src/sources/bilibili-video-comments";
import { parseZhihuComments } from "../src/sources/zhihu-comments";
import { parseKuaishouComments } from "../src/sources/kuaishou-video-comments";
import { parseDoubanComments } from "../src/sources/douban-movie-comments";
import { resolveCrawlSource } from "../src/sources/registry";

const context: BrowserCommentParseContext = {
  itemId: "item-1",
  itemUrl: "https://example.com/item",
  title: "测试标题",
  fetchedAt: "2026-12-08T00:00:00.000Z"
};

test("parses Weibo comments and replies", () => {
  const comments = parseWeiboComments(
    JSON.stringify({
      ok: 1,
      data: [
        {
          id: 123,
          text: "评论 <a>@某人</a>",
          user: { screen_name: "小明" },
          like_counts: 12,
          created_at: "Wed Dec 08 10:00:00 +0800 2026",
          total_number: 2,
          comments: [
            {
              id: 124,
              text: "回复",
              user: { screen_name: "小红" },
              like_counts: 1
            }
          ]
        }
      ]
    }),
    context
  );
  assert.equal(comments.length, 2);
  assert.equal(comments[0]?.source, "weibo-post");
  assert.equal(comments[0]?.author, "小明");
  assert.equal(comments[0]?.content, "评论 @某人");
  assert.equal(comments[0]?.likes, 12);
  assert.equal(comments[1]?.content, "回复");
});

test("parses Xiaohongshu comments and compact like counts", () => {
  const comments = parseXiaohongshuComments(
    JSON.stringify({
      code: 0,
      data: {
        comments: [
          {
            id: "c1",
            content: "好用",
            user_info: { nickname: "小美" },
            like_count: "1.2万",
            create_time: 1_765_000_000,
            sub_comment_count: 3,
            pictures: [{ url_default: "https://img.example/1.jpg" }]
          }
        ]
      }
    }),
    context
  );
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.source, "xiaohongshu-note");
  assert.equal(comments[0]?.author, "小美");
  assert.equal(comments[0]?.likes, 12_000);
  assert.equal(comments[0]?.replyCount, 3);
  assert.deepEqual(comments[0]?.images, ["https://img.example/1.jpg"]);
  assert.match(comments[0]?.createdAt ?? "", /^2025-/);
});

test("parses Bilibili replies and nested replies", () => {
  const comments = parseBilibiliComments(
    JSON.stringify({
      code: 0,
      data: {
        replies: [
          {
            rpid: 111,
            member: { uname: "UP主" },
            content: {
              message: "第一",
              pictures: [{ img_src: "https://img.example/b.jpg" }]
            },
            like: 5,
            ctime: 1_765_000_000,
            rcount: 1,
            replies: [
              {
                rpid: 112,
                member: { uname: "用户" },
                content: { message: "回复" },
                like: 0,
                ctime: 1_765_000_001
              }
            ]
          }
        ]
      }
    }),
    context
  );
  assert.equal(comments.length, 2);
  assert.equal(comments[0]?.source, "bilibili-video");
  assert.equal(comments[0]?.author, "UP主");
  assert.equal(comments[0]?.replyCount, 1);
  assert.deepEqual(comments[0]?.images, ["https://img.example/b.jpg"]);
  assert.equal(comments[1]?.content, "回复");
});

test("parses Zhihu comments and child comments", () => {
  const comments = parseZhihuComments(
    JSON.stringify({
      data: [
        {
          id: 1,
          content: "<p>讲得好</p>",
          author: { name: "张三" },
          like_count: 7,
          created_time: 1_765_000_000,
          child_comments: [
            {
              id: 2,
              content: "同意",
              author: { name: "李四" },
              like_count: 1,
              created_time: 1_765_000_001
            }
          ]
        }
      ]
    }),
    context
  );
  assert.equal(comments.length, 2);
  assert.equal(comments[0]?.source, "zhihu-answer");
  assert.equal(comments[0]?.author, "张三");
  assert.equal(comments[0]?.content, "讲得好");
  assert.equal(comments[0]?.likes, 7);
  assert.equal(comments[1]?.content, "同意");
});

test("parses Kuaishou commentList responses", () => {
  const comments = parseKuaishouComments(
    JSON.stringify({
      data: {
        commentList: {
          comments: [
            {
              commentId: "1",
              authorName: "老铁",
              content: "666",
              likedCount: 9,
              timestamp: 1_765_000_000_000,
              subComments: [
                {
                  commentId: "2",
                  authorName: "网友",
                  content: "哈哈",
                  likedCount: 1,
                  timestamp: 1_765_000_001_000
                }
              ]
            }
          ]
        }
      }
    }),
    context
  );
  assert.equal(comments.length, 2);
  assert.equal(comments[0]?.source, "kuaishou-video");
  assert.equal(comments[0]?.author, "老铁");
  assert.equal(comments[0]?.likes, 9);
  assert.equal(comments[1]?.content, "哈哈");
});

test("parses Douban movie comment HTML", () => {
  const html = `<!doctype html><html><head>
    <title>测试电影 短评 - 豆瓣电影</title>
  </head><body>
    <div class="comment-item" data-cid="c1">
      <div class="comment">
        <div class="comment-info">
          <a href="#">影迷</a>
          <span class="comment-time" title="2026-12-08 10:00:00"></span>
          <span class="rating"><span class="allstar40 rating"></span></span>
        </div>
        <p class="comment-content"><span class="short">很好看</span></p>
        <span class="votes vote-count">42</span>
      </div>
    </div>
  </body></html>`;
  const comments = parseDoubanComments(html, "https://movie.douban.com/subject/1/", "1");
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.source, "douban-movie");
  assert.equal(comments[0]?.itemTitle, "测试电影 短评");
  assert.equal(comments[0]?.author, "影迷");
  assert.equal(comments[0]?.content, "很好看");
  assert.equal(comments[0]?.rating, 4);
  assert.equal(comments[0]?.likes, 42);
});

test("registry routes supported platform URLs to their collectors", () => {
  const cases: Array<[string, string]> = [
    ["https://weibo.com/123456/NkPqAbCd", "weibo-post-comments"],
    [
      "https://www.xiaohongshu.com/explore/64f0abc123",
      "xiaohongshu-note-comments"
    ],
    [
      "https://www.bilibili.com/video/BV1xx411c7mD",
      "bilibili-video-comments"
    ],
    [
      "https://www.zhihu.com/question/1/answer/123456",
      "zhihu-answer-comments"
    ],
    [
      "https://www.kuaishou.com/short-video/3xabc123",
      "kuaishou-video-comments"
    ],
    [
      "https://movie.douban.com/subject/1292052/",
      "douban-movie-comments"
    ]
  ];
  for (const [url, kind] of cases) {
    assert.equal(resolveCrawlSource(url).kind, kind, url);
  }
});