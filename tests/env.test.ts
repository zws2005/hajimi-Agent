import assert from "node:assert/strict";
import test from "node:test";
import { parseEnvFile } from "../src/app/env";

test("parses .env values and ignores comments", () => {
  const values = parseEnvFile(`
# comment
DASHSCOPE_API_KEY=sk-test
DASHSCOPE_MODEL="qwen-plus"
export DEEPSEEK_MODEL='deepseek-chat'
EMPTY=
`);
  assert.deepEqual(values, {
    DASHSCOPE_API_KEY: "sk-test",
    DASHSCOPE_MODEL: "qwen-plus",
    DEEPSEEK_MODEL: "deepseek-chat",
    EMPTY: ""
  });
});

test("strips inline comments while preserving quoted and hash values", () => {
  assert.deepEqual(
    parseEnvFile(`
A=1 # note
B="two words" # note
C='quoted' # note
D=abc#def
E="a # b"
`),
    {
      A: "1",
      B: "two words",
      C: "quoted",
      D: "abc#def",
      E: "a # b"
    }
  );
});
