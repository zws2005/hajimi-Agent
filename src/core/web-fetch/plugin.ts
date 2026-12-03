import type { AgentPlugin } from "../plugins/providers/deepseek";
import { WebFetchService } from "./service";

export interface WebFetchPluginOptions {
  service?: WebFetchService;
  onTrace?: (type: string, data?: Record<string, unknown>) => void;
}

function boundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function createWebFetchPlugin(
  options: WebFetchPluginOptions = {}
): AgentPlugin {
  const service = options.service ?? new WebFetchService();
  const onTrace = options.onTrace;
  return {
    name: "web-fetch",
    setup(context) {
      context.tools.register({
        name: "web_fetch",
        description:
          "只读获取一个 HTTP/HTTPS 网址并返回状态、标题、摘要、正文、链接和图片链接，不生成采集输出。同一 URL 不要重复抓取；结果最多约 60000 字符。",
        maxResultChars: 60_000,
        parameters: {
          type: "object",
          properties: {
            url: {
              type: "string",
              description: "要读取的一个完整 HTTP/HTTPS 网址"
            },
            maxChars: {
              type: "integer",
              minimum: 1000,
              maximum: 200000,
              description: "正文最大字符数，默认 40000；整个工具结果最多约 60000 字符"
            }
          },
          required: ["url"]
        },
        async execute(args, execution) {
          if (execution.signal.aborted) throw new Error("cancelled");
          const url = String(args.url ?? "").trim();
          if (!url) throw new Error("url is required");
          const maxChars = boundedInteger(args.maxChars, 40_000, 1_000, 200_000);
          const startedAt = Date.now();
          onTrace?.("webfetch/start", { url, maxChars });
          onTrace?.("webfetch/provider", { provider: service.name });
          try {
            const result = await service.fetch(url, {
              maxChars,
              signal: execution.signal
            });
            onTrace?.("webfetch/response", {
              requestedUrl: result.requestedUrl,
              finalUrl: result.finalUrl,
              status: result.status,
              contentType: result.contentType,
              contentLength: result.contentLength,
              imageCount: result.images.length,
              durationMs: Date.now() - startedAt
            });
            return result;
          } catch (error) {
            onTrace?.("webfetch/error", {
              url,
              durationMs: Date.now() - startedAt,
              message: error instanceof Error ? error.message : String(error)
            });
            throw error;
          }
        }
      });
    }
  };
}
