import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { findBrowserExecutable } from "../comments/browser";
import { getCookieValue, hasCookieValues } from "./cookies";
import { hasJdAuthCookies } from "../sources/jd-auth";
import { hasDouyinAuthCookies } from "../sources/douyin-auth";
import { buildBrowserNetworkOptions } from "../utils/browser-network";

export type LoginSiteId =
  | "jd"
  | "douyin"
  | "weibo"
  | "xiaohongshu"
  | "bilibili"
  | "zhihu"
  | "kuaishou";

export interface LoginSite {
  readonly id: LoginSiteId;
  readonly displayName: string;
  readonly loginUrl: string;
  readonly cookieEnv: string;
  readonly storageStateEnv: string;
  readonly storageFileName: string;
  isCookieUsable(cookie: string): boolean;
}

export interface SiteAuth {
  cookie?: string;
  storageState?: string;
  interactive?: boolean;
}

export interface InteractiveLoginOptions {
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const LOGIN_SITES: Record<LoginSiteId, LoginSite> = {
  jd: {
    id: "jd",
    displayName: "京东",
    loginUrl: "https://passport.jd.com/new/login.aspx",
    cookieEnv: "JD_COOKIE",
    storageStateEnv: "JD_STORAGE_STATE",
    storageFileName: "jd-storage-state.json",
    isCookieUsable: hasJdAuthCookies
  },
  douyin: {
    id: "douyin",
    displayName: "抖音",
    loginUrl: "https://www.douyin.com/",
    cookieEnv: "DOUYIN_COOKIE",
    storageStateEnv: "DOUYIN_STORAGE_STATE",
    storageFileName: "douyin-storage-state.json",
    isCookieUsable: hasDouyinAuthCookies
  },
  weibo: {
    id: "weibo",
    displayName: "微博",
    loginUrl: "https://weibo.com/login.php",
    cookieEnv: "WEIBO_COOKIE",
    storageStateEnv: "WEIBO_STORAGE_STATE",
    storageFileName: "weibo-storage-state.json",
    isCookieUsable: (cookie) => hasCookieValues(cookie, ["SUB"])
  },
  xiaohongshu: {
    id: "xiaohongshu",
    displayName: "小红书",
    loginUrl: "https://www.xiaohongshu.com/explore",
    cookieEnv: "XIAOHONGSHU_COOKIE",
    storageStateEnv: "XIAOHONGSHU_STORAGE_STATE",
    storageFileName: "xiaohongshu-storage-state.json",
    isCookieUsable: (cookie) =>
      hasCookieValues(cookie, ["web_session"])
  },
  bilibili: {
    id: "bilibili",
    displayName: "B站",
    loginUrl: "https://passport.bilibili.com/login",
    cookieEnv: "BILIBILI_COOKIE",
    storageStateEnv: "BILIBILI_STORAGE_STATE",
    storageFileName: "bilibili-storage-state.json",
    isCookieUsable: (cookie) =>
      hasCookieValues(cookie, ["SESSDATA", "DedeUserID"])
  },
  zhihu: {
    id: "zhihu",
    displayName: "知乎",
    loginUrl: "https://www.zhihu.com/signin",
    cookieEnv: "ZHIHU_COOKIE",
    storageStateEnv: "ZHIHU_STORAGE_STATE",
    storageFileName: "zhihu-storage-state.json",
    isCookieUsable: (cookie) => hasCookieValues(cookie, ["z_c0"])
  },
  kuaishou: {
    id: "kuaishou",
    displayName: "快手",
    loginUrl: "https://www.kuaishou.com/",
    cookieEnv: "KUAISHOU_COOKIE",
    storageStateEnv: "KUAISHOU_STORAGE_STATE",
    storageFileName: "kuaishou-storage-state.json",
    isCookieUsable: (cookie) =>
      Boolean(getCookieValue(cookie, "userId")) &&
      Boolean(
        getCookieValue(cookie, "kuaishou.server.webday7_st") ??
          getCookieValue(cookie, "kuaishou.server.web_st")
      )
  }
};

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 2_000;

export function getLoginSite(id: LoginSiteId): LoginSite {
  return LOGIN_SITES[id];
}

export function isLoginSiteId(value: string): value is LoginSiteId {
  return value === "jd" ||
    value === "douyin" ||
    value === "weibo" ||
    value === "xiaohongshu" ||
    value === "bilibili" ||
    value === "zhihu" ||
    value === "kuaishou";
}

export function defaultStorageStatePath(site: LoginSite): string {
  return path.resolve(
    process.cwd(),
    "data",
    "auth",
    site.storageFileName
  );
}

export function storageStateCookieHeader(
  statePath: string,
  now = Date.now()
): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as {
      cookies?: unknown;
    };
    if (!Array.isArray(parsed.cookies)) return undefined;
    const nowSeconds = now / 1000;
    return parsed.cookies
      .filter(
        (cookie): cookie is { name: string; value: string; expires?: number } => {
          if (!cookie || typeof cookie !== "object") return false;
          const record = cookie as Record<string, unknown>;
          if (typeof record.name !== "string" || typeof record.value !== "string") {
            return false;
          }
          if (record.expires !== undefined && typeof record.expires !== "number") {
            return false;
          }
          return record.value.length > 0;
        }
      )
      .filter(
        (cookie) =>
          cookie.expires === undefined ||
          cookie.expires === -1 ||
          cookie.expires > nowSeconds
      )
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  } catch {
    return undefined;
  }
}

