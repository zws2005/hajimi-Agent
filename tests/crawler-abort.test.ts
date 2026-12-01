import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crawlSource } from "../src/crawler";
import type { CrawlSource } from "../src/sources";

function makeSource(onParse: () => void): CrawlSource<string> {
  return {
    name: "test-source",
    pageSize: 1,
    maxPages: 3,
    defaultPages: 1,
    buildPageUrl: (pageIndex) => `https://example.com/page-${pageIndex}`,
    parsePage: () => {
      onParse();
      return { items: ["ok"], malformedRows: 0 };
    },
    serialize: (items) => items.join("\n")
  };
}

test("crawlSource stops before fetching when the signal is already aborted", async () => {
  let parsed = 0;
  const controller = new AbortController();
  controller.abort();
  const outputPath = path.join(
    os.tmpdir(),
    `hajimi-crawl-abort-${randomUUID()}.json`
  );
  try {
    await assert.rejects(
      () =>
        crawlSource(makeSource(() => (parsed += 1)), {
          pages: 2,
          signal: controller.signal,
          outputPath
        }),
      /crawl cancelled/
    );
    assert.equal(parsed, 0);
    assert.equal(existsSync(outputPath), false);
  } finally {
    rmSync(outputPath, { force: true });
  }
});

test("crawlSource aborts pagination without writing partial output", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let parsed = 0;
  const outputPath = path.join(
    os.tmpdir(),
    `hajimi-crawl-abort-${randomUUID()}.json`
  );
  globalThis.fetch = async () =>
    new Response("<html><body>ok</body></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" }
    });

  try {
    await assert.rejects(
      () =>
        crawlSource(
          makeSource(() => {
            parsed += 1;
            controller.abort();
          }),
          {
            pages: 2,
            delayMs: 5_000,
            signal: controller.signal,
            outputPath,
            onProgress: () => undefined
          }
        ),
      /crawl cancelled/
    );
    assert.equal(parsed, 1);
    assert.equal(existsSync(outputPath), false);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(outputPath, { force: true });
  }
});
