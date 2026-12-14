#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const envSource = path.join(root, ".env");

function run(args) {
  execFileSync(npm, args, { cwd: root, stdio: "inherit" });
}

function runText(args) {
  return execFileSync(npm, args, { cwd: root, encoding: "utf8" }).trim();
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

console.log(`[sync-global] 构建 ${pkg.name}...`);
run(["run", "build"]);

console.log("[sync-global] 安装全局包...");
run(["install", "-g", "--no-audit", "--no-fund", "."]);

const globalRoot = runText(["root", "-g"]);
const globalPkgRoot = path.join(globalRoot, pkg.name);
const entry = path.join(globalPkgRoot, "dist/src/cli/bench-cli.js");
if (!existsSync(entry)) {
  throw new Error(`全局包入口不存在: ${entry}`);
}

if (existsSync(envSource)) {
  const envTarget = path.join(globalPkgRoot, ".env");
  copyFileSync(envSource, envTarget);
  chmodSync(envTarget, 0o600);
  if (sha256(envSource) !== sha256(envTarget)) {
    throw new Error("全局 .env 校验失败");
  }
  console.log(`[sync-global] .env 已同步到 ${envTarget}（权限 600，内容未输出）`);
} else {
  console.warn(`[sync-global] 未找到 ${envSource}，跳过 .env 同步`);
}

const localEntry = path.join(root, "dist/src/cli/bench-cli.js");
if (existsSync(localEntry) && sha256(localEntry) !== sha256(entry)) {
  throw new Error("全局入口与本地构建产物不一致");
}

console.log(`[sync-global] 完成：${entry}`);
