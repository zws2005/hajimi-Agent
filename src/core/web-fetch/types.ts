import type { FetchPageOptions } from "../../fetch";
import type { WebLink } from "../../web-page-types";

export interface WebFetchOptions extends FetchPageOptions {
  maxChars?: number;
}

export interface WebFetchResult {
  provider: string;
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string;
  description: string;
  author: string;
  publishedAt: string;
  language: string;
  content: string;
  headings: string[];
  links: WebLink[];
  contentLength: number;
  truncated: boolean;
  fetchedAt: string;
}

export interface WebFetchProvider {
  readonly name: string;
  fetch(url: string, options?: WebFetchOptions): Promise<WebFetchResult>;
}
