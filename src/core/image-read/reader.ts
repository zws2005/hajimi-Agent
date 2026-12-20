import { OpenAiCompatibleProvider } from "../llm";

const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 8_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOKENS = 2_048;
const MAX_QUESTION_CHARS = 2_000;

const SUPPORTED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp"
]);

const IMAGE_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7"
};

export interface ImageReadConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens?: number;
  maxAttempts?: number;
  maxImageBytes?: number;
  downloadTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface ImageReadRequest {
  url: string;
  question?: string;
  referer?: string;
  signal?: AbortSignal;
}

export interface ImageReadResult {
  url: string;
  contentType: string;
  bytes: number;
  analysis: string;
}

interface PreparedImage {
  dataUri: string;
  contentType: string;
  bytes: number;
}

function abortReason(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal, "image read cancelled"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal!, "image read cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableDownloadError(error: unknown): boolean {
  const status = (error as { status?: number } | undefined)?.status;
  if (status !== undefined) {
    return status === 408 || status === 429 || status >= 500;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return false;
  }
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  const message = `${error instanceof Error ? error.message : String(error)} ${String(cause ?? "")}`;
  return /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(message);
}

function normalizeContentType(value: string): string {
  const type = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "image/jpg" ? "image/jpeg" : type;
}

function sniffImageType(buffer: Buffer): string | undefined {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return "image/bmp";
  }
  return undefined;
}

function parseDataImage(
  url: string,
  maxBytes: number
): PreparedImage {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(url);
  if (!match) {
    throw new Error("图片 data URI 必须是 base64 编码的 image/*");
  }
  const contentType = normalizeContentType(match[1] ?? "");
  if (!SUPPORTED_IMAGE_TYPES.has(contentType)) {
    throw new Error(`不支持的图片格式: ${contentType || "未知"}`);
  }
  const base64 = (match[2] ?? "").replace(/\s+/g, "");
  const bytes = Buffer.byteLength(base64, "base64");
  if (bytes === 0) throw new Error("图片内容为空");
  if (bytes > maxBytes) {
    throw new Error(`图片过大（${bytes} 字节，上限 ${maxBytes} 字节）`);
  }
  return { dataUri: url, contentType, bytes };
}

