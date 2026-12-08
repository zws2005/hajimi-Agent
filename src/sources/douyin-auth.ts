import path from "node:path";
import { getCookieValue, hasCookieValues } from "../auth/cookies";

const REQUIRED_COOKIE_NAMES = ["sessionid", "sid_tt"] as const;

function sidGuardExpiry(value: string): number | undefined {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Keep the raw value when it is not valid percent-encoding.
  }
  for (const part of decoded.split("|")) {
    if (!/^\d{10,13}$/.test(part)) continue;
    const timestamp = Number(part);
    const milliseconds = timestamp < 1_000_000_000_000
      ? timestamp * 1000
      : timestamp;
    if (milliseconds > 0) return milliseconds;
  }
  return undefined;
}

export function hasDouyinAuthCookies(
  cookie: string,
  now = Date.now()
): boolean {
  if (!hasCookieValues(cookie, REQUIRED_COOKIE_NAMES)) return false;
  const sidGuard = getCookieValue(cookie, "sid_guard");
  if (!sidGuard) return true;
  const expiry = sidGuardExpiry(sidGuard);
  return expiry === undefined || expiry > now;
}

export function defaultDouyinStorageStatePath(): string {
  return path.resolve(
    process.cwd(),
    "data",
    "auth",
    "douyin-storage-state.json"
  );
}