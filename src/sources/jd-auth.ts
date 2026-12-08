import path from "node:path";

const JD_AUTH_COOKIE_NAMES = ["pt_key", "pt_pin"] as const;

export function hasJdAuthCookies(cookie: string): boolean {
  return JD_AUTH_COOKIE_NAMES.every((name) =>
    new RegExp(`(?:^|;\\s*)${name}=[^;]`).test(cookie)
  );
}

export function defaultJdStorageStatePath(): string {
  return path.resolve(process.cwd(), "data", "auth", "jd-storage-state.json");
}