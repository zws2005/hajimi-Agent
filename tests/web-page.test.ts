import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { crawlUrl } from "../src/crawler";
import { fetchPage, NonTextResponseError } from "../src/crawler/fetch";
import {
  normalizeCrawlUrl,
  resolveCrawlSource
} from "../src/sources";
import { detectWebPageProfile, parseWebPage } from "../src/crawler/web-parser";

const ARTICLE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <title>页面标题 - 示例站</title>
    <meta property="og:title" content="哈吉米-Agent 示例文章">
    <meta property="og:description" content="用于测试通用网页提取。">
    <meta property="og:site_name" content="示例站">
    <meta name="author" content="zws">
    <meta property="article:published_time" content="2026-11-23T08:00:00+08:00">
    <link rel="canonical" href="/articles/1">
  </head>
  <body>
    <nav>导航不应进入正文</nav>
    <article>
      <h1>哈吉米-Agent 示例文章</h1>
      <p>第一段正文。</p>
      <p>第二段正文。</p>
      <a href="/next">下一页</a>
      <img src="../images/cover.jpg" alt="封面">
      <script>throw new Error("not content")</script>
    </article>
  </body>
</html>`;

test("parses metadata, readable content, links and images from a generic page", () => {
  const page = parseWebPage(
    ARTICLE_HTML,
    "https://example.com/start",
    {
      finalUrl: "https://example.com/articles/1",
      fetchedAt: "2026-11-23T00:00:00.000Z"
    }
  );

  assert.equal(page.title, "哈吉米-Agent 示例文章");
  assert.equal(page.description, "用于测试通用网页提取。");
  assert.equal(page.siteName, "示例站");
  assert.equal(page.author, "zws");
  assert.equal(page.language, "zh-CN");
  assert.equal(page.canonicalUrl, "https://example.com/articles/1");
  assert.match(page.content, /第一段正文/);
  assert.match(page.content, /第二段正文/);
  assert.doesNotMatch(page.content, /导航不应进入正文/);
  assert.doesNotMatch(page.content, /not content/);
  assert.deepEqual(page.links, [
    { text: "下一页", url: "https://example.com/next" }
  ]);
  assert.deepEqual(page.images, [
    { alt: "封面", url: "https://example.com/images/cover.jpg" }
  ]);
  assert.equal(page.extractor, "generic");
});

test("preserves HTML table rows, repeated cells and spans as markdown", () => {
  const page = parseWebPage(
    `<!doctype html><html><body><article>
      <h1>招聘岗位表</h1>
      <table>
        <thead><tr><th>招聘单位</th><th>招聘岗位</th><th>招聘人数</th></tr></thead>
        <tbody>
          <tr><td rowspan="2">甲法院</td><td>法官助理</td><td>2</td></tr>
          <tr><td>书记员</td><td>2</td></tr>
          <tr><td>乙法院</td><td colspan="2">不限</td></tr>
        </tbody>
      </table>
      <p>备注：以上为部分岗位。</p>
    </article></body></html>`,
    "https://example.com/table"
  );

  assert.match(page.content, /\| 招聘单位 \| 招聘岗位 \| 招聘人数 \|/);
  assert.match(page.content, /\| --- \| --- \| --- \|/);
  assert.match(page.content, /\| 甲法院 \| 法官助理 \| 2 \|/);
  assert.match(page.content, /\| 甲法院 \| 书记员 \| 2 \|/);
  assert.match(page.content, /\| 乙法院 \| 不限 \|  \|/);
  assert.equal(page.content.match(/\| 2 \|/g)?.length, 2);
  assert.match(page.content, /备注：以上为部分岗位/);
});

test("strips non-semantic site chrome and extracts pagination links", () => {
  const page = parseWebPage(
    `<!doctype html><html><body>
      <div class="header"><a href="/">学校首页</a> 学院概况 师资队伍 科学研究</div>
      <ul class="nav sidebar-nav"><li><a href="/about">学院简介</a></li></ul>
      <div class="l-content">
        <ul class="news-list">
          <li><a href="/notice/1" title="【转发】[数学学院]关于数学竞赛考场安排的完整通知">【转发】[数学学院]关于数学竞赛考场...</a> 2024-09-10</li>
          <li><a href="/notice/2">本科生通知二</a> 2024-09-09</li>
        </ul>
        <div class="page_nav">
          <a class="prev" href="/list30.htm">&lt;&lt;上一页</a>
          <a class="next" href="/list32.htm">下一页&gt;&gt;</a>
        </div>
      </div>
      <div class="footer">地址：某市某路 邮政编码：510000 版权所有</div>
    </body></html>`,
    "https://example.com/list31.htm"
  );

  assert.match(page.content, /数学竞赛考场安排的完整通知/);
  assert.doesNotMatch(page.content, /关于数学竞赛考场\.\.\./);
  assert.match(page.content, /2024-09-10/);
  assert.match(page.content, /本科生通知二/);
  assert.doesNotMatch(page.content, /学院概况/);
  assert.doesNotMatch(page.content, /学院简介/);
  assert.doesNotMatch(page.content, /邮政编码/);
  assert.deepEqual(page.pagination, [
    { text: "<<上一页", url: "https://example.com/list30.htm" },
    { text: "下一页>>", url: "https://example.com/list32.htm" }
  ]);
});

test("extracts pagination capacity and jump template from list pages", () => {
  const page = parseWebPage(
    `<!doctype html><html><body>
      <div class="l-content">
        <ul class="news-list">
          <li><a href="/notice/1">本科生通知一</a> <span>2024-09-10</span></li>
        </ul>
        <ul class="p_paging clearfix">
          <li class="pages_count">
            <span>每页 <em class="per_count">14</em> 记录</span>
            <span>总共 <em class="all_count">814</em> 记录</span>
          </li>
          <li class="page_nav">
            <a class="next" href="/list2.htm">下一页&gt;&gt;</a>
            <a class="last" href="/list59.htm">尾页</a>
          </li>
          <li class="page_jump">
            <span>页码 <em class="curr_page">1</em>/<em class="all_pages">59</em></span>
          </li>
        </ul>
      </div>
    </body></html>`,
    "https://example.com/list1.htm"
  );

  assert.deepEqual(page.pageInfo, {
    currentPage: 1,
    totalPages: 59,
    pageSize: 14,
    totalItems: 814,
    urlTemplate: "https://example.com/list{page}.htm"
  });
});

test("recognizes supported page profiles without coupling them to the crawler loop", () => {
  assert.equal(
    detectWebPageProfile(new URL("https://zh.wikipedia.org/wiki/Test")).id,
    "wikipedia"
  );
  assert.equal(
    detectWebPageProfile(new URL("https://github.com/example/project")).id,
    "github"
  );
});

test("normalizes and validates a single HTTP URL", () => {
  assert.equal(normalizeCrawlUrl("example.com/news"), "https://example.com/news");
  assert.equal(normalizeCrawlUrl("https://example.com"), "https://example.com/");
  assert.throws(() => normalizeCrawlUrl("ftp://example.com/file"), /HTTP\/HTTPS/);
  assert.throws(() => normalizeCrawlUrl("http://"), /无效网址/);
});

test("resolves known and generic sources through the source registry", () => {
  const generic = resolveCrawlSource("https://example.com/article");
  assert.equal(generic.kind, "web-page");
  assert.equal(generic.extension, "json");

  const reviews = resolveCrawlSource(
    "https://www.imdb.com/title/tt0133093/reviews/"
  );
  assert.equal(reviews.kind, "movie-review-page");
  assert.equal(reviews.extension, "csv");
});

test("crawls exactly one URL and writes JSON through the generic source", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hajimi-agent-page-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(ARTICLE_HTML, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" }
    });

  try {
    const url = "https://example.com/article";
    const outputPath = path.join(directory, "page.json");
    const result = await crawlUrl(url, { outputPath });
    assert.equal(result.kind, "web-page");
    assert.equal(result.rowCount, 1);
    assert.equal(result.title, "哈吉米-Agent 示例文章");

    const pages = JSON.parse(await readFile(outputPath, "utf8")) as Array<{
      finalUrl: string;
      content: string;
    }>;
    assert.equal(pages.length, 1);
    assert.equal(pages[0]?.finalUrl, url);
    assert.match(pages[0]?.content ?? "", /第一段正文/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test("fails instead of saving an empty record for an anti-bot challenge page", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hajimi-agent-empty-"));
  const originalFetch = globalThis.fetch;
  const originalProvider = process.env.WEB_FETCH_PROVIDER;
  delete process.env.WEB_FETCH_PROVIDER;
  globalThis.fetch = async () =>
    new Response(
      "<html><script>var arg1='challenge';location.reload();</script></html>",
      {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      }
    );

  try {
    await assert.rejects(
      () =>
        crawlUrl("https://example.com/challenge", {
          outputPath: path.join(directory, "page.json")
        }),
      /没有可提取的标题或正文/
    );
    await assert.rejects(
      readFile(path.join(directory, "page.json"), "utf8"),
      /ENOENT/
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalProvider === undefined) {
      delete process.env.WEB_FETCH_PROVIDER;
    } else {
      process.env.WEB_FETCH_PROVIDER = originalProvider;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("falls back to the configured web_fetch provider for an unreadable page", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hajimi-agent-fallback-"));
  const originalFetch = globalThis.fetch;
  const originalProvider = process.env.WEB_FETCH_PROVIDER;
  process.env.WEB_FETCH_PROVIDER = "firecrawl";
  const target = "https://example.com/challenge";
  let scrapeCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.startsWith("https://api.firecrawl.dev/")) {
      scrapeCalls += 1;
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: "# 回退标题\n\n回退正文内容。",
            metadata: {
              title: "\n\t回退标题\n",
              sourceURL: target,
              statusCode: 200
            }
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      "<html><script>var arg1='challenge';location.reload();</script></html>",
      {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      }
    );
  }) as typeof fetch;

  try {
    const outputPath = path.join(directory, "page.json");
    const result = await crawlUrl(target, { outputPath });
    assert.equal(scrapeCalls, 1);
    assert.equal(result.rowCount, 1);
    assert.equal(result.sourceName, "web-fetch:firecrawl");
    assert.equal(result.title, "回退标题");

    const pages = JSON.parse(await readFile(outputPath, "utf8")) as Array<{
      title: string;
      content: string;
      extractor: string;
    }>;
    assert.equal(pages[0]?.title, "回退标题");
    assert.match(pages[0]?.content ?? "", /回退正文内容/);
    assert.equal(pages[0]?.extractor, "firecrawl");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalProvider === undefined) {
      delete process.env.WEB_FETCH_PROVIDER;
    } else {
      process.env.WEB_FETCH_PROVIDER = originalProvider;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects binary responses such as PDF downloads", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Uint8Array(Buffer.from("%PDF-1.7\nfake pdf body")), {
      status: 200,
      headers: { "content-type": "application/pdf" }
    });

  try {
    await assert.rejects(
      () => fetchPage("https://example.com/paper.pdf", { attempts: 1 }),
      (error: unknown) =>
        error instanceof NonTextResponseError &&
        /application\/pdf/.test(error.message)
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function minimalPdf(text: string): Buffer {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

test("extracts text from PDF when allowPdf is enabled", async (t) => {
  const probe = spawnSync("pdftotext", ["-v"], { stdio: "ignore" });
  if (probe.error || probe.status !== 0) {
    t.skip("pdftotext is not available");
    return;
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(new Uint8Array(minimalPdf("Hello PDF 2025")), {
      status: 200,
      headers: { "content-type": "application/pdf" }
    });

  try {
    const page = await fetchPage("https://example.com/report.pdf", {
      attempts: 1,
      allowPdf: true
    });
    assert.match(page.html, /Hello PDF 2025/);
    assert.match(page.contentType, /text\/plain/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
