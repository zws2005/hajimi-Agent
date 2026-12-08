import { loadEnvFile } from "../app/env";
import {
  getLoginSite,
  interactiveLogin,
  isLoginSiteId
} from "../auth/site-login";

async function main(): Promise<void> {
  loadEnvFile();
  const siteId = process.argv.slice(2).find((argument) => !argument.startsWith("--")) ?? "jd";
  if (!isLoginSiteId(siteId)) {
    throw new Error(`未知站点: ${siteId}；可选 jd / douyin`);
  }
  const site = getLoginSite(siteId);
  const output = await interactiveLogin(site, {
    onProgress: (message) => console.log(message)
  });
  console.log(`[login] 登录状态已保存: ${output}`);
  console.log(
    `[login] 现在可以直接采集${site.displayName}页面，采集时会自动使用该登录状态`
  );
}

main().catch((error: unknown) => {
  console.error(
    `[login] failed: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
});