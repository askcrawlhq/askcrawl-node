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

export declare const VERSION: string;
/** The public demo key. It returns saved sample answers in the live format: nothing is collected or charged. */
export declare const DEMO_KEY: string;

/** A prompt with your own ID. `id` and `meta` come back with every answer as `prompt_id` and `meta`. */
export interface Prompt {
  text: string;
  id?: string;
  meta?: unknown;
}

export interface AnswerRequest {
  prompts: string | (string | Prompt)[];
  engines: string | string[];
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

export interface RunOptions extends Omit<JobOptions, "wait"> {
  /** How often to collect failed answers again. Default 1. */
  retryFailed?: number;
  /** Throw after this long. The job keeps running, and the same idempotencyKey picks it up later. */
  timeoutMs?: number;
  /** Called with the job each time it is checked. */
  onProgress?: (job: Job) => void;
}

export interface BatchOptions {
  /** US dollars. Without it, `batch` only quotes. If the whole batch could cost more, nothing is submitted. */
  maxSpend?: Money;
  /** The folder for the results. By default it is named after the table and what was asked. */
  out?: string;
  onProgress?: (line: string) => void;
}

export interface BatchRequest extends BatchOptions {
  /** The path of a CSV file in UTF-8 with a `prompt` column and, if you like, a `client` column; a list; or the folder of a batch to continue. */
  questions: string | (string | { prompt: string; client?: string })[];
  engines?: string | string[];
  samples?: number;
  /** Use 2, 3, … to ask the same table afresh. */
  run?: number;
  /** Any option of `ask`. */
  [option: string]: unknown;
}

export type BatchAnswer = Omit<Answer, "sample"> & { client: string; sample: number };

export interface NextCommand {
  command: string;
  /** From a free quote. */
  maxCharge: string;
}

export interface Batch {
  folder: string;
  /** false when this call only quoted: `answers` and `charged` then hold what earlier calls paid for. */
  submitted: boolean;
  /** How many answers were asked for, and how many jobs they were split into. */
  planned: number;
  orders: number;
  maxCharge: string;
  charged: string;
  chargedByClient: Record<string, string>;
  answers: BatchAnswer[];
  /** Answers that were not collected (not charged), refusals and questions without an AI answer (both charged). */
  missing: BatchAnswer[];
  next: { sources?: { command: string }; again?: NextCommand; add?: NextCommand & { engine: string } };
  /** Set when failed answers were left out because of `maxSpend`: the limit that would cover them. */
  needsMaxSpend: string | null;
  /** How many times the key's available amount covers the same batch. */
  runsLeft: number | null;
  /** After `again`: one row per question and platform. */
  changes: {
    client: string; prompt: string; engine: string;
    /** Whether the most recommended name changed. "unknown" when a side has no answers or they could not be read. */
    changed: "yes" | "no" | "unknown";
    before: string; after: string; answers_before: number; answers_after: number;
    /** One question alone is never called a real change: "not_enough" samples, or enough samples but a "single_prompt". */
    verdict: "not_enough" | "single_prompt";
    /** null when a side has no answers. */
    pages_used_before: number | null; pages_used_after: number | null; pages_used_both: number | null;
  }[];
  summary: string;
}

/** The batch was not started or cannot go on. The message says why, and what was submitted. */
export declare class BatchError extends Error {}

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
  /** On a retry: the original job. */
  retry_of?: string;
  /** On an original job: its retries, oldest first. */
  retry_job_ids?: string[];
  [field: string]: unknown;
}

export interface RetryQuote extends Quote {
  job_id: string;
  /** null when there is nothing to retry. */
  quote_id: string | null;
  expires_at: string | null;
  rows: { answer_id: string; position: number; prompt_index: number; prompt_id: string | null; engine: string; sample: { index: number; of: number }; price: string }[];
  /** Failed answers on engines that are unavailable now. Not in the price and not retried. */
  unavailable_rows: { answer_id: string; position: number; prompt_index: number; prompt_id: string | null; engine: string; sample: { index: number; of: number } }[];
}

export interface Product {
  position: number;
  title: string | null;
  url: string | null;
  price: number | null;
  currency: string | null;
  price_text: string | null;
  seller: string | null;
  platform: string | null;
  [field: string]: unknown;
}

