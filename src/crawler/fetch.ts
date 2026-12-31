import { spawn } from "node:child_process";
import {
  extractSpreadsheetText,
  isSpreadsheetBytes,
  isSpreadsheetContentType,
  isSpreadsheetExtension
} from "./spreadsheet";
import {
  extractWordText,
  isWordBytes,
  isWordContentType,
  isWordExtension
} from "./word";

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
  /** Extract text from PDF responses with pdftotext when available. */
  allowPdf?: boolean;
  /** Extract Markdown tables from Excel .xlsx/.xls responses. */
  allowSpreadsheet?: boolean;
  /** Extract text from Word .docx/.doc responses. */
  allowWord?: boolean;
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

const PDF_TEXT_TIMEOUT_MS = 20_000;
const PDF_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;

function isPdfContentType(contentType: string): boolean {
  return (
    contentType.split(";")[0]?.trim().toLowerCase() === "application/pdf"
  );
}

function isPdfBytes(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 1024))
    .toString("latin1")
    .trimStart()
    .startsWith("%PDF-");
}

function extractPdfText(
  bytes: Uint8Array,
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("fetch cancelled"));
      return;
    }
    const child = spawn("pdftotext", ["-layout", "-", "-"], {
      stdio: ["pipe", "pipe", "ignore"]
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill();
      reject(error);
    };
    const onAbort = (): void => fail(new Error("fetch cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => fail(new Error("pdftotext timed out")),
      PDF_TEXT_TIMEOUT_MS
    );
    child.on("error", (error) => fail(error));
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > PDF_OUTPUT_LIMIT_BYTES) {
        fail(new Error("pdftotext output too large"));
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        reject(new Error(`pdftotext exited with code ${code}`));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(Buffer.from(bytes));
  });
}

async function extractSpreadsheetPage(
  bytes: Uint8Array,
  status: number,
  finalUrl: string,
  signal?: AbortSignal
): Promise<FetchPageResult> {
  if (signal?.aborted) throw new Error("fetch cancelled");
  try {
    const text = extractSpreadsheetText(bytes);
    if (!text.trim()) {
      throw new Error("表格中没有可读取的数据");
    }
    return {
      html: text,
      status,
      finalUrl,
      contentType: "text/markdown; charset=utf-8"
    };
  } catch (error) {
    throw new NonTextResponseError(
      `目标返回表格文件，但解析失败：${
        error instanceof Error ? error.message : String(error)
      }`,
      "application/vnd.ms-excel"
    );
  }
}

async function extractPdfPage(
  bytes: Uint8Array,
  status: number,
  finalUrl: string,
  signal?: AbortSignal
): Promise<FetchPageResult> {
  try {
    const text = await extractPdfText(bytes, signal);
    if (text.trim()) {
      return {
        html: text,
        status,
        finalUrl,
        contentType: "text/plain; charset=utf-8"
      };
    }
  } catch (error) {
    if (signal?.aborted) throw new Error("fetch cancelled");
    throw new NonTextResponseError(
      `目标返回 PDF，但正文提取失败：${
        error instanceof Error ? error.message : String(error)
      }`,
      "application/pdf"
    );
  }
  throw new NonTextResponseError(
    "目标返回 PDF，但未能提取到可用文本（可能是扫描件或图片版）",
    "application/pdf"
  );
}

async function extractWordPage(
  bytes: Uint8Array,
  status: number,
  finalUrl: string,
  signal?: AbortSignal
): Promise<FetchPageResult> {
  if (signal?.aborted) throw new Error("fetch cancelled");
  try {
    const { text, contentType } = await extractWordText(bytes);
    return {
      html: text,
      status,
      finalUrl,
      contentType
    };
  } catch (error) {
    throw new NonTextResponseError(
      `目标返回 Word 文档，但解析失败：${
        error instanceof Error ? error.message : String(error)
      }`,
      "application/msword"
    );
  }
}

async function extractOfficePage(
  bytes: Uint8Array,
  status: number,
  finalUrl: string,
  contentType: string,
  options: FetchPageOptions
): Promise<FetchPageResult | undefined> {
  const explicitSpreadsheet =
    isSpreadsheetContentType(contentType) || isSpreadsheetExtension(finalUrl);
  const explicitWord =
    isWordContentType(contentType) || isWordExtension(finalUrl);
  if (options.allowSpreadsheet && explicitSpreadsheet) {
    return await extractSpreadsheetPage(
      bytes,
      status,
      finalUrl,
      options.signal
    );
  }
  if (options.allowWord && explicitWord) {
    return await extractWordPage(bytes, status, finalUrl, options.signal);
  }
  if (options.allowSpreadsheet && isSpreadsheetBytes(bytes)) {
    try {
      return await extractSpreadsheetPage(
        bytes,
        status,
        finalUrl,
        options.signal
      );
    } catch (spreadsheetError) {
      if (!options.allowWord || !isWordBytes(bytes)) throw spreadsheetError;
      try {
        return await extractWordPage(bytes, status, finalUrl, options.signal);
      } catch {
        throw spreadsheetError;
      }
    }
  }
  if (options.allowWord && isWordBytes(bytes)) {
    return await extractWordPage(bytes, status, finalUrl, options.signal);
  }
  return undefined;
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
        const finalUrl = response.url || url;
        if (!isTextualContentType(contentType)) {
          const mayBePdf =
            options.allowPdf &&
            (isPdfContentType(contentType) ||
              !contentType ||
              /octet-stream|binary/i.test(contentType));
          const mayBeOffice =
            (options.allowSpreadsheet || options.allowWord) &&
            (isSpreadsheetContentType(contentType) ||
              isWordContentType(contentType) ||
              isSpreadsheetExtension(finalUrl) ||
              isWordExtension(finalUrl) ||
              !contentType ||
              /octet-stream|binary/i.test(contentType));
          if (mayBePdf || mayBeOffice) {
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (mayBePdf && (isPdfContentType(contentType) || isPdfBytes(bytes))) {
              return await extractPdfPage(
                bytes,
                response.status,
                finalUrl,
                options.signal
              );
            }
            if (mayBeOffice) {
              const officePage = await extractOfficePage(
                bytes,
                response.status,
                finalUrl,
                contentType,
                options
              );
              if (officePage) return officePage;
            }
          }
          throw new NonTextResponseError(
            `目标返回 ${contentType || "二进制内容"}，不是可解析的网页文本；请改用 web_fetch 读取正文，或提供 HTML 页面链接`,
            contentType
          );
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (looksBinary(bytes)) {
          if (options.allowPdf && isPdfBytes(bytes)) {
            return await extractPdfPage(
              bytes,
              response.status,
              finalUrl,
              options.signal
            );
          }
          if (options.allowSpreadsheet || options.allowWord) {
            const officePage = await extractOfficePage(
              bytes,
              response.status,
              finalUrl,
              contentType,
              options
            );
            if (officePage) return officePage;
          }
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
