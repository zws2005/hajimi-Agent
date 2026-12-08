# src/sources

数据源适配层负责隔离不同网站的差异。`哈吉米-Agent` 的爬虫主体只依赖 `CrawlSource<T>`，不直接知道 URL、HTML 结构或输出格式。

## 接口

```ts
export interface CrawlSource<T> {
  readonly name: string;
  readonly pageSize: number;
  readonly maxPages: number;
  readonly defaultFileName?: string;
  buildPageUrl(pageIndex: number, pageSize?: number): string;
  parsePage(html: string, pageStart: number, context?: ParsePageContext): ParsedPage<T>;
  serialize(items: readonly T[], options?: CrawlSerializeOptions): string;
}
```

## 内置数据源

`registry.ts` 根据 URL 自动选择来源：

| URL | 来源 | 输出 |
| --- | --- | --- |
| `item.jd.com/<商品ID>.html` | 京东商品评论适配器 | 评论 CSV |
| `douyin.com/video/<视频ID>` | 抖音视频评论适配器 | 评论 CSV |
| `weibo.com/<用户ID>/<微博ID>` 等 | 微博评论适配器 | 评论 CSV |
| `xiaohongshu.com/explore/<笔记ID>` 等 | 小红书评论适配器 | 评论 CSV |
| `bilibili.com/video/BV...` | B站视频评论适配器 | 评论 CSV |
| `zhihu.com/question/<ID>/answer/<ID>` | 知乎回答评论适配器 | 评论 CSV |
| `kuaishou.com/short-video/<ID>` 等 | 快手视频评论适配器 | 评论 CSV |
| `movie.douban.com/subject/<ID>` | 豆瓣电影短评适配器 | 评论 CSV |
| Letterboxd / IMDb / Rotten Tomatoes 评论页 | 静态电影评论适配器 | 评论 CSV |
| 其他 HTTP/HTTPS 页面 | `web-page.ts` 通用网页适配器 | JSON |

`web-page.ts` 实现单网址通用抓取：

- 页大小：1
- 最大页数：1
- 元数据和正文解析：`../crawler/web-parser.ts`
- 输出：包含标题、正文、标题层级、链接和图片的 JSON
- 自动配置：Wikipedia、GitHub、通用文章页面

评论适配器：

- `jd-product-comments.ts`：Playwright 驱动系统 Chromium，滚动商品评论并解析页面自身接口响应。
- `douyin-video-comments.ts`：加载视频评论面板，截获页面自身评论响应；支持 Cookie 或 storage state。
- `browser-comments.ts`：动态评论适配器的通用工厂：统一处理登录、响应截获、滚动、去重、
  解析失败后重新登录重试，以及 CSV 输出。
- `weibo-post-comments.ts` / `xiaohongshu-note-comments.ts` /
  `bilibili-video-comments.ts` / `zhihu-comments.ts` /
  `kuaishou-video-comments.ts`：基于 `browser-comments.ts`，各自提供 URL 识别、
  响应匹配和 JSON 解析；登录由 `../auth/site-login.ts` 自动处理。
- `douban-movie-comments.ts`：静态 HTML 分页采集，公开页面无需登录。
- `movie-review-pages.ts`：解析电影评论页面中的 JSON-LD `Review` 与常见评论 DOM。

`CrawlSource<T>` 可选 `collect()` 用于动态页面或非 HTML 分页；普通来源继续使用
`buildPageUrl()` + `parsePage()`。`serialize()` 接收可选的 `compact` 选项，
评论适配器会据此省略 `extra_json` 大字段。

单网址入口是 `crawlUrl(rawUrl)`。它只抓取一个网址，并让来源注册表处理适配器选择。

## 添加新数据源

```ts
import type { CrawlSource } from "../../src/sources";

interface NewsItem {
  title: string;
  url: string;
}

export const newsSource: CrawlSource<NewsItem> = {
  name: "example-news",
  pageSize: 20,
  maxPages: 5,
  buildPageUrl(page, pageSize = 20) {
    return `https://example.com/news?page=${page + 1}&size=${pageSize}`;
  },
  parsePage(html, pageStart) {
    // 使用 Cheerio 或正则解析 html
    return { items: [], malformedRows: 0 };
  },
  serialize(items) {
    return items.map((item) => `${item.title},${item.url}`).join("\n");
  }
};
```

然后通过 `crawlSource(source, options)` 调用，而不用修改爬虫循环。
