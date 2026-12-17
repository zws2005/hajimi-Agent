import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

export interface ProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

export function readProxyConfig(
  env: NodeJS.ProcessEnv = process.env
): ProxyConfig {
  return {
    httpProxy: env.HTTP_PROXY || env.http_proxy,
    httpsProxy: env.HTTPS_PROXY || env.https_proxy,
    noProxy: env.NO_PROXY || env.no_proxy
  };
}

export function installProxyDispatcher(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const config = readProxyConfig(env);
  if (!config.httpProxy && !config.httpsProxy) return false;
  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      httpProxy: config.httpProxy,
      httpsProxy: config.httpsProxy,
      noProxy: config.noProxy,
      proxyTunnel: false
    })
  );
  return true;
}
