import type { AgentPlugin } from "../plugins/providers/deepseek";
import type { WebImage } from "../../crawler/web-page-types";
import {
  classifyPageQuality,
  classifySourceTier,
  qualityGuidance
} from "../source-quality";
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

function navigationWarning(breadcrumb: readonly { text: string }[]): string | undefined {
  for (let index = 1; index < breadcrumb.length; index += 1) {
    const previous = breadcrumb[index - 1]?.text.trim().replace(/\s+/g, " ");
    const current = breadcrumb[index]?.text.trim().replace(/\s+/g, " ");
    if (previous && current && previous === current) {
      return `面包屑出现相邻重复层级“${previous} > ${current}”，疑似旧版、镜像或别名栏目入口。不要在该入口继续翻页或统计；请补充上级栏目名称重新搜索，或从官网主站导航确认规范栏目入口后再计数。`;
    }
  }
  return undefined;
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
          ? `只读获取一个 HTTP/HTTPS 网址并返回标题、发布日期、正文、页面图片链接、面包屑导航、分页链接和分页信息，不生成采集输出。支持网页、JSON/纯文本、PDF 文本、.xlsx/.xls 表格附件以及 .docx/.doc Word 文档附件；表格附件会转为按工作表分节的 Markdown 表格，Word 文档会保留正文和表格结构。结果会标注 sourceTier（official/primary/secondary/ugc）和 sourceQuality；sourceQuality 为 login、captcha、empty 或 navigation 时说明未取得目标正文，必须更换查询词或改用其他来源，不能据此作答，也不要重复抓取同一 URL。若结果包含 warning 字段，必须按提示换用规范栏目入口，不能在该入口继续翻页或统计。图片中的文字或图表信息可用 image_read 读取；翻页优先使用结果里的 pagination 链接，若返回 pageInfo（totalPages、pageSize、totalItems、urlTemplate），可用其中的页码模板跳转定位，不要猜测未知的查询参数。同一 URL 本轮不会重复抓取；结果最多约 ${options.maxResultChars ?? 10_000} 字符。`
          : "只读获取一个 HTTP/HTTPS 网址并返回状态、标题、摘要、正文、链接和图片链接，不生成采集输出。支持网页、JSON/纯文本、PDF 文本、.xlsx/.xls 表格附件以及 .docx/.doc Word 文档附件；表格附件会转为按工作表分节的 Markdown 表格，Word 文档会保留正文和表格结构。结果会标注 sourceTier 和 sourceQuality；sourceQuality 为 login、captcha、empty 或 navigation 时必须换查询词或换来源，不要重复抓取同一 URL；结果最多约 60000 字符。",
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
            const quality = classifyPageQuality({
              title: result.title,
              url: result.finalUrl || url,
              content: result.content,
              status: result.status
            });
            const sourceTier = classifySourceTier(result.finalUrl || url);
            const qualityWarning =
              quality.kind === "ok" ? undefined : qualityGuidance(quality.kind);
            onTrace?.("webfetch/response", {
              requestedUrl: result.requestedUrl,
              finalUrl: result.finalUrl,
              status: result.status,
              contentType: result.contentType,
              contentLength: result.contentLength,
              imageCount: result.images.length,
              sourceTier,
              sourceQuality: quality.kind,
              durationMs: Date.now() - startedAt
            });
            if (!compact) {
              if (quality.kind === "ok") return { ...result, sourceTier };
              return {
                ...result,
                sourceTier,
                sourceQuality: quality.kind,
                warning: qualityWarning
              };
            }
            const images = compactImages(result.images);
            const pagination = (result.pagination ?? []).slice(0, 12);
            const breadcrumb = (result.breadcrumb ?? []).slice(0, 8);
            const breadcrumbWarning = navigationWarning(breadcrumb);
            const warning = [qualityWarning, breadcrumbWarning]
              .filter(Boolean)
              .join(" ");
            return {
              title: result.title,
              url: result.finalUrl,
              publishedAt: result.publishedAt,
              sourceTier,
              ...(quality.kind === "ok" ? {} : { sourceQuality: quality.kind }),
              ...(warning ? { warning } : {}),
              content: result.content,
              ...(images.length > 0 ? { images } : {}),
              ...(pagination.length > 0 ? { pagination } : {}),
              ...(result.pageInfo ? { pageInfo: result.pageInfo } : {}),
              ...(breadcrumb.length > 0 ? { breadcrumb } : {}),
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
