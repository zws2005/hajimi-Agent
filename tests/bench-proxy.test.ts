import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import {
  installProxyDispatcher,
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
