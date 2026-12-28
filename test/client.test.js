// Offline tests: a local HTTP server stands in for the API. Run with `npm test`.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { AskCrawl, AskCrawlError, verifyWebhook, WebhookError } from "../index.js";

const seen = [];
const script = {};
let server;
let client;

before(async () => {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body: raw ? JSON.parse(raw) : undefined });
      const replies = script[`${request.method} ${request.url.split("?")[0]}`];
      const [status, payload] = replies.length > 1 ? replies.shift() : replies[0];
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  client = new AskCrawl({ apiKey: "ac_test", baseUrl: `http://127.0.0.1:${server.address().port}`, maxRetries: 2 });
});
after(() => server.close());
beforeEach(() => {
  seen.length = 0;
  for (const key of Object.keys(script)) delete script[key];
});

test("ask sends the ceiling and an idempotency key", async () => {
  script["POST /v1/answers"] = [[202, { code: "ok", data: { item: { id: "j1" } } }]];
  const job = await client.ask({ prompts: ["q"], engines: ["chatgpt.web"], samples: 2, maxPrice: "0.01", idempotencyKey: "k1", tags: ["t"] });
  assert.equal(job.id, "j1");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["idempotency-key"], "k1");
  assert.equal(seen[0].headers["x-max-price"], "0.01");
  assert.equal(seen[0].headers.authorization, "Bearer ac_test");
  assert.deepEqual(seen[0].body, { prompts: ["q"], engines: ["chatgpt.web"], samples: 2, tags: ["t"] });
});

function onlyQuote(url, body) {
  assert.deepEqual(seen.map((r) => [r.method, r.url, r.body]), [["POST", url, body]]);
  assert.equal(seen[0].headers["idempotency-key"], undefined);
  assert.equal(seen[0].headers["x-max-price"], undefined);
}

test("missing maxPrice only quotes the requested batch", async () => {
  const request = { prompts: [{ text: "private question", id: "one" }, "another"], engines: "chatgpt.web", samples: 2, tier: "full", screenshot: true, tags: ["t"], partial: false };
  for (const method of ["ask", "askMany"]) {
    seen.length = 0;
    script["POST /v1/answers/quote"] = [[200, { data: { item: { currency: "USD", max_charge: "0.012340" } } }]];
    const controls = method === "ask" ? {} : { retryFailed: 3, timeoutMs: 5000, onProgress: assert.fail };
    await assert.rejects(client[method]({ ...request, ...controls, idempotencyKey: "k", wait: 30, webhookUrl: "https://example.com/hook" }), {
      name: "TypeError", message: 'maxPrice is required. Nothing was submitted or held. Free quote for this request: USD 0.012340 total. If you agree, add this property.\nmaxPrice: "0.012340"',
    });
    onlyQuote("/v1/answers/quote", { ...request, engines: ["chatgpt.web"] });
  }
});

test("searchSites quotes sites only, including null and undefined limits", async () => {
  for (const options of [{}, { maxPrice: null }, { maxPrice: undefined }]) {
    seen.length = 0;
    script["POST /v1/sites/search/quote"] = [[200, { data: { item: { currency: "USD", max_charge: "0.000001" } } }]];
    await assert.rejects(client.searchSites({ queries: "private query", platforms: ["douyin", "xiaohongshu"], idempotencyKey: "k", ...options }), {
      name: "TypeError", message: /USD 0\.000001 total.*\nmaxPrice: "0\.000001"$/,
    });
    onlyQuote("/v1/sites/search/quote", { queries: ["private query"], platforms: ["douyin", "xiaohongshu"] });
  }
});

