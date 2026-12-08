import path from "node:path";
import { hasCookieValues } from "../auth/cookies";

export function hasJdAuthCookies(cookie: string): boolean {
  return hasCookieValues(cookie, ["pt_key", "pt_pin"]);
}

export function defaultJdStorageStatePath(): string {
  return path.resolve(process.cwd(), "data", "auth", "jd-storage-state.json");
}