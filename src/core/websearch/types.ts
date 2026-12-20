export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  summary?: string;
  content?: string;
  siteName?: string;
  publishedDate?: string;
  score?: number;
}

export interface SearchCrossCheck {
  provider: string;
  results: SearchResult[];
  reason: "requested" | "few-results" | "restricted-results";
  error?: string;
}

export interface SearchResponse {
  query: string;
  provider: string;
  results: SearchResult[];
  answer?: string;
  crossCheck?: SearchCrossCheck;
}

export interface SearchOptions {
  limit?: number;
  searchDepth?: "advanced" | "basic" | "fast" | "ultra-fast";
  topic?: "general" | "news" | "finance";
  timeRange?: "day" | "week" | "month" | "year";
  includeAnswer?: boolean;
  includeContent?: boolean;
  crossCheck?: boolean;
  signal?: AbortSignal;
}

export interface SearchProvider {
  readonly name: string;
  search(query: string, options?: SearchOptions): Promise<SearchResponse>;
}
