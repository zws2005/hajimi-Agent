import { loadEnvFile } from "../app/env";
import { WebFetchService } from "../core/web-fetch";
import { sanitizeTerminalText } from "../utils/normalize";

interface WebFetchCliOptions {
  url?: string;
  maxChars: number;
  json: boolean;
  help: boolean;
}

const HELP = `哈吉米-Agent web-fetch

只读获取一个 HTTP/HTTPS 网址，不生成采集输出。

用法:
  npm run web-fetch -- <网址>
  npm run web-fetch -- <网址> --max-chars 8000 --json

选项:
  --url <网址>          要读取的网址
  --max-chars <n>       正文字符上限，默认 40000
  --json                输出完整 JSON
  -h, --help            显示帮助
`;

function parseOptions(args: string[]): WebFetchCliOptions {
  const values = new Map<string, string>();
  const positional: string[] = [];
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument) continue;
    if (argument === "--help" || argument === "-h") {
      return { maxChars: 40_000, json: false, help: true };
    }
    if (argument === "--json") {
      json = true;
      continue;
    }
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }
    const equalsIndex = argument.indexOf("=");
    const name = argument.slice(2, equalsIndex > 0 ? equalsIndex : undefined);
    if (name !== "url" && name !== "max-chars") {
      throw new Error(`Unknown option: --${name}`);
    }
    if (equalsIndex > 0) {
      values.set(name, argument.slice(equalsIndex + 1));
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${argument}`);
    }
    values.set(name, value);
    index += 1;
  }

  if (positional.length > 1) {
    throw new Error(`只支持一次读取一个网址，收到 ${positional.length} 个参数`);
  }
  const parsedMax = Number(values.get("max-chars") ?? 40_000);
  return {
    url: values.get("url") ?? positional[0],
    maxChars:
      Number.isFinite(parsedMax) && parsedMax > 0 ? Math.trunc(parsedMax) : 40_000,
    json,
    help: false
  };
}

async function main(): Promise<void> {
  loadEnvFile();
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  if (!options.url) {
    console.log(HELP);
    return;
  }

  const service = new WebFetchService();
  const result = await service.fetch(options.url, {
    maxChars: options.maxChars
  });
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`URL: ${result.finalUrl}`);
  console.log(`状态: ${result.status}`);
  console.log(`类型: ${result.contentType || "unknown"}`);
  if (result.title) console.log(`标题: ${sanitizeTerminalText(result.title)}`);
  if (result.description) console.log(`摘要: ${sanitizeTerminalText(result.description)}`);
  if (result.language) console.log(`语言: ${sanitizeTerminalText(result.language)}`);
  console.log(`长度: ${result.contentLength}${result.truncated ? "（已截断）" : ""}`);
  console.log(`图片: ${result.images.length}`);
  for (const image of result.images.slice(0, 20)) {
    const alt = image.alt ? ` (${sanitizeTerminalText(image.alt)})` : "";
    console.log(`- ${sanitizeTerminalText(image.url)}${alt}`);
  }
  if (result.images.length > 20) {
    console.log(`... 还有 ${result.images.length - 20} 张`);
  }
  console.log("\n正文:");
  console.log(sanitizeTerminalText(result.content));
}

main().catch((error: unknown) => {
  console.error(
    `[web-fetch] failed: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
});
