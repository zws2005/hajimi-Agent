import type { SearchOptions, SearchProvider, SearchResponse } from "./types";

function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export class FallbackSearchProvider implements SearchProvider {
  constructor(private readonly providers: readonly SearchProvider[]) {
    if (providers.length === 0) {
      throw new Error("FallbackSearchProvider requires at least one provider");
    }
  }

  get name(): string {
    return this.providers.map((provider) => provider.name).join(",");
  }

  async search(
    query: string,
    options: SearchOptions = {}
  ): Promise<SearchResponse> {
    const failures: string[] = [];
    for (let index = 0; index < this.providers.length; index += 1) {
      if (options.signal?.aborted) throw abortedError(options.signal);
      const provider = this.providers[index]!;
      try {
        const response = await provider.search(query, options);
        if (
          response.results.length > 0 ||
          index === this.providers.length - 1
        ) {
          return response;
        }
        failures.push(`${provider.name}: no results`);
      } catch (error) {
        if (options.signal?.aborted) throw abortedError(options.signal);
        if (isAbortError(error)) throw error;
        failures.push(
          `${provider.name}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    throw new Error(`All search providers failed: ${failures.join("; ")}`);
  }
}
