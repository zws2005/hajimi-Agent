import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { fetchPage } from "../src/crawler/fetch";
import {
  extractWordText,
  isWordBytes,
  isWordContentType,
  isWordExtension
} from "../src/crawler/word";
import { WebFetchService } from "../src/core/web-fetch";

async function buildDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>报告标题</w:t></w:r></w:p>
    <w:p><w:r><w:t>第一段内容。</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>收入</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>100</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>结论。</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

test("word helpers detect Word types, extensions and signatures", async () => {
  assert.equal(
    isWordContentType(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    ),
    true
  );
  assert.equal(isWordContentType("application/msword"), true);
  assert.equal(isWordContentType("application/pdf"), false);
  assert.equal(isWordExtension("https://example.com/files/report.docx"), true);
  assert.equal(isWordExtension("https://example.com/files/report.DOC?x=1"), true);
  assert.equal(isWordExtension("https://example.com/files/report.xlsx"), false);
  assert.equal(isWordBytes(await buildDocx()), true);
  const legacy = await readFile(
    path.join(__dirname, "..", "..", "tests", "fixtures", "sample.doc")
  );
  assert.equal(isWordBytes(legacy), true);
  assert.equal(isWordBytes(new TextEncoder().encode("<html></html>")), false);
});

test("extracts docx text and preserves tables as markdown", async () => {
  const bytes = await buildDocx();
  const extracted = await extractWordText(bytes);
  assert.equal(extracted.contentType, "text/html; charset=utf-8");
  assert.match(extracted.text, /报告标题/);
  assert.match(extracted.text, /<table>/);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(Uint8Array.from(bytes), {
      status: 200,
      headers: {
        "content-type":
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      }
    });
  try {
    const result = await new WebFetchService().fetch(
      "https://example.com/report.docx"
    );
    assert.match(result.content, /报告标题/);
    assert.match(result.content, /第一段内容/);
    assert.match(result.content, /\| 项目 \| 数值 \|/);
    assert.match(result.content, /\| 收入 \| 100 \|/);
    assert.match(result.content, /结论/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("extracts legacy .doc documents", async () => {
  const fixturePath = path.join(
    __dirname,
    "..",
    "..",
    "tests",
    "fixtures",
    "sample.doc"
  );
  const bytes = await readFile(fixturePath);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(Uint8Array.from(bytes), {
      status: 200,
      headers: { "content-type": "application/msword" }
    });
  try {
    const result = await new WebFetchService().fetch(
      "https://example.com/files/sample.doc"
    );
    assert.match(result.content, /Document Title/);
    assert.match(result.content, /First paragraph about revenue 100/);
    assert.match(result.content, /Revenue\s+100/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("detects Word bytes on octet-stream signed URLs", async () => {
  const bytes = await buildDocx();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(Uint8Array.from(bytes), {
      status: 200,
      headers: { "content-type": "application/octet-stream" }
    });
  try {
    const result = await fetchPage("https://files.example.com/signed?id=3", {
      allowSpreadsheet: true,
      allowWord: true
    });
    assert.match(result.contentType, /^text\/html/);
    assert.match(result.html, /报告标题/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
