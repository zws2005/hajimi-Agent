import type {
  WebFetchOptions,
  WebFetchProvider,
  WebFetchResult
} from "./types";

function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export class FallbackWebFetchProvider implements WebFetchProvider {
  constructor(private readonly providers: readonly WebFetchProvider[]) {
    if (providers.length === 0) {
      throw new Error(
        "FallbackWebFetchProvider requires at least one provider"
      );
    }
  }

  get name(): string {
    return this.providers.map((provider) => provider.name).join(",");
  }

  async fetch(
    url: string,
    options: WebFetchOptions = {}
  ): Promise<WebFetchResult> {
    const failures: string[] = [];
    for (let index = 0; index < this.providers.length; index += 1) {
      if (options.signal?.aborted) throw abortedError(options.signal);
      const provider = this.providers[index]!;
      try {
        const result = await provider.fetch(url, options);
        if (
          result.content.trim().length > 0 ||
          index === this.providers.length - 1
        ) {
          return result;
        }
        failures.push(`${provider.name}: empty content`);
      } catch (error) {
        if (options.signal?.aborted) throw abortedError(options.signal);
        if (isAbortError(error)) throw error;
        failures.push(
          `${provider.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    throw new Error(
      `All web fetch providers failed: ${failures.join("; ")}`
    );
  }
}
