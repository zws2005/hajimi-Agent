declare module "word-extractor" {
  interface WordDocument {
    getBody(): string;
  }

  class WordExtractor {
    extract(source: Buffer | string): Promise<WordDocument>;
  }

  export = WordExtractor;
}
