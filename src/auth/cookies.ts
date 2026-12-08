export function getCookieValue(
  cookieHeader: string,
  name: string
): string | undefined {
  const pattern = new RegExp(`(?:^|;\\s*)${escapeRegExp(name)}=([^;]*)`);
  const value = cookieHeader.match(pattern)?.[1]?.trim();
  return value || undefined;
}

export function hasCookieValues(
  cookieHeader: string,
  names: readonly string[]
): boolean {
  return names.every((name) => Boolean(getCookieValue(cookieHeader, name)));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}