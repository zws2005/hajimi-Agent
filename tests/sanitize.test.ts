import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeTerminalText } from "../src/utils/normalize";

test("strips terminal escape sequences while keeping readable text", () => {
  const input =
    "\x1b[31mred\x1b[0m \x1b]52;c;Zm9v\x07ok\x1b]0;title\x1b\\\n\tkeep";
  assert.equal(sanitizeTerminalText(input), "red ok\n\tkeep");
});

test("removes bare control characters", () => {
  assert.equal(sanitizeTerminalText("a\x00b\x07c\x1bd"), "abcd");
});
