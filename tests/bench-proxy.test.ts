import assert from "node:assert/strict";
import test from "node:test";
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