test("searchSites gives the demo key hint only for the exact refusal", async () => {
  const payload = { code: "forbidden", reason: "demo_key", charged: false, retry: "no", message: "ac_test private query raw response" };
  for (const change of [{}, { reason: "demo_no_sample" }, { code: "key_scope_denied" }, { charged: null }]) {
    seen.length = 0;
    script["POST /v1/sites/search/quote"] = [[403, { ...payload, ...change }]];
    const reason = Object.keys(change).length ? "Check your API key and permissions." : "The demo key does not support this quote. Use your own API key.";
    await assert.rejects(client.searchSites({ queries: "private query", platforms: "douyin" }), {
      name: "TypeError", message: "maxPrice is required. Nothing was submitted or held. Free quote failed. " + reason + " Call quoteSites with the original queries and platforms before setting maxPrice.",
    });
    onlyQuote("/v1/sites/search/quote", { queries: ["private query"], platforms: ["douyin"] });
  }
});

test("quote failure gives a safe next step without an amount or raw error", async (t) => {
  const secret = "ac_test private question raw response";
  for (const [status, payload, hint] of [
    [401, { code: "unauthorized", message: secret }, "API key"],
    [400, { code: "invalid_params", message: secret }, "parameters"],
    [429, { code: secret, docs_url: secret }, "Wait"],
    [200, { data: { item: { currency: secret, max_charge: "1" } } }, "USD total"],
    [200, { data: { item: { currency: "USD", max_charge: secret } } }, "USD total"],
    [200, { data: { item: { currency: "USD", max_charge: "0.0000009" } } }, "USD total"],
  ]) {
    seen.length = 0;
    script["POST /v1/answers/quote"] = [[status, payload]];
    await assert.rejects(client.askMany({ prompts: "private question", engines: "chatgpt.web", maxPrice: null }), (error) => {
      assert.ok(error instanceof TypeError);
      assert.ok(error.message.includes(hint));
      assert.match(error.message, /Nothing was submitted or held.*Call quote with the original prompts, engines, samples and options/);
      assert.doesNotMatch(error.message, /ac_test|private|raw response|maxPrice:|[0-9]/);
      assert.equal(error.cause, undefined);
      return true;
    });
    onlyQuote("/v1/answers/quote", { prompts: ["private question"], engines: ["chatgpt.web"], samples: 1 });
  }
  const send = t.mock.method(globalThis, "fetch", async () => { throw new Error(secret); });
  const offline = new AskCrawl({ apiKey: "ac_test", baseUrl: client.baseUrl, maxRetries: 0 });
  await assert.rejects(offline.searchSites({ queries: "private query", platforms: "douyin" }), (error) => {
    assert.ok(error instanceof TypeError);
    assert.match(error.message, /connection.*quoteSites/);
    assert.doesNotMatch(error.message, /ac_test|private|raw response/);
    return true;
  });
  assert.deepEqual(send.mock.calls.map((call) => call.arguments[0].pathname), ["/v1/sites/search/quote"]);
});

test("an explicit quote followed by askMany uses the exact limit without quoting twice", async () => {
  const request = { prompts: ["q"], engines: ["chatgpt.web"] };
  script["POST /v1/answers/quote"] = [[200, { data: { item: { currency: "USD", max_charge: "0.012340" } } }]];
  script["POST /v1/answers"] = [[202, { data: { item: { id: "j1", counts: { pending: 0, failed: 0 } } } }]];
  script["GET /v1/answers"] = [[200, { data: { items: [] } }]];
  const quote = await client.quote(request);
  await client.askMany({ ...request, maxPrice: quote.max_charge, idempotencyKey: "k" });
  assert.deepEqual(seen.map((r) => [r.method, r.url.split("?")[0]]), [["POST", "/v1/answers/quote"], ["POST", "/v1/answers"], ["GET", "/v1/answers"]]);
  assert.equal(seen[1].headers["x-max-price"], "0.012340");
  assert.equal(seen[1].headers["idempotency-key"], "k");
  assert.deepEqual(seen[1].body, { ...seen[0].body, wait: 50 });
});

