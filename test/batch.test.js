// Offline tests of `batch` and `again`: a small stand-in for the API keeps jobs and a ledger, and can cut the line.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AskCrawl, BatchError } from "../index.js";

const PRICE = 10_000; // Millionths of a dollar per answer.
const usd = (micros) => (micros / 1e6).toFixed(6).replace(/\.?0+$/, "") || "0";

// Questions say what happens to them: "once" fails the first time, "always" every time, "decline" is refused, "blank" has no answer.
let api;
function fakeApi() {
  const jobs = new Map(), keys = new Map(), quotes = new Map();
  // unread: answers whose names cannot be read; down: jobs whose answers all fail; busy: errors given once.
  const fake = {
    jobs, keys, log: [], cut: null, page: 100, price: PRICE, refuse: {}, unread: new Set(), down: new Set(), busy: {}, balance: 5_000_000, open: 2_000, picks: {}, keyId: "k1",
    get charged() { return [...jobs.values()].reduce((total, job) => total + job.charged, 0); },
    count: (route) => fake.log.filter((each) => each === route).length,
  };
  const make = (cells, first) => {
    const id = `j${jobs.size + 1}`;
    const rows = cells.map((cell) => {
      const { prompt } = cell, status = fake.down.has(id) || prompt.includes("always") || (prompt.includes("once") && !first) ? "failed" : prompt.includes("decline") ? "refused" : prompt.includes("blank") ? "no_answer" : "answered", good = status === "answered";
      return {
        ...cell, id: `${id}-${cell.position}`, job_id: id, status, failure_reason: status === "failed" ? "upstream_failed" : null,
        text: good ? `${id} answers ${prompt} #${cell.position}` : null, search_queries: good && cell.engine === "a.web" ? ["a search"] : null,
        citations: good ? [[1, true], [2, false], [3, null]].map(([n, cited]) => ({ position: n, url: `https://example.org/${n === 1 ? id : "same"}/${n}?utm_source=x#1`, domain: "example.org", title: `Page ${n}`, cited })) : null,
        evidence: { captured_at: "2026-12-29T00:00:00Z" },
      };
    });
    jobs.set(id, { rows, looks: 0, retries: [], charged: PRICE * rows.filter((row) => row.status !== "failed").length });
    if (first) jobs.get(first).retries.push(id);
    return id;
  };
  const show = (id) => {
    const job = jobs.get(id), running = job.looks < 1, counts = Object.fromEntries(["answered", "no_answer", "refused", "failed"].map((status) => [status, running ? 0 : job.rows.filter((row) => row.status === status).length]));
    return { id, total: job.rows.length, counts: { ...counts, pending: running ? job.rows.length : 0 }, max_charge: usd(PRICE * job.rows.length), charged: running ? "0" : usd(job.charged), retry_after_seconds: running ? 0.001 : null, retry_job_ids: job.retries, created_at: "2099-01-01T00:00:00Z" };
  };
  const current = (id) => {
    const rows = new Map(jobs.get(id).rows.map((row) => [row.position, row]));
    for (const retry of jobs.get(id).retries) for (const row of jobs.get(retry).rows) rows.set(row.position, row);
    return [...rows.values()].sort((a, b) => a.position - b.position);
  };
  fake.answer = (method, url, headers, body) => {
    const parts = url.pathname.split("/").slice(2), path = parts.join("/");
    if (path === "account") return [200, { balance: usd(fake.balance - fake.charged), held: "0", key: { id: fake.keyId, budget: { daily: { remaining: null } }, ...fake.key }, jobs: { open_answers: 0, max_open_answers: fake.open } }];
    if (path.endsWith("/evidence")) return [200, { item: { screenshot_url: "https://example.org/shot" } }];
    if (path === "answers/quote") {
      if (body.screenshot && body.engines.includes("b.web")) return [400, null, { code: "parameter_not_supported", message: "b.web cannot take screenshots", param: "screenshot", charged: false }];
      const answers = body.prompts.length * body.engines.length * body.samples;
      assert.ok(body.prompts.length <= 100 && answers <= 500);
      return [200, { item: { answers, max_charge: usd(answers * (fake.price + (body.screenshot ? 4000 : 0))), currency: "USD", unavailable_engines: [] } }];
    }
    if (path === "answers" && method === "POST") {
      const key = headers["idempotency-key"];
      if (keys.has(key)) assert.deepEqual(keys.get(key).body, body);
      else {
        const cells = body.prompts.flatMap((prompt, at) => body.engines.flatMap((engine) => Array.from({ length: body.samples }, (_, n) => ({ prompt, prompt_index: at + 1, engine, sample: { index: n + 1, of: body.samples } }))));
        if (Number(headers["x-max-price"]) * 1e6 < fake.price * cells.length - 0.5) return [400, null, { code: "max_price_exceeded", message: "Too dear", charged: false, retry: "after_fix" }];
        keys.set(key, { id: make(cells.map((cell, position) => ({ ...cell, position }))), body });
      }
      if (body.screenshot) for (const row of jobs.get(keys.get(key).id).rows) {
        Object.assign(row.evidence, { screenshot: true, share_url: "https://example.org/share" });
        row.conditions = { actual: { country: "CN", region: "广州" } };
      }
      return [202, { item: show(keys.get(key).id) }];
    }
    if (path === "answers") {
      const id = url.searchParams.get("job_id"), rows = url.searchParams.get("include_retries") ? current(id) : jobs.get(id).rows, at = Number(url.searchParams.get("cursor") ?? 0);
      return [200, { items: rows.slice(at, at + fake.page) }, at + fake.page < rows.length ? String(at + fake.page) : null];
    }
    if (parts[0] === "jobs" && parts.length === 2) {
      const item = show(parts[1]);
      jobs.get(parts[1]).looks += 1;
      return [200, { item }];
    }
    if (path.endsWith("/retry/quote")) {
      const cells = current(parts[1]).filter((row) => row.status === "failed").map(({ prompt, prompt_index, engine, sample, position }) => ({ prompt, prompt_index, engine, sample, position })), id = `q${quotes.size + 1}`;
      quotes.set(id, { cells, job: null });
      return [200, { item: { quote_id: cells.length > 0 ? id : null, max_charge: usd(PRICE * cells.length) } }];
    }
    if (path.endsWith("/retry")) {
      const quote = quotes.get(body.quote_id);
      quote.job ??= make(quote.cells, parts[1]);
      return [202, { item: show(quote.job) }];
    }
    if (path === "reports/recommendations") {
      const rows = jobs.get(body.job_id).rows.filter((row) => row.status === "answered"), side = fake.picks[Number(body.job_id.slice(1)) <= (fake.picks.until ?? 0) ? "first" : "later"] ?? {}, pick = (row) => side[row.prompt] ?? "Acme";
      return [200, { item: { answers: rows.map((row) => ({ answer_id: row.id, names: fake.unread.has(row.id) ? null : [{ name: pick(row), variants: [pick(row)], recommended: true }] })), summary: [...new Set(rows.map(pick))].sort().map((name) => ({ name, variants: [name] })) } }];
    }
    if (path === "reports/compare") {
      const rate = { value: 0.5, sample_size: 2 };
      return [200, { item: { rows: [{ metric: "mention_rate", engine: "a.web", a: rate, b: rate, verdict: "not_enough" }, { metric: "answer_rate", engine: "a.web", a: rate, b: rate, verdict: "up" }] } }];
    }
    throw new Error(url.pathname);
  };
  return fake;
}

