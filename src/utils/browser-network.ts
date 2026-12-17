import { existsSync } from "node:fs";
import path from "node:path";
import { readProxyConfig } from "../bench/proxy";

export interface BrowserProxySettings {
  server: string;
  username?: string;
  password?: string;
  bypass?: string;
}

export interface BrowserNetworkOptions {
  proxy?: BrowserProxySettings;
  launchArgs: string[];
  contextOptions: { ignoreHTTPSErrors?: boolean };
}

// Chromium issues these requests on startup even with Playwright's default
// background-network flags; route them around the configured proxy so they
// cannot trigger proxy-side TLS handshake failures or auth challenges.
const CHROMIUM_NOISE_HOSTS = [
  "accounts.google.com",
  "www.google.com",
  "clients2.google.com",
  "redirector.gvt1.com"
];

const CHROMIUM_NOISE_DISABLE_FEATURES = [
  "AutofillServerCommunication",
  "NetworkTimeServiceQuerying",
  "AimServerRequestOnStartupEnabled",
  "AimServerRequestOnStartup",
  "OptimizationHints",
  "OptimizationGuideModelExecution",
  "OptimizationTargetPrediction",
  "OptimizationGuidePageContentExtraction"
];

const CHROMIUM_NOISE_SWITCHES = [
  "--disable-sync",
  "--disable-domain-reliability",
  "--no-pings"
];

function readPlaywrightDisabledFeatures(): string[] {
  try {
    const entry = require.resolve("playwright-core");
    const switchesPath = path.join(
      path.dirname(entry),
      "lib/server/chromium/chromiumSwitches.js"
    );
    const loaded = require(switchesPath) as { chromiumSwitches?: string[] };
    const arg = loaded.chromiumSwitches?.find((value) =>
      value.startsWith("--disable-features=")
    );
    if (!arg) return [];
    return arg
      .slice("--disable-features=".length)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

const CUSTOM_CA_ENV_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE"
];

function decodeCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseProxyUrl(
  raw: string | undefined
): Omit<BrowserProxySettings, "bypass"> | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (!parsed.hostname) return undefined;
  const result: Omit<BrowserProxySettings, "bypass"> = {
    server: `${parsed.protocol}//${parsed.host}`
  };
  if (parsed.username) {
    result.username = decodeCredential(parsed.username);
    result.password = decodeCredential(parsed.password);
  }
  return result;
}

function buildBypassList(noProxy: string | undefined): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const item of (noProxy ?? "").split(",")) {
    const entry = item.trim();
    if (!entry) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  for (const host of CHROMIUM_NOISE_HOSTS) {
    if (seen.has(host)) continue;
    seen.add(host);
    entries.push(host);
  }
  return entries.join(",");
}

export function hasCustomCaBundle(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (filePath: string) => boolean = existsSync
): boolean {
  return CUSTOM_CA_ENV_KEYS.some((key) => {
    const value = env[key]?.trim();
    return Boolean(value && fileExists(value));
  });
}

export function buildBrowserNetworkOptions(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (filePath: string) => boolean = existsSync
): BrowserNetworkOptions {
  const config = readProxyConfig(env);
  const parsedProxy = parseProxyUrl(config.httpsProxy || config.httpProxy);
  const customCa = hasCustomCaBundle(env, fileExists);
  const launchArgs: string[] = [];
  if (parsedProxy) {
    const disabledFeatures = [
      ...readPlaywrightDisabledFeatures(),
      ...CHROMIUM_NOISE_DISABLE_FEATURES
    ];
    launchArgs.push(
      `--disable-features=${Array.from(new Set(disabledFeatures)).join(",")}`,
      ...CHROMIUM_NOISE_SWITCHES
    );
  }
  if (customCa) {
    launchArgs.push("--ignore-certificate-errors");
  }
  const proxy = parsedProxy
    ? { ...parsedProxy, bypass: buildBypassList(config.noProxy) }
    : undefined;
  return {
    ...(proxy ? { proxy } : {}),
    launchArgs,
    contextOptions: customCa ? { ignoreHTTPSErrors: true } : {}
  };
}
