import mammoth from "mammoth";
import WordExtractor from "word-extractor";

const WORD_CONTENT_TYPES = new Set([
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  "application/vnd.ms-word.document.macroenabled.12",
  "application/vnd.ms-word.template.macroenabled.12"
]);

function isWordContentType(contentType: string): boolean {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return WORD_CONTENT_TYPES.has(type);
}

function isWordExtension(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /\.(?:docx|docm|dotx|dotm|doc|dot)$/.test(pathname);
  } catch {
    return /\.(?:docx|docm|dotx|dotm|doc|dot)(?:[?#]|$)/i.test(url);
  }
}

function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

function isOleBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

function isWordBytes(bytes: Uint8Array): boolean {
  return isZipBytes(bytes) || isOleBytes(bytes);
}

export async function extractWordText(
  bytes: Uint8Array
): Promise<{ text: string; contentType: string }> {
  const buffer = Buffer.from(bytes);
  if (isZipBytes(bytes)) {
    const converted = await mammoth.convertToHtml({ buffer });
    const html = converted.value.trim();
    if (!html) {
      throw new Error("Word 文档中没有可读取的文字");
    }
    return { text: html, contentType: "text/html; charset=utf-8" };
  }
  const extracted = await new WordExtractor().extract(buffer);
  const body = extracted.getBody().replace(/\r\n?/g, "\n").trim();
  if (!body) {
    throw new Error("Word 文档中没有可读取的文字");
  }
  return { text: body, contentType: "text/plain; charset=utf-8" };
}

export { isWordBytes, isWordContentType, isWordExtension };