test("explicit zero and invalid limits keep API validation without a quote", async () => {
  for (const method of ["ask", "askMany", "searchSites"]) {
    const sites = method === "searchSites";
    const path = sites ? "/v1/sites/search" : "/v1/answers";
    const input = sites ? { queries: "q", platforms: "douyin" } : { prompts: "q", engines: "chatgpt.web" };
    for (const maxPrice of [0, "", "-1", NaN]) {
      seen.length = 0;
      const code = maxPrice === 0 ? "max_price_exceeded" : "invalid_params";
      script[`POST ${path}`] = [[400, { code, charged: false }]];
      await assert.rejects(client[method]({ ...input, maxPrice, idempotencyKey: "k" }), (error) => error instanceof AskCrawlError && error.code === code);
      assert.deepEqual(seen.map((r) => [r.url, r.headers["x-max-price"], r.headers["idempotency-key"]]), [[path, String(maxPrice), "k"]]);
    }
  }
});

test("answers follows the pages", async () => {
  script["GET /v1/answers"] = [
    [200, { code: "ok", data: { items: [{ id: "a1" }] }, page: { next_cursor: "c2" } }],
    [200, { code: "ok", data: { items: [{ id: "a2" }] }, page: { next_cursor: null } }],
  ];
  const ids = [];
  for await (const answer of client.answers("j1")) ids.push(answer.id);
  assert.deepEqual(ids, ["a1", "a2"]);
  assert.match(seen[1].url, /cursor=c2/);
  assert.doesNotMatch(seen[0].url, /cursor/);
});

test("errors carry their details and are not retried after_fix", async () => {
  script["POST /v1/answers/quote"] = [[400, { code: "invalid_params", message: "bad", charged: false, retry: "after_fix" }]];
  await assert.rejects(client.quote({ prompts: ["q"], engines: ["nope"] }), (error) => error instanceof AskCrawlError && error.code === "invalid_params" && error.charged === false);
  assert.equal(seen.length, 1);
});

test("settlement_unknown is retried with the same key", async () => {
  script["POST /v1/answers"] = [
    [500, { code: "settlement_unknown", message: "later", charged: null, retry: "same_key", retry_after_seconds: 0.01 }],
    [202, { code: "ok", data: { item: { id: "j1" } } }],
  ];
  await client.ask({ prompts: ["q"], engines: ["chatgpt.web"], maxPrice: 1 });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].headers["idempotency-key"], seen[1].headers["idempotency-key"]);
});

test("a charged POST without a key is not retried", async () => {
  script["POST /v1/links/targets/list"] = [[503, { code: "overloaded", message: "busy", retry: "yes", retry_after_seconds: 0.01 }]];
  await assert.rejects(client.request("POST", "/v1/links/targets/list", { body: {} }), AskCrawlError);
  assert.equal(seen.length, 1);
});

test("a free quote is retried when the API says so", async () => {
  script["POST /v1/answers/quote"] = [
    [503, { code: "overloaded", message: "busy", retry: "yes", retry_after_seconds: 0.01 }],
    [200, { code: "ok", data: { item: { answers: 1 } } }],
  ];
  assert.equal((await client.quote({ prompts: ["q"], engines: ["chatgpt.web"] })).answers, 1);
  assert.equal(seen.length, 2);
});

test("wait stops when nothing is pending", async () => {
  script["GET /v1/jobs/j1"] = [
    [200, { code: "ok", data: { item: { counts: { pending: 1 }, retry_after_seconds: 0.01 } } }],
    [200, { code: "ok", data: { item: { counts: { pending: 0 } } } }],
  ];
  assert.equal((await client.wait("j1")).counts.pending, 0);
  assert.equal(seen.length, 2);
});

test("call passes the query and returns meta", async () => {
  script["GET /v1/serp/google/search"] = [[200, { code: "ok", data: { item: {} }, warnings: [], meta: { charged: "0.001" } }]];
  const out = await client.call("/v1/serp/google/search", { query: "best crm" }, { maxPrice: "0.01" });
  assert.equal(out.meta.charged, "0.001");
  assert.match(seen[0].url, /query=best\+crm/);
  assert.equal(seen[0].headers["x-max-price"], "0.01");
});

