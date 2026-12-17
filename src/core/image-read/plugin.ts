import type { AgentPlugin } from "../plugins/providers/deepseek";
import {
  ImageReader,
  resolveImageReadConfig,
  type ImageReadConfig
} from "./reader";

export interface ImageReadPluginOptions extends Partial<ImageReadConfig> {
  reader?: ImageReader;
  env?: NodeJS.ProcessEnv;
  onTrace?: (type: string, data?: Record<string, unknown>) => void;
  maxResultChars?: number;
}

function resolveReader(options: ImageReadPluginOptions): ImageReader | undefined {
  if (options.reader) return options.reader;
  if (options.apiKey?.trim()) {
    return new ImageReader({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl?.trim() ?? "",
      model: options.model?.trim() ?? "",
      maxTokens: options.maxTokens,
      maxAttempts: options.maxAttempts,
      maxImageBytes: options.maxImageBytes,
      downloadTimeoutMs: options.downloadTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs
    });
  }
  const config = resolveImageReadConfig(options.env);
  return config ? new ImageReader(config) : undefined;
}

export function createImageReadPlugin(
  options: ImageReadPluginOptions = {}
): AgentPlugin {
  const onTrace = options.onTrace;
  const maxResultChars = Math.min(
    20_000,
    Math.max(1_000, Math.trunc(options.maxResultChars ?? 8_000))
  );
  return {
    name: "image-read",
    setup(context) {
      const reader = resolveReader(options);
      if (!reader) return;
      context.tools.register({
        name: "image_read",
        description:
          "用视觉模型读取一张图片（HTTP/HTTPS 图片链接或 data:image URI），识别其中的文字、数字、表格、图表和关键视觉信息。网页正文没有答案但页面图片可能包含答案时使用；可直接传入 web_fetch 返回的 images 链接，来自网页的图片可传该网页 URL 作为 referer；用 question 指明要找的具体信息。",
        maxResultChars,
        parameters: {
          type: "object",
          properties: {
            url: {
              type: "string",
              description: "要读取的图片 URL（HTTP/HTTPS）或 data:image URI"
            },
            question: {
              type: "string",
              description:
                "希望从图片中获取的具体信息或问题，例如需要读取的榜单、数字、图表指标或文字"
            },
            referer: {
              type: "string",
              description:
                "图片来源网页 URL；部分站点图片需要正确的 Referer 才能下载"
            }
          },
          required: ["url"]
        },
        async execute(args, execution) {
          if (execution.signal.aborted) throw new Error("cancelled");
          const url = String(args.url ?? "").trim();
          if (!url) throw new Error("url is required");
          const question =
            typeof args.question === "string" ? args.question.trim() : "";
          const referer =
            typeof args.referer === "string" ? args.referer.trim() : "";
          const startedAt = Date.now();
          onTrace?.("imageread/start", {
            url,
            hasQuestion: question.length > 0,
            hasReferer: referer.length > 0
          });
          try {
            const result = await reader.read({
              url,
              ...(question ? { question } : {}),
              ...(referer ? { referer } : {}),
              signal: execution.signal
            });
            onTrace?.("imageread/response", {
              url,
              contentType: result.contentType,
              bytes: result.bytes,
              analysisChars: result.analysis.length,
              durationMs: Date.now() - startedAt
            });
            return result;
          } catch (error) {
            onTrace?.("imageread/error", {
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
