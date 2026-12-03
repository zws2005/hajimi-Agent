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

export function commentsToCsv(items: readonly CommentRecord[]): string {
  const header = COMMENT_FIELDS.map(({ header: name }) => name).join(",");
  const lines = items.map((item) =>
    COMMENT_FIELDS.map(({ key }) => csvEscape(serializeValue(item[key]))).join(",")
  );
  return `\ufeff${[header, ...lines].join("\n")}\n`;
}