test("ask sends webhook_url and wait only when given", async () => {
  script["POST /v1/answers"] = [[202, { code: "ok", data: { item: { id: "j1" } } }]];
  await client.ask({ prompts: ["q"], engines: ["deepseek.api"], maxPrice: "0.01", webhookUrl: "https://example.com/hook", wait: 30 });
  assert.equal(seen[0].body.webhook_url, "https://example.com/hook");
  assert.equal(seen[0].body.wait, 30);
  await client.ask({ prompts: ["q"], engines: ["deepseek.api"], maxPrice: "0.01" });
  assert.equal("webhook_url" in seen[1].body, false);
  assert.equal("wait" in seen[1].body, false);
});

const SECRET = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
const BODY = '{"id":"evt_1","type":"job.completed","data":{"job":{"id":"j1"}}}';
const signed = (body, { secret = SECRET, id = "evt_1", at = Math.floor(Date.now() / 1000) } = {}) => {
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${at}.${body}`).digest("base64");
  return { "Webhook-Id": id, "Webhook-Timestamp": String(at), "Webhook-Signature": `v1,${signature}` };
};

test("verifyWebhook returns the event when the signature matches", () => {
  assert.equal(verifyWebhook(SECRET, signed(BODY), BODY).type, "job.completed");
  assert.equal(verifyWebhook(SECRET, new Headers(signed(BODY)), Buffer.from(BODY)).id, "evt_1");
});

test("verifyWebhook refuses a wrong secret, a changed body and missing headers", () => {
  const other = `whsec_${Buffer.from("another-secret-another-secret-00").toString("base64")}`;
  assert.throws(() => verifyWebhook(SECRET, signed(BODY, { secret: other }), BODY), WebhookError);
  assert.throws(() => verifyWebhook(SECRET, signed(BODY), BODY.replace("j1", "j2")), WebhookError);
  assert.throws(() => verifyWebhook(SECRET, {}, BODY), WebhookError);
});

test("verifyWebhook refuses an old timestamp", () => {
  assert.throws(() => verifyWebhook(SECRET, signed(BODY, { at: Math.floor(Date.now() / 1000) - 301 }), BODY), WebhookError);
});

test("verifyWebhook accepts any one of several signatures", () => {
  const headers = signed(BODY);
  headers["Webhook-Signature"] = `v1,bm90LWl0 ${headers["Webhook-Signature"]}`;
  assert.equal(verifyWebhook(SECRET, headers, BODY).id, "evt_1");
});

test("verifyWebhook throws TypeError for a secret that is empty, cut short or not whsec_", () => {
  const cut = SECRET.slice(0, -5);
  const bare = SECRET.slice("whsec_".length);
  const short = `whsec_${Buffer.alloc(16, 1).toString("base64")}`;
  for (const secret of ["", "whsec_", cut, bare, short, `${SECRET}x`, undefined]) {
    assert.throws(() => verifyWebhook(secret, signed(BODY), BODY), TypeError, String(secret));
  }
});

test("checkCitations reads every page", async () => {
  const page = (answers, matches, next_cursor) => [200, { code: "ok", data: { item: { rows: [{ status: "used" }], total_matches: 3, answers: answers.map((answer_id) => ({ answer_id })), matches } }, page: { next_cursor } }];
  script["POST /v1/reports/citations"] = [page(["a1", "a2"], [1, 2], "c2"), page(["a2"], [3], null)];
  const report = await client.checkCitations({ jobIds: "j1", urls: "https://x.com/a" });
  assert.deepEqual([report.answers.map((each) => each.answer_id), report.matches, report.rows.length], [["a1", "a2"], [1, 2, 3], 1]);
  assert.deepEqual([seen[0].body, seen[1].body.cursor], [{ job_ids: ["j1"], urls: ["https://x.com/a"], limit: 1000 }, "c2"]);
  script["POST /v1/reports/citations"] = [page([], [], null)];
  await client.checkCitations({ jobIds: "j1", urls: { title: "A title" } });
  assert.deepEqual(seen[2].body.urls, [{ title: "A title" }]);
});

test("monitors: create, page through, update, delete and run now", async () => {
  script["POST /v1/monitors"] = [[200, { code: "ok", data: { item: { id: "m1" } } }]];
  script["GET /v1/monitors"] = [[200, { code: "ok", data: { items: [{ id: "m2" }] }, page: { next_cursor: "c1" } }], [200, { code: "ok", data: { items: [{ id: "m1" }] }, page: { next_cursor: null } }]];
  script["PATCH /v1/monitors/m1"] = [[200, { code: "ok", data: { item: { id: "m1", state: "paused" } } }]];
  script["DELETE /v1/monitors/m1"] = [[200, { code: "ok", data: { item: { id: "m1", state: "deleted" } } }]];
  script["POST /v1/monitors/m1/run"] = [[202, { code: "ok", data: { item: { id: "r1" } } }]];
  assert.equal((await client.createMonitor({ name: "n", prompts: ["q"], engines: ["deepseek.api"], brands: [{ brand: "Acme" }], max_charge_per_month: "1" })).id, "m1");
  assert.equal(seen[0].body.max_charge_per_month, "1");
  const ids = [];
  for await (const monitor of client.monitors()) ids.push(monitor.id);
  assert.deepEqual(ids, ["m2", "m1"]);
  assert.match(seen[2].url, /cursor=c1/);
  assert.equal((await client.updateMonitor("m1", { state: "paused" })).state, "paused");
  assert.equal(seen[3].body.state, "paused");
  assert.equal((await client.deleteMonitor("m1")).state, "deleted");
  assert.equal(seen[4].body, undefined);
  await client.runMonitor("m1", { idempotencyKey: "k1" });
  assert.equal(seen[5].headers["idempotency-key"], "k1");
});

test("a key with a line break: trimmed at the ends, refused inside, never printed", () => {
  assert.equal(new AskCrawl({ apiKey: " ac_FAKEfake\n" }).apiKey, "ac_FAKEfake");
  for (const apiKey of ["ac_FAKE\nfake", "ac_FAKE fake", "ac_FAKE\u200bfake"]) {
    assert.throws(() => new AskCrawl({ apiKey }), (error) => /The API key contains/.test(error.message) && !error.message.includes("FAKE"));
  }
  assert.throws(() => new AskCrawl({ apiKey: " \n" }), /Pass apiKey/);
});

test("Run.recommendations merges limited counts across multiple jobs", async () => {
  const { Run } = await import("../index.js");
  const stub = {
    async recommendations({ jobId, answerIds }) {
      if (answerIds) return { summary: [] };
      const byJob = {
        j1: [{ name: "Acme", variants: ["Acme"], count: 2, limited: 1, engines: ["chatgpt.web"], prompts: ["q1"], answer_ids: ["a1"] }],
        j2: [{ name: "acme", variants: ["Acme Co"], count: 3, limited: 2, engines: ["doubao.app"], prompts: ["q2"], answer_ids: ["a2"] }],
      };
      return { summary: byJob[jobId] };
    },
  };
  const run = new Run(stub, { jobs: [{ id: "j1" }, { id: "j2" }], answers: [{ id: "a1", job_id: "j1", status: "answered" }, { id: "a2", job_id: "j2", status: "answered" }], retryError: null, demo: false });
  const rows = await run.recommendations();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 5);
  assert.equal(rows[0].limited, 3);
  assert.deepEqual(rows[0].engines, ["chatgpt.web", "doubao.app"]);
});
