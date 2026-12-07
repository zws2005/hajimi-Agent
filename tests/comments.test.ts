import assert from "node:assert/strict";
import test from "node:test";
import { commentsToCsv } from "../src/comments/comment-csv";
import type { CommentRecord } from "../src/comments/comment-types";
import {
  parseDouyinCommentPayload,
  parseJdCommentDom,
  parseJdCommentPayload,
  parseMovieReviews,
  resolveCrawlSource
} from "../src/sources";

test("parses JD JSONP and rendered DOM comment records", () => {
  const payload = {
    result: {
      maxPage: 3,
      comments: [
        {
          id: "jd-1",
          guid: "guid-1",
          content: "商品很好用，物流也快。",
          score: 5,
          creationTime: "2026-11-22 09:30:00",
          nickname: "京东用户",
          userClientShow: "广东",
          usefulVoteCount: 12,
          replyCount: 2,
          images: ["https://img.example/jd-1.jpg"]
        }
      ]
    }
  };
  const comments = parseJdCommentPayload(
    `skuJDEval(${JSON.stringify(payload)});`,
    "100012043978",
    "https://item.jd.com/100012043978.html",
    "测试商品",
    "2026-11-23T00:00:00.000Z"
  );
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.content, "商品很好用，物流也快。");
  assert.equal(comments[0]?.likes, 12);
  assert.match(commentsToCsv(comments), /jd-product/);

  const domComments = parseJdCommentDom(
    `<div id="itemName">测试商品</div>
     <ul id="evalDet_main">
       <li productid="100012043978" guid="dom-1">
         <div class="cmt_user"><span class="user">页面用户</span></div>
         <div class="cmt_content">页面渲染评论</div>
         <div class="cmt_time">2026-11-22</div>
       </li>
     </ul>`,
    "100012043978",
    "https://item.jd.com/100012043978.html"
  );
  assert.equal(domComments.length, 1);
  assert.equal(domComments[0]?.author, "页面用户");
  assert.equal(domComments[0]?.itemTitle, "测试商品");
});

test("parses Douyin comment payload", () => {
  const comments = parseDouyinCommentPayload(
    JSON.stringify({
      status_code: 0,
      comments: [
        {
          cid: "dy-1",
          aweme_id: "7300000000000000001",
          text: "这个视频很有意思",
          create_time: 1_763_800_000,
          digg_count: 88,
          reply_comment_total: 3,
          ip_label: "浙江",
          user: { nickname: "抖音用户" },
          image_list: []
        }
      ]
    }),
    "7300000000000000001",
    "https://www.douyin.com/video/7300000000000000001",
    "测试视频"
  );
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.content, "这个视频很有意思");
  assert.equal(comments[0]?.likes, 88);
  assert.equal(comments[0]?.location, "浙江");
});

test("parses JSON-LD movie reviews from supported review sites", () => {
  const html = `<html><head>
    <meta property="og:title" content="Example Movie">
    <script type="application/ld+json">
      {"@context":"https://schema.org","@type":"Review","author":{"@type":"Person","name":"Alice"},
       "reviewBody":"A thoughtful and entertaining film.","datePublished":"2026-11-20",
       "reviewRating":{"ratingValue":4.5,"bestRating":5},
       "url":"https://letterboxd.com/user/film/example/"}
    </script>
  </head><body></body></html>`;
  const comments = parseMovieReviews(
    html,
    "https://letterboxd.com/film/example/reviews/"
  );
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.author, "Alice");
  assert.equal(comments[0]?.rating, 4.5);
  assert.equal(comments[0]?.itemTitle, "Example Movie");
});

test("neutralizes CSV formula prefixes in text fields", () => {
  const csv = commentsToCsv([
    {
      source: "jd-product",
      itemId: "1",
      itemUrl: "https://item.jd.com/1.html",
      itemTitle: "测试商品",
      commentId: "c-1",
      author: "=cmd",
      content: '=HYPERLINK("http://evil")',
      rating: -1,
      createdAt: "",
      location: "@SUM(1)",
      likes: 0,
      replyCount: null,
      images: [],
      extraJson: "{}",
      fetchedAt: ""
    }
  ]);
  assert.match(csv, /,'=cmd,/);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  assert.match(csv, /,'@SUM\(1\),/);
  assert.match(csv, /,-1,/);
});

test("compact CSV omits the extra_json column", () => {
  const record: CommentRecord = {
    source: "douyin-video",
    itemId: "dy-1",
    itemUrl: "https://www.douyin.com/video/1",
    itemTitle: "测试视频",
    commentId: "c-1",
    author: "用户",
    content: "评论内容",
    rating: null,
    createdAt: "",
    location: "",
    likes: 1,
    replyCount: null,
    images: [],
    extraJson: '{"raw":"payload"}',
    fetchedAt: ""
  };
  const full = commentsToCsv([record]);
  const compact = commentsToCsv([record], { compact: true });
  assert.match(full, /extra_json/);
  assert.doesNotMatch(compact, /extra_json/);
  assert.match(compact, /用户,评论内容/);
});

test("routes supported content sites to specialized adapters", () => {
  assert.equal(
    resolveCrawlSource("https://item.jd.com/100012043978.html").kind,
    "jd-product-comments"
  );
  assert.equal(
    resolveCrawlSource("https://www.douyin.com/video/7300000000000000001").kind,
    "douyin-video-comments"
  );
  assert.equal(
    resolveCrawlSource("https://letterboxd.com/film/example/reviews/").kind,
    "movie-review-page"
  );
  assert.equal(
    resolveCrawlSource("https://example.com/article").kind,
    "web-page"
  );
});