export function resolveSiteAuth(site: LoginSite): SiteAuth {
  const explicitState = process.env[site.storageStateEnv];
  if (explicitState && existsSync(explicitState)) {
    return { storageState: explicitState };
  }
  const cookie = process.env[site.cookieEnv];
  if (cookie && site.isCookieUsable(cookie)) {
    return { cookie };
  }
  const fallbackState = defaultStorageStatePath(site);
  if (existsSync(fallbackState)) {
    const header = storageStateCookieHeader(fallbackState);
    if (header && site.isCookieUsable(header)) {
      return { storageState: fallbackState };
    }
  }
  return { cookie };
}

export function canLaunchInteractiveLogin(): boolean {
  const configured = process.env.HAJIMI_INTERACTIVE_LOGIN?.toLowerCase();
  if (configured === "0" || configured === "false" || configured === "off" || configured === "no") {
    return false;
  }
  if (configured === "1" || configured === "true" || configured === "on" || configured === "yes") {
    return true;
  }
  if (process.env.CI) return false;
  if (
    process.platform === "linux" &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY
  ) {
    return false;
  }
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("登录已取消"));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("登录已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function cookieHeader(context: BrowserContext): Promise<string> {
  const cookies = await context.cookies();
  return cookies
    .filter((cookie) => cookie.value)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

export async function interactiveLogin(
  site: LoginSite,
  options: InteractiveLoginOptions = {}
): Promise<string> {
  if (options.signal?.aborted) throw new Error("登录已取消");
  const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
  options.onProgress?.(
    `[login] 未检测到有效的${site.displayName}登录状态，正在打开登录窗口`
  );

  let browser: Browser | undefined;
  const closeOnAbort = (): void => {
    void browser?.close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", closeOnAbort, { once: true });
  try {
    const network = buildBrowserNetworkOptions();
    browser = await chromium.launch({
      headless: false,
      executablePath: findBrowserExecutable(),
      ...(network.proxy ? { proxy: network.proxy } : {}),
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        ...network.launchArgs
      ],
      ignoreDefaultArgs: ["--enable-automation"]
    });
    const context = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 1440, height: 900 },
      ...network.contextOptions
    });
    const page = await context.newPage();
    await page.goto(site.loginUrl, {
      waitUntil: "domcontentloaded",
      timeout: 45_000
    });
    options.onProgress?.(
      `[login] 请在浏览器中完成${site.displayName}登录，登录成功后会自动继续采集（最多等待 ${Math.round(timeoutMs / 60_000)} 分钟）`
    );

    const deadline = Date.now() + timeoutMs;
    let lastNotice = Date.now();
    while (Date.now() < deadline) {
      if (options.signal?.aborted) throw new Error("登录已取消");
      if (site.isCookieUsable(await cookieHeader(context))) {
        const output = defaultStorageStatePath(site);
        mkdirSync(path.dirname(output), { recursive: true });
        await context.storageState({ path: output });
        chmodSync(output, 0o600);
        options.onProgress?.(
          `[login] ${site.displayName}登录成功，登录状态已保存，正在继续采集`
        );
        return output;
      }
      if (Date.now() - lastNotice >= 30_000) {
        lastNotice = Date.now();
        options.onProgress?.(
          `[login] 仍在等待${site.displayName}登录，请在浏览器中完成登录或扫码`
        );
      }
      await sleep(POLL_INTERVAL_MS, options.signal);
    }
    throw new Error(
      `${site.displayName}登录超时，未检测到有效的登录 Cookie；请重试`
    );
  } finally {
    options.signal?.removeEventListener("abort", closeOnAbort);
    await browser?.close().catch(() => undefined);
  }
}

export async function ensureSiteAuth(
  site: LoginSite,
  options: InteractiveLoginOptions = {}
): Promise<SiteAuth> {
  const auth = resolveSiteAuth(site);
  if (auth.storageState) return auth;
  if (auth.cookie && site.isCookieUsable(auth.cookie)) return auth;
  if (!canLaunchInteractiveLogin()) {
    options.onProgress?.(
      `[login] 未检测到有效的${site.displayName}登录状态；可在终端运行 npm run login -- ${site.id}`
    );
    return auth;
  }
  const storageState = await interactiveLogin(site, options);
  return { storageState, interactive: true };
}