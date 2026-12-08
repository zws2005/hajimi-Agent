import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { storageStateCookieHeader } from "../src/auth/site-login";
import { hasDouyinAuthCookies } from "../src/sources/douyin-auth";

function futureSeconds(offsetSeconds: number): number {
  return Math.floor(Date.now() / 1000) + offsetSeconds;
}

test("detects valid and expired Douyin login cookies", () => {
  const valid = [
    "sessionid=session",
    "sid_tt=token",
    `sid_guard=${encodeURIComponent(`hash|${futureSeconds(3600)}|7200|1`)}`
  ].join("; ");
  assert.equal(hasDouyinAuthCookies(valid), true);

  const expired = [
    "sessionid=session",
    "sid_tt=token",
    `sid_guard=${encodeURIComponent(`hash|${futureSeconds(-3600)}|7200|1`)}`
  ].join("; ");
  assert.equal(hasDouyinAuthCookies(expired), false);

  assert.equal(hasDouyinAuthCookies("sessionid=session; sid_tt=token"), true);
  assert.equal(hasDouyinAuthCookies("sessionid=session"), false);
  assert.equal(hasDouyinAuthCookies("sid_tt=token"), false);
});

test("reads unexpired cookies from a Playwright storage state", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "hajimi-auth-"));
  const statePath = path.join(directory, "state.json");
  try {
    writeFileSync(
      statePath,
      JSON.stringify({
        cookies: [
          { name: "pt_key", value: "key", expires: futureSeconds(3600) },
          { name: "pt_pin", value: "pin", expires: -1 },
          { name: "expired", value: "old", expires: futureSeconds(-3600) }
        ]
      })
    );
    const header = storageStateCookieHeader(statePath);
    assert.match(header ?? "", /pt_key=key/);
    assert.match(header ?? "", /pt_pin=pin/);
    assert.doesNotMatch(header ?? "", /expired=old/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("returns undefined for malformed storage state files", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "hajimi-auth-"));
  const statePath = path.join(directory, "state.json");
  try {
    writeFileSync(statePath, "not json");
    assert.equal(storageStateCookieHeader(statePath), undefined);
    assert.equal(storageStateCookieHeader(path.join(directory, "missing.json")), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});