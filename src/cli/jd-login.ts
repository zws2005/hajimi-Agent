import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { loadEnvFile } from "../app/env";
import { findBrowserExecutable } from "../comments/browser";
import { defaultJdStorageStatePath, hasJdAuthCookies } from "../sources/jd-auth";

const LOGIN_URL = "https://passport.jd.com/new/login.aspx";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cookieHeader(context: BrowserContext): Promise<string> {
  const cookies = await context.cookies();
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

async function waitForLogin(context: BrowserContext): Promise<boolean> {
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let lastNotice = Date.now();
  while (Date.now() < deadline) {
    if (hasJdAuthCookies(await cookieHeader(context))) return true;
    if (Date.now() - lastNotice >= 30_000) {
      lastNotice = Date.now();
      console.log("[jd-login] 仍在等待登录，请在浏览器中完成京东登录或扫码...");
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return false;
}

async function main(): Promise<void> {
  loadEnvFile();
  const outputArg = process.argv
    .slice(2)
    .find((argument) => !argument.startsWith("--"));
  const output = path.resolve(outputArg ?? defaultJdStorageStatePath());

  let browser: Browser | undefined;
  const onSigint = (): void => {
    void browser?.close();
    process.exit(130);
  };
  process.once("SIGINT", onSigint);
  try {
    console.log("[jd-login] 启动浏览器，请完成京东登录（支持账号密码或扫码）");
    browser = await chromium.launch({
      headless: false,
      executablePath: findBrowserExecutable(),
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled"
      ],
      ignoreDefaultArgs: ["--enable-automation"]
    });
    const context = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 1440, height: 900 }
    });
    const page = await context.newPage();
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });

    console.log("[jd-login] 登录成功后会自动保存并关闭浏览器，最多等待 5 分钟");
    let loggedIn = false;
    try {
      loggedIn = await waitForLogin(context);
    } catch (error) {
      if (error instanceof Error && /closed/i.test(error.message)) {
        throw new Error("浏览器已关闭，登录状态未保存");
      }
      throw error;
    }
    if (!loggedIn) {
      throw new Error("登录超时，未检测到 pt_key/pt_pin；请重新运行 npm run jd-login");
    }

    mkdirSync(path.dirname(output), { recursive: true });
    await context.storageState({ path: output });
    chmodSync(output, 0o600);
    console.log(`[jd-login] 登录状态已保存: ${output}`);
    console.log(
      "[jd-login] 现在可以直接采集，例如: npm run crawl -- https://item.jd.com/100012043978.html --pages 1"
    );
  } finally {
    process.off("SIGINT", onSigint);
    await browser?.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(
    `[jd-login] failed: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
});