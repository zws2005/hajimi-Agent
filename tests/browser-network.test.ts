import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBrowserNetworkOptions,
  hasCustomCaBundle
} from "../src/utils/browser-network";

const NOISE_HOSTS =
  "accounts.google.com,www.google.com,clients2.google.com,redirector.gvt1.com";

test("buildBrowserNetworkOptions returns empty options without proxy or custom CA", () => {
  const options = buildBrowserNetworkOptions({} as NodeJS.ProcessEnv);
  assert.deepEqual(options, {
    launchArgs: [],
    contextOptions: {}
  });
});

test("buildBrowserNetworkOptions parses proxy credentials and merges bypass hosts", () => {
  const options = buildBrowserNetworkOptions(
    {
      HTTPS_PROXY:
        "http://runner:s%40cret%3A@127.0.0.1:8080",
      HTTP_PROXY: "http://ignored:proxy@127.0.0.1:9999",
      NO_PROXY: " localhost, .internal.example ,localhost "
    } as NodeJS.ProcessEnv,
    () => false
  );
  assert.deepEqual(options.proxy, {
    server: "http://127.0.0.1:8080",
    username: "runner",
    password: "s@cret:",
    bypass: `localhost,.internal.example,${NOISE_HOSTS}`
  });
  assert.equal(
    options.launchArgs.includes("--ignore-certificate-errors"),
    false
  );
  assert.ok(
    options.launchArgs.some((arg) => arg.startsWith("--disable-features="))
  );
  assert.deepEqual(options.contextOptions, {});
});

test("buildBrowserNetworkOptions accepts lowercase proxies and defaults to http scheme", () => {
  const options = buildBrowserNetworkOptions(
    {
      https_proxy: "proxy.local:3128",
      no_proxy: "127.0.0.1"
    } as NodeJS.ProcessEnv,
    () => false
  );
  assert.deepEqual(options.proxy, {
    server: "http://proxy.local:3128",
    bypass: `127.0.0.1,${NOISE_HOSTS}`
  });
});

test("buildBrowserNetworkOptions falls back to HTTP_PROXY and deduplicates noise hosts", () => {
  const options = buildBrowserNetworkOptions(
    {
      http_proxy: "http://proxy.local:8080",
      no_proxy: "accounts.google.com,127.0.0.1"
    } as NodeJS.ProcessEnv,
    () => false
  );
  assert.deepEqual(options.proxy, {
    server: "http://proxy.local:8080",
    bypass: `accounts.google.com,127.0.0.1,www.google.com,clients2.google.com,redirector.gvt1.com`
  });
});

test("buildBrowserNetworkOptions disables background network features alongside Playwright defaults", () => {
  const options = buildBrowserNetworkOptions(
    { HTTPS_PROXY: "http://proxy.local:8080" } as NodeJS.ProcessEnv,
    () => false
  );
  const featureArgs = options.launchArgs.filter((arg) =>
    arg.startsWith("--disable-features=")
  );
  assert.equal(featureArgs.length, 1);
  const features = new Set(
    featureArgs[0].slice("--disable-features=".length).split(",")
  );
  for (const feature of [
    "ImprovedCookieControls",
    "ThirdPartyStoragePartitioning",
    "AutofillServerCommunication",
    "NetworkTimeServiceQuerying",
    "OptimizationHints",
    "OptimizationGuideModelExecution"
  ]) {
    assert.ok(features.has(feature), `expected disabled feature ${feature}`);
  }
  assert.ok(options.launchArgs.includes("--disable-sync"));
  assert.ok(options.launchArgs.includes("--disable-domain-reliability"));
  assert.ok(options.launchArgs.includes("--no-pings"));
});

test("buildBrowserNetworkOptions ignores malformed proxy URLs", () => {
  const options = buildBrowserNetworkOptions(
    { HTTPS_PROXY: "http://[invalid" } as NodeJS.ProcessEnv,
    () => false
  );
  assert.deepEqual(options, {
    launchArgs: [],
    contextOptions: {}
  });
});

test("hasCustomCaBundle detects existing CA bundle paths", () => {
  const env = {
    NODE_EXTRA_CA_CERTS: "/tmp/ca-bundle.pem",
    SSL_CERT_FILE: "/tmp/missing.pem"
  } as NodeJS.ProcessEnv;
  assert.equal(hasCustomCaBundle(env, (file) => file === "/tmp/ca-bundle.pem"), true);
  assert.equal(hasCustomCaBundle(env, () => false), false);
  assert.equal(hasCustomCaBundle({} as NodeJS.ProcessEnv, () => true), false);
});

test("buildBrowserNetworkOptions ignores certificate errors when a custom CA exists", () => {
  const options = buildBrowserNetworkOptions(
    {
      HTTPS_PROXY: "http://runner:secret@127.0.0.1:8080",
      SSL_CERT_FILE: "/tmp/ca.pem"
    } as NodeJS.ProcessEnv,
    (file) => file === "/tmp/ca.pem"
  );
  assert.ok(options.launchArgs.includes("--ignore-certificate-errors"));
  assert.deepEqual(options.contextOptions, { ignoreHTTPSErrors: true });
  assert.equal(options.proxy?.server, "http://127.0.0.1:8080");
  assert.equal(options.proxy?.username, "runner");
  assert.equal(options.proxy?.password, "secret");
});

test("buildBrowserNetworkOptions honors custom CA without a proxy", () => {
  const options = buildBrowserNetworkOptions(
    { REQUESTS_CA_BUNDLE: "/tmp/ca.pem" } as NodeJS.ProcessEnv,
    (file) => file === "/tmp/ca.pem"
  );
  assert.equal(options.proxy, undefined);
  assert.deepEqual(options.launchArgs, ["--ignore-certificate-errors"]);
  assert.deepEqual(options.contextOptions, { ignoreHTTPSErrors: true });
});
