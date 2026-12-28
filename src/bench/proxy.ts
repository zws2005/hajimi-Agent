import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

export interface ProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

export const CUSTOM_CA_ENV_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE"
] as const;

export function readProxyConfig(
  env: NodeJS.ProcessEnv = process.env
): ProxyConfig {
  return {
    httpProxy: env.HTTP_PROXY || env.http_proxy,
    httpsProxy: env.HTTPS_PROXY || env.https_proxy,
    noProxy: env.NO_PROXY || env.no_proxy
  };
}

export function readCustomCaCertificates(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (filePath: string) => string = (filePath) =>
    readFileSync(filePath, "utf8")
): string[] | undefined {
  const seenPaths = new Set<string>();
  const seenCertificates = new Set<string>();
  const certificates: string[] = [];
  for (const key of CUSTOM_CA_ENV_KEYS) {
    const filePath = env[key]?.trim();
    if (!filePath || seenPaths.has(filePath)) continue;
    seenPaths.add(filePath);
    let content: string;
    try {
      content = readFile(filePath);
    } catch {
      continue;
    }
    if (!content.trim() || seenCertificates.has(content)) continue;
    seenCertificates.add(content);
    certificates.push(content);
  }
  return certificates.length > 0 ? certificates : undefined;
}

export function installProxyDispatcher(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const config = readProxyConfig(env);
  const customCa = readCustomCaCertificates(env);
  const tlsOptions = customCa
    ? { ca: [...rootCertificates, ...customCa] }
    : undefined;
  if (!config.httpProxy && !config.httpsProxy) {
    if (!tlsOptions) return false;
    setGlobalDispatcher(new Agent({ connect: tlsOptions }));
    return true;
  }
  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      httpProxy: config.httpProxy,
      httpsProxy: config.httpsProxy,
      noProxy: config.noProxy,
      proxyTunnel: false,
      ...(tlsOptions ? { connect: tlsOptions, proxyTls: tlsOptions } : {})
    })
  );
  return true;
}
