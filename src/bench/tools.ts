import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ToolRegistry } from "../core/agent";

const MAX_WRITE_BYTES = 12 * 1024 * 1024;

function resolveWorkspacePath(cwd: string, raw: unknown): string {
  const relative = typeof raw === "string" ? raw.trim() : "";
  if (!relative) throw new Error("path is required");
  if (
    path.isAbsolute(relative) ||
    relative.includes("\\") ||
    relative.includes("\0") ||
    /(^|\/)\.\.?($|\/)/.test(relative)
  ) {
    throw new Error("path must be a relative file path inside the working directory");
  }
  const target = path.resolve(cwd, relative);
  const relativeToCwd = path.relative(cwd, target);
  if (
    !relativeToCwd ||
    relativeToCwd.startsWith("..") ||
    path.isAbsolute(relativeToCwd)
  ) {
    throw new Error("path escapes the working directory");
  }
  const segments = relativeToCwd.split(path.sep);
  if (segments.some((segment) => segment.startsWith("."))) {
    throw new Error("hidden files are not allowed");
  }
  return target;
}

export function registerWorkspaceTools(
  registry: ToolRegistry,
  cwd: string
): void {
  registry.register({
    name: "write_file",
    description:
      "把完整文本写入启动目录下的文件，用于题目要求生成答案文件、报告或表格。path 必须是启动目录内的相对路径，例如 answer.txt 或 reports/result.csv；content 是完整文件内容。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "启动目录内的相对文件路径，使用 / 分隔"
        },
        content: {
          type: "string",
          description: "要写入文件的完整文本内容"
        }
      },
      required: ["path", "content"]
    },
    async execute(args) {
      const target = resolveWorkspacePath(cwd, args.path);
      const content = typeof args.content === "string" ? args.content : "";
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > MAX_WRITE_BYTES) {
        throw new Error(`content exceeds ${MAX_WRITE_BYTES} bytes`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      return {
        path: path.relative(cwd, target).split(path.sep).join("/"),
        bytes
      };
    }
  });
}
