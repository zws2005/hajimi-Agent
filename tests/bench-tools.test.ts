import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { registerWorkspaceTools } from "../src/bench/tools";
import { ToolRegistry } from "../src/core/agent";

function context() {
  return { sessionId: "test-session", signal: new AbortController().signal };
}

test("write_file writes nested relative files inside the workspace", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "hajimi-tools-"));
  try {
    const tools = new ToolRegistry();
    registerWorkspaceTools(tools, cwd);
    const result = await tools.execute(
      {
        id: "c1",
        name: "write_file",
        arguments: { path: "reports/result.txt", content: "42\n" }
      },
      context()
    );
    assert.equal(result.isError, false);
    assert.equal(
      await readFile(path.join(cwd, "reports/result.txt"), "utf8"),
      "42\n"
    );
    assert.deepEqual(JSON.parse(result.content), {
      path: "reports/result.txt",
      bytes: 3
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("write_file rejects absolute, parent, and hidden paths", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "hajimi-tools-"));
  try {
    const tools = new ToolRegistry();
    registerWorkspaceTools(tools, cwd);
    for (const target of [
      "/tmp/outside.txt",
      "../outside.txt",
      "reports/../../outside.txt",
      ".hidden",
      ".hajimi-trace.jsonl"
    ]) {
      const result = await tools.execute(
        {
          id: "c1",
          name: "write_file",
          arguments: { path: target, content: "x" }
        },
        context()
      );
      assert.equal(result.isError, true, target);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
