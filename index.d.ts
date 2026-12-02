export type Money = string | number;
export type Json = Record<string, any>;

export interface ClientOptions {
  /** Defaults to the ASKCRAWL_API_KEY environment variable. */
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** Sent as X-Source so usage can be split by source. */
  source?: string;
}

export interface AnswerRequest {
  prompts: string[];
  engines: string[];
  /** How many times each prompt is asked on each engine. */
  samples?: number;
  country?: string;
  region?: string;
  tier?: "basic" | "full";
  prompt_set?: { name: string; version: string };
  tags?: string[];
  [option: string]: unknown;
}

export interface Quote {
  answers: number;
  max_charge: string;
  currency: string;
  engines: { engine: string; answers: number; price: string }[];
  [field: string]: unknown;
}

export interface Job {
  id: string;
  status: string;
  total: number;
  counts: { answered: number; no_answer: number; refused: number; failed: number; pending: number };
  max_charge: string;
  held: string;
  charged: string;
  retry_after_seconds: number | null;
  [field: string]: unknown;
}

export interface Citation {
  url: string;
  domain: string;
  title: string | null;
  /** true: used in the answer; false: only found while searching; null: the platform does not let us tell. */
  cited: boolean | null;
  position: number | null;
  [field: string]: unknown;
}

export interface Answer {
  id: string;
  job_id: string;
  engine: string;
  prompt: string;
  sample: { index: number; of: number };
  status: "answered" | "no_answer" | "refused" | "failed" | "pending";
  text: string | null;
  markdown: string | null;
  citations: Citation[] | null;
  [field: string]: unknown;
}

export declare class AskCrawlError extends Error {
  status: number;
  code: string;
  /** false for every error except settlement_unknown. */
  charged: boolean | null;
  retry: "yes" | "no" | "after_fix" | "same_key";
  retryAfterSeconds: number | null;
  requestId: string | null;
  docsUrl: string | null;
  payload: Json;
}

export declare class AskCrawl {
  constructor(options?: ClientOptions);
  request(method: string, path: string, options?: { query?: Json; body?: Json; headers?: Record<string, string>; safe?: boolean }): Promise<Json>;
  quote(request: AnswerRequest): Promise<Quote>;
  ask(request: AnswerRequest & { maxPrice: Money; idempotencyKey?: string }): Promise<Job>;
  job(id: string): Promise<Job>;
  wait(id: string, options?: { timeoutMs?: number; onProgress?: (job: Job) => void }): Promise<Job>;
  answers(jobId: string): AsyncGenerator<Answer, void, undefined>;
  answer(id: string): Promise<Answer>;
  evidence(id: string): Promise<Json>;
  visibility(request: { jobIds: string[]; brand?: string; aliases?: string[]; exclude?: string[]; domains?: string[]; [option: string]: unknown }): Promise<Json>;
  compare(request: { a: string[]; b: string[]; brand?: string; domains?: string[]; [option: string]: unknown }): Promise<Json>;
  call(path: string, params?: Json, options?: { maxPrice?: Money; idempotencyKey?: string; method?: string }): Promise<Json>;
  account(): Promise<Json>;
  catalog(): Promise<Json>;
}

export default AskCrawl;
