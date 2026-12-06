// Node.js client for AskCrawl, the AI answer data API. No dependencies; Node.js 18+.
// Docs: https://www.askcrawl.com/docs/
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const VERSION = "0.2.2";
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
   * `webhookUrl`: a public https URL that gets a signed `job.completed` event when the job ends (check it with
   * `verifyWebhook`). `wait`: up to 50 seconds to hold the reply until the job ends; if it ends in time the returned
   * job is finished, otherwise check it later as usual.
   */
  ask({ prompts, engines, samples = 1, maxPrice, idempotencyKey, webhookUrl, wait, ...options }) {
    if (maxPrice === undefined || maxPrice === null) throw new TypeError("maxPrice is required: quote first, then pass quote.max_charge");
    const headers = { "Idempotency-Key": idempotencyKey ?? `askcrawl-node-${randomUUID()}`, "X-Max-Price": String(maxPrice) };
    const body = { prompts, engines, samples, ...options, ...(webhookUrl === undefined ? {} : { webhook_url: webhookUrl }), ...(wait === undefined ? {} : { wait }) };
    const timeoutMs = body.wait === undefined ? undefined : Math.max(this.timeoutMs, (body.wait + 15) * 1000);
    return this.#item("POST", "/v1/answers", { body, headers, timeoutMs });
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
