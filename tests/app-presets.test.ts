import assert from "node:assert/strict";
import test from "node:test";
import { createAppPresetRegistry } from "../src/app/presets";

test("crawler preset can search first when the user gives no URL", () => {
  const preset = createAppPresetRegistry().get("crawler");
  assert.ok(preset.plugins.some((plugin) => plugin.name === "web-search"));
  assert.match(preset.systemPrompt, /没给网址[\s\S]*web_search/);
});