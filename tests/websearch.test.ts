import assert from "node:assert/strict";
import test from "node:test";
import {
  BingSearchProvider,
  DeepSeekSearchProvider,
  FallbackSearchProvider,
  FirecrawlSearchProvider,
  SerperSearchProvider,
  TavilySearchProvider,
  WebSearchService,
  createSearchProvider,
  type SearchProvider
} from "../src/core/websearch";

test("Bing provider parses search results", async () => {
  const html = `<ol>
    <li class="b_algo"><h2><a href="https://example.com/a">结果 A</a></h2><div class="b_caption"><p>摘要 A</p></div></li>
    <li class="b_algo"><h2><a href="https://example.com/b">结果 B</a></h2><div class="b_caption"><p>摘要 B</p></div></li>
  </ol>`;
  const fakeFetch = (async () => new Response(html, { status: 200 })) as typeof fetch;
  const response = await new BingSearchProvider("https://example.com/search", fakeFetch).search("test", { limit: 2 });
  assert.equal(response.provider, "bing");
  assert.equal(response.results.length, 2);
  assert.deepEqual(response.results[0], {
    title: "结果 A",
    url: "https://example.com/a",
    snippet: "摘要 A"
  });
});

test("Tavily provider uses bearer auth and maps rich results", async () => {
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer tvly-test");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        answer: "Tavily answer",
        results: [
          {
            title: "Tavily result",
            url: "https://example.com/tavily",
            content: "snippet",
            raw_content: "full content",
            score: 0.91,
            published_date: "2026-11-20T00:00:00Z"
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const response = await new TavilySearchProvider(
    "tvly-test",
    "https://api.tavily.com/search",
    fakeFetch
  ).search("test", {
    limit: 5,
    topic: "news",
    includeContent: true
  });
  assert.equal(requestBody.topic, "news");
  assert.equal(requestBody.include_raw_content, true);
  assert.equal(response.answer, "Tavily answer");
  assert.equal(response.results[0]?.content, "full content");
  assert.equal(response.results[0]?.score, 0.91);
});

test("DeepSeek provider calls the tools search endpoint", async () => {
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer deepseek-test");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        results: [
          {
            rerank_score: 2.2,
            title: "DeepSeek result",
            url: "https://example.com/deepseek",
            snippet: "short",
            summary: "long summary",
            content: "full content",
            site_name: "Example",
            date: "2026-11-25T00:00:00Z"
          }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const response = await new DeepSeekSearchProvider(
    "deepseek-test",
    "https://api.deepseek.com/v1/tools/search",
    fakeFetch
  ).search("test", { limit: 5, includeContent: true });
  assert.equal(requestBody.count, 5);
  assert.equal(requestBody.need_content, true);
  assert.equal(response.results[0]?.summary, "long summary");
  assert.equal(response.results[0]?.siteName, "Example");
  assert.equal(response.results[0]?.score, 2.2);
});

test("Firecrawl provider uses bearer auth and maps search results", async () => {
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer fc-test");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          web: [
            {
              title: "Firecrawl result",
              url: "https://example.com/firecrawl",
              description: "search snippet",
              position: 1
            },
            { title: "", url: "https://example.com/skip", description: "" }
          ]
        }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const response = await new FirecrawlSearchProvider(
    "fc-test",
    "https://api.firecrawl.dev/v2/search",
    fakeFetch
  ).search("蔡徐坤 微博", { limit: 5 });
  assert.deepEqual(requestBody, { query: "蔡徐坤 微博", limit: 5 });
  assert.equal(response.provider, "firecrawl");
  assert.equal(response.results.length, 1);
  assert.deepEqual(response.results[0], {
    title: "Firecrawl result",
    url: "https://example.com/firecrawl",
    snippet: "search snippet"
  });
});

test("Firecrawl provider reports API errors", async () => {
  const fakeFetch = (async () =>
    new Response(
      JSON.stringify({ success: false, error: "Unauthorized" }),
      { status: 401, headers: { "content-type": "application/json" } }
    )) as typeof fetch;
  await assert.rejects(
    () =>
      new FirecrawlSearchProvider(
        "fc-bad",
        "https://api.firecrawl.dev/v2/search",
        fakeFetch
      ).search("test"),
    /Firecrawl search HTTP 401: Unauthorized/
  );
});

