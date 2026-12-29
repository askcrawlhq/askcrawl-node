// Node.js client for AskCrawl, the AI answer data API. No dependencies; Node.js 18+.
// Docs: https://www.askcrawl.com/docs/
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { extraColumns, extraValues, runAgain, runBatch } from "./batch.js";

export { BatchError } from "./batch.js";

export const VERSION = "0.5.1";
/** The public demo key. It returns saved sample answers in the live format: nothing is collected or charged. */
export const DEMO_KEY = "ac_DEMO-public-samples-no-charge";
const DEFAULT_BASE_URL = "https://api.askcrawl.com";
const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
// One prompt, engine or URL can be given on its own.
const list = (value) => (Array.isArray(value) ? value : [value]);
const brandsOf = (value) => list(value).map((each) => (typeof each === "string" ? { brand: each } : each));
// Amounts are added as whole millionths of a dollar.
const micros = (amount) => Math.round(Number(amount) * 1e6);
const usd = (value) => (value / 1e6).toFixed(6).replace(/\.?0+$/, "");

/** An error returned by the API. Errors are never charged, except settlement_unknown: send the same request again with the same idempotency key. */
export class AskCrawlError extends Error {
  constructor(status, payload) {
    super(`${payload.code}: ${payload.message ?? ""}${payload.docs_url ? ` (${payload.docs_url})` : ""}`);
    this.name = "AskCrawlError";
    this.status = status;
    this.code = payload.code;
    this.charged = payload.charged;
    this.retry = payload.retry;
    this.retryAfterSeconds = payload.retry_after_seconds ?? null;
    this.requestId = payload.request_id ?? null;
    this.docsUrl = payload.docs_url ?? null;
    this.payload = payload;
  }
}

async function missingPrice(getQuote, method) {
  const prefix = "maxPrice is required. Nothing was submitted or held.";
  const inputs = method === "quoteSites" ? "queries and platforms" : "prompts, engines, samples and options";
  const next = `Call ${method} with the original ${inputs} before setting maxPrice.`;
  let quote;
  try {
    quote = await getQuote();
  } catch (error) {
    // Only local text: the API message and other fields can contain request data.
    let reason = "Check your connection and request parameters.";
    if (error instanceof AskCrawlError) {
      if (error.status === 403 && error.code === "forbidden" && error.charged === false && error.payload.reason === "demo_key") {
        reason = "The demo key does not support this quote. Use your own API key.";
      } else if (error.code === "engine_unavailable") reason = "Choose an available engine.";
      else if (error.code === "trial_not_available") reason = "Choose an engine available on trial credit.";
      else if (error.status === 401 || error.status === 403) reason = "Check your API key and permissions.";
      else if (error.status === 400) reason = "Check the request parameters and supported options.";
      else if (error.status === 429) reason = "Rate limit reached. Wait before trying again.";
      else reason = "The service could not provide a quote. Try again later.";
    }
    throw new TypeError(`${prefix} Free quote failed. ${reason} ${next}`);
  }
  const amount = quote?.max_charge;
  if (quote?.currency !== "USD" || typeof amount !== "string" || !/^[0-9]{1,9}(?:\.[0-9]{1,6})?$/.test(amount)) {
    throw new TypeError(`${prefix} Free quote failed. The response had no valid USD total. ${next}`);
  }
  throw new TypeError(`${prefix} Free quote for this request: USD ${amount} total. If you agree, add this property.\nmaxPrice: "${amount}"`);
}

/**
 * A client for https://api.askcrawl.com. `askMany` is the shortest way to a finished result. Methods that spend money
 * (`ask`, `askMany`, `retry`, `searchSites`, `call` and `runMonitor`) send an idempotency key, so a retry never runs or charges twice.
 */