/** Which answer a product or source came from. */
export interface AnswerRef {
  answer_id: string;
  engine: string;
  prompt: string;
}

export interface Sentence {
  text: string;
  start: number;
  end: number;
}

export interface JudgedAnswer extends AnswerRef {
  brands: {
    brand: string;
    mentioned: boolean | null;
    position: number | null;
    cited: boolean | null;
    sentence: Sentence | null;
    /** Judged by a model. null when `judge` was false or the brand is not mentioned. */
    judgment: {
      recommendation: "recommended" | "mentioned" | "not_recommended" | "unclear";
      tone: "positive" | "neutral" | "negative" | "unclear";
      evidence: Sentence | null;
      /** The sentence stating a limit, gap or risk. Recommended brands can have one too. */
      limits: Sentence | null;
    } | null;
  }[];
}

export interface RecommendedName {
  name: string;
  variants: string[];
  /** How many answers recommend it. */
  count: number;
  /** How many of those also state a limit, gap or risk. */
  limited: number;
  engines: string[];
  prompts: string[];
  answer_ids: string[];
}

export interface CitationMatch {
  row: number;
  matched_by: "url" | "title";
  page_key: string | null;
  answer_id: string;
  /** The source as the answer lists it. */
  url: string;
  title: string | null;
  position: number;
  cited: boolean | null;
}
/** An article to look for: its URL, its title or both. */
export type Article = string | { url: string; title?: string } | { url?: string; title: string };
export interface CitedPage {
  row: number;
  url: string | null;
  title: string | null;
  page_key: string | null;
  /** false when the title is too short to search by; null when you gave none. */
  title_searched: boolean | null;
  /** true for links such as v.douyin.com or bit.ly, which cannot be recognised: use the full URL or add the title. */
  short_link: boolean;
  status: "used" | "found_only" | "listed_unknown" | "absent" | "no_data";
  used_answers: number;
  used_engines: number;
  used_prompts: number;
  /** Answers that list the page on platforms that do not say whether a source was used. */
  listed_unknown_answers: number;
  found_only_answers: number;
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
  /** Your ID for the prompt, or null. */
  prompt_id: string | null;
  meta: unknown;
  /** Only failed and pending are not charged. */
  status: "answered" | "no_answer" | "refused" | "failed" | "pending";
  failure_reason: string | null;
  text: string | null;
  markdown: string | null;
  citations: Citation[] | null;
  /** What the AI searched for before answering; null when the platform does not provide it. */
  search_queries: string[] | null;
  products: Product[] | null;
  /** null when the job has no brands or the answer has no text; [] when none of them is mentioned. */
  brands: BrandMention[] | null;
  [field: string]: unknown;
}

