import path from "node:path";
import { ToolRegistry } from "../agent";
import { crawlUrl } from "../../crawler";

const PROJECT_ROOT = path.resolve(__dirname, "../../../..");

function numberArg(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function createCrawlerTools(): ToolRegistry {
  const tools = new ToolRegistry();

  tools.register({
    name: "crawl_url",
    description:
      "抓取一个具体内容页的 HTTP/HTTPS 网址并写入 data/pages/。支持普通网页、京东商品评论、抖音/微博/小红书/B站/知乎/快手评论、豆瓣电影短评和电影评论页；普通网页遇到 PDF、反爬验证页或空正文时，会自动改用已配置的 web_fetch 后端（如 Firecrawl）重试。需要登录时会自动打开浏览器登录窗口。用户没有给出网址时，先用 web_search 找到具体内容页链接再调用。",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "要抓取的一个完整 HTTP/HTTPS 网址"
        },
        pages: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "评论加载页数/批次数；普通网页通常为 1"
        }
      },
      required: ["url"]
    },
    async execute(args, context) {
      if (context.signal.aborted) throw new Error("cancelled");
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) throw new Error("url is required");
      const result = await crawlUrl(url, {
        pages: numberArg(args.pages, 3, 1, 50),
        signal: context.signal
      });
      return {
        requestedUrl: result.requestedUrl,
        finalUrl: result.finalUrl,
        sourceName: result.sourceName,
        kind: result.kind,
        title: result.title,
        rowCount: result.rowCount,
        outputPath: path.relative(PROJECT_ROOT, result.outputPath),
        preview: result.preview
      };
    }
  });

  return tools;
}
