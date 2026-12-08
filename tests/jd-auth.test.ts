import assert from "node:assert/strict";
import test from "node:test";
import { defaultJdStorageStatePath, hasJdAuthCookies } from "../src/sources/jd-auth";

test("detects complete JD login cookies", () => {
  assert.equal(
    hasJdAuthCookies("thor=abc; pt_key=key-value; pt_pin=user-name;"),
    true
  );
  assert.equal(hasJdAuthCookies("pt_key=key-value; pt_pin=user-name"), true);
  assert.equal(hasJdAuthCookies("pt_key=; pt_pin=user-name"), false);
  assert.equal(hasJdAuthCookies("thor=abc; pin=user-name"), false);
  assert.equal(hasJdAuthCookies("xpt_key=value; xpt_pin=value"), false);
});

test("defaults JD storage state under data/auth", () => {
  assert.match(
    defaultJdStorageStatePath(),
    /[\\/]data[\\/]auth[\\/]jd-storage-state\.json$/
  );
});