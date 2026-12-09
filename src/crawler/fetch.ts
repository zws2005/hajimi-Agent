export const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Hajimi-Agent/1.0",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7"
};

export interface FetchPageOptions {
  attempts?: number;
  timeoutMs?: number;
  retryBaseMs?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface FetchPageResult {
  html: string;
  status: number;
  finalUrl: string;
  contentType: string;
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export class NonTextResponseError extends Error {
  constructor(
    message: string,
    readonly contentType: string
  ) {
    super(message);
    this.name = "NonTextResponseError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isTextualContentType(contentType: string): boolean {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!type) return true;
  return type.startsWith("text/") || /(?:html|xml|json|javascript)/.test(type);
}

function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const head = Buffer.from(bytes.subarray(0, 1024));
  if (head.includes(0)) return true;
  const prefix = head.subarray(0, 8).toString("latin1");
  return (
    prefix.startsWith("%PDF-") ||
    prefix.startsWith("PK\u0003\u0004") ||
    prefix.startsWith("\u0089PNG") ||
    prefix.startsWith("ÿØÿ") ||
    prefix.startsWith("GIF8")
  );
}

function charsetFromContentType(contentType: string): string {
  return /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1] ?? "";
}

function sniffMetaCharset(bytes: Uint8Array): string {
  const head = Buffer.from(bytes.subarray(0, 4096)).toString("latin1");
  return (
    /<meta[^>]+charset\s*=\s*["']?([^"'\s/>;]+)/i.exec(head)?.[1] ?? ""
  );
}

function decodeBody(bytes: Uint8Array, contentType: string): string {
  const label =
    charsetFromContentType(contentType) || sniffMetaCharset(bytes) || "utf-8";
  const candidates =
    label.toLowerCase() === "utf-8" ? ["utf-8"] : [label, "utf-8"];
  for (const candidate of candidates) {
    try {
      return new TextDecoder(candidate).decode(bytes);
    } catch {
      // An unknown charset label falls back to UTF-8 below.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export async function fetchPage(
  url: string,
  options: FetchPageOptions = {}
): Promise<FetchPageResult> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 20_000);
  const retryBaseMs = Math.max(100, options.retryBaseMs ?? 1_000);
  const headers = { ...DEFAULT_HEADERS, ...options.headers };

  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abortFromCaller = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) {
      abortFromCaller();
    } else {
      options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    }

    try {
      const response = await fetch(url, {
        headers,
        redirect: "follow",
        signal: controller.signal
      });

      if (!response.ok) {
        const error = new HttpError(
          `HTTP ${response.status} ${response.statusText} while fetching ${url}`,
          response.status
        );
        if (!isRetryableStatus(response.status)) {
          throw error;
        }
        lastError = error;
      } else {
        const contentType = response.headers.get("content-type") ?? "";
        if (!isTextualContentType(contentType)) {
          throw new NonTextResponseError(
            `目标返回 ${contentType || "二进制内容"}，不是可解析的网页文本；请改用 web_fetch 读取正文，或提供 HTML 页面链接`,
            contentType
          );
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (looksBinary(bytes)) {
          throw new NonTextResponseError(
            `目标返回二进制内容（${contentType || "未知类型"}），不是可解析的网页文本；请改用 web_fetch 读取正文，或提供 HTML 页面链接`,
            contentType
          );
        }
        const html = decodeBody(bytes, contentType);
        if (!html.trim()) {
          throw new Error(`Empty response body while fetching ${url}`);
        }
        return {
          html,
          status: response.status,
          finalUrl: response.url || url,
          contentType
        };
      }
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted) {
        throw new Error("fetch cancelled");
      }
      if (error instanceof NonTextResponseError) {
        throw error;
      }
      if (error instanceof HttpError && !isRetryableStatus(error.status)) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abortFromCaller);
    }

    if (attempt < attempts) {
      const backoffMs = retryBaseMs * 2 ** (attempt - 1);
      console.warn(
        `[fetch] attempt ${attempt}/${attempts} failed: ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }; retrying in ${backoffMs}ms`
      );
      await sleep(backoffMs);
    }
  }

  throw new Error(
    `Failed to fetch ${url} after ${attempts} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}
