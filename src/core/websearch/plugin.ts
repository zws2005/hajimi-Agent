import type { AgentPlugin } from "../plugins/providers/deepseek";
import { WebSearchService } from "./service";
import type { SearchResponse } from "./types";

export interface WebSearchPluginOptions {
  service?: WebSearchService;
  onTrace?: (type: string, data?: Record<string, unknown>) => void;
  /** Result count used when the model does not pass maxResults. */
  defaultMaxResults?: number;
  /** Upper bound for the model-supplied maxResults. */
  maxResultsLimit?: number;
  /** Truncate the serialized tool result to this many characters. */
  maxResultChars?: number;
  /** When false, ignore includeContent so search stays snippet-only. */
  allowContent?: boolean;
  /** Include provider-generated answer/AI summaries in tool output. */
  allowAnswer?: boolean;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function createWebSearchPlugin(options: WebSearchPluginOptions = {}): AgentPlugin {
  const service = options.service ?? new WebSearchService();
  const onTrace = options.onTrace;
  const defaultMaxResults = clampInteger(options.defaultMaxResults ?? 5, 1, 20);
  const maxResultsLimit = clampInteger(options.maxResultsLimit ?? 20, 1, 20);
  const allowContent = options.allowContent ?? true;
  const allowAnswer = options.allowAnswer ?? false;
  return {
    name: "web-search",
    setup(context) {
      context.tools.register({
        name: "web_search",
        description:
          `搜索互联网并返回标题、链接和摘要。默认只使用主搜索后端；当主后端结果缺少查询要求的引号关键词、site: 站点或平台来源，或结果疑似登录页/验证码页时，会自动换下一个后端或精简查询重试。结果会标注 sourceTier（official/primary/secondary/ugc），请优先采用官方或一手来源并核实原文；若结果提示被过滤或缺少可用来源，请更换查询词或改用其他来源。需要对比来源或结论不确定时可传 crossCheck=true 调用第二个后端核实。${allowAnswer ? "" : "工具不会返回搜索服务商生成的结论性摘要，必须依据结果链接、摘要和网页原文自行核实。"}`,
        ...(options.maxResultChars !== undefined
          ? { maxResultChars: options.maxResultChars }
          : {}),
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "搜索关键词" },
            maxResults: {
              type: "integer",
              minimum: 1,
              maximum: maxResultsLimit
            },
            topic: {
              type: "string",
              enum: ["general", "news", "finance"],
              description: "结果主题"
            },
            includeContent: {
              type: "boolean",
              description: "是否请求网页正文"
            },
            crossCheck: {
              type: "boolean",
              description:
                "当结果很少、来源互相冲突或结论不确定时设为 true，额外调用第二个搜索后端对比核实；结果被登录墙拦截时会自动切换到其他搜索后端并用精简查询重试；默认 false"
            }
          },
          required: ["query"]
        },
        async execute(args, execution) {
          if (execution.signal.aborted) throw new Error("cancelled");
          const query = String(args.query ?? "").trim();
          const requestedLimit = Number(args.maxResults ?? defaultMaxResults);
          const maxResults = Number.isFinite(requestedLimit)
            ? clampInteger(requestedLimit, 1, maxResultsLimit)
            : defaultMaxResults;
          const topic =
            args.topic === "news" || args.topic === "finance"
              ? args.topic
              : "general";
          const includeContent = allowContent && args.includeContent === true;
          const crossCheck = args.crossCheck === true;
          const startedAt = Date.now();
          onTrace?.("websearch/start", {
            query,
            limit: maxResults,
            topic,
            includeContent,
            crossCheck
          });
          onTrace?.("websearch/provider", { provider: service.name });
          onTrace?.("websearch/request", { query, limit: maxResults });
          try {
            const response = await service.search(query, {
              limit: maxResults,
              topic,
              includeContent,
              includeAnswer: allowAnswer,
              crossCheck,
              signal: execution.signal
            });
            onTrace?.("websearch/response", {
              query,
              provider: response.provider,
              results: response.results.length,
              ...(response.crossCheck
                ? {
                    crossCheck: {
                      provider: response.crossCheck.provider,
                      results: response.crossCheck.results.length,
                      reason: response.crossCheck.reason,
                      ...(response.crossCheck.error
                        ? { error: response.crossCheck.error }
                        : {})
                    }
                  }
                : {}),
              durationMs: Date.now() - startedAt
            });
            if (allowAnswer) return response;
            const verifiedOnly: SearchResponse = { ...response };
            delete verifiedOnly.answer;
            return verifiedOnly;
          } catch (error) {
            onTrace?.("websearch/error", {
              query,
              durationMs: Date.now() - startedAt,
              message: error instanceof Error ? error.message : String(error)
            });
            throw error;
          }
        }
      });
    }
  };
}