let server, baseUrl, dir, lines;
const home = process.cwd();
before(async () => {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const url = new URL(request.url, "http://localhost");
      const route = `${request.method} ${url.pathname.split("/").slice(2).map((part) => (/^j\d+$/.test(part) ? "ID" : part)).join("/")}${url.searchParams.get("cursor") ? " page 2" : ""}`;
      if (api.cut === `${route} unseen`) return request.socket.destroy(); // Lost on the way there.
      const busy = api.busy[route];
      delete api.busy[route];
      let [status, data, more = null] = busy ? [429, null, busy] : api.answer(request.method, url, request.headers, raw ? JSON.parse(raw) : undefined);
      api.log.push(route);
      if (api.refuse[route]) [status, more] = [429, api.refuse[route]]; // Done, but a resend of it is refused.
      if (api.cut === route) request.socket.destroy(); // The work is done, the reply never arrives.
      else response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(status >= 400 ? more : { code: "ok", data, page: { next_cursor: more } }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  api = fakeApi();
  lines = [];
  dir = mkdtempSync(join(tmpdir(), "askcrawl-batch-"));
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(home);
  rmSync(dir, { recursive: true, force: true });
});

const client = () => new AskCrawl({ apiKey: "ac_test", baseUrl, maxRetries: 0 });
const batch = (questions, { engines = "a.web", ...options } = {}) => client().batch({ questions, engines, onProgress: (line) => lines.push(line), ...options });
const save = (text, name = "table.csv") => (writeFileSync(name, text), name);
const list = (count) => Array.from({ length: count }, (_, n) => `question ${n}`);
const sizes = () => [...api.jobs.values()].map((job) => job.rows.length);
const said = (pattern) => (error) => error instanceof BatchError && pattern.test(error.message);
const offline = (error) => !(error instanceof BatchError) && error.message === "fetch failed";
// Enough for these tables: no line breaks inside a cell, except in the source columns that are not read here.
const rowsOf = (folder, name) => {
  const [heads, ...rows] = readFileSync(join(folder, name), "utf8").replace(/^\uFEFF/, "").trim().split("\r\n").map((line) => line.split(","));
  return rows.map((row) => Object.fromEntries(heads.map((head, at) => [head, row[at]])));
};

test("without a limit it only quotes", async () => {
  const done = await batch(["one", "two"], { engines: ["a.web", "b.web"], samples: 3 });
  assert.deepEqual([done.submitted, done.planned, done.orders, done.maxCharge], [false, 12, 1, "0.12"]);
  assert.match(done.summary, /--max-spend 0\.12/);
  assert.deepEqual([api.jobs.size, readdirSync(".")], [0, []]);
});

test("over the limit nothing is submitted", async () => {
  await assert.rejects(batch(list(150), { maxSpend: "1.4999" }), said(/\$1\.5, which is \$0\.0001 over your limit of \$1\.4999\. Nothing was submitted/));
  api.balance = 1_000_000;
  await assert.rejects(batch(list(150), { maxSpend: "1.5" }), said(/can spend \$1 now: \$0\.5 short\. Nothing was submitted/));
  assert.deepEqual([api.jobs.size, readdirSync(".")], [0, []]);
});

test("a key allowance is separate from the wallet and never overrides maxSpend", async () => {
  api.key = { budget: { daily: { remaining: "0.009999" } } };
  await assert.rejects(batch(["one"], { maxSpend: 1 }), said(/0\.000001 short.*Top up/));
  api.balance = 0;
  api.key = { internal_budget: { role: "local", status: "active", remaining: "10" } };
  await assert.rejects(batch(["one"], { maxSpend: "0.009999" }), said(/over your limit/));
  assert.equal((await batch(["one"], { maxSpend: "0.01" })).runsLeft, 1000);
  api.balance = 5_000_000;
  api.key.internal_budget = { role: "commercial", status: "active", remaining: "0.009999" };
  await assert.rejects(batch(["two"], { maxSpend: 1 }), (error) => said(/0\.000001 short/)(error) && !error.message.includes("Top up"));
  api.key.internal_budget.remaining = "0.010000";
  assert.equal((await batch(["two"], { maxSpend: 1 })).runsLeft, 1);
  assert.equal(api.count("POST answers"), 2);
});

test("blocked or invalid allowances never fall back to wallet funds", async () => {
  const active = { role: "local", status: "active", remaining: "1" };
  for (const value of [null, [], "1", {}, { ...active, role: "other" }, { ...active, status: "blocked" }, { ...active, status: "other" },
    ...[undefined, null, 1, true, "", "NaN", "1e2", "-1", "01", "1.0000001", "1\n", "1".repeat(40)].map((remaining) => ({ ...active, remaining }))]) {
    api.key = { internal_budget: value };
    await assert.rejects(batch(["one"], { maxSpend: 1 }), said(/budget is unavailable/));
  }
  assert.equal(api.count("POST answers"), 0);
});

test("an invalid allowance stops a partial batch and still saves earlier answers", async () => {
  Object.assign(api, { open: 100, cut: "GET jobs/ID" });
  await assert.rejects(batch(list(150), { maxSpend: 2 }), offline);
  Object.assign(api, { cut: null, key: { internal_budget: null } });
  await assert.rejects(batch(list(150), { maxSpend: 2 }), said(/budget is unavailable/));
  const folder = readdirSync(".").find((name) => name.startsWith("batch-"));
  assert.deepEqual([rowsOf(folder, "answers.csv").length, api.count("POST answers")], [100, 1]);
});

test("a blocked key can still fetch a prior job without resubmitting failed answers", async () => {
  api.cut = "GET jobs/ID";
  await assert.rejects(batch(["one", "once"], { maxSpend: 1 }), offline);
  api.cut = null;
  api.key = { internal_budget: { role: "commercial", status: "blocked", remaining: "0" } };
  const done = await batch(["one", "once"], { maxSpend: 1 });
  assert.deepEqual([done.answers.length, done.missing.length, done.runsLeft], [2, 1, null]);
  api.key.internal_budget = null;
  assert.equal((await batch(["one", "once"], { maxSpend: 1 })).answers.length, 2);
  assert.deepEqual([api.count("POST answers"), api.count("POST jobs/ID/retry")], [1, 0]);
});

test("splits within the limits and continues from a receipt that never arrived", async () => {
  Object.assign(api, { cut: "POST answers", balance: 20_000_000 });
  await assert.rejects(batch(list(180), { engines: ["a.web", "b.web"], samples: 3, maxSpend: 11 }), offline);
  assert.equal(api.jobs.size, 1);
  api.cut = null;
  const done = await batch(list(180), { engines: ["b.web", "a.web"], samples: 3, maxSpend: 11 }); // The order of the platforms does not matter.
  assert.deepEqual(sizes(), [498, 498, 84]);
  assert.deepEqual([done.charged, api.charged, done.answers.length], ["10.8", 10_800_000, 1080]);
  assert.equal(new Set(done.answers.map((each) => JSON.stringify([each.prompt, each.engine, each.sample]))).size, 1080);
  const posts = api.count("POST answers");
  const again = await batch(list(180), { engines: ["a.web", "b.web"], samples: 3, maxSpend: 11 });
  assert.deepEqual([again.charged, api.count("POST answers"), api.jobs.size], ["10.8", posts, 3]);
});

test("waits for room when too many answers are open", async () => {
  api.open = 100;
  const done = await batch(list(130), { engines: ["a.web", "b.web"], maxSpend: 5 });
  assert.deepEqual([sizes(), done.charged], [[100, 100, 60], "2.6"]);
});

test("continues after a break while reading the answers", async () => {
  Object.assign(api, { page: 60, cut: "GET answers page 2" });
  await assert.rejects(batch(list(150), { maxSpend: 2 }), offline);
  api.cut = null;
  const done = await batch(list(150), { maxSpend: 2 });
  assert.deepEqual([done.answers.length, done.charged, api.jobs.size, api.count("POST answers")], [150, "1.5", 2, 2]);
});

test("an edited table does not quietly start a second paid batch", async () => {
  api.cut = "GET jobs/ID";
  await assert.rejects(batch(save("prompt\none\ntwo\n"), { maxSpend: 1 }), offline);
  api.cut = null;
  const first = readdirSync(".").find((name) => name.startsWith("table-"));
  await assert.rejects(batch(save("prompt\none\ntwo fixed\n"), { maxSpend: 1 }), said(new RegExp(`paid in full[\\s\\S]*askcrawl batch ${first} --max-spend 1`)));
  assert.equal(api.jobs.size, 1);
  assert.equal((await client().batch({ questions: first, maxSpend: 1 })).charged, "0.02");
  assert.equal((await batch("table.csv", { maxSpend: 1, out: "second" })).charged, "0.02");
  assert.equal(api.jobs.size, 2);
});

test("a job without a receipt is not sent with another key", async () => {
  api.cut = "POST answers";
  await assert.rejects(batch(["one"], { maxSpend: 1 }), offline);
  Object.assign(api, { cut: null, keyId: "k2" });
  await assert.rejects(batch(["one"], { maxSpend: 1 }), said(/another account would pay for it twice/));
  assert.equal(api.jobs.size, 1);
});

test("one run per folder", async () => {
  const done = await batch(["fails always"], { maxSpend: 1 }), lock = join(done.folder, "lock");
  assert.ok(!existsSync(lock));
  writeFileSync(lock, String(process.ppid)); // A process that is alive.
  await assert.rejects(batch(["fails always"], { maxSpend: 1 }), said(/Another process/));
  assert.equal(api.jobs.size, 2);
  writeFileSync(lock, "999999999"); // One that was killed.
  await batch(["fails always"], { maxSpend: 1 });
  assert.deepEqual([api.jobs.size, existsSync(lock)], [3, false]);
});

test("a lost folder keeps what was collected again", async () => {
  await batch(["fine", "fails once"], { maxSpend: 1, out: "first" });
  const done = await batch(["fine", "fails once"], { maxSpend: 1, out: "other" });
  assert.deepEqual([done.charged, done.missing, api.jobs.size], ["0.02", [], 2]);
  assert.match(done.summary, /1 of the jobs had run before/);
});

test("a retry that got through but was refused on resend is kept", async () => {
  api.refuse = { "POST jobs/ID/retry": { code: "rate_limited", message: "Slow down", charged: false, retry: "yes" } };
  const done = await batch(["fine", "fails once"], { maxSpend: 1 });
  assert.deepEqual([done.charged, done.missing, api.charged], ["0.02", [], 20_000]);
});

test("a retry cut off is picked up without a limit", async () => {
  api.cut = "POST jobs/ID/retry";
  await assert.rejects(batch(["fine", "fails once"], { maxSpend: 1 }), offline);
  api.cut = null;
  const done = await batch(["fine", "fails once"]);
  assert.deepEqual([done.charged, done.missing], ["0.02", []]);
});

test("a job lost on the way is quoted afresh when the price rose", async () => {
  api.cut = "POST answers unseen";
  await assert.rejects(batch(["one"], { maxSpend: 1 }), offline);
  Object.assign(api, { cut: null, price: 2 * PRICE });
  await assert.rejects(batch(["one"], { maxSpend: 1 }), /max_price_exceeded/);
  assert.deepEqual([(await batch(["one"], { maxSpend: 1 })).submitted, api.jobs.size], [true, 1]);
});

test("a batch that cannot go on hands over what was paid for", async () => {
  Object.assign(api, { open: 100, cut: "GET jobs/ID" });
  await assert.rejects(batch(list(150), { maxSpend: "1.5" }), offline);
  Object.assign(api, { cut: null, price: 2 * PRICE });
  await assert.rejects(batch(list(150), { maxSpend: "1.5" }), said(/\$0\.5 over your limit of \$1\.5\. The 1 job\(s\) submitted earlier/));
  const folder = readdirSync(".").find((name) => name.startsWith("batch-"));
  assert.deepEqual([rowsOf(folder, "answers.csv").length, rowsOf(folder, "costs.csv").at(-1).charged_usd, api.jobs.size], [100, "1", 1]);
  assert.deepEqual([(await batch(list(150), { maxSpend: 2 })).planned, api.jobs.size], [150, 2]);
});

test("a lost folder gives the same jobs back", async () => {
  await batch(["one"], { maxSpend: 1, out: "first" });
  assert.deepEqual([(await batch(["one"], { maxSpend: 1, out: "other" })).charged, api.jobs.size], ["0.01", 1]);
  await batch(["one"], { maxSpend: 1, run: 2 });
  assert.equal(api.jobs.size, 2);
});

test("repeated questions become extra runs", async () => {
  const done = await batch(save(`\uFEFF题,客户\r\n${"买哪款？,\r\n".repeat(120)}"另一题，带逗号",\r\n`), { samples: 2, maxSpend: 5 });
  assert.ok(lines.includes("有 119 行和前面的题一样，合并成了重复次数：121 行 → 2 道题。"));
  assert.deepEqual([...api.jobs.values()].map((job) => [job.rows.length, job.rows[0].sample.of]), [[100, 100], [100, 100], [40, 40], [2, 2]]);
  assert.deepEqual(done.answers.filter((each) => each.prompt === "买哪款？").map((each) => each.sample), Array.from({ length: 240 }, (_, n) => n + 1));
  assert.equal(done.next.add.engine, "doubao.app");
  assert.ok(done.summary.includes("askcrawl batch table.csv --engines doubao.app --samples 2 --max-spend 2.42"));
});

test("only failures are collected again", async () => {
  const questions = ["fine", "fails once", "fails always", "decline this", "blank"];
  api.cut = "POST jobs/ID/retry"; // The retry was accepted, its receipt lost.
  await assert.rejects(batch(questions, { maxSpend: 1 }), offline);
  api.cut = null;
  const done = await batch(questions, { maxSpend: 1 });
  assert.deepEqual([...api.jobs.values()].map((job) => job.rows.map((row) => row.prompt)), [questions, questions.slice(1, 3), questions.slice(2, 3)]);
  assert.deepEqual([done.charged, api.charged], ["0.04", 40_000]);
  assert.deepEqual(rowsOf(done.folder, "missing.csv").map((row) => [row.prompt, row.status, row.charged]), [["fails always", "failed", "no"], ["decline this", "refused", "yes"], ["blank", "no_answer", "yes"]]);
  await batch(questions); // Without a limit nothing more is spent.
  assert.equal(api.jobs.size, 3);
  await batch(questions, { maxSpend: 1 });
  assert.deepEqual([api.jobs.get("j4").rows.map((row) => row.prompt), api.charged], [["fails always"], 40_000]);
});

test("clients are billed apart", async () => {
  const done = await batch(save("client,prompt\nNorth,shared\nSouth,shared\nNorth,=own\n"), { engines: ["a.web", "b.web"], maxSpend: 1 });
  assert.deepEqual(done.chargedByClient, { North: "0.04", South: "0.02" });
  assert.deepEqual(rowsOf(done.folder, "costs.csv").map((row) => [row.client, row.answers, row.charged_usd]), [["North", "4", "0.04"], ["South", "2", "0.02"], ["TOTAL", "6", "0.06"]]);
  assert.ok(readFileSync(join(done.folder, "answers.csv"), "utf8").includes("North,'=own,a.web,1,answered,"));
  const sources = rowsOf(done.folder, "sources.csv");
  assert.deepEqual([sources.length, sources.slice(0, 3).map((row) => row.use)], [18, ["used", "listed", "unknown"]]);
  assert.deepEqual([...new Set(rowsOf(done.folder, "searches.csv").map((row) => row.engine))], ["a.web"]);
  for (const sent of api.keys.values()) assert.ok(!JSON.stringify(sent).includes("North")); // Client names stay on this computer.
});

test("again asks the same and compares", async () => {
  api.picks = { until: 1, first: { one: "Acme", two: "Acme" }, later: { one: "Zenith", two: "Acme" } };
  await assert.rejects(client().again("nothing"), said(/no batch\.json/));
  const first = await batch(["one", "two"], { samples: 2, maxSpend: "0.5" });
  assert.ok(first.summary.includes(`askcrawl again ${first.folder} --max-spend 0.04`));
  assert.equal(first.runsLeft, 124);
  api.cut = "POST answers";
  await assert.rejects(client().again(first.folder), offline);
  api.cut = null;
  const done = await client().again(first.folder);
  assert.deepEqual([done.folder, done.charged, api.jobs.size], [`${first.folder}-run-2`, "0.04", 2]);
  assert.deepEqual(done.changes.map((each) => [each.prompt, each.changed, each.before, each.after, each.verdict]), [["one", "yes", "Acme 2/2", "Zenith 2/2", "not_enough"], ["two", "no", "Acme 2/2", "Acme 2/2", "not_enough"]]);
  assert.deepEqual(rowsOf(done.folder, "compare-pages.csv").filter((row) => row.prompt === "one").map((row) => [row.change, row.url, row.before_used, row.after_used, row.after_listed]), [
    ["gone", "https://example.org/j1/1", "2", "0", "0"], ["both", "https://example.org/same/2", "0", "0", "2"], ["both", "https://example.org/same/3", "0", "0", "0"], ["new", "https://example.org/j2/1", "0", "2", "0"]]);
  assert.deepEqual([...new Set(rowsOf(done.folder, "compare-names.csv").map((row) => row.verdict))], ["not_enough"]);
  assert.match(done.summary, /too few samples to tell/);
  assert.equal((await client().again(first.folder)).charged, "0.04"); // The same command is not a third round.
  assert.equal(api.jobs.size, 2);
  assert.equal((await client().again(done.folder)).folder, `${first.folder}-run-3`);
});

test("a finished table in another order or with other clients is not paid again", async () => {
  const path = save("client,prompt\nNorth,one\nSouth,two\n"), first = (await batch(path, { samples: 2, maxSpend: 1 })).folder;
  for (const [text, name] of [["client,prompt\nSouth,two\nNorth,one\n", "table.csv"], ["client,prompt\nNord,one\nSouth,two\n", "./table.csv"], ["client,prompt\nNord,one\nSouth,two\n", resolve("table.csv")]]) {
    save(text);
    await assert.rejects(batch(name, { samples: 2, maxSpend: 1 }), said(new RegExp(`finished on [\\s\\S]*paid in full[\\s\\S]*askcrawl batch ${first}\n[\\s\\S]*--out`)));
  }
  assert.deepEqual([api.jobs.size, api.charged], [2, 40_000]);
  // Other platforms or samples, and a new folder on request, are what they say.
  assert.ok((await batch(path, { engines: "b.web", samples: 2, maxSpend: 1 })).submitted);
  assert.ok((await batch(path, { samples: 2, maxSpend: 1, out: "second" })).submitted);
  assert.equal(api.jobs.size, 6);
});

test("questions given in code are held back only when they are the same", async () => {
  mkdirSync("other");
  writeFileSync("other/batch.json", '{"group": {}}'); // Some other program's.
  await batch(["one", "two"], { maxSpend: 1 });
  await assert.rejects(batch(["two", "one"], { maxSpend: 1 }), said(/paid in full/));
  await batch(["three"], { maxSpend: 1 });
  assert.equal(api.jobs.size, 2);
});

test("a finished table still collects what failed however its path is written", async () => {
  const path = save("prompt\nfine\nfails always\n");
  await batch(path, { maxSpend: 1 });
  await batch(`./${path}`, { maxSpend: 1 });
  assert.deepEqual(sizes(), [2, 1, 1]);
});

test("without a limit a started batch says what was charged and hands it over", async () => {
  Object.assign(api, { open: 100, cut: "GET jobs/ID" });
  await assert.rejects(batch(list(150), { maxSpend: 2 }), offline);
  api.cut = null;
  const done = await batch(list(150));
  assert.deepEqual([done.submitted, done.charged, done.answers.length, api.jobs.size], [false, "1", 100, 1]);
  assert.match(done.summary, /1 job\(s\) were submitted earlier and \$1 was charged\.[\s\S]*--max-spend 1\.5/);
  assert.doesNotMatch(done.summary, /Nothing was submitted or charged/);
  assert.equal(rowsOf(done.folder, "answers.csv").length, 100);
  assert.equal((await batch(list(150), { maxSpend: 2 })).charged, "1.5");
});

test("failures left out because of the limit are said", async () => {
  Object.assign(api, { price: PRICE / 2, cut: "GET jobs/ID" }); // Quoted while one of the two platforms was down.
  await assert.rejects(batch(["fine", "fails once"], { maxSpend: "0.015" }), offline);
  Object.assign(api, { price: PRICE, cut: null });
  let done = await batch(["fine", "fails once"], { maxSpend: "0.015" });
  assert.deepEqual([done.needsMaxSpend, api.jobs.size], ["0.02", 1]);
  assert.ok(done.summary.includes("1 of them were not tried again: with them the batch could cost $0.02, over your limit of $0.015"));
  done = await batch(["fine", "fails once"], { maxSpend: "0.02" });
  assert.deepEqual([done.needsMaxSpend, done.missing, done.charged], [null, [], "0.02"]);
});

test("a small batch gives the same jobs on trial and after paying", async () => {
  api.open = 100;
  await batch(list(60), { engines: ["a.web", "b.web"], maxSpend: 5, out: "trial" });
  api.open = 2_000;
  const done = await batch(list(60), { engines: ["a.web", "b.web"], maxSpend: 5, out: "paid" });
  assert.deepEqual([sizes(), done.charged, api.charged], [[100, 20], "1.2", 1_200_000]);
});

test("a platform that returned nothing has no pages that are gone", async () => {
  const first = await batch(["one"], { samples: 2, maxSpend: 1 });
  api.down = new Set(["j2", "j3"]);
  const done = await client().again(first.folder);
  assert.deepEqual(done.changes.map((each) => [each.changed, each.pages_used_before, each.pages_used_after]), [["unknown", null, null]]);
  assert.deepEqual(rowsOf(done.folder, "compare-pages.csv"), []);
  assert.match(done.summary, /0 gone/);
});

test("totals use the answers that were read or say why there are none", async () => {
  const first = await batch(["one"], { samples: 2, maxSpend: 1 });
  api.unread = new Set(["j1-0", "j2-0"]);
  let done = await client().again(first.folder);
  assert.deepEqual([...new Set(rowsOf(done.folder, "compare-names.csv").map((row) => row.name))], ["Acme"]);
  api.unread = new Set(["j1-0", "j2-0", "j1-1", "j2-1"]);
  done = await client().again(first.folder);
  assert.deepEqual(rowsOf(done.folder, "compare-names.csv"), []);
  assert.ok(done.summary.includes("There are no totals: who the answers recommend could not be read"));
});

test("a long wait is announced", async () => {
  api.busy = { "POST answers": { code: "rate_limited", message: "Too many failures today", message_zh: "今天失败太多", charged: false, retry: "yes", retry_after_seconds: 7200 } };
  const real = globalThis.setTimeout, slept = [];
  globalThis.setTimeout = (call, ms, ...rest) => (slept.push(ms), real(call, Math.min(ms, 1), ...rest));
  try {
    const patient = new AskCrawl({ apiKey: "ac_test", baseUrl, maxRetries: 1 });
    assert.equal((await patient.batch({ questions: ["one"], engines: "a.web", maxSpend: 1, onProgress: (line) => lines.push(line) })).charged, "0.01");
    assert.equal(patient.onWait, null);
  } finally {
    globalThis.setTimeout = real;
  }
  assert.ok(slept.includes(7_200_000));
  const told = lines.filter((line) => line.includes("Too many failures today"));
  assert.equal(told.length, 1);
  assert.match(told[0], /has to wait until \d\d-\d\d \d\d:\d\d[\s\S]*nothing is charged twice/);
});

test("tables that cannot be read say what to do", async () => {
  for (const [text, pattern] of [[Buffer.from([0xcc, 0xe2, 0x0a, 0xc2, 0xf2]), /CSV UTF-8/], ["name\nx\n", /column called prompt/], ["prompt\n\n", /no questions/]]) await assert.rejects(batch(save(text)), said(pattern));
  await assert.rejects(batch("absent.csv"), said(/No such file/));
});

test("keys are the same in every client", async () => {
  await batch([{ prompt: "敏感肌用什么防晒？", client: "甲" }, "\ufefftwo “quoted”\n"], { engines: ["b.web", "a.web"], samples: 2, maxSpend: 1, country: "US" });
  assert.deepEqual([...api.keys.keys()], ["batch-c1144c31d05cee6981f6793a89af14cdd0c0d7c5", "batch-6d4d64e3ffe4ace64e1bb8e680418680263e0a09"]);
  assert.ok(existsSync("batch-411f04"));
});

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const run = (...args) => new Promise((done) => execFile(process.execPath, [cli, ...args], { env: { ...process.env, ASKCRAWL_API_KEY: "ac_test", ASKCRAWL_BASE_URL: baseUrl } }, (error, out, err) => done({ code: error?.code ?? 0, out, err })));

test("CLI options reach quotes, jobs, exports and again", async () => {
  const path = save("prompt\none\n", "my table.csv");
  const flags = ["--region", "广东", "--country", "CN", "--screenshot", "--thinking", "--tier", "full", "--archive", "--brand", "Mint", "--screenshot-if-mentioned", "--no-fallback", "--no-partial", "--tag", "week", "--wait", "10"];
  const rejected = await run("batch", path, "--engines", "a.web,b.web", "--max-spend", "1", ...flags);
  assert.equal(rejected.code, 1);
  assert.ok(rejected.err.includes("b.web cannot take screenshots (--screenshot)"));
  assert.ok(rejected.err.trim().split("\n").at(-1).startsWith("askcrawl batch 'my table.csv' --engines a.web,b.web"));
  assert.doesNotMatch(rejected.err.trim().split("\n").at(-1), /--screenshot/);
  assert.match((await run("ask", "one", "--engine", "b.web", ...flags)).err, /--quote/);
  const args = ["batch", path, "--engines", "a.web", "--samples", "2", ...flags];
  const quote = await run(...args);
  assert.equal(quote.code, 0);
  assert.ok(quote.err.includes("at most $0.028") && quote.err.includes("screenshots cost at most $0.008"));
  assert.equal(api.jobs.size, 0);
  assert.equal((await run(...args, "--out", "shots", "--max-spend", "1")).code, 0);
  assert.match((await run("batch", "shots", "--region", "浙江")).err, /Options changed/);
  assert.match((await run("batch", path, "--engines", "a.web", "--samples", "2", "--max-spend", "1")).err, /--out NEW_FOLDER/);
  assert.equal((await run("batch", "shots")).code, 0);
  assert.equal((await run("again", "shots")).code, 0);
  assert.equal((await run("ask", "one", "--engine", "a.web", "--samples", "2", "--csv", "ask.csv", ...flags)).code, 0);
  for (const [folder, name] of [["shots", "answers.csv"], [".", "ask.csv"]]) {
    const row = rowsOf(folder, name)[0];
    assert.deepEqual([row.screenshot_url, row.share_url, row.actual_country, row.actual_region], ["https://example.org/shot", "https://example.org/share", "CN", "广州"]);
  }
  assert.equal(api.keys.size, 3);
  for (const { body } of api.keys.values()) assert.deepEqual(body, { prompts: ["one"], engines: ["a.web"], samples: 2, region: "广东", country: "CN", screenshot: true, thinking: true, tier: "full", archive: true, brands: [{ brand: "Mint" }], screenshot_if_mentioned: true, partial: false, fallback: false, tags: ["week"], wait: 10 });
});

test("continue a 0.5.0 folder after a lost receipt", async () => {
  const key = "batch-fca4ef03b10767b5ef710784fe13c46b82c1dbd8", options = { region: "广东", screenshot: true };
  const sent = "2026-12-29T07:35:35Z";
  const order = { client: "", prompts: ["one"], samples: 1, first: 1, key, max_charge: "0.01", sent_at: sent, jobs: [], failed: 0, done: false };
  const saved = { version: 1, id: "524a9a42e442", run: 1, lang: "en", source: "table.csv", engines: ["a.web"], samples: 1, options, lines: 1, rows: [{ client: "", prompt: "one", times: 1 }], previous: null, max_spend: "1", key_id: "k1", started_at: sent, finished_at: null, orders: [order] };
  mkdirSync("prior/raw", { recursive: true });
  writeFileSync("prior/batch.json", JSON.stringify(saved));
  await client().ask({ prompts: ["one"], engines: ["a.web"], maxPrice: "0.01", idempotencyKey: key, ...options });
  assert.equal((await run("batch", "prior", "--max-spend", "1")).code, 0);
  assert.deepEqual([...api.keys.keys()], [key]);
  assert.equal(rowsOf("prior", "answers.csv")[0].actual_region, "广州");
});

test("command line", async () => {
  const path = save("prompt\none\n");
  const asked = ["batch", path, "--engines", "a.web, b.web", "--samples", "2"];
  assert.match((await run(...asked)).out, /Quote only/);
  const over = await run(...asked, "--max-spend", "0.01");
  assert.equal(over.code, 1);
  assert.match(over.err, /Nothing was submitted/);
  assert.equal((await run(...asked, "--max-spend", "1", "--out", "here")).code, 0);
  assert.match((await run("again", "here")).out, /Compared with last time/);
  assert.deepEqual([api.jobs.size, api.charged], [2, 80_000]);
});
