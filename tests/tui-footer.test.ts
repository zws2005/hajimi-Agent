import assert from "node:assert/strict";
import test from "node:test";
import { isProviderFooterColumn } from "../src/app/tui/tui";

test("footer click only matches the model label segment", () => {
  const info = " 点击 模型 · auto ";
  // " 点击 " is 1 + 4 + 1 columns wide; content starts after "╰─".
  assert.equal(isProviderFooterColumn(9, info), true);
  assert.equal(isProviderFooterColumn(10, info), true);
  assert.equal(isProviderFooterColumn(19, info), true);
  assert.equal(isProviderFooterColumn(8, info), false);
  assert.equal(isProviderFooterColumn(20, info), false);
  assert.equal(isProviderFooterColumn(3, info), false);
});

test("footer click ignores lines without a model label", () => {
  assert.equal(isProviderFooterColumn(3, " Enter 发送 · 过程:展开 "), false);
  assert.equal(isProviderFooterColumn(8, " Enter 发送 · 过程:展开 "), false);
});