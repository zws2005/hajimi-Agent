import assert from "node:assert/strict";
import test from "node:test";
import {
  BrowserWebFetchProvider,
  createWebFetchPlugin,
  createWebFetchProvider,
  DeepSeekWebFetchProvider,
  FallbackWebFetchProvider,
  FirecrawlWebFetchProvider,
  HttpWebFetchProvider,
  isBlockedOrChallengeResult,
  SerperWebFetchProvider,
  TavilyWebFetchProvider,
  WebFetchService,
  type WebFetchProvider,
  type WebFetchResult
} from "../src/core/web-fetch";
import { ToolRegistry } from "../src/core/agent";
import { PluginRegistry } from "../src/core/plugins/providers/deepseek";
import { SessionLog } from "../src/core/session";

test("web-fetch reads HTML without writing crawl output", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      `<html lang="zh-CN"><head>
         <meta property="og:title" content="测试页面">
         <meta name="description" content="页面摘要">
       </head><body>
         <article><h1>测试页面</h1><p>第一段正文。</p><p>第二段正文。</p></article>
         <img src="/cover.png" alt="封面">
         <img src="https://cdn.example.com/photo.jpg" alt="照片">
       </body></html>`,
      {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      }
    );

  try {
    const result = await new WebFetchService().fetch(
      "https://example.com/article"
    );
    assert.equal(result.status, 200);
    assert.equal(result.finalUrl, "https://example.com/article");
    assert.equal(result.title, "测试页面");
    assert.equal(result.description, "页面摘要");
    assert.equal(result.language, "zh-CN");
    assert.match(result.content, /第一段正文/);
    assert.match(result.content, /第二段正文/);
    assert.deepEqual(result.images, [
      { alt: "封面", url: "https://example.com/cover.png" },
      { alt: "照片", url: "https://cdn.example.com/photo.jpg" }
    ]);
    assert.equal(result.truncated, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("web-fetch preserves markdown tables beyond maxChars", async () => {
  const originalFetch = globalThis.fetch;
  const rows = Array.from(
    { length: 240 },
    (_, index) => `| 第${index + 1}号单位 | 示例路${index + 1}号 |`
  );
  const table = [
    "| 单位名称 | 地址 |",
    "| --- | --- |",
    ...rows
  ].join("\n");
  globalThis.fetch = async () =>
    new Response(table, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" }
    });

  try {
    const result = await new WebFetchService().fetch(
      "https://example.com/table",
      { maxChars: 2_000 }
    );
    assert.ok(result.content.length > 2_000);
    assert.match(result.content, /\| 第1号单位 \|/);
    assert.match(result.content, /\| 第240号单位 \|/);
    assert.equal(result.truncated, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("web-fetch returns JSON and plain content as text", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('{"ok":true,"message":"hello"}', {
      status: 200,
      headers: { "content-type": "application/json" }
    });

  try {
    const result = await new WebFetchService().fetch(
      "https://example.com/api"
    );
    assert.equal(result.contentType, "application/json");
    assert.equal(result.content, '{"ok":true,"message":"hello"}');
    assert.equal(result.title, "");
    assert.equal(result.links.length, 0);
    assert.equal(result.images.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("web-fetch rejects non-HTTP URLs", async () => {
  await assert.rejects(
    () => new WebFetchService().fetch("ftp://example.com/file"),
    /HTTP\/HTTPS/
  );
});

test("web-fetch supports provider selection and custom providers", async () => {
  assert.equal(
    createWebFetchProvider({
      WEB_FETCH_PROVIDER: "http"
    }).name,
    new HttpWebFetchProvider().name
  );
  assert.equal(
    createWebFetchProvider({ WEB_FETCH_PROVIDER: "browser" }).name,
    new BrowserWebFetchProvider().name
  );
  assert.throws(
    () => createWebFetchProvider({ WEB_FETCH_PROVIDER: "unknown" }),
    /未知 Web Fetch Provider/
  );
  assert.equal(
    createWebFetchProvider({
      WEB_FETCH_PROVIDER: "tavily",
      TAVILY_API_KEY: "tvly-test"
    }).name,
    "tavily"
  );
  assert.equal(
    createWebFetchProvider({
      WEB_FETCH_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-test"
    }).name,
    "deepseek"
  );
  assert.equal(
    createWebFetchProvider({
      WEB_FETCH_PROVIDER: "deepseek",
      DEEPSEEK_FETCH_API_KEY: "fetch-test"
    }).name,
    "deepseek"
  );
  assert.equal(
    createWebFetchProvider({
      WEB_FETCH_PROVIDER: "deepseek",
      DEEPSEEK_TOOLS_API_KEY: "tools-test"
    }).name,
    "deepseek"
  );
  assert.throws(
    () => createWebFetchProvider({ WEB_FETCH_PROVIDER: "deepseek" }),
    /DEEPSEEK_(?:FETCH|TOOLS|API)_API_KEY|DEEPSEEK_API_KEY/
  );
  assert.equal(
    createWebFetchProvider({
      WEB_FETCH_PROVIDER: "firecrawl",
      FIRECRAWL_API_KEY: "fc-test"
    }).name,
    "firecrawl"
  );
  assert.equal(
    createWebFetchProvider({ WEB_FETCH_PROVIDER: "firecrawl" }).name,
    "firecrawl"
  );
  assert.equal(
    createWebFetchProvider({
      WEB_FETCH_PROVIDER: "serper",
      SERPER_API_KEY: "serper-test"
    }).name,
    "serper"
  );
  assert.throws(
    () => createWebFetchProvider({ WEB_FETCH_PROVIDER: "serper" }),
    /SERPER_API_KEY/
  );

  let requestedUrl = "";
  let requestedMaxChars = 0;
  const custom: WebFetchProvider = {
    name: "custom",
    async fetch(url, options): Promise<WebFetchResult> {
      requestedUrl = url;
      requestedMaxChars = options?.maxChars ?? 0;
      return {
        provider: "custom",
        requestedUrl: url,
        finalUrl: url,
        status: 200,
        contentType: "text/plain",
        title: "",
        description: "",
        author: "",
        publishedAt: "",
        language: "",
        content: "ok",
        headings: [],
        links: [],
        images: [],
        contentLength: 2,
        truncated: false,
        fetchedAt: "2026-11-30T00:00:00.000Z"
      };
    }
  };
  const result = await new WebFetchService(custom).fetch("example.com", {
    maxChars: 10
  });
  assert.equal(result.provider, "custom");
  assert.equal(requestedUrl, "https://example.com/");
  assert.equal(requestedMaxChars, 1_000);
});

test("Tavily web-fetch provider maps Extract API content", async () => {
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer tvly-test");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        results: [
          {
            url: "https://example.com/article",
            raw_content: "# Example article\n\nArticle content.",
            published_date: "2026-11-25T00:00:00Z",
            images: [
              "https://cdn.example.com/one.jpg",
              "",
              "https://cdn.example.com/two.jpg"
            ]
          }
        ],
        failed_results: []
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const result = await new TavilyWebFetchProvider(
    "tvly-test",
    "https://api.tavily.com/extract",
    fakeFetch
  ).fetch("https://example.com/article", { maxChars: 20_000 });
  assert.deepEqual(requestBody.urls, ["https://example.com/article"]);
  assert.equal(requestBody.include_images, true);
  assert.equal(result.provider, "tavily");
  assert.equal(result.title, "Example article");
  assert.match(result.content, /Article content/);
  assert.equal(result.publishedAt, "2026-11-25T00:00:00Z");
  assert.deepEqual(result.images, [
    { alt: "", url: "https://cdn.example.com/one.jpg" },
    { alt: "", url: "https://cdn.example.com/two.jpg" }
  ]);
});

test("DeepSeek web-fetch provider maps tools/fetch content", async () => {
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer deepseek-test");
    assert.deepEqual(JSON.parse(String(init?.body)), {
      url: "https://example.com/article"
    });
    return new Response(
      JSON.stringify({
        title: "DeepSeek article",
        content: "# DeepSeek article\n\nMarkdown content."
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const result = await new DeepSeekWebFetchProvider(
    "deepseek-test",
    "https://api.deepseek.com/v1/tools/fetch",
    fakeFetch
  ).fetch("https://example.com/article", { maxChars: 20_000 });
  assert.equal(result.provider, "deepseek");
  assert.equal(result.title, "DeepSeek article");
  assert.match(result.content, /Markdown content/);
  assert.equal(result.contentType, "text/markdown");
});

test("Firecrawl web-fetch provider maps scrape markdown", async () => {
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer fc-test");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          markdown: "# Firecrawl article\n\n## Section\n\nMarkdown content.",
          metadata: {
            title: "Firecrawl article",
            description: "Article description",
            language: "zh-CN",
            sourceURL: "https://example.com/article",
            statusCode: 200,
            author: "Author",
            publishedTime: "2026-11-25T00:00:00Z"
          }
        }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const result = await new FirecrawlWebFetchProvider(
    "fc-test",
    "https://api.firecrawl.dev/v2/scrape",
    fakeFetch
  ).fetch("https://example.com/article", { maxChars: 20_000 });
  assert.deepEqual(requestBody, {
    url: "https://example.com/article",
    formats: ["markdown"],
    onlyMainContent: true
  });
  assert.equal(result.provider, "firecrawl");
  assert.equal(result.title, "Firecrawl article");
  assert.equal(result.description, "Article description");
  assert.equal(result.author, "Author");
  assert.equal(result.publishedAt, "2026-11-25T00:00:00Z");
  assert.equal(result.language, "zh-CN");
  assert.equal(result.status, 200);
  assert.equal(result.contentType, "text/markdown");
  assert.match(result.content, /Markdown content/);
  assert.deepEqual(result.headings, ["Firecrawl article", "Section"]);
  assert.equal(result.truncated, false);
});

test("Firecrawl web-fetch truncates and reports API errors", async () => {
  const okFetch = (async () =>
    new Response(
      JSON.stringify({
        success: true,
        data: { markdown: `# Title\n\n${"x".repeat(5_000)}` }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )) as typeof fetch;
  const truncated = await new FirecrawlWebFetchProvider(
    "",
    "https://api.firecrawl.dev/v2/scrape",
    okFetch
  ).fetch("https://example.com/long", { maxChars: 1_000 });
  assert.equal(truncated.content.length, 1_000);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.contentLength, 5_009);

  const errorFetch = (async () =>
    new Response(
      JSON.stringify({ success: false, error: "Rate limit exceeded" }),
      { status: 429, headers: { "content-type": "application/json" } }
    )) as typeof fetch;
  await assert.rejects(
    () =>
      new FirecrawlWebFetchProvider(
        "fc-test",
        "https://api.firecrawl.dev/v2/scrape",
        errorFetch
      ).fetch("https://example.com/article"),
    /Firecrawl scrape HTTP 429: Rate limit exceeded/
  );
});

test("Serper web-fetch provider maps scrape markdown and metadata", async () => {
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-api-key"), "serper-test");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        text: "Plain content",
        markdown: "# Serper article\n\n## Section\n\nMarkdown content.",
        metadata: {
          title: "Serper article",
          description: "Article description",
          author: "Author",
          publishedTime: "2026-12-01T00:00:00Z",
          language: "zh-CN",
          sourceURL: "https://example.com/final",
          statusCode: 200
        },
        images: [
          "https://cdn.example.com/one.jpg",
          { url: "/two.jpg", alt: "Two" }
        ],
        links: [
          "https://example.com/a",
          { href: "/b", text: "B" }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const result = await new SerperWebFetchProvider(
    "serper-test",
    "https://scrape.serper.dev",
    fakeFetch
  ).fetch("https://example.com/article", { maxChars: 20_000 });
  assert.deepEqual(requestBody, {
    url: "https://example.com/article",
    includeMarkdown: true,
    includeImages: true,
    includeLinks: true
  });
  assert.equal(result.provider, "serper");
  assert.equal(result.finalUrl, "https://example.com/final");
  assert.equal(result.title, "Serper article");
  assert.equal(result.description, "Article description");
  assert.equal(result.author, "Author");
  assert.equal(result.publishedAt, "2026-12-01T00:00:00Z");
  assert.equal(result.language, "zh-CN");
  assert.equal(result.status, 200);
  assert.equal(result.contentType, "text/markdown");
  assert.match(result.content, /Markdown content/);
  assert.deepEqual(result.headings, ["Serper article", "Section"]);
  assert.deepEqual(result.images, [
    { alt: "", url: "https://cdn.example.com/one.jpg" },
    { alt: "Two", url: "https://example.com/two.jpg" }
  ]);
  assert.deepEqual(result.links, [
    { text: "", url: "https://example.com/a" },
    { text: "B", url: "https://example.com/b" }
  ]);
});

test("Serper web-fetch provider reports API errors", async () => {
  const fakeFetch = (async () =>
    new Response(
      JSON.stringify({ message: "Unauthorized.", statusCode: 403 }),
      { status: 403, headers: { "content-type": "application/json" } }
    )) as typeof fetch;
  await assert.rejects(
    () =>
      new SerperWebFetchProvider(
        "serper-bad",
        "https://scrape.serper.dev",
        fakeFetch
      ).fetch("https://example.com/article"),
    /Serper scrape HTTP 403: Unauthorized\./
  );
});

test("web-fetch plugin registers the web_fetch agent tool", async () => {
  const provider: WebFetchProvider = {
    name: "mock",
    async fetch(url): Promise<WebFetchResult> {
      return {
        provider: "mock",
        requestedUrl: url,
        finalUrl: url,
        status: 200,
        contentType: "text/plain",
        title: "Mock",
        description: "",
        author: "",
        publishedAt: "",
        language: "en",
        content: "mock content",
        headings: [],
        links: [],
        images: [
          { alt: "封面", url: "https://example.com/cover.png" }
        ],
        contentLength: 12,
        truncated: false,
        fetchedAt: "2026-11-30T00:00:00.000Z"
      };
    }
  };
  const tools = new ToolRegistry();
  const plugins = new PluginRegistry(new SessionLog(), tools);
  await plugins.setup([
    createWebFetchPlugin({
      service: new WebFetchService(provider)
    })
  ]);
  try {
    assert.ok(tools.schemas().some((schema) => schema.name === "web_fetch"));
    const result = await tools.execute(
      {
        id: "webfetch-1",
        name: "web_fetch",
        arguments: { url: "https://example.com", maxChars: 1000 }
      },
      { sessionId: "test", signal: new AbortController().signal }
    );
    assert.equal(result.isError, false);
    assert.match(result.content, /mock content/);
    assert.match(result.content, /https:\/\/example\.com\/cover\.png/);
  } finally {
    await plugins.dispose();
  }
});

test("web-fetch plugin compact mode caps content and drops metadata", async () => {
  let receivedMaxChars = 0;
  const provider: WebFetchProvider = {
    name: "mock",
    async fetch(url, options): Promise<WebFetchResult> {
      receivedMaxChars = options?.maxChars ?? 0;
      return {
        provider: "mock",
        requestedUrl: url,
        finalUrl: url,
        status: 200,
        contentType: "text/markdown",
        title: "标题",
        description: "描述",
        author: "作者",
        publishedAt: "2026-12-01",
        language: "zh",
        content: "正".repeat(20_000),
        headings: ["大标题"],
        links: [{ text: "链接", url: "https://example.com/link" }],
        pagination: [{ text: "下一页", url: "https://example.com/page/2" }],
        pageInfo: {
          currentPage: 1,
          totalPages: 59,
          pageSize: 14,
          totalItems: 814,
          urlTemplate: "https://example.com/page/{page}"
        },
        breadcrumb: [
          { text: "首页", url: "https://example.com/" },
          { text: "计算机学院", url: "https://example.com/college" },
          { text: "计算机学院", url: "https://example.com/college-old" },
          { text: "本科生通知", url: "https://example.com/notice" }
        ],
        images: [
          { alt: "封面", url: "https://example.com/cover.png" },
          { alt: "图标", url: "https://example.com/icon.svg" },
          { alt: "徽标", url: "https://example.com/favicon.ico" }
        ],
        contentLength: 20_000,
        truncated: false,
        fetchedAt: "2026-12-10T00:00:00.000Z"
      };
    }
  };
  const tools = new ToolRegistry();
  const plugins = new PluginRegistry(new SessionLog(), tools);
  await plugins.setup([
    createWebFetchPlugin({
      service: new WebFetchService(provider),
      defaultMaxChars: 8_000,
      maxResultChars: 10_000,
      compact: true
    })
  ]);
  try {
    const result = await tools.execute(
      { id: "webfetch-compact", name: "web_fetch", arguments: { url: "https://example.com" } },
      { sessionId: "test", signal: new AbortController().signal }
    );
    assert.equal(result.isError, false);
    assert.equal(receivedMaxChars, 8_000);
    assert.ok(result.content.length <= 10_000 + 20);
    assert.match(result.content, /标题/);
    assert.match(result.content, /2026-12-01/);
    assert.match(result.content, /cover.png/);
    assert.doesNotMatch(result.content, /icon\.svg/);
    assert.doesNotMatch(result.content, /favicon\.ico/);
    assert.ok(!result.content.includes("大标题"));
    assert.match(result.content, /pagination/);
    assert.match(result.content, /example\.com\/page\/2/);
    assert.match(result.content, /pageInfo/);
    assert.match(result.content, /page\/\{page\}/);
    assert.match(result.content, /"warning"/);
    assert.match(result.content, /相邻重复层级/);
  } finally {
    await plugins.dispose();
  }
});

test("web-fetch extracts lazy-loaded images and prefers real sources", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      `<html><body><article><p>正文内容</p></article>
       <img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-src="https://cdn.example.com/lazy.jpg" alt="懒加载">
      </body></html>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
    );
  try {
    const result = await new WebFetchService().fetch(
      "https://example.com/lazy"
    );
    assert.deepEqual(result.images, [
      { alt: "懒加载", url: "https://cdn.example.com/lazy.jpg" }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("web-fetch decodes GBK pages declared by header or meta", async () => {
  const originalFetch = globalThis.fetch;
  const gbkHello = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
  const gbkPage = (headPrefix: string, headSuffix: string): Buffer =>
    Buffer.concat([
      Buffer.from(`<html><head>${headPrefix}`, "ascii"),
      gbkHello,
      Buffer.from(`${headSuffix}</head><body><article><p>`, "ascii"),
      gbkHello,
      Buffer.from("</p></article></body></html>", "ascii")
    ]);

  try {
    globalThis.fetch = async () =>
      new Response(
        gbkPage('<meta property="og:title" content="', '">') as unknown as BodyInit,
        {
          status: 200,
          headers: { "content-type": "text/html; charset=gbk" }
        }
      );
    const fromHeader = await new WebFetchService().fetch(
      "https://example.com/header"
    );
    assert.equal(fromHeader.title, "你好");
    assert.match(fromHeader.content, /你好/);

    globalThis.fetch = async () =>
      new Response(
        gbkPage(
          '<meta charset="gb2312"><meta property="og:title" content="',
          '">'
        ) as unknown as BodyInit,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    const fromMeta = await new WebFetchService().fetch(
      "https://example.com/meta"
    );
    assert.equal(fromMeta.title, "你好");
    assert.match(fromMeta.content, /你好/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("web-fetch provider selection supports a fallback chain", () => {
  const provider = createWebFetchProvider({
    WEB_FETCH_PROVIDER: "firecrawl, tavily",
    FIRECRAWL_API_KEY: "fc-test",
    TAVILY_API_KEY: "tvly-test"
  });
  assert.equal(provider.name, "firecrawl,tavily");
  const withBrowser = createWebFetchProvider({
    WEB_FETCH_PROVIDER: "serper,browser",
    SERPER_API_KEY: "serper-test"
  });
  assert.equal(withBrowser.name, "http,serper,browser");
  assert.throws(
    () =>
      createWebFetchProvider({
        WEB_FETCH_PROVIDER: "firecrawl,unknown",
        FIRECRAWL_API_KEY: "fc-test"
      }),
    /未知 Web Fetch Provider: unknown/
  );
});

test("fallback web-fetch provider falls back on failures and aggregates errors", async () => {
  const resultFor = (provider: string): WebFetchResult => ({
    provider,
    requestedUrl: "https://example.com",
    finalUrl: "https://example.com",
    status: 200,
    contentType: "text/markdown",
    title: "Title",
    description: "",
    author: "",
    publishedAt: "",
    language: "",
    content: "content",
    headings: [],
    links: [],
    images: [],
    contentLength: 7,
    truncated: false,
    fetchedAt: "2026-12-14T00:00:00.000Z"
  });
  const failing: WebFetchProvider = {
    name: "firecrawl",
    async fetch() {
      throw new Error("Firecrawl scrape HTTP 429: rate limited");
    }
  };
  let backupCalls = 0;
  const backup: WebFetchProvider = {
    name: "tavily",
    async fetch() {
      backupCalls += 1;
      return resultFor("tavily");
    }
  };
  const result = await new FallbackWebFetchProvider([
    failing,
    backup
  ]).fetch("https://example.com");
  assert.equal(result.provider, "tavily");
  assert.equal(backupCalls, 1);

  const failingBackup: WebFetchProvider = {
    name: "tavily",
    async fetch() {
      throw new Error("Tavily extract returned no content");
    }
  };
  await assert.rejects(
    () =>
      new FallbackWebFetchProvider([failing, failingBackup]).fetch(
        "https://example.com"
      ),
    /All web fetch providers failed: firecrawl: Firecrawl scrape HTTP 429: rate limited; tavily: Tavily extract returned no content/
  );
});

test("fallback web-fetch provider times out a slow provider and continues", async () => {
  const baseResult: WebFetchResult = {
    provider: "tavily",
    requestedUrl: "https://example.com",
    finalUrl: "https://example.com",
    status: 200,
    contentType: "text/markdown",
    title: "Title",
    description: "",
    author: "",
    publishedAt: "",
    language: "",
    content: "content",
    headings: [],
    links: [],
    images: [],
    contentLength: 7,
    truncated: false,
    fetchedAt: "2026-12-20T00:00:00.000Z"
  };
  const slow: WebFetchProvider = {
    name: "http",
    async fetch(_url, options) {
      return await new Promise<WebFetchResult>((_resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true }
        );
      });
    }
  };
  const fast: WebFetchProvider = {
    name: "tavily",
    async fetch() {
      return baseResult;
    }
  };
  const startedAt = Date.now();
  const result = await new FallbackWebFetchProvider([slow, fast], {
    providerTimeoutMs: 30,
    totalTimeoutMs: 500
  }).fetch("https://example.com");
  assert.equal(result.provider, "tavily");
  assert.ok(Date.now() - startedAt < 500);

  const slowAgain: WebFetchProvider = {
    name: "http",
    async fetch(_url, options) {
      return await new Promise<WebFetchResult>((_resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true }
        );
      });
    }
  };
  await assert.rejects(
    () =>
      new FallbackWebFetchProvider([slowAgain], {
        providerTimeoutMs: 25,
        totalTimeoutMs: 200
      }).fetch("https://example.com"),
    /All web fetch providers failed: http: timed out after 25ms/
  );
});

test("web-fetch service defers provider configuration errors until use", () => {
  const saved = process.env.WEB_FETCH_PROVIDER;
  process.env.WEB_FETCH_PROVIDER = "unknown";
  try {
    const service = new WebFetchService();
    assert.throws(() => service.name, /未知 Web Fetch Provider/);
  } finally {
    if (saved === undefined) delete process.env.WEB_FETCH_PROVIDER;
    else process.env.WEB_FETCH_PROVIDER = saved;
  }
});

test("fallback web-fetch provider skips challenge and login-wall pages", async () => {
  const challengeResult: WebFetchResult = {
    provider: "serper",
    requestedUrl: "https://www.zhihu.com/question/1",
    finalUrl: "https://www.zhihu.com/signin",
    status: 200,
    contentType: "text/html",
    title: "安全验证",
    description: "",
    author: "",
    publishedAt: "",
    language: "zh-CN",
    content: "请完成安全验证后继续访问",
    headings: [],
    links: [],
    images: [],
    contentLength: 13,
    truncated: false,
    fetchedAt: "2026-12-15T00:00:00.000Z"
  };
  assert.equal(isBlockedOrChallengeResult(challengeResult), true);
  const blocked: WebFetchProvider = {
    name: "serper",
    async fetch() {
      return challengeResult;
    }
  };
  const good: WebFetchProvider = {
    name: "browser",
    async fetch(url) {
      return {
        ...challengeResult,
        provider: "browser",
        requestedUrl: url,
        finalUrl: url,
        status: 200,
        title: "正常页面",
        content: "这是渲染后的完整正文内容".repeat(10),
        contentLength: 130
      };
    }
  };
  const result = await new FallbackWebFetchProvider([blocked, good]).fetch(
    "https://www.zhihu.com/question/1"
  );
  assert.equal(result.provider, "browser");
  assert.match(result.content, /完整正文/);

  const longArticle: WebFetchResult = {
    ...challengeResult,
    title: "如何设计安全验证系统",
    content: `本文讨论登录和验证码设计。${"正文内容".repeat(200)}`,
    contentLength: 800
  };
  assert.equal(isBlockedOrChallengeResult(longArticle), false);
});

test("fallback web-fetch provider skips navigation-only and footer-only extractions", async () => {
  const baseResult: WebFetchResult = {
    provider: "tavily",
    requestedUrl: "https://example.com/list",
    finalUrl: "https://example.com/list",
    status: 200,
    contentType: "text/markdown",
    title: "",
    description: "",
    author: "",
    publishedAt: "",
    language: "",
    content: "",
    headings: [],
    links: [],
    images: [],
    contentLength: 0,
    truncated: false,
    fetchedAt: "2026-12-17T00:00:00.000Z"
  };
  const navigationShell = `${Array.from(
    { length: 12 },
    (_item, index) => `- [导航栏目${index}](https://example.com/menu/${index})`
  ).join("\n")}\n\n栏目`;
  const footerOnly =
    "# 通知公告\n\n地址：某市某区某路1号 邮政编码：510000 邮箱：office@example.com\n\n" +
    "综合事务：020-81182511；教务工作：020-81182588；学生工作：020-81182520。";
  const excerpts = [navigationShell, footerOnly];
  let calls = 0;
  const lowQuality: WebFetchProvider = {
    name: "tavily",
    async fetch() {
      return {
        ...baseResult,
        content: excerpts[calls++] ?? "",
        contentLength: (excerpts[calls - 1] ?? "").length
      };
    }
  };
  const good: WebFetchProvider = {
    name: "browser",
    async fetch(url) {
      return {
        ...baseResult,
        provider: "browser",
        requestedUrl: url,
        finalUrl: url,
        content:
          "2024-09-18 关于补充公示推荐免试研究生名单的通知\n2024-09-14 关于四六级考试报名的通知",
        contentLength: 46
      };
    }
  };
  for (let index = 0; index < 2; index += 1) {
    const result = await new FallbackWebFetchProvider([
      lowQuality,
      good
    ]).fetch("https://example.com/list");
    assert.equal(result.provider, "browser");
    assert.match(result.content, /推荐免试研究生/);
  }

  let goodCalls = 0;
  const cleanList: WebFetchProvider = {
    name: "tavily",
    async fetch() {
      goodCalls += 1;
      return {
        ...baseResult,
        content:
          "2024-09-18 [推免名单公示](https://example.com/1)\n" +
          "2024-09-14 [四六级报名](https://example.com/2)\n" +
          "2024-09-13 [推免预报名](https://example.com/3)",
        contentLength: 110
      };
    }
  };
  const fallbackGood: WebFetchProvider = {
    name: "browser",
    async fetch() {
      throw new Error("should not be called");
    }
  };
  const cleanResult = await new FallbackWebFetchProvider([
    cleanList,
    fallbackGood
  ]).fetch("https://example.com/list");
  assert.equal(goodCalls, 1);
  assert.equal(cleanResult.provider, "tavily");
});
