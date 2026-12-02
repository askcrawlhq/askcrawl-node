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
  /** Brands to track, yours and competitors' (up to 20). Each answer's `brands` then lists which of them it mentions. Free. */
  brands?: TrackedBrand[];
  [option: string]: unknown;
}

export interface TrackedBrand {
  brand: string;
  aliases?: string[];
  exclude?: string[];
  domains?: string[];
}

export interface BrandMention {
  brand: string;
  /** The normalised name, for grouping spellings of one brand. */
  key: string;
  /** Order of first mention among the brands you gave, starting at 1. Not a rank among every brand in the answer. */
  position: number;
  /** true: a source used in the answer is on its domains; false: none is; null: cannot be told or no domains given. */
  cited: boolean | null;
}

export interface JobOptions {
  maxPrice: Money;
  idempotencyKey?: string;
  /** A public https URL that gets a signed job.completed event when the job ends. Check it with verifyWebhook. */
  webhookUrl?: string;
  /** Hold the reply up to this many seconds (at most 50) until the job ends. */
  wait?: number;
}

export interface WebhookEvent {
  /** The same as the webhook-id header. It does not change between retries: use it to ignore duplicates. */
  id: string;
  type: "job.completed";
  created_at: string;
  data: { job: Job; links: { job: string; answers: string } };
}

export declare class WebhookError extends Error {}

/** Check a webhook's signature and return the event. Pass the raw body exactly as received. Throws WebhookError; throws TypeError when the secret is not a whole whsec_… secret. */
export declare function verifyWebhook(
  secret: string,
  headers: Record<string, string | string[] | undefined> | { get(name: string): string | null },
  body: string | Uint8Array,
  options?: { toleranceSeconds?: number; now?: number },
): WebhookEvent;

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
  /** null when the job has no brands or the answer has no text; [] when none of them is mentioned. */
  brands: BrandMention[] | null;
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
  request(method: string, path: string, options?: { query?: Json; body?: Json; headers?: Record<string, string>; safe?: boolean; timeoutMs?: number }): Promise<Json>;
  quote(request: AnswerRequest): Promise<Quote>;
  ask(request: AnswerRequest & JobOptions): Promise<Job>;
  job(id: string): Promise<Job>;
  wait(id: string, options?: { timeoutMs?: number; onProgress?: (job: Job) => void }): Promise<Job>;
  answers(jobId: string): AsyncGenerator<Answer, void, undefined>;
  answer(id: string): Promise<Answer>;
  evidence(id: string): Promise<Json>;
  visibility(request: { jobIds: string[]; brand?: string; aliases?: string[]; exclude?: string[]; domains?: string[]; competitors?: Omit<TrackedBrand, "domains">[]; [option: string]: unknown }): Promise<Json>;
  compare(request: { a: string[]; b: string[]; brand?: string; domains?: string[]; [option: string]: unknown }): Promise<Json>;
  call(path: string, params?: Json, options?: { maxPrice?: Money; idempotencyKey?: string; method?: string }): Promise<Json>;
  account(): Promise<Json>;
  catalog(): Promise<Json>;
}

export default AskCrawl;
