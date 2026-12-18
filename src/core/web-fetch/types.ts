import type { FetchPageOptions } from "../../crawler/fetch";
import type { WebImage, WebLink, WebPageInfo } from "../../crawler/web-page-types";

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
  pagination?: WebLink[];
  pageInfo?: WebPageInfo;
  breadcrumb?: WebLink[];
  images: WebImage[];
  contentLength: number;
  truncated: boolean;
  fetchedAt: string;
}

export interface WebFetchProvider {
  readonly name: string;
  fetch(url: string, options?: WebFetchOptions): Promise<WebFetchResult>;
}
