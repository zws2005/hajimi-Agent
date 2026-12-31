import assert from "node:assert/strict";
import test from "node:test";
import * as XLSX from "xlsx";
import {
  extractSpreadsheetText,
  isSpreadsheetBytes,
  isSpreadsheetContentType,
  isSpreadsheetExtension
} from "../src/crawler/spreadsheet";
import { fetchPage } from "../src/crawler/fetch";
import { WebFetchService } from "../src/core/web-fetch";

function buildWorkbook(bookType: "xlsx" | "biff8"): Uint8Array {
  const workbook = XLSX.utils.book_new();
  const dataSheet = XLSX.utils.aoa_to_sheet([
    ["编号", "名称", "备注"],
    [1, "甲", "第一行\n换行"],
    [1, "乙", "含|竖线"]
  ]);
  XLSX.utils.book_append_sheet(workbook, dataSheet, "Sheet1");
  const mergedSheet = XLSX.utils.aoa_to_sheet([
    ["部门", "人数"],
    ["研发", 3],
    ["", 4]
  ]);
  mergedSheet["!merges"] = [{ s: { r: 1, c: 0 }, e: { r: 2, c: 0 } }];
  XLSX.utils.book_append_sheet(workbook, mergedSheet, "第二页");
  const output = XLSX.write(workbook, { type: "array", bookType });
  return new Uint8Array(output as ArrayBuffer);
}

test("spreadsheet helpers detect excel types, extensions and signatures", () => {
  assert.equal(
    isSpreadsheetContentType(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    ),
    true
  );
  assert.equal(isSpreadsheetContentType("application/vnd.ms-excel"), true);
  assert.equal(isSpreadsheetContentType("text/html"), false);
  assert.equal(isSpreadsheetExtension("https://example.com/a/report.xlsx?x=1"), true);
  assert.equal(isSpreadsheetExtension("https://example.com/report.XLS"), true);
  assert.equal(isSpreadsheetExtension("https://example.com/report.csv"), false);
  assert.equal(isSpreadsheetBytes(buildWorkbook("biff8")), true);
  assert.equal(isSpreadsheetBytes(new TextEncoder().encode("<html></html>")), false);
});

test("extractSpreadsheetText converts every sheet to markdown tables", () => {
  const text = extractSpreadsheetText(buildWorkbook("xlsx"));
  assert.match(text, /## 工作表：Sheet1/);
  assert.match(text, /\| 编号 \| 名称 \| 备注 \|/);
  assert.match(text, /\| --- \| --- \| --- \|/);
  assert.match(text, /\| 1 \| 甲 \| 第一行 换行 \|/);
  assert.match(text, /\| 1 \| 乙 \| 含\\\|竖线 \|/);
  assert.match(text, /## 工作表：第二页/);
  assert.match(text, /\| 研发 \| 3 \|/);
  assert.match(text, /\| 研发 \| 4 \|/);

  const legacy = extractSpreadsheetText(buildWorkbook("biff8"));
  assert.match(legacy, /## 工作表：Sheet1/);
  assert.match(legacy, /\| 1 \| 乙 \| 含\\\|竖线 \|/);
});

test("fetchPage extracts .xlsx and .xls attachments", async () => {
  const originalFetch = globalThis.fetch;
  const responses: Response[] = [
    new Response(Buffer.from(buildWorkbook("xlsx")), {
      status: 200,
      headers: {
        "content-type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      }
    }),
    new Response(Buffer.from(buildWorkbook("biff8")), {
      status: 200,
      headers: { "content-type": "application/vnd.ms-excel" }
    })
  ];
  globalThis.fetch = async () => responses.shift()!;
  try {
    const xlsxResult = await fetchPage("https://example.com/report.xlsx", {
      allowSpreadsheet: true
    });
    assert.match(xlsxResult.contentType, /^text\/markdown/);
    assert.match(xlsxResult.html, /## 工作表：第二页/);

    const xlsResult = await fetchPage("https://example.com/download?id=7", {
      allowSpreadsheet: true
    });
    assert.match(xlsResult.html, /\| 1 \| 甲 \| 第一行 换行 \|/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchPage detects spreadsheet bytes on octet-stream signed URLs", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(Buffer.from(buildWorkbook("xlsx")), {
      status: 200,
      headers: { "content-type": "application/octet-stream" }
    });
  try {
    const result = await fetchPage("https://files.example.com/signed?id=9", {
      allowSpreadsheet: true
    });
    assert.match(result.html, /\| 编号 \| 名称 \| 备注 \|/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("web-fetch returns spreadsheet markdown and preserves text line breaks", async () => {
  const originalFetch = globalThis.fetch;
  const responses: Response[] = [
    new Response(Buffer.from(buildWorkbook("xlsx")), {
      status: 200,
      headers: { "content-type": "application/octet-stream" }
    }),
    new Response("第一行\n第二行\n\n第三行", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" }
    })
  ];
  globalThis.fetch = async () => responses.shift()!;
  try {
    const spreadsheet = await new WebFetchService().fetch(
      "https://example.com/attachment/report.xlsx"
    );
    assert.match(spreadsheet.content, /## 工作表：Sheet1/);
    assert.match(spreadsheet.content, /\| 研发 \| 4 \|/);

    const plain = await new WebFetchService().fetch(
      "https://example.com/notes.txt"
    );
    assert.equal(plain.content, "第一行\n第二行\n\n第三行");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
