// Node.js client for AskCrawl, the AI answer data API. No dependencies; Node.js 18+.
// Docs: https://www.askcrawl.com/docs/
import { randomUUID } from "node:crypto";

const VERSION = "0.1.0";
const DEFAULT_BASE_URL = "https://api.askcrawl.com";
const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));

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

export class AskCrawl {
  constructor({ apiKey = process.env.ASKCRAWL_API_KEY, baseUrl = DEFAULT_BASE_URL, timeoutMs = 60_000, maxRetries = 3, source } = {}) {
    if (!apiKey) throw new Error("Pass apiKey or set ASKCRAWL_API_KEY. Create a key at https://www.askcrawl.com/console/keys/");
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.source = source;
  }

  /**
   * Send one request and return the whole response. Follows the error's `retry` hint, but only for requests that are
   * safe to repeat: a GET, a free request (`safe: true`), or one with an Idempotency-Key.
   */
  async request(method, path, { query, body, headers = {}, safe = false } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
    const sent = { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json", "User-Agent": `askcrawl-node/${VERSION}`, ...(this.source ? { "X-Source": this.source } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers };
    const keyed = "Idempotency-Key" in sent;
    const repeatable = method === "GET" || safe || keyed;
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        response = await fetch(url, { method, headers: sent, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) });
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
      await sleep(failure.retryAfterSeconds ?? 2 ** attempt);
    }
  }

  async #item(method, path, options) {
    return (await this.request(method, path, options)).data.item;
  }

  /** The maximum cost of a job. Free: creates nothing and holds nothing. */
  quote({ prompts, engines, samples = 1, ...options }) {
    return this.#item("POST", "/v1/answers/quote", { body: { prompts, engines, samples, ...options }, safe: true });
  }

  /**
   * Submit a collection job (charged). Returns the job at once. `maxPrice` is required: if the job could cost more,
   * nothing is submitted or charged. A submitted job cannot be cancelled.
   */
  ask({ prompts, engines, samples = 1, maxPrice, idempotencyKey, ...options }) {
    if (maxPrice === undefined || maxPrice === null) throw new TypeError("maxPrice is required: quote first, then pass quote.max_charge");
    const headers = { "Idempotency-Key": idempotencyKey ?? `askcrawl-node-${randomUUID()}`, "X-Max-Price": String(maxPrice) };
    return this.#item("POST", "/v1/answers", { body: { prompts, engines, samples, ...options }, headers });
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

  /** Every answer of a job, following the pages: `for await (const answer of client.answers(jobId))`. */
  async *answers(jobId) {
    let cursor;
    do {
      const page = await this.request("GET", "/v1/answers", { query: { job_id: jobId, cursor } });
      yield* page.data.items;
      cursor = page.page?.next_cursor ?? undefined;
    } while (cursor);
  }

  answer(id) {
    return this.#item("GET", `/v1/answers/${encodeURIComponent(id)}`);
  }

  /** Download links for an answer's evidence. They expire after a short time; ask again for fresh ones. */
  evidence(id) {
    return this.#item("GET", `/v1/answers/${encodeURIComponent(id)}/evidence`);
  }

  /** Brand mention and domain citation rates with 95% intervals. Free. */
  visibility({ jobIds, ...options }) {
    return this.#item("POST", "/v1/reports/visibility", { body: { job_ids: jobIds, ...options }, safe: true });
  }

  /** Compare an earlier batch of jobs (`a`) with a later one (`b`). Free. */
  compare({ a, b, ...options }) {
    return this.#item("POST", "/v1/reports/compare", { body: { a: { job_ids: a }, b: { job_ids: b }, ...options }, safe: true });
  }

  /** Call one data endpoint, e.g. `client.call("/v1/serp/google/search", { query: "best crm" })`. Charged only when data is returned. Returns the whole response (data, warnings, meta). */
  call(path, params = {}, { maxPrice, idempotencyKey, method = "GET" } = {}) {
    const headers = { "Idempotency-Key": idempotencyKey ?? `askcrawl-node-${randomUUID()}`, ...(maxPrice === undefined ? {} : { "X-Max-Price": String(maxPrice) }) };
    const verb = method.toUpperCase();
    return verb === "GET" ? this.request("GET", path, { query: params, headers }) : this.request(verb, path, { body: params, headers });
  }

  async account() {
    return (await this.request("GET", "/v1/account")).data;
  }

  async catalog() {
    return (await this.request("GET", "/v1/catalog")).data;
  }
}

export default AskCrawl;
