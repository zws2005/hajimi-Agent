import assert from "node:assert/strict";
import test from "node:test";
import {
  BingSearchProvider,
  DeepSeekSearchProvider,
  FirecrawlSearchProvider,
  TavilySearchProvider,
  WebSearchService,
  createSearchProvider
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