export class AskCrawl {
  constructor({ apiKey = process.env.ASKCRAWL_API_KEY, baseUrl = DEFAULT_BASE_URL, timeoutMs = 60_000, maxRetries = 3, source } = {}) {
    apiKey = apiKey?.trim(); // A key read from a file often ends in a line break.
    if (!apiKey) throw new Error("Pass apiKey or set ASKCRAWL_API_KEY. Create a key at https://www.askcrawl.com/console/keys/?utm_source=askcrawl-node");
    // Checked here because fetch would print the whole key in its own error.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error("The API key contains a space, a line break or another character that does not belong in it. Copy it again from https://www.askcrawl.com/console/keys/");
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.source = source;
    Object.defineProperty(this, "onWait", { value: null, writable: true }); // Internal: told before a wait the API asked for.
  }

  /**
   * Send one request and return the whole response. Follows the error's `retry` hint, but only for requests that are
   * safe to repeat: a GET, a free request (`safe: true`), or one with an Idempotency-Key.
   */
  async request(method, path, { query, body, headers = {}, safe = false, timeoutMs } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
    const sent = { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json", "User-Agent": `askcrawl-node/${VERSION}`, ...(this.source ? { "X-Source": this.source } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers };
    const keyed = "Idempotency-Key" in sent;
    const repeatable = method === "GET" || safe || keyed;
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        response = await fetch(url, { method, headers: sent, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs) });
      } catch (error) {
        if (!repeatable || attempt > this.maxRetries) throw error;
        await sleep(2 ** attempt);
        continue;
      }
      const text = await response.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { code: "http_error", message: `HTTP ${response.status}`, retry: response.status >= 500 ? "yes" : "no" };
      }
      if (response.ok) return payload;
      const failure = new AskCrawlError(response.status, payload);
      const canRetry = (failure.retry === "yes" && repeatable) || (failure.retry === "same_key" && keyed);
      if (!canRetry || attempt > this.maxRetries) throw failure;
      const pause = failure.retryAfterSeconds ?? 2 ** attempt;
      this.onWait?.(pause, failure);
      await sleep(pause);
    }
  }

  async #item(method, path, options) {
    return (await this.request(method, path, options)).data.item;
  }

  /** The maximum cost of a job. Free: creates nothing and holds nothing. */
  quote({ prompts, engines, samples = 1, ...options }) {
    return this.#item("POST", "/v1/answers/quote", { body: { prompts: list(prompts), engines: list(engines), samples, ...options }, safe: true });
  }

  /**
   * Submit a collection job (charged). Returns the job at once. `maxPrice` is required: if the job could cost more,
   * nothing is submitted or charged. Only queued answers with no send attempt can be cancelled. Cancellation releases the hold.
   * `webhookUrl`: a public https URL that gets a signed `job.completed` event when the job ends (check it with
   * `verifyWebhook`). `wait`: up to 50 seconds to hold the reply until the job ends; if it ends in time the returned
   * job is finished, otherwise check it later as usual.
   */
  ask({ prompts, engines, samples = 1, maxPrice, idempotencyKey, webhookUrl, wait, ...options }) {
    if (maxPrice === undefined || maxPrice === null) return missingPrice(() => this.quote({ prompts, engines, samples, ...options }), "quote");
    const headers = { "Idempotency-Key": idempotencyKey ?? `askcrawl-node-${randomUUID()}`, "X-Max-Price": String(maxPrice) };
    const body = { prompts: list(prompts), engines: list(engines), samples, ...options, ...(webhookUrl === undefined ? {} : { webhook_url: webhookUrl }), ...(wait === undefined ? {} : { wait }) };
    const timeoutMs = body.wait === undefined ? undefined : Math.max(this.timeoutMs, (body.wait + 15) * 1000);
    return this.#item("POST", "/v1/answers", { body, headers, timeoutMs });
  }

  /**
   * Ask every prompt on every engine, wait for the answers and return them all (charged per answer).
   *
   * Submits one job (up to 100 prompts and 500 answers), waits, and collects answers that failed again, at most
   * `retryFailed` times. The whole run, retries included, never costs more than `maxPrice`.
   *
   * Give your own `idempotencyKey`. If the script stops halfway, run it again with the same key: you get the same job
   * back and pay nothing twice. For a fresh set of answers, change the key.
   *
   * `timeoutMs` throws; the job keeps running and the same key picks it up later. `onProgress` is called with the job
   * each time it is checked. Other options are those of `ask`.
   */
  async askMany({ retryFailed = 1, timeoutMs, onProgress, ...request }) {
    const started = Date.now();
    const finish = (job) => {
      if (job.counts.pending === 0) return job;
      return this.wait(job.id, { onProgress, ...(timeoutMs === undefined ? {} : { timeoutMs: Math.max(0, timeoutMs - (Date.now() - started)) }) });
    };
    // Holding the reply for up to 50 seconds saves a check when the engines are fast.
    const jobs = [await finish(await this.ask({ wait: 50, ...request }))];
    const demo = this.apiKey === DEMO_KEY;
    let retryError = null;
    // A rerun finds the retries an earlier run already made, so it never starts more than retryFailed in all.
    for (const id of jobs[0].retry_job_ids ?? []) jobs.push(await finish(await this.job(id)));
    while (!demo && jobs.length <= retryFailed && jobs.at(-1).counts.failed > 0) {
      try {
        const quote = await this.quoteRetry(jobs[0].id);
        if (!quote.quote_id) break;
        const spent = jobs.reduce((sum, job) => sum + micros(job.charged), 0);
        jobs.push(await finish(await this.retry(jobs[0].id, quote.quote_id, { maxPrice: usd(micros(request.maxPrice) - spent) })));
      } catch (error) {
        if (!(error instanceof AskCrawlError)) throw error;
        retryError = error;
        break;
      }
    }
    const answers = [];
    for await (const answer of this.answers(jobs[0].id, { includeRetries: jobs.length > 1 })) answers.push(answer);
    // The demo job holds one sample per platform: keep the platforms that were asked for.
    const wanted = list(request.engines);
    return new Run(this, { jobs, answers: demo ? answers.filter((each) => wanted.includes(each.engine)) : answers, retryError, demo });
  }

  /**
   * Ask a whole table of questions, however many jobs it takes, and write the results to a folder (charged per answer).
   *
   * `questions`: the path of a CSV file in UTF-8 with a `prompt` column and, if you like, a `client` column; or a list of
   * questions or of `{ prompt, client }`; or the folder of an earlier batch, to continue it.
   * Without `maxSpend` it only quotes, for free. If the batch could cost more than `maxSpend`, nothing is submitted.
   * Call it again with the same input after a break: it goes on where it stopped and pays for nothing twice. Answers that
   * failed are collected once more; refusals and empty results are charged and are not.
   * `run`: use 2, 3, … to ask the same table afresh, or use `again`. Other options are those of `ask`.
   */
  batch(request) {
    return runBatch(this, request);
  }

  /**
   * Ask a finished batch again, same questions, platforms and samples, and compare the two runs (charged per answer).
   * Without `maxSpend` the limit of the earlier run applies. `changes` has one row per question and platform.
   */
  again(folder, options) {
    return runAgain(this, folder, options);
  }

  job(id) {
    return this.#item("GET", `/v1/jobs/${encodeURIComponent(id)}`);
  }

  /** Check the job until no answer is pending, waiting `retry_after_seconds` between checks. */
  async wait(id, { timeoutMs, onProgress } = {}) {
    const started = Date.now();
    for (;;) {
      const job = await this.job(id);
      onProgress?.(job);
      if (job.counts.pending === 0) return job;
      const pause = job.retry_after_seconds ?? 15;
      if (timeoutMs !== undefined && Date.now() - started + pause * 1000 > timeoutMs) throw new Error(`job ${id} still has ${job.counts.pending} pending answers`);
      await sleep(pause);
    }
  }

  /**
   * Every answer of a job, following the pages: `for await (const answer of client.answers(jobId))`.
   * `includeRetries`: put answers collected by `retry` in the places of the ones that failed.
   */
  answers(jobId, { includeRetries = false } = {}) {
    return this.#pages("/v1/answers", { job_id: jobId, limit: 100, ...(includeRetries ? { include_retries: true } : {}) });
  }

  answer(id) {
    return this.#item("GET", `/v1/answers/${encodeURIComponent(id)}`);
  }

  /** Download links for an answer's evidence. They expire after a short time; ask again for fresh ones. */
  evidence(id) {
    return this.#item("GET", `/v1/answers/${encodeURIComponent(id)}/evidence`);
  }

  /** Your jobs, newest first. Filters: `status`, `from` and `to` (ISO times), `tag`, `end_user`, `keyword`. */
  jobs(filters = {}) {
    return this.#pages("/v1/jobs", filters);
  }

  /** Cancel answers that are still queued. Answers already sent finish and are charged. Safe to repeat. */
  cancel(jobId) {
    return this.#item("POST", `/v1/jobs/${encodeURIComponent(jobId)}/cancel`, { safe: true });
  }

  /** Which answers of a job failed and the most it would cost to collect only those. Free, valid for 15 minutes. */
  quoteRetry(jobId) {
    return this.#item("POST", `/v1/jobs/${encodeURIComponent(jobId)}/retry/quote`, { safe: true });
  }

  /**
   * Collect the failed answers in a retry quote (charged). A quote starts at most one job, however often you send it.
   * Read the result with `answers(jobId, { includeRetries: true })` and the original job ID.
   */
  retry(jobId, quoteId, { maxPrice } = {}) {
    const headers = { "Idempotency-Key": `askcrawl-retry-${quoteId}`, ...(maxPrice === undefined ? {} : { "X-Max-Price": String(maxPrice) }) };
    return this.#item("POST", `/v1/jobs/${encodeURIComponent(jobId)}/retry`, { body: { quote_id: quoteId }, headers });
  }

  /** Brand mention and domain citation rates with 95% intervals. Free. */
  visibility({ jobIds, ...options }) {
    return this.#item("POST", "/v1/reports/visibility", { body: { job_ids: jobIds, ...options }, safe: true });
  }

  /** Compare an earlier batch of jobs (`a`) with a later one (`b`). Free. */
  compare({ a, b, ...options }) {
    return this.#item("POST", "/v1/reports/compare", { body: { a: { job_ids: a }, b: { job_ids: b }, ...options }, safe: true });
  }

  /**
   * Whether up to 20 answers mention, cite and recommend each brand, with the exact sentence. Free.
   * Recommendation and tone are judged by a model. `judge: false` uses fixed rules only and leaves them out.
   */
  judgments({ jobId, answerIds, brands, judge = true }) {
    return this.#item("POST", "/v1/reports/judgments", { body: { job_id: jobId, answer_ids: answerIds, brands: brandsOf(brands), judge }, safe: true });
  }

  /** The names answers recommend. Pass up to 20 `answerIds` to extract them; leave it out to read what was extracted. Free. */
  recommendations({ jobId, answerIds }) {
    return this.#item("POST", "/v1/reports/recommendations", { body: { job_id: jobId, ...(answerIds === undefined ? {} : { answer_ids: answerIds }) }, safe: true });
  }

  /**
   * Whether collected answers used, only found, or never listed each of up to 200 articles. Free.
   * Each item is a URL, or an object with `url`, `title` or both. Give the title of WeChat articles: AI often cites them
   * by temporary links that no URL can match. A match's `matched_by` says whether the URL or the title matched.
   */
  async checkCitations({ jobIds, urls }) {
    const answers = new Map(), matches = [];
    let cursor;
    for (;;) {
      const { data, page } = await this.request("POST", "/v1/reports/citations", { body: { job_ids: list(jobIds), urls: list(urls), limit: 1000, cursor }, safe: true });
      for (const each of data.item.answers) answers.set(each.answer_id, each);
      matches.push(...data.item.matches);
      cursor = page?.next_cursor;
      if (!cursor) return { ...data.item, answers: [...answers.values()], matches };
    }
  }

  /** Ten questions buyers of a category would ask, without your brand or competitors in them. `language`: "en" or "zh". Free. */
  async suggestQuestions({ brand, category, language = "en", competitors }) {
    return (await this.#item("POST", "/v1/questions/suggest", { body: { brand, category, language, ...(competitors === undefined ? {} : { competitors }) }, safe: true })).questions;
  }

  /** The most a multi-site search can cost, and whether each site is available. Free. */
  quoteSites({ queries, platforms }) {
    return this.#item("POST", "/v1/sites/search/quote", { body: { queries: list(queries), platforms: list(platforms) }, safe: true });
  }

  /**
   * Search several sites for several queries at once (charged per query and site). The results are posts, not AI answers.
   * If `status` is "pending", read the rest later with `siteSearch(batchId)`: do not submit again.
   */
  searchSites({ queries, platforms, maxPrice, idempotencyKey }) {
    if (maxPrice === undefined || maxPrice === null) return missingPrice(() => this.quoteSites({ queries, platforms }), "quoteSites");
    const headers = { "Idempotency-Key": idempotencyKey ?? `askcrawl-node-${randomUUID()}`, "X-Max-Price": String(maxPrice) };
    return this.#item("POST", "/v1/sites/search", { body: { queries: list(queries), platforms: list(platforms) }, headers, timeoutMs: Math.max(this.timeoutMs, 65_000) });
  }

  /** Read a multi-site search again, free, within 24 hours. */
  siteSearch(batchId) {
    return this.#item("GET", `/v1/sites/search/${encodeURIComponent(batchId)}`);
  }

  /** Call one data endpoint. For retries across restarts, pass a saved `idempotencyKey`. Failed calls are free; some endpoints also charge when nothing is found, see `catalog()`. Returns the whole response (data, warnings, meta). */
  call(path, params = {}, { maxPrice, idempotencyKey, method = "GET" } = {}) {
    const headers = { "Idempotency-Key": idempotencyKey ?? `askcrawl-node-${randomUUID()}`, ...(maxPrice === undefined ? {} : { "X-Max-Price": String(maxPrice) }) };
    const verb = method.toUpperCase();
    return verb === "GET" ? this.request("GET", path, { query: params, headers }) : this.request(verb, path, { body: params, headers });
  }

  /**
   * Create a monitor: the same request on a schedule (daily or weekly, at a UTC hour). IT SPENDS MONEY ON ITS OWN:
   * each run is an ordinary charged job. Pass `max_charge_per_run` and/or `max_charge_per_month` (at least one); runs
   * that would go over are skipped, and a monitor pauses itself when the balance is too low. Quote first.
   */
  createMonitor(monitor) {
    return this.#item("POST", "/v1/monitors", { body: monitor, safe: true });
  }

  /** Every monitor in the account, newest first: `for await (const monitor of client.monitors())`. `end_user` keeps one customer's; "" keeps those with none. */
  monitors(filters = {}) {
    return this.#pages("/v1/monitors", filters);
  }

  monitor(id) {
    return this.#item("GET", `/v1/monitors/${encodeURIComponent(id)}`);
  }

  /** Change a monitor. `{ state: "paused" }` pauses it, `{ state: "active" }` resumes it. */
  updateMonitor(id, changes) {
    return this.#item("PATCH", `/v1/monitors/${encodeURIComponent(id)}`, { body: changes, safe: true });
  }

  /** Delete a monitor. It never runs again; its runs and jobs stay readable. */
  deleteMonitor(id) {
    return this.#item("DELETE", `/v1/monitors/${encodeURIComponent(id)}`, { safe: true });
  }

  /** A monitor's runs, newest first, each with its job, cost, summary and changes since the run before. */
  monitorRuns(id) {
    return this.#pages(`/v1/monitors/${encodeURIComponent(id)}/runs`, {});
  }

  /** Run a monitor now (charged, within its limits). Pass your own `idempotencyKey` to make retries safe, and the `revision` you read to run nothing if the monitor has changed since. */
  runMonitor(id, { idempotencyKey, revision } = {}) {
    return this.#item("POST", `/v1/monitors/${encodeURIComponent(id)}/run`, { ...(revision === undefined ? {} : { body: { revision } }), headers: { "Idempotency-Key": idempotencyKey ?? `askcrawl-node-${randomUUID()}` } });
  }

  async *#pages(path, query) {
    let cursor;
    do {
      const page = await this.request("GET", path, { query: { ...query, cursor } });
      yield* page.data.items;
      cursor = page.page?.next_cursor ?? undefined;
    } while (cursor);
  }

  async account() {
    return (await this.request("GET", "/v1/account")).data;
  }

  async catalog() {
    return (await this.request("GET", "/v1/catalog")).data;
  }
}

const CSV_COLUMNS = ["engine", "prompt", "prompt_id", "sample", "status", "failure_reason", "text", "sources_used", "sources_found", "search_queries", "captured_at", "answer_id", "job_id"];
// Spreadsheets run text that starts like this as a formula.
const cell = (value) => {
  const text = value === null || value === undefined ? "" : typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const refOf = (answer) => ({ answer_id: answer.id, engine: answer.engine, prompt: answer.prompt });

/**
 * Every answer of one `askMany` call: loop over it, or use `answered` and `failed`. Nothing is dropped: an answer that
 * could not be collected is in the loop too, with `status` "failed" and a `failure_reason`. It was not charged.
 */
export class Run {
  #client;

  constructor(client, { jobs, answers, retryError, demo }) {
    this.#client = client;
    /** The job you submitted, followed by one job per automatic retry. */
    this.jobs = jobs;
    this.answers = answers;
    /** Why failed answers were not retried, if a retry was refused. They are still in `failed`. */
    this.retryError = retryError;
    /** true when the public demo key was used: these are saved samples, not answers to your prompts. */
    this.demo = demo;
  }

  /** The job ID. Reports and `answers` accept it. */
  get jobId() {
    return this.jobs[0].id;
  }

  /** Answers with text. */
  get answered() {
    return this.answers.filter((each) => each.status === "answered");
  }

  /** Answers that could not be collected, each with a `failure_reason`. Not charged. */
  get failed() {
    return this.answers.filter((each) => each.status === "failed");
  }

  /** What the run cost in US dollars, retries included. */
  get charged() {
    return usd(this.jobs.reduce((sum, job) => sum + micros(job.charged), 0));
  }

  get length() {
    return this.answers.length;
  }

  [Symbol.iterator]() {
    return this.answers[Symbol.iterator]();
  }

  /** Every source of every answer, one row each. `cited` is true when the answer used it. */
  citations() {
    return this.answers.flatMap((each) => (each.citations ?? []).map((source) => ({ ...refOf(each), ...source })));
  }

  /** Every product card of every answer, one row each. */
  products() {
    return this.answers.flatMap((each) => (each.products ?? []).map((card) => ({ ...refOf(each), ...card })));
  }

  /** For each answer, whether it recommends, only mentions or advises against each brand, with the sentence. Free. */
  async judgments(brands, { judge = true } = {}) {
    const rows = [];
    for (const [jobId, answerIds] of this.#batches()) rows.push(...(await this.#client.judgments({ jobId, answerIds, brands, judge })).answers);
    return rows;
  }

  /** The names the answers recommend, most recommended first. Free. */
  async recommendations() {
    const jobIds = new Set();
    for (const [jobId, answerIds] of this.#batches()) {
      await this.#client.recommendations({ jobId, answerIds });
      jobIds.add(jobId);
    }
    const found = [];
    for (const jobId of jobIds) found.push(...(await this.#client.recommendations({ jobId })).summary);
    if (jobIds.size < 2) return found;
    const merged = new Map();
    for (const each of found) {
      const key = each.name.toLowerCase();
      const same = merged.get(key) ?? { name: each.name, variants: [], count: 0, limited: 0, engines: [], prompts: [], answer_ids: [] };
      merged.set(key, same);
      same.count += each.count;
      same.limited += each.limited ?? 0;
      for (const field of ["variants", "engines", "prompts", "answer_ids"]) same[field] = [...new Set([...same[field], ...each[field]])];
    }
    return [...merged.values()].sort((a, b) => b.count - a.count);
  }

  /** Save one row per answer, failed ones included. Opens in Excel. */
  toCsv(path, links) {
    const rows = this.answers.map((each) => [
      each.engine, each.prompt, each.prompt_id, each.sample.index, each.status, each.failure_reason, each.text,
      (each.citations ?? []).filter((source) => source.cited).map((source) => source.url).join("\n"),
      (each.citations ?? []).filter((source) => !source.cited).map((source) => source.url).join("\n"),
      (each.search_queries ?? []).join("\n"), each.evidence?.captured_at, each.id, each.job_id, ...(links ? extraValues(each, links) : []),
    ]);
    // The BOM makes Excel read UTF-8.
    return writeFile(path, `\uFEFF${[links ? [...CSV_COLUMNS, ...extraColumns] : CSV_COLUMNS, ...rows].map((row) => `${row.map(cell).join(",")}\r\n`).join("")}`);
  }

  // Retried answers live in their own job, and a report call covers one job and at most 20 answers.
  #batches() {
    const byJob = new Map();
    for (const each of this.answered) byJob.set(each.job_id, [...(byJob.get(each.job_id) ?? []), each.id]);
    return [...byJob].flatMap(([jobId, ids]) => Array.from({ length: Math.ceil(ids.length / 20) }, (_, at) => [jobId, ids.slice(at * 20, at * 20 + 20)]));
  }
}

/** A webhook that could not be verified: refuse it (for example with HTTP 400). */
export class WebhookError extends Error {
  constructor(message) {
    super(message);
    this.name = "WebhookError";
  }
}

/**
 * Check a webhook's signature and return the event. `secret` is the whsec_… signing secret from the console,
 * `headers` the request headers (any case; a Headers object works too) and `body` the raw request body exactly as
 * received (string or Buffer), before any JSON parsing. Throws WebhookError when no signature matches or the
 * timestamp is more than `toleranceSeconds` away, and TypeError when `secret` is not a whole whsec_… secret
 * (empty, cut short or missing the prefix).
 */
export function verifyWebhook(secret, headers, body, { toleranceSeconds = 300, now = Date.now() } = {}) {
  const key = typeof secret === "string" && /^whsec_[A-Za-z0-9+/]{43}=$/.test(secret) ? Buffer.from(secret.slice(6), "base64") : null;
  if (!key || key.length !== 32) throw new TypeError("secret must be the whole whsec_… signing secret from the console");
  const get = (name) => {
    if (typeof headers?.get === "function") return headers.get(name) ?? undefined;
    const found = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name);
    return Array.isArray(found?.[1]) ? found[1][0] : found?.[1];
  };
  const [id, timestamp, signatures] = [get("webhook-id"), get("webhook-timestamp"), get("webhook-signature")];
  if (!id || !timestamp || !signatures) throw new WebhookError("missing webhook-id, webhook-timestamp or webhook-signature");
  if (!/^\d+$/.test(timestamp)) throw new WebhookError("webhook-timestamp is not a number");
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceSeconds) throw new WebhookError("webhook-timestamp is too far from now");
  const raw = typeof body === "string" ? Buffer.from(body) : Buffer.from(body);
  const expected = Buffer.from(`v1,${createHmac("sha256", key).update(`${id}.${timestamp}.`).update(raw).digest("base64")}`);
  const matches = signatures.split(" ").some((each) => {
    const given = Buffer.from(each);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matches) throw new WebhookError("no signature matches");
  return JSON.parse(raw.toString("utf8"));
}

export default AskCrawl;
