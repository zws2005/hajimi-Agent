export function normalizeText(value: string | null | undefined): string {
  if (!value) {
    return "";
  }
  return value
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
