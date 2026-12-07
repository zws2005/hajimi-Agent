import { csvEscape } from "./csv";
import { COMMENT_FIELDS, type CommentRecord } from "./comment-types";

function serializeValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = Array.isArray(value) ? value.join(" | ") : String(value);
  if (typeof value !== "number" && /^[=+\-@\t\r]/.test(text)) {
    return `'${text}`;
  }
  return text;
}

export interface CommentCsvOptions {
  compact?: boolean;
}

export function commentsToCsv(
  items: readonly CommentRecord[],
  options: CommentCsvOptions = {}
): string {
  const fields = options.compact
    ? COMMENT_FIELDS.filter(({ key }) => key !== "extraJson")
    : COMMENT_FIELDS;
  const header = fields.map(({ header: name }) => name).join(",");
  const lines = items.map((item) =>
    fields.map(({ key }) => csvEscape(serializeValue(item[key]))).join(",")
  );
  return `\ufeff${[header, ...lines].join("\n")}\n`;
}