async function downloadImage(
  url: string,
  referer: string,
  config: ImageReadConfig,
  signal?: AbortSignal
): Promise<PreparedImage> {
  const maxBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  if (/^data:image\//i.test(url)) return parseDataImage(url, maxBytes);

  const timeoutMs = Math.max(
    500,
    Math.trunc(config.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS)
  );
  const maxAttempts = 3;
  let includeReferer = Boolean(referer);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw abortReason(signal, "image read cancelled");
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(abortReason(signal!, "image read cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timeoutError = new Error(
      `图片下载超时（${Math.round(timeoutMs / 100) / 10} 秒）`
    );
    timeoutError.name = "TimeoutError";
    const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);
    const headers: Record<string, string> = { ...IMAGE_HEADERS };
    if (includeReferer) headers.Referer = referer;
    try {
      const response = await fetch(url, {
        headers,
        redirect: "follow",
        signal: controller.signal
      });
      if (!response.ok) {
        const error = new Error(`图片下载失败: HTTP ${response.status}`);
        (error as Error & { status?: number }).status = response.status;
        throw error;
      }
      const declaredLength = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new Error(`图片过大（${declaredLength} 字节，上限 ${maxBytes} 字节）`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) throw new Error("图片下载为空");
      if (buffer.length > maxBytes) {
        throw new Error(`图片过大（${buffer.length} 字节，上限 ${maxBytes} 字节）`);
      }
      const declaredType = normalizeContentType(
        response.headers.get("content-type") ?? ""
      );
      const sniffed = sniffImageType(buffer);
      const contentType = sniffed ??
        (SUPPORTED_IMAGE_TYPES.has(declaredType) ? declaredType : "");
      if (!contentType) {
        throw new Error(
          `返回内容不是支持的图片格式（${declaredType || "未知类型"}）`
        );
      }
      return {
        dataUri: `data:${contentType};base64,${buffer.toString("base64")}`,
        contentType,
        bytes: buffer.length
      };
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal, "image read cancelled");
      if (controller.signal.aborted && !signal?.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : error;
      }
      const status = (error as { status?: number } | undefined)?.status;
      if (status === 403 && includeReferer) {
        includeReferer = false;
        continue;
      }
      if (attempt < maxAttempts && isRetryableDownloadError(error)) {
        await delay(200 * attempt, signal);
        continue;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  throw new Error("图片下载失败");
}

export function resolveImageReadConfig(
  env: NodeJS.ProcessEnv = process.env
): ImageReadConfig | undefined {
  const explicitKey = env.IMAGE_READ_API_KEY?.trim();
  if (explicitKey) {
    return {
      apiKey: explicitKey,
      baseUrl:
        env.IMAGE_READ_BASE_URL?.trim() ||
        env.DEEPSEEK_BASE_URL?.trim() ||
        "https://api.deepseek.com",
      model:
        env.IMAGE_READ_MODEL?.trim() ||
        env.DEEPSEEK_MODEL?.trim() ||
        "deepseek-chat",
      maxTokens: DEFAULT_MAX_TOKENS
    };
  }
  const deepseekKey = env.DEEPSEEK_API_KEY?.trim();
  if (deepseekKey) {
    return {
      apiKey: deepseekKey,
      baseUrl: env.IMAGE_READ_BASE_URL?.trim() || env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com",
      model: env.IMAGE_READ_MODEL?.trim() || env.DEEPSEEK_MODEL?.trim() || "deepseek-chat",
      maxTokens: DEFAULT_MAX_TOKENS
    };
  }
  const bailianKey =
    env.DASHSCOPE_API_KEY?.trim() || env.BAILIAN_API_KEY?.trim();
  if (bailianKey) {
    return {
      apiKey: bailianKey,
      baseUrl:
        env.IMAGE_READ_BASE_URL?.trim() ||
        env.DASHSCOPE_BASE_URL?.trim() ||
        env.BAILIAN_BASE_URL?.trim() ||
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model:
        env.IMAGE_READ_MODEL?.trim() ||
        env.DASHSCOPE_MODEL?.trim() ||
        env.BAILIAN_MODEL?.trim() ||
        "qwen-vl-plus",
      maxTokens: DEFAULT_MAX_TOKENS
    };
  }
  return undefined;
}

export class ImageReader {
  private readonly config: ImageReadConfig;
  private readonly provider: OpenAiCompatibleProvider;

  constructor(config: ImageReadConfig) {
    if (!config.apiKey?.trim()) throw new Error("缺少图片读取 API Key");
    if (!config.baseUrl?.trim()) throw new Error("缺少图片读取 API Base URL");
    if (!config.model?.trim()) throw new Error("缺少图片读取模型");
    this.config = config;
    this.provider = new OpenAiCompatibleProvider({
      name: "image-read",
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model,
      maxTokens: Math.max(
        128,
        Math.trunc(config.maxTokens ?? DEFAULT_MAX_TOKENS)
      ),
      maxAttempts: Math.max(1, Math.trunc(config.maxAttempts ?? 1)),
      attemptTimeoutMs: Math.max(
        1_000,
        Math.trunc(config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
      ),
      retryDelayMs: 300
    });
  }

  async read(request: ImageReadRequest): Promise<ImageReadResult> {
    const url = request.url.trim();
    if (!/^(https?:\/\/|data:image\/)/i.test(url)) {
      throw new Error("图片 URL 必须是 HTTP/HTTPS 或 data:image URI");
    }
    const question = (request.question ?? "").trim().slice(0, MAX_QUESTION_CHARS);
    const referer = (request.referer ?? "").trim();
    const prepared = await downloadImage(
      url,
      referer,
      this.config,
      request.signal
    );
    const prompt = question
      ? `请仔细查看这张图片，并回答下面的问题：\n${question}\n\n要求：先给出简洁明确的结论，再列必要依据；只依据图片中实际可见的文字、数字、表格或图形作答，逐项核对，不要猜测或补全图中没有的信息。`
      : "请仔细查看这张图片，准确转录其中清晰可见的文字、数字和符号，并概括表格、图表、数据或关键视觉信息。先给出简洁结论，只依据图片内容回答，不要猜测。";
    const response = await this.provider.complete({
      messages: [
        {
          role: "system",
          content:
            "你是严谨的图片 OCR 与视觉理解助手。优先逐字准确读取图片中的文字、数字、符号和表格，再给出简洁结论。"
        },
        { role: "user", content: prompt, images: [prepared.dataUri] }
      ],
      tools: [],
      signal: request.signal ?? new AbortController().signal
    });
    let analysis =
      response.content.trim() || response.reasoningContent?.trim() || "";
    if (!response.content.trim() && response.reasoningContent?.trim()) {
      try {
        const finalized = await this.provider.complete({
          messages: [
            {
              role: "system",
              content:
                "你是严谨的图片 OCR 与视觉理解助手，只输出简洁明确的最终结论。"
            },
            {
              role: "user",
              content:
                `原问题：${question || "请准确转录图中清晰可见的文字、数字和符号，并概括表格、图表、数据或关键视觉信息。"}\n\n` +
                `已有视觉分析记录：\n${response.reasoningContent.trim()}\n\n` +
                "请只依据以上记录，直接给出简洁、明确的最终结论，不要复述分析过程。如果记录已给出所需数据点的相对高低或明确判断，请直接据此作答，不要仅因图中无轴标题、读数近似或记录中有少量犹豫而拒绝；只有记录完全没有所需信息时才说明缺少什么。"
            }
          ],
          tools: [],
          signal: request.signal ?? new AbortController().signal
        });
        const finalizedText =
          finalized.content.trim() || finalized.reasoningContent?.trim() || "";
        if (finalizedText) analysis = finalizedText;
      } catch (error) {
        if (request.signal?.aborted) throw error;
      }
    }
    if (!analysis) throw new Error("视觉模型没有返回内容");
    return {
      url,
      contentType: prepared.contentType,
      bytes: prepared.bytes,
      analysis
    };
  }
}
