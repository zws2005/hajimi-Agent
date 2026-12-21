import assert from "node:assert/strict";
import test from "node:test";
import {
  BingSearchProvider,
  DeepSeekSearchProvider,
  FallbackSearchProvider,
  FirecrawlSearchProvider,
  SerperSearchProvider,
  SoSearchProvider,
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

test("So provider parses 360 search results", async () => {
  const html = `<ul>
    <li class="res-list"><h3><a href="https://www.so.com/link?m=abc" data-mdurl="https://example.com/a">结果 A</a></h3><div class="res-desc"> 摘要  A </div></li>
    <li class="res-list"><h3><a href="https://example.com/b">结果 B</a></h3><div class="res-list-summary">摘要 B</div></li>
    <li class="res-list"><h3></h3></li>
    <li class="res-list"><h3><a href="https://example.com/c" data-mdurl="javascript:alert(1)">结果 C</a></h3><p class="mh-desc">摘要 C</p></li>
  </ul>`;
  let requestedUrl = "";
  let requestSignal: AbortSignal | null | undefined;
  const fakeFetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    requestedUrl = String(input);
    requestSignal = init?.signal;
    return new Response(html, { status: 200 });
  }) as typeof fetch;

  const response = await new SoSearchProvider(
    "https://example.com/search",
    fakeFetch
  ).search("测试 查询", { limit: 3 });
  assert.equal(new URL(requestedUrl).searchParams.get("q"), "测试 查询");
  assert.ok(requestSignal);
  assert.equal(response.provider, "so");
  assert.deepEqual(response.results, [
    { title: "结果 A", url: "https://example.com/a", snippet: "摘要 A" },
    { title: "结果 B", url: "https://example.com/b", snippet: "摘要 B" },
    { title: "结果 C", url: "https://example.com/c", snippet: "摘要 C" }
  ]);
});

test("So provider reports HTTP errors", async () => {
  const fakeFetch = (async () =>
    new Response("busy", { status: 503 })) as typeof fetch;
  await assert.rejects(
    () =>
      new SoSearchProvider("https://example.com/search", fakeFetch).search(
        "test"
      ),
    /So search HTTP 503/
  );
});

test("So provider times out stalled requests without leaking AbortError", async () => {
  const fakeFetch = (async (
    _input: string | URL | Request,
    init?: RequestInit
  ) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("missing abort signal"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        },
        { once: true }
      );
    })) as typeof fetch;

  await assert.rejects(
    () =>
      new SoSearchProvider(
        "https://example.com/search",
        fakeFetch,
        20
      ).search("test"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /So search timed out after 20ms/);
      assert.notEqual(error.name, "AbortError");
      return true;
    }
  );
});

