import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import {
  installProxyDispatcher,
  readCustomCaCertificates,
  readProxyConfig
} from "../src/bench/proxy";

test("readProxyConfig reads uppercase proxy variables", () => {
  assert.deepEqual(
    readProxyConfig({
      HTTP_PROXY: "http://proxy.local:8080",
      HTTPS_PROXY: "http://proxy.local:8081",
      NO_PROXY: "localhost,127.0.0.1"
    } as NodeJS.ProcessEnv),
    {
      httpProxy: "http://proxy.local:8080",
      httpsProxy: "http://proxy.local:8081",
      noProxy: "localhost,127.0.0.1"
    }
  );
});

test("readProxyConfig accepts lowercase proxy variables", () => {
  assert.deepEqual(
    readProxyConfig({
      http_proxy: "http://proxy.local:8080",
      https_proxy: "http://proxy.local:8081",
      no_proxy: "localhost"
    } as NodeJS.ProcessEnv),
    {
      httpProxy: "http://proxy.local:8080",
      httpsProxy: "http://proxy.local:8081",
      noProxy: "localhost"
    }
  );
});

test("installProxyDispatcher leaves fetch untouched without proxy variables", () => {
  assert.equal(installProxyDispatcher({} as NodeJS.ProcessEnv), false);
});

test("readCustomCaCertificates reads existing CA bundles from supported env vars", () => {
  const files: Record<string, string> = {
    "/tmp/node-ca.pem": "CA-ONE",
    "/tmp/ssl-ca.pem": "CA-TWO"
  };
  const certificates = readCustomCaCertificates(
    {
      NODE_EXTRA_CA_CERTS: "/tmp/node-ca.pem",
      SSL_CERT_FILE: "/tmp/ssl-ca.pem",
      REQUESTS_CA_BUNDLE: "/tmp/node-ca.pem",
      CURL_CA_BUNDLE: "/tmp/missing-ca.pem"
    } as NodeJS.ProcessEnv,
    (filePath) => {
      const content = files[filePath];
      if (content === undefined) throw new Error("missing");
      return content;
    }
  );
  assert.deepEqual(certificates, ["CA-ONE", "CA-TWO"]);
});

test("readCustomCaCertificates ignores empty and unreadable bundles", () => {
  const certificates = readCustomCaCertificates(
    {
      NODE_EXTRA_CA_CERTS: "  ",
      SSL_CERT_FILE: "/tmp/empty.pem",
      REQUESTS_CA_BUNDLE: "/tmp/missing.pem"
    } as NodeJS.ProcessEnv,
    (filePath) => {
      if (filePath === "/tmp/empty.pem") return "\n";
      throw new Error("missing");
    }
  );
  assert.equal(certificates, undefined);
});

test("installProxyDispatcher installs a TLS-aware dispatcher for CA-only environments", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hajimi-ca-"));
  const caPath = path.join(directory, "ca.pem");
  await writeFile(caPath, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n");
  const original = getGlobalDispatcher();
  try {
    const installed = installProxyDispatcher({
      SSL_CERT_FILE: caPath
    } as NodeJS.ProcessEnv);
    assert.equal(installed, true);
    assert.notEqual(getGlobalDispatcher(), original);
  } finally {
    const installedDispatcher = getGlobalDispatcher();
    setGlobalDispatcher(original);
    if (installedDispatcher !== original) {
      await installedDispatcher.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("installProxyDispatcher forwards authenticated proxy credentials", async () => {
  const seen: { method?: string; url?: string; auth?: string }[] = [];
  const server = http.createServer((request, response) => {
    seen.push({
      method: request.method,
      url: request.url,
      auth: request.headers["proxy-authorization"]
    });
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("proxied");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const proxyUrl = `http://runner:s%40cret@127.0.0.1:${address.port}`;
  const original = getGlobalDispatcher();
  try {
    installProxyDispatcher({
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl
    } as NodeJS.ProcessEnv);
    const response = await fetch("http://plain-target.invalid/chat/completions");
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(seen, [
      {
        method: "GET",
        url: "http://plain-target.invalid/chat/completions",
        auth: "Basic cnVubmVyOnNAY3JldA=="
      }
    ]);
  } finally {
    const installed = getGlobalDispatcher();
    setGlobalDispatcher(original);
    await installed.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("installProxyDispatcher forwards plain HTTP requests without CONNECT", async () => {
  const seen: string[] = [];
  let resolveRequest: (() => void) | undefined;
  const requestSeen = new Promise<void>((resolve) => {
    resolveRequest = resolve;
  });
  const server = http.createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("proxied");
    resolveRequest?.();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  const original = getGlobalDispatcher();
  try {
    installProxyDispatcher({
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl
    } as NodeJS.ProcessEnv);
    const response = await fetch("http://plain-target.invalid/resource?x=1");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "proxied");
    await requestSeen;
    assert.deepEqual(seen, ["GET http://plain-target.invalid/resource?x=1"]);
  } finally {
    const installed = getGlobalDispatcher();
    setGlobalDispatcher(original);
    await installed.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
