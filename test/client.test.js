// Offline tests: a local HTTP server stands in for the API. Run with `npm test`.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { AskCrawl, AskCrawlError } from "../index.js";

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
  assert.equal(seen[0].headers["idempotency-key"], "k1");
  assert.equal(seen[0].headers["x-max-price"], "0.01");
  assert.equal(seen[0].headers.authorization, "Bearer ac_test");
  assert.deepEqual(seen[0].body, { prompts: ["q"], engines: ["chatgpt.web"], samples: 2, tags: ["t"] });
});

test("ask refuses to run without maxPrice", () => {
  assert.throws(() => client.ask({ prompts: ["q"], engines: ["chatgpt.web"] }), TypeError);
  assert.equal(seen.length, 0);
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