test("Serper provider uses X-API-KEY and maps organic results", async () => {
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-api-key"), "serper-test");
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        answerBox: { answer: "Serper answer" },
        organic: [
          {
            title: "Serper result",
            link: "https://example.com/serper",
            snippet: "search snippet",
            date: "2026-12-01",
            source: "Example"
          },
          { title: "", link: "https://example.com/skip", snippet: "" }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;

  const response = await new SerperSearchProvider(
    "serper-test",
    "https://google.serper.dev/search",
    fakeFetch
  ).search("test", { limit: 3, timeRange: "week" });
  assert.deepEqual(requestBody, { q: "test", num: 3, tbs: "qdr:w" });
  assert.equal(response.provider, "serper");
  assert.equal(response.answer, "Serper answer");
  assert.deepEqual(response.results, [
    {
      title: "Serper result",
      url: "https://example.com/serper",
      snippet: "search snippet",
      siteName: "Example",
      publishedDate: "2026-12-01"
    }
  ]);
});

test("Serper provider reports API errors", async () => {
  const fakeFetch = (async () =>
    new Response(
      JSON.stringify({ message: "Unauthorized.", statusCode: 403 }),
      { status: 403, headers: { "content-type": "application/json" } }
    )) as typeof fetch;
  await assert.rejects(
    () =>
      new SerperSearchProvider(
        "serper-bad",
        "https://google.serper.dev/search",
        fakeFetch
      ).search("test"),
    /Serper search HTTP 403: Unauthorized\./
  );
});

test("search provider selection requires an explicit paid provider", () => {
  assert.equal(
    createSearchProvider({
      WEB_SEARCH_PROVIDER: "tavily",
      TAVILY_API_KEY: "tvly-test"
    }).name,
    "tavily"
  );
  assert.equal(
    createSearchProvider({
      WEB_SEARCH_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: "deepseek-test"
    }).name,
    "deepseek"
  );
  assert.equal(
    createSearchProvider({
      WEB_SEARCH_PROVIDER: "firecrawl",
      FIRECRAWL_API_KEY: "fc-test"
    }).name,
    "firecrawl"
  );
  assert.equal(
    createSearchProvider({ WEB_SEARCH_PROVIDER: "firecrawl" }).name,
    "firecrawl"
  );
  assert.equal(
    createSearchProvider({
      WEB_SEARCH_PROVIDER: "serper",
      SERPER_API_KEY: "serper-test"
    }).name,
    "serper"
  );
  assert.throws(
    () => createSearchProvider({ WEB_SEARCH_PROVIDER: "serper" }),
    /SERPER_API_KEY/
  );
  assert.throws(
    () => createSearchProvider({ WEB_SEARCH_PROVIDER: "deepseek" }),
    /DEEPSEEK_API_KEY/
  );
  assert.equal(
    createSearchProvider({ TAVILY_API_KEY: "tvly-test" }).name,
    "bing"
  );
  assert.throws(
    () => createSearchProvider({ WEB_SEARCH_PROVIDER: "unknown" }),
    /未知 Web Search Provider/
  );
});

test("search provider selection supports a comma-separated fallback chain", () => {
  const provider = createSearchProvider({
    WEB_SEARCH_PROVIDER: "firecrawl, tavily",
    FIRECRAWL_API_KEY: "fc-test",
    TAVILY_API_KEY: "tvly-test"
  });
  assert.equal(provider.name, "firecrawl,tavily");
  assert.throws(
    () => createSearchProvider({ WEB_SEARCH_PROVIDER: "firecrawl,unknown" }),
    /未知 Web Search Provider: unknown/
  );
});

test("fallback search provider tries the next provider on failure or empty results", async () => {
  let backupCalls = 0;
  const failing: SearchProvider = {
    name: "firecrawl",
    async search() {
      throw new Error("Firecrawl search HTTP 429: rate limited");
    }
  };
  const empty: SearchProvider = {
    name: "empty",
    async search(query) {
      return { query, provider: "empty", results: [] };
    }
  };
  const backup: SearchProvider = {
    name: "tavily",
    async search(query) {
      backupCalls += 1;
      return {
        query,
        provider: "tavily",
        results: [
          { title: "结果", url: "https://example.com", snippet: "摘要" }
        ]
      };
    }
  };
  const response = await new FallbackSearchProvider([
    failing,
    empty,
    backup
  ]).search("test");
  assert.equal(response.provider, "tavily");
  assert.equal(backupCalls, 1);
});

test("fallback search provider aggregates failures and does not run after abort", async () => {
  const failing: SearchProvider = {
    name: "firecrawl",
    async search() {
      throw new Error("quota exceeded");
    }
  };
  await assert.rejects(
    () => new FallbackSearchProvider([failing, failing]).search("test"),
    /All search providers failed: firecrawl: quota exceeded; firecrawl: quota exceeded/
  );

  let calls = 0;
  const counting: SearchProvider = {
    name: "counting",
    async search(query) {
      calls += 1;
      return { query, provider: "counting", results: [] };
    }
  };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      new FallbackSearchProvider([counting]).search("test", {
        signal: controller.signal
      })
  );
  assert.equal(calls, 0);
});

test("search service defers provider configuration errors until use", () => {
  const savedProvider = process.env.WEB_SEARCH_PROVIDER;
  const savedKey = process.env.TAVILY_API_KEY;
  process.env.WEB_SEARCH_PROVIDER = "tavily";
  process.env.TAVILY_API_KEY = "";
  try {
    const service = new WebSearchService();
    assert.throws(() => service.name, /TAVILY_API_KEY/);
  } finally {
    if (savedProvider === undefined) delete process.env.WEB_SEARCH_PROVIDER;
    else process.env.WEB_SEARCH_PROVIDER = savedProvider;
    if (savedKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = savedKey;
  }
});
