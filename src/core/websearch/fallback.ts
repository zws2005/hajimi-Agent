import type {
  SearchCrossCheck,
  SearchOptions,
  SearchProvider,
  SearchResponse
} from "./types";

const DEFAULT_AUTO_CROSS_CHECK_MIN_RESULTS = 2;
const DEFAULT_CROSS_CHECK_LIMIT = 3;

function abortedError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export interface FallbackSearchProviderOptions {
  /** Automatically cross-check when the primary response has fewer results than this. */
  autoCrossCheckMinResults?: number;
  /** Maximum results requested from the cross-check provider. */
  crossCheckLimit?: number;
}

export class FallbackSearchProvider implements SearchProvider {
  private readonly autoCrossCheckMinResults: number;
  private readonly crossCheckLimit: number;

  constructor(
    private readonly providers: readonly SearchProvider[],
    options: FallbackSearchProviderOptions = {}
  ) {
    if (providers.length === 0) {
      throw new Error("FallbackSearchProvider requires at least one provider");
    }
    this.autoCrossCheckMinResults = Math.max(
      0,
      Math.floor(
        options.autoCrossCheckMinResults ??
          DEFAULT_AUTO_CROSS_CHECK_MIN_RESULTS
      )
    );
    this.crossCheckLimit = Math.max(
      1,
      Math.floor(options.crossCheckLimit ?? DEFAULT_CROSS_CHECK_LIMIT)
    );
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
          const reason = this.crossCheckReason(response, options);
          if (reason) {
            const crossCheck = await this.runCrossCheck(
              query,
              options,
              index,
              reason
            );
            if (crossCheck) return { ...response, crossCheck };
          }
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

  private crossCheckReason(
    response: SearchResponse,
    options: SearchOptions
  ): "requested" | "few-results" | undefined {
    if (this.providers.length < 2) return undefined;
    if (options.crossCheck === true) return "requested";
    const requestedLimit = options.limit ?? 5;
    if (
      this.autoCrossCheckMinResults > 0 &&
      response.results.length <
        Math.min(this.autoCrossCheckMinResults, requestedLimit)
    ) {
      return "few-results";
    }
    return undefined;
  }

  private async runCrossCheck(
    query: string,
    options: SearchOptions,
    primaryIndex: number,
    reason: "requested" | "few-results"
  ): Promise<SearchCrossCheck | undefined> {
    const after = this.providers.slice(primaryIndex + 1);
    const candidates =
      reason === "requested"
        ? [...after, ...this.providers.slice(0, primaryIndex)]
        : after;
    if (candidates.length === 0) return undefined;

    const failures: string[] = [];
    const crossCheckOptions: SearchOptions = {
      ...options,
      limit: Math.min(options.limit ?? 5, this.crossCheckLimit),
      crossCheck: false
    };
    for (const provider of candidates) {
      if (options.signal?.aborted) throw abortedError(options.signal);
      try {
        const response = await provider.search(query, crossCheckOptions);
        if (response.results.length > 0) {
          return {
            provider: response.provider || provider.name,
            results: response.results,
            reason
          };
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
    if (reason !== "requested") return undefined;
    return {
      provider: candidates.map((provider) => provider.name).join(","),
      results: [],
      reason,
      error: failures.join("; ")
    };
  }
}