export interface MonitorRequest {
  name: string;
  prompts?: string[];
  prompt_set?: { name: string; version?: string };
  engines: string[];
  brands: TrackedBrand[];
  samples?: number;
  country?: string;
  region?: string;
  tier?: string;
  frequency?: "daily" | "weekly";
  /** UTC hour, 0-23. */
  hour?: number;
  /** For weekly: 1 is Monday, 7 is Sunday. */
  weekday?: number;
  webhook_url?: string | null;
  max_charge_per_run?: Money | null;
  max_charge_per_month?: Money | null;
  [option: string]: unknown;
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

/** Every answer of one `askMany` call. Failed answers are included, with a `failure_reason`. */
export declare class Run implements Iterable<Answer> {
  /** The job you submitted, followed by one job per automatic retry. */
  readonly jobs: Job[];
  readonly answers: Answer[];
  /** Why failed answers were not retried, if a retry was refused. */
  readonly retryError: AskCrawlError | null;
  /** true when the public demo key was used: these are saved samples, not answers to your prompts. */
  readonly demo: boolean;
  readonly jobId: string;
  readonly answered: Answer[];
  /** Could not be collected and were not charged. */
  readonly failed: Answer[];
  /** US dollars, retries included. */
  readonly charged: string;
  readonly length: number;
  [Symbol.iterator](): Iterator<Answer>;
  citations(): (AnswerRef & Citation)[];
  products(): (AnswerRef & Product)[];
  judgments(brands: string | TrackedBrand | (string | TrackedBrand)[], options?: { judge?: boolean }): Promise<JudgedAnswer[]>;
  recommendations(): Promise<RecommendedName[]>;
  toCsv(path: string): Promise<void>;
}

export declare class AskCrawl {
  constructor(options?: ClientOptions);
  request(method: string, path: string, options?: { query?: Json; body?: Json; headers?: Record<string, string>; safe?: boolean; timeoutMs?: number }): Promise<Json>;
  quote(request: AnswerRequest): Promise<Quote>;
  ask(request: AnswerRequest & JobOptions): Promise<Job>;
  /** Submit, wait, collect failed answers again and return every answer. Never costs more than maxPrice in all. */
  askMany(request: AnswerRequest & RunOptions): Promise<Run>;
  /** Ask a whole table of questions, however many jobs it takes, and write the results to a folder. Run it again after a break to continue. */
  batch(request: BatchRequest): Promise<Batch>;
  /** Ask a finished batch again and compare the two runs. */
  again(folder: string, options?: BatchOptions): Promise<Batch>;
  job(id: string): Promise<Job>;
  wait(id: string, options?: { timeoutMs?: number; onProgress?: (job: Job) => void }): Promise<Job>;
  answers(jobId: string, options?: { includeRetries?: boolean }): AsyncGenerator<Answer, void, undefined>;
  answer(id: string): Promise<Answer>;
  evidence(id: string): Promise<Json>;
  jobs(filters?: { status?: string; from?: string; to?: string; tag?: string; end_user?: string; keyword?: string }): AsyncGenerator<Job, void, undefined>;
  cancel(jobId: string): Promise<{ job: Job; canceled: number; started: number; settling: number; queued: number }>;
  quoteRetry(jobId: string): Promise<RetryQuote>;
  retry(jobId: string, quoteId: string, options?: { maxPrice?: Money }): Promise<Job>;
  visibility(request: { jobIds: string[]; brand?: string; aliases?: string[]; exclude?: string[]; domains?: string[]; competitors?: Omit<TrackedBrand, "domains">[]; [option: string]: unknown }): Promise<Json>;
  compare(request: { a: string[]; b: string[]; brand?: string; domains?: string[]; [option: string]: unknown }): Promise<Json>;
  judgments(request: { jobId: string; answerIds: string[]; brands: string | TrackedBrand | (string | TrackedBrand)[]; judge?: boolean }): Promise<{ job_id: string; hidden: number; version: string; answers: JudgedAnswer[] }>;
  recommendations(request: { jobId: string; answerIds?: string[] }): Promise<{ job_id: string; hidden: number; version: string; total: number; processed: number; answers: Json[]; summary: RecommendedName[] }>;
  checkCitations(request: { jobIds: string | string[]; urls: Article | Article[] }): Promise<{ hidden: number; total_answers: number; with_sources: number; total_matches: number; rows: CitedPage[]; answers: Json[]; matches: CitationMatch[] }>;
  suggestQuestions(request: { brand: string; category: string; language?: "en" | "zh"; competitors?: string[] }): Promise<string[]>;
  quoteSites(request: { queries: string | (string | { text: string; id?: string })[]; platforms: string | string[] }): Promise<Json>;
  searchSites(request: { queries: string | (string | { text: string; id?: string })[]; platforms: string | string[]; maxPrice: Money; idempotencyKey?: string }): Promise<Json>;
  siteSearch(batchId: string): Promise<Json>;
  call(path: string, params?: Json, options?: { maxPrice?: Money; idempotencyKey?: string; method?: string }): Promise<Json>;
  /** IT SPENDS MONEY ON ITS OWN: each run is a charged job. Pass max_charge_per_run and/or max_charge_per_month. */
  createMonitor(monitor: MonitorRequest): Promise<Json>;
  monitors(filters?: { end_user?: string }): AsyncGenerator<Json>;
  monitor(id: string): Promise<Json>;
  updateMonitor(id: string, changes: Partial<MonitorRequest> & { state?: "active" | "paused"; revision?: number }): Promise<Json>;
  deleteMonitor(id: string): Promise<Json>;
  monitorRuns(id: string): AsyncGenerator<Json>;
  runMonitor(id: string, options?: { idempotencyKey?: string; revision?: number }): Promise<Json>;
  account(): Promise<Json>;
  catalog(): Promise<Json>;
}

export default AskCrawl;
