import type { AgentPlugin } from "../plugins/providers/deepseek";
import type { WebImage } from "../../crawler/web-page-types";
import { WebFetchService } from "./service";

const COMPACT_IMAGE_LIMIT = 8;

function compactImages(images: readonly WebImage[]): WebImage[] {
  const selected: WebImage[] = [];
  const seen = new Set<string>();
  for (const image of images) {
    const url = image.url.trim();
    if (!url || seen.has(url)) continue;
    const lower = url.toLowerCase();
    if (
      lower.startsWith("data:image/svg") ||
      /\.(?:svg|ico)(?:[?#]|$)/.test(lower) ||
      /(?:^|[/_.-])(?:favicon|sprite|emoji|icon)(?:[/_.-]|$)/.test(lower)
    ) {
      continue;
    }
    if (!/^(https?:\/\/|data:image\/)/i.test(url)) continue;
    seen.add(url);
    selected.push({ alt: image.alt.trim(), url });
    if (selected.length >= COMPACT_IMAGE_LIMIT) break;
  }
  return selected;
}

export interface WebFetchPluginOptions {
  service?: WebFetchService;
  onTrace?: (type: string, data?: Record<string, unknown>) => void;
  /** Content length used when the model does not pass maxChars. */
  defaultMaxChars?: number;
  /** Truncate the serialized tool result to this many characters. */
  maxResultChars?: number;
  /** Return only title/url/publishedAt/content instead of every field. */
  compact?: boolean;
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
  const defaultMaxChars = Math.min(
    200_000,
    Math.max(1_000, Math.trunc(options.defaultMaxChars ?? 40_000))
  );
  const compact = options.compact ?? false;
  const maxContentChars = Math.min(
    200_000,
    Math.max(1_000, options.maxResultChars ?? 200_000)
  );
  const effectiveDefaultChars = Math.min(defaultMaxChars, maxContentChars);
  return {
    name: "web-fetch",
    setup(context) {
      context.tools.register({
        name: "web_fetch",
        description: compact
          ? `只读获取一个 HTTP/HTTPS 网址并返回标题、发布日期、正文和页面图片链接，不生成采集输出。图片中的文字或图表信息可用 image_read 读取。同一 URL 不要重复抓取；结果最多约 ${options.maxResultChars ?? 10_000} 字符。`
          : "只读获取一个 HTTP/HTTPS 网址并返回状态、标题、摘要、正文、链接和图片链接，不生成采集输出。同一 URL 不要重复抓取；结果最多约 60000 字符。",
        maxResultChars: options.maxResultChars ?? 60_000,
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
              maximum: maxContentChars,
              description: `正文最大字符数，默认 ${effectiveDefaultChars}；整个工具结果最多约 ${options.maxResultChars ?? 60_000} 字符`
            }
          },
          required: ["url"]
        },
        async execute(args, execution) {
          if (execution.signal.aborted) throw new Error("cancelled");
          const url = String(args.url ?? "").trim();
          if (!url) throw new Error("url is required");
          const maxChars = boundedInteger(
            args.maxChars,
            effectiveDefaultChars,
            1_000,
            Math.max(1_000, maxContentChars)
          );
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
            if (!compact) return result;
            const images = compactImages(result.images);
            return {
              title: result.title,
              url: result.finalUrl,
              publishedAt: result.publishedAt,
              content: result.content,
              ...(images.length > 0 ? { images } : {}),
              truncated: result.truncated
            };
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