test("So provider forwards caller abort signals", async () => {
  let called = false;
  const fakeFetch = (async () => {
    called = true;
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      new SoSearchProvider("https://example.com/search", fakeFetch).search(
        "test",
        { signal: controller.signal }
      ),
    (error: unknown) =>
      error instanceof Error && error.name === "AbortError"
  );
  assert.equal(called, false);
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
    createSearchProvider({ WEB_SEARCH_PROVIDER: "so" }).name,
    "so"
  );
  assert.equal(
    createSearchProvider({ WEB_SEARCH_PROVIDER: "360" }).name,
    "so"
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
    WEB_SEARCH_PROVIDER: "firecrawl, tavily, so",
    FIRECRAWL_API_KEY: "fc-test",
    TAVILY_API_KEY: "tvly-test"
  });
  assert.equal(provider.name, "firecrawl,tavily,so");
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

test("fallback search provider cross-checks only when requested or results are few", async () => {
  let secondaryCalls = 0;
  let receivedLimit = 0;
  const primary: SearchProvider = {
    name: "primary",
    async search(query) {
      return {
        query,
        provider: "primary",
        results: [
          { title: "A", url: "https://example.com/a", snippet: "a" },
          { title: "B", url: "https://example.com/b", snippet: "b" }
        ]
      };
    }
  };
  const secondary: SearchProvider = {
    name: "secondary",
    async search(query, options) {
      secondaryCalls += 1;
      receivedLimit = options?.limit ?? 0;
      return {
        query,
        provider: "secondary",
        results: [
          { title: "C", url: "https://example.com/c", snippet: "c" }
        ]
      };
    }
  };
  const provider = new FallbackSearchProvider([primary, secondary]);

  const normal = await provider.search("test", { limit: 5 });
  assert.equal(secondaryCalls, 0);
  assert.equal(normal.crossCheck, undefined);

  const checked = await provider.search("test", {
    limit: 8,
    crossCheck: true
  });
  assert.equal(secondaryCalls, 1);
  assert.equal(receivedLimit, 3);
  assert.deepEqual(checked.crossCheck, {
    provider: "secondary",
    reason: "requested",
    results: [
      { title: "C", url: "https://example.com/c", snippet: "c" }
    ]
  });
});

test("fallback search provider auto cross-checks when primary returns few results", async () => {
  const primary: SearchProvider = {
    name: "primary",
    async search(query) {
      return {
        query,
        provider: "primary",
        results: [
          { title: "Only", url: "https://example.com/only", snippet: "only" }
        ]
      };
    }
  };
  const secondary: SearchProvider = {
    name: "secondary",
    async search(query) {
      return {
        query,
        provider: "secondary",
        results: [
          { title: "More", url: "https://example.com/more", snippet: "more" }
        ]
      };
    }
  };
  const response = await new FallbackSearchProvider([
    primary,
    secondary
  ]).search("test");

  assert.equal(response.provider, "primary");
  assert.equal(response.results.length, 1);
  assert.equal(response.crossCheck?.provider, "secondary");
  assert.equal(response.crossCheck?.reason, "few-results");
  assert.equal(response.crossCheck?.results[0]?.url, "https://example.com/more");
});

test("fallback search provider switches with a simplified query when primary results are login-gated", async () => {
  let secondaryCalls = 0;
  let receivedQuery = "";
  const primary: SearchProvider = {
    name: "tavily",
    async search(query) {
      return {
        query,
        provider: "tavily",
        results: [
          {
            title: "某用户 - 知乎",
            url: "https://www.zhihu.com/people/example/answers?sort_by=votes_up",
            snippet: "他的回答 按时间排序 请登录后查看 登录/注册"
          },
          {
            title: "某用户 - 知乎",
            url: "https://www.zhihu.com/people/example/answers",
            snippet: "动态 回答 1,476 请登录后查看 登录"
          }
        ]
      };
    }
  };
  const secondary: SearchProvider = {
    name: "serper",
    async search(query) {
      secondaryCalls += 1;
      receivedQuery = query;
      return {
        query,
        provider: "serper",
        results: [
          {
            title: "某主题为什么难以复制？",
            url: "https://www.zhihu.com/question/1",
            snippet: "某用户 · 赞同1.6 万"
          },
          {
            title: "某用户赞同过的回答",
            url: "https://www.zhihu.com/question/2",
            snippet: "某用户 赞同了回答"
          }
        ]
      };
    }
  };

  const response = await new FallbackSearchProvider([
    primary,
    secondary
  ]).search('"某用户" 知乎 赞同最多 回答', { limit: 5 });

  assert.equal(response.provider, "serper");
  assert.equal(response.results.length, 2);
  assert.equal(secondaryCalls, 1);
  assert.equal(receivedQuery, '"某用户" 知乎 赞同 回答');
  assert.equal(response.results[0]?.url, "https://www.zhihu.com/question/1");
  assert.equal(response.crossCheck, undefined);
});

test("fallback search provider simplifies when only platform results are login-gated in mixed results", async () => {
  let secondaryCalls = 0;
  let receivedQuery = "";
  const primary: SearchProvider = {
    name: "tavily",
    async search(query) {
      return {
        query,
        provider: "tavily",
        results: [
          {
            title: "某用户 - 知乎",
            url: "https://www.zhihu.com/people/example/answers?sort_by=votes_up",
            snippet: "他的回答 按时间排序 请登录后查看 登录/注册"
          },
          {
            title: "某用户 - 知乎",
            url: "https://www.zhihu.com/people/example/answers",
            snippet: "动态 回答 1,476 请登录后查看 登录"
          },
          {
            title: "某用户 - 某公司员工名录",
            url: "https://example.com/directory/example",
            snippet: "某用户 任职记录"
          }
        ]
      };
    }
  };
  const secondary: SearchProvider = {
    name: "serper",
    async search(query) {
      secondaryCalls += 1;
      receivedQuery = query;
      return {
        query,
        provider: "serper",
        results: [
          {
            title: "某主题为什么难以复制？",
            url: "https://www.zhihu.com/question/1",
            snippet: "某用户 · 赞同1.6 万"
          },
          {
            title: "某用户赞同过的回答",
            url: "https://www.zhihu.com/question/2",
            snippet: "某用户 赞同了回答"
          }
        ]
      };
    }
  };

  const response = await new FallbackSearchProvider([
    primary,
    secondary
  ]).search('"某用户" 知乎 赞同最多 回答', { limit: 5 });

  assert.equal(response.provider, "serper");
  assert.equal(secondaryCalls, 1);
  assert.equal(receivedQuery, '"某用户" 知乎 赞同 回答');
  assert.equal(response.results[0]?.url, "https://www.zhihu.com/question/1");
});

test("fallback search provider switches providers when quoted and platform constraints are missing", async () => {
  let secondaryCalls = 0;
  let receivedLimit = 0;
  const primary: SearchProvider = {
    name: "tavily",
    async search(query, options) {
      assert.equal(options?.limit, 8);
      return {
        query,
        provider: "tavily",
        results: [
          { title: "王武帝 - LinkedIn", url: "https://www.linkedin.com/in/a", snippet: "王武帝" },
          { title: "王武帝 - LinkedIn", url: "https://www.linkedin.com/in/b", snippet: "王武帝" },
          { title: "汉武帝", url: "https://example.com/han", snippet: "刘彻" }
        ]
      };
    }
  };
  const secondary: SearchProvider = {
    name: "serper",
    async search(query, options) {
      secondaryCalls += 1;
      receivedLimit = options?.limit ?? 0;
      return {
        query,
        provider: "serper",
        results: [
          { title: "贾南风与武则天", url: "https://www.zhihu.com/question/1", snippet: "同意答主王武帝的看法" },
          { title: "范进中举", url: "https://www.zhihu.com/question/2", snippet: "更多回答：王武帝" },
          { title: "零售模式为什么难以复制", url: "https://www.zhihu.com/question/3", snippet: "超市服务与员工福利" }
        ]
      };
    }
  };

  const response = await new FallbackSearchProvider([
    primary,
    secondary
  ]).search('"王武帝" 知乎 赞同最多 回答', { limit: 8 });

  assert.equal(response.provider, "serper");
  assert.equal(secondaryCalls, 1);
  assert.equal(receivedLimit, 8);
  assert.equal(response.results.length, 3);
  assert.equal(response.crossCheck, undefined);
});

test("fallback search provider switches providers when site filter is missing", async () => {
  let secondaryCalls = 0;
  const primary: SearchProvider = {
    name: "primary",
    async search(query) {
      return {
        query,
        provider: "primary",
        results: [
          { title: "王武帝", url: "https://example.com/a", snippet: "王武帝" },
          { title: "王武帝", url: "https://example.com/b", snippet: "王武帝" }
        ]
      };
    }
  };
  const secondary: SearchProvider = {
    name: "secondary",
    async search(query) {
      secondaryCalls += 1;
      return {
        query,
        provider: "secondary",
        results: [
          { title: "王武帝 - 知乎", url: "https://www.zhihu.com/people/a", snippet: "王武帝" },
          { title: "王武帝的回答 - 知乎", url: "https://www.zhihu.com/question/b", snippet: "王武帝" }
        ]
      };
    }
  };

  const response = await new FallbackSearchProvider([
    primary,
    secondary
  ]).search('site:zhihu.com "王武帝" 回答', { limit: 5 });

  assert.equal(response.provider, "secondary");
  assert.equal(secondaryCalls, 1);
});

test("fallback search provider keeps the best effort response when no provider matches constraints", async () => {
  const primary: SearchProvider = {
    name: "primary",
    async search(query) {
      return {
        query,
        provider: "primary",
        results: [
          { title: "王武帝", url: "https://www.zhihu.com/people/a", snippet: "王武帝" }
        ]
      };
    }
  };
  const secondary: SearchProvider = {
    name: "secondary",
    async search(query) {
      return {
        query,
        provider: "secondary",
        results: [
          { title: "无关", url: "https://example.com/a", snippet: "无关" }
        ]
      };
    }
  };

  const response = await new FallbackSearchProvider([
    primary,
    secondary
  ]).search('"王武帝" 知乎 回答', { limit: 5 });

  assert.equal(response.provider, "primary");
  assert.equal(response.results[0]?.url, "https://www.zhihu.com/people/a");
});

test("requested cross-check failure keeps primary results and reports the error", async () => {
  const primary: SearchProvider = {
    name: "primary",
    async search(query) {
      return {
        query,
        provider: "primary",
        results: [
          { title: "A", url: "https://example.com/a", snippet: "a" },
          { title: "B", url: "https://example.com/b", snippet: "b" }
        ]
      };
    }
  };
  const failing: SearchProvider = {
    name: "secondary",
    async search() {
      throw new Error("rate limited");
    }
  };
  const response = await new FallbackSearchProvider([
    primary,
    failing
  ]).search("test", { crossCheck: true });

  assert.equal(response.results.length, 2);
  assert.equal(response.crossCheck?.provider, "secondary");
  assert.deepEqual(response.crossCheck?.results, []);
  assert.match(response.crossCheck?.error ?? "", /secondary: rate limited/);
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
