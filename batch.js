// A whole table of questions in one go: split into jobs, continued after a break, written to a folder, asked again later.
//
// Nothing is paid twice, because:
// - every job has a fixed idempotency key, made from the table and saved in batch.json before anything is sent;
// - a job whose number is known is only ever read, never sent again;
// - a job that was sent without a reply is sent again with the same key and body, which returns the first job.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";

const MAX_PROMPTS = 100, MAX_SAMPLES = 100, MAX_ANSWERS = 500; // What one job can hold.
const SMALL = 200, SMALL_JOB = 100; // A batch this small is split the same way on trial credit as after paying, so a lost folder gives the same keys.
const LONG_WAIT = 60; // Seconds. A longer wait is announced.
const JUDGEABLE = 30; // Different answers one question needs on each side before its rate means anything.
const PROMPT_HEADS = ["prompt", "题", "问题"], CLIENT_HEADS = ["client", "客户"];
// Platforms offered as the one to add next, most asked for first.
const NEXT = {
  zh: ["doubao.app", "deepseek.app", "qwen.app", "yuanbao.app", "kimi.app", "baidu.ai_search"],
  en: ["chatgpt.web", "perplexity.web", "gemini.web", "google.ai_overview", "claude.web"],
};
const DEMO_KEY = "ac_DEMO-public-samples-no-charge";
const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));

/** The batch was not started or cannot go on. The message says why, and what was submitted. */
export class BatchError extends Error {
  constructor(message) {
    super(message);
    this.name = "BatchError";
  }
}
// An answer from the API that refuses the request, as opposed to a broken connection.
const refused = (error) => error?.name === "AskCrawlError";

export async function runBatch(client, { questions, engines, samples = 1, maxSpend, out, run = 1, onProgress, ...options }) {
  const path = typeof questions === "string" ? questions : null;
  if (path !== null && existsSync(path) && statSync(path).isDirectory()) {
    const saved = load(path);
    if (client.source === "cli" && Object.entries(options).some(([k, v]) => digest(saved.options[k] ?? null) !== digest(v)))
      throw new BatchError("附加项变了，换用原题表和 --out 新文件夹名另开一批。/ Options changed. Start a new batch with the CSV and --out NEW_FOLDER.");
    return new Runner(client, path, saved, maxSpend, onProgress).go();
  }
  const rows = path === null ? rowsOf(questions ?? []) : readQuestions(path);
  const wanted = [...new Set((Array.isArray(engines) ? engines : [engines ?? ""]).map((each) => each.trim()).filter(Boolean))].sort();
  if (wanted.length === 0) throw new BatchError("Name at least one platform in engines, such as doubao.app or chatgpt.web.");
  for (const [name, value] of [["samples", samples], ["run", run]]) if (!Number.isInteger(value) || value < 1) throw new BatchError(`${name} has to be a whole number, 1 or more.`);
  const plan = merge(rows, samples);
  const id = digest([plan.map((each) => [each.client, each.prompt, each.times]), wanted, options]).slice(0, 12);
  const stem = (path === null ? "batch" : parse(path).name).replace(/[^\p{L}\p{N}_.-]+/gu, "-").replace(/^-+|-+$/g, "") || "batch";
  const folder = out ?? `${stem}-${id.slice(0, 6)}${run > 1 ? `-run-${run}` : ""}`;
  let state = {
    version: 1, id, run, lang: plan.some((each) => /[\u3400-\u9fff]/.test(each.prompt)) ? "zh" : "en", source: path,
    engines: wanted, samples, options, lines: rows.length, rows: plan, previous: null, max_spend: null, key_id: null, started_at: null, finished_at: null, orders: [],
  };
  if (existsSync(join(folder, "batch.json"))) {
    const saved = load(folder);
    if (saved.id !== id || saved.run !== run) {
      throw new BatchError(say(state, `${folder} 里是另一批（题、平台、次数或附加项不一样）。换一个 --out，或者用 askcrawl batch ${quoted(folder)} 接着跑那一批。`,
        `${folder} holds a different batch (other questions, platforms, samples or options). Pick another --out, or continue that one with: askcrawl batch ${quoted(folder)}`));
    }
    state = saved;
  } else if (out === undefined) {
    // An edited table, another order or another client name is a new batch and would be paid in full, so stop before that happens unnoticed.
    for (const [other, old] of batches()) {
      if (old.run !== run || !sameTable(old, state) || !old.orders.some((each) => each.sent_at)) continue;
      if (client.source === "cli" && path && old.samples === samples && digest(old.engines) === digest(wanted) && digest(old.options) !== digest(options))
        throw new BatchError(say(state, `附加项变了，会算新的一批，重新收费。这次没有提交。接着跑上批用 askcrawl batch ${quoted(other)}，另开一批加 --out 新文件夹名。`,
          `Options changed. This would be a new batch, paid in full. Nothing was submitted. Continue with askcrawl batch ${quoted(other)} or add --out NEW_FOLDER.`));
      if (old.orders.every((each) => each.done)) {
        if (digest([old.engines, old.samples, old.options]) !== digest([wanted, samples, options])) continue; // The same table on another platform, for one.
        throw new BatchError(say(state, `这张表用同样的平台和次数跑过了，${dayOf(old.finished_at)} 跑完，结果在 ${other}。现在的题、先后或客户名和那次不一样，会算新的一批，全部重新收费，所以先停下，没有提交。\n看那次的结果，或补没采到的：askcrawl batch ${quoted(other)}\n原样再跑一期：askcrawl again ${quoted(other)}\n只加几道题：把新题单独存一张表。\n要另开一批：加 --out 新文件夹名。`,
          `This table was already run with the same platforms and samples. It finished on ${dayOf(old.finished_at)}: ${other}\nIts questions, their order or the client names differ now, so this would be a new batch, paid in full. Nothing was submitted.\nSee those results or collect what failed: askcrawl batch ${quoted(other)}\nAsk it all again: askcrawl again ${quoted(other)}\nMore questions: put only the new ones in a new table.\nStart a new batch anyway: add --out NEW_FOLDER.`));
      } else {
        throw new BatchError(say(state, `表格、平台或次数改过了，这会算新的一批，要重新收费。上一批还没跑完，在 ${other}。\n接着跑上一批：askcrawl batch ${quoted(other)} --max-spend ${old.max_spend}\n要另开一批：加 --out 新文件夹名。`,
          `The table, platforms or samples changed, so this would be a new batch, paid in full. The last one is not finished: ${other}\nContinue it: askcrawl batch ${quoted(other)} --max-spend ${old.max_spend}\nStart a new one anyway: add --out NEW_FOLDER.`));
      }
    }
  }
  return new Runner(client, folder, state, maxSpend, onProgress).go();
}

/** The batches in this folder, whatever their folders are called. */
function* batches() {
  for (const name of readdirSync(".").sort()) {
    if (!existsSync(join(name, "batch.json"))) continue;
    let state;
    try {
      state = load(name);
    } catch {
      continue;
    }
    if (state && ["source", "run", "rows", "orders"].every((each) => each in state)) yield [name, state]; // Not a batch.json of some other program.
  }
}

/** The same file, however its path was written. Questions given in code have no file: an unfinished batch of them counts, a finished one only with the same questions. */
function sameTable(old, state) {
  if (old.source === null || state.source === null) {
    const questions = ({ rows }) => digest(rows.map((each) => JSON.stringify([each.prompt, each.times])).sort());
    return old.source === state.source && (!old.orders.every((each) => each.done) || questions(old) === questions(state));
  }
  return absolute(old.source) === absolute(state.source);
}
const absolute = (path) => (existsSync(path) ? realpathSync(path) : resolve(path));

export async function runAgain(client, folder, { maxSpend, out, onProgress } = {}) {
  const old = load(folder);
  if (old.orders.length === 0 || !old.orders.every((each) => each.done)) {
    throw new BatchError(say(old, `${folder} 还没跑完，没有新提交。先接着跑：askcrawl batch ${quoted(folder)} --max-spend ${old.max_spend}`,
      `${folder} is not finished, so nothing new was submitted. Continue it first: askcrawl batch ${quoted(folder)} --max-spend ${old.max_spend}`));
  }
  const before = folder.replace(/(?<=.)[/\\]+$/, ""), run = old.run + 1;
  const target = out ?? join(dirname(before), `${basename([".", ".."].includes(basename(before)) ? resolve(before) : before).replace(/-run-\d+$/, "")}-run-${run}`);
  let state;
  if (existsSync(join(target, "batch.json"))) {
    state = load(target);
    if (state.id !== old.id || state.run !== run) throw new BatchError(say(old, `${target} 里是另一批，换一个 --out。`, `${target} holds a different batch. Pick another --out.`));
  } else {
    const orders = old.orders.map((each, at) => orderOf(old.id, run, at, each.client, each.prompts, each.samples, each.first, old.engines, old.options));
    state = { ...old, run, previous: before, max_spend: null, key_id: null, started_at: null, finished_at: null, orders };
  }
  // The last limit was agreed for this very batch, so it still holds unless a new one is given.
  return new Runner(client, target, state, maxSpend ?? state.max_spend ?? old.max_spend, onProgress).go();
}

// ---- the table --------------------------------------------------------------------------------------------------

/** The [client, question] rows of a CSV file in UTF-8. */
function readQuestions(path) {
  let bytes, text;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new BatchError(`找不到 ${path} / No such file: ${path}`);
  }
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new BatchError(`${path} 不是 UTF-8。在 Excel 里另存为“CSV UTF-8（逗号分隔）”再试。/ ${path} is not UTF-8. In Excel, save it as “CSV UTF-8 (Comma delimited)”.`);
  }
  const [heads = [], ...body] = parseCsv(text);
  const names = heads.map((each) => each.trim().toLowerCase());
  const asked = names.findIndex((each) => PROMPT_HEADS.includes(each)), owner = names.findIndex((each) => CLIENT_HEADS.includes(each));
  if (asked < 0) throw new BatchError(`${path} 第一行要有一列叫 prompt（也认“题”“问题”），可以再有一列 client（也认“客户”）。/ The first line of ${path} needs a column called prompt, and can have one called client.`);
  return rowsOf(body.map((row) => ({ prompt: row[asked] ?? "", client: row[owner] ?? "" })));
}

export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inside = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (inside) {
      if (char !== '"') field += char;
      else if (text[at + 1] === '"') { field += '"'; at += 1; }
      else inside = false;
    } else if (char === '"' && field === "") inside = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at + 1] === "\n") at += 1;
      rows.push([...row, field]);
      row = [];
      field = "";
    } else field += char;
  }
  if (field !== "" || row.length > 0) rows.push([...row, field]);
  return rows.filter((each) => each.some((cell) => cell.trim() !== ""));
}

function rowsOf(questions) {
  const rows = questions.map((each) => (typeof each === "string" ? ["", each.trim()] : [String(each.client ?? "").trim(), String(each.prompt ?? "").trim()])).filter(([, prompt]) => prompt);
  if (rows.length === 0) throw new BatchError("没有题目。/ There are no questions.");
  return rows;
}

function merge(rows, samples) {
  const found = new Map();
  for (const [client, prompt] of rows) {
    const key = JSON.stringify([client, prompt]);
    if (found.has(key)) found.get(key).times += samples;
    else found.set(key, { client, prompt, times: samples });
  }
  return [...found.values()];
}

/** Jobs within the limits, one client each, so that every charge belongs to one client. */
function split(state, limit) {
  const engines = state.engines.length, orders = [], groups = new Map();
  if (sum(state.rows.map((each) => each.times)) * engines <= SMALL) limit = Math.min(limit, SMALL_JOB);
  for (const { client, prompt, times } of state.rows) {
    const key = JSON.stringify([client, times]);
    if (!groups.has(key)) groups.set(key, { client, times, prompts: [] });
    groups.get(key).prompts.push(prompt);
  }
  for (const { client, times, prompts } of groups.values()) {
    for (let first = 1; first <= times;) {
      const samples = Math.min(times - first + 1, MAX_SAMPLES, Math.floor(limit / engines));
      const size = Math.min(MAX_PROMPTS, Math.floor(limit / (engines * samples)));
      for (let at = 0; at < prompts.length; at += size) orders.push(orderOf(state.id, state.run, orders.length, client, prompts.slice(at, at + size), samples, first, state.engines, state.options));
      first += samples;
    }
  }
  return orders;
}

const orderOf = (id, run, at, client, prompts, samples, first, engines, options) => ({
  client, prompts, samples, first, key: `batch-${digest([id, run, at, prompts, samples, engines, options]).slice(0, 40)}`, max_charge: null, sent_at: null, jobs: [], failed: 0, done: false,
});

// Object keys are sorted, so the same options give the same key in any order.
const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);
const digest = (value) => createHash("sha256").update(JSON.stringify(sorted(value))).digest("hex");

// ---- running it -------------------------------------------------------------------------------------------------

class Runner {
  constructor(client, folder, state, maxSpend, onProgress) {
    this.client = client;
    this.folder = folder;
    this.state = state;
    this.note = onProgress ?? (() => {});
    this.demo = client.apiKey === DEMO_KEY;
    this.limit = maxSpend === undefined || maxSpend === null || this.demo ? null : limitOf(maxSpend);
    this.retried = new Set();
    this.reused = 0;
    this.short = 0; // What the limit left out: its cost and its number of answers.
    this.skipped = 0;
    this.locked = false;
  }

  say(zh, en) {
    return say(this.state, zh, en);
  }

  waiting(seconds, error) {
    if (seconds < LONG_WAIT) return;
    const at = new Date(Date.now() + seconds * 1000), two = (value) => String(value).padStart(2, "0"), until = `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`, why = error.payload.message ?? error.code;
    this.note(this.say(`${error.payload.message_zh ?? why}。要等到 ${until} 才能接着提交，这边会一直等。可以先停下（Ctrl+C），到点再运行同一条命令，会接着跑，不会重复收费。`,
      `${why}. The next request has to wait until ${until}, and this keeps waiting. You can stop it (Ctrl+C) and run the same command then: it continues, and nothing is charged twice.`));
  }

  async go() {
    const before = this.client.onWait;
    this.client.onWait = (seconds, error) => this.waiting(seconds, error);
    try {
      return await this.run();
    } finally {
      this.client.onWait = before;
    }
  }

  async run() {
    if (existsSync(join(this.folder, "batch.json"))) {
      this.lock();
      this.state = load(this.folder); // Another run may have moved on since it was read.
    }
    try {
      return await this.work();
    } catch (error) {
      // Hand over what has been collected and paid for so far.
      const answers = this.locked ? answersIn(this.folder, this.state) : [];
      if (answers.length > 0) {
        this.tables(answers);
        this.note(this.say(`已经取回的 ${thousands(answers.length)} 条先写进了 ${this.folder}`, `The ${thousands(answers.length)} answers collected so far are in ${this.folder}`));
      }
      throw error;
    } finally {
      if (this.locked) unlinkSync(join(this.folder, "lock"));
    }
  }

  /** One run per folder at a time: two would each count only their own spending against the limit. */
  lock() {
    const path = join(this.folder, "lock");
    mkdirSync(this.folder, { recursive: true });
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const pid = readFileSync(path, "utf8").trim();
      if (/^\d+$/.test(pid) && Number(pid) !== process.pid && alive(Number(pid))) {
        throw new BatchError(this.say(`另一个进程（${pid}）正在跑 ${this.folder}，等它跑完。要是确定没有，删掉 ${path} 再试。`, `Another process (${pid}) is running ${this.folder}. Wait for it, or delete ${path} if you are sure it is not.`));
      }
      writeFileSync(path, String(process.pid)); // Left by a run that was killed.
    }
    this.locked = true;
  }

  async work() {
    const { state } = this, account = this.demo ? {} : await this.client.account(), jobs = account.jobs ?? {};
    const internal = Object.hasOwn(account.key ?? {}, "internal_budget"), have = this.demo ? 0 : spendable(account);
    this.retryBudget = internal ? (have ?? 0) : null;
    if (state.orders.length === 0) state.orders = split(state, Math.min(MAX_ANSWERS, jobs.max_open_answers || MAX_ANSWERS));
    const { orders } = state, keyId = account.key?.id ?? null, any = orders.some((each) => each.jobs.length > 0);
    if (state.key_id !== null && state.key_id !== keyId && orders.some((each) => each.sent_at && each.jobs.length === 0) && !(await this.sameAccount())) {
      throw new BatchError(this.say("有一单发出去了还没收到回执，要用当时那把 Key 接着跑，换到别的账户会重复收费。没有提交新的。\n那把 Key 不能用了、新 Key 又确定是同一个账户的，加 --out 新文件夹名再跑原来的命令：同一个账户里，同样的单不会收两次钱。",
        "One job was sent and its receipt never arrived. Continue with the API key you used then: another account would pay for it twice. Nothing new was submitted.\nIf that key is gone and the new one belongs to the same account, run the original command with --out NEW_FOLDER: within one account the same job is never charged twice."));
    }
    const already = orders.every((each) => each.done);
    for (const each of orders) {
      if (each.jobs.length > 0 && !each.done) await this.refresh(each);
      else if (each.failed > 0 && this.limit !== null) {
        try {
          await this.refresh(each);
        } catch (error) {
          if (!refused(error)) throw error;
          this.retried.add(each.key); // Too old to collect again. The saved answers are still here.
        }
      }
    }

    const planned = sum(orders.map((each) => this.size(each))), unsent = orders.filter((each) => each.jobs.length === 0);
    let blocked = null;
    try {
      // A job that was sent keeps its price: it may already exist, and its platform may be down by now.
      await this.quote(unsent.filter((each) => !each.sent_at));
    } catch (error) {
      if (!refused(error) || !any) throw error;
      blocked = error;
    }
    const total = blocked ? 0 : this.committed();
    const result = { folder: this.folder, submitted: false, planned, orders: orders.length, maxCharge: usd(total), charged: "0", chargedByClient: {}, answers: [], missing: [], next: {}, needsMaxSpend: null, runsLeft: null, changes: [], summary: "" };
    if (!blocked) this.announce(planned, total, already);
    const sentBefore = orders.filter((each) => each.sent_at).length;
    if (unsent.length > 0 && this.limit === null && !blocked && sentBefore > 0) {
      await this.collect(0, []); // Read what is already paid for, submit nothing.
      const answers = answersIn(this.folder, state), { byClient, charged } = this.tables(answers), lost = orders.filter((each) => each.sent_at && each.jobs.length === 0).length;
      Object.assign(result, { answers, charged: usd(charged), chargedByClient: Object.fromEntries([...byClient].map(([name, row]) => [name, usd(row.charged)])), missing: answers.filter((each) => each.status !== "answered") });
      result.summary = this.say(
        `这次没有新提交。之前已提交 ${sentBefore} 单，已收 $${usd(charged)}${lost > 0 ? `；其中 ${lost} 单没收到回执，收没收费要接着跑才知道` : ""}。已经取回的 ${thousands(answers.length)} 条在 ${this.folder}\n接着跑完就加上 --max-spend ${usd(total)}（整批的上限，已收的算在里面）`,
        `Nothing new was submitted this time. ${sentBefore} job(s) were submitted earlier and $${usd(charged)} was charged${lost > 0 ? `; ${lost} of them never got a receipt, and only continuing shows whether they were charged` : ""}. The ${thousands(answers.length)} answers collected so far are in ${this.folder}\nTo finish the batch, add --max-spend ${usd(total)} (for the whole batch, including what was charged)`);
      return result;
    }
    if (unsent.length > 0 && this.limit === null && !blocked) {
      result.summary = this.say(
        `只报价，没有提交，没有收费。${this.demo ? "要自己的 Key 才能跑：https://www.askcrawl.com/console/keys/" : `要跑就加上 --max-spend ${usd(total)}`}`,
        `Quote only. Nothing was submitted or charged. ${this.demo ? "Running it needs your own key: https://www.askcrawl.com/console/keys/" : `To run it, add --max-spend ${usd(total)}`}`);
      return result;
    }
    if (unsent.length > 0 && !blocked) {
      const sent = orders.filter((each) => each.sent_at).length;
      const before = sent > 0 ? this.say(`之前提交的 ${sent} 单不受影响，这次没有提交新的。`, `The ${sent} job(s) submitted earlier are not affected. Nothing new was submitted.`) : this.say("一单都没有提交。", "Nothing was submitted.");
      // A job sent without a receipt may already be held. Do not count it twice.
      const need = sum(unsent.filter((each) => !each.sent_at).map((each) => micros(each.max_charge)));
      if (total > this.limit) {
        blocked = new BatchError(this.say(`最多要 $${usd(total)}，超过上限 $${usd(this.limit)}，差 $${usd(total - this.limit)}。${before}`, `This could cost $${usd(total)}, which is $${usd(total - this.limit)} over your limit of $${usd(this.limit)}. ${before}`));
      } else if (have === null) {
        blocked = new BatchError(this.say(`这把 Key 的预算暂不可用。${before}`, `This key's budget is unavailable. ${before}`));
      } else if (internal && need > have) {
        blocked = new BatchError(this.say(`最多要 $${usd(need)}，这把 Key 剩余额度 $${usd(have)}，差 $${usd(need - have)}。${before}`,
          `This needs up to $${usd(need)} and the remaining key allowance is $${usd(have)}: $${usd(need - have)} short. ${before}`));
      } else if (need > have) {
        blocked = new BatchError(this.say(`最多要 $${usd(need)}，这把 Key 现在能用 $${usd(have)}，差 $${usd(need - have)}。${before}充值：https://www.askcrawl.com/zh/console/billing/`,
          `This needs up to $${usd(need)} and this key can spend $${usd(have)} now: $${usd(need - have)} short. ${before} Top up: https://www.askcrawl.com/console/billing/`));
      }
    }
    if (blocked) {
      if (any) {
        this.limit = null; // Read what is already paid for, submit nothing.
        await this.collect(0, []);
      }
      throw blocked;
    }
    if (this.limit !== null) state.max_spend = usd(this.limit);
    state.key_id = keyId;
    state.started_at ??= now();
    if (!this.locked) {
      this.lock();
      if (existsSync(join(this.folder, "batch.json"))) throw new BatchError(this.say(`另一个进程刚在 ${this.folder} 开始跑这一批，这次没有提交。`, `Another process has just started this batch in ${this.folder}. Nothing was submitted here.`));
    }
    this.save();
    const ours = sum(orders.map((each) => each.jobs.at(-1)?.pending ?? 0));
    await this.collect(Math.max(1, (jobs.max_open_answers || MAX_ANSWERS) - Math.max(0, (jobs.open_answers ?? 0) - ours)), unsent);
    state.finished_at ??= now();
    this.save();
    return this.finish(result);
  }

  /** Whether this key can read a job of the batch. */
  async sameAccount() {
    const known = this.state.orders.flatMap((each) => each.jobs)[0];
    try {
      return known !== undefined && Boolean(await this.client.job(known.id));
    } catch (error) {
      if (!refused(error)) throw error;
      return false;
    }
  }

  announce(planned, total, already) {
    const { state } = this, { orders, rows } = state, clients = new Set(rows.map((each) => each.client)).size, merged = state.lines - rows.length;
    if (merged > 0) this.note(this.say(`有 ${merged} 行和前面的题一样，合并成了重复次数：${state.lines} 行 → ${rows.length} 道题。`, `${merged} line(s) repeat an earlier question and became extra runs of it: ${state.lines} lines → ${rows.length} questions.`));
    const owners = clients > 1 ? this.say(`，${clients} 个客户`, `, ${clients} clients`) : "";
    this.note(this.say(`一共 ${thousands(planned)} 条回答（${rows.length} 道题 × ${state.engines.length} 个平台${owners}），分 ${orders.length} 单，整批最多 $${usd(total)}。`,
      `${thousands(planned)} answers (${rows.length} questions × ${state.engines.length} platform(s)${owners}) in ${orders.length} job(s), at most $${usd(total)} in all.`));
    if (this.client.source === "cli" && Object.keys(state.options).length) this.note(optionSummary(state.options));
    if (this.screenshots !== null) this.note(this.say(`其中截图最多 $${usd(this.screenshots)}。`, `Of that, screenshots cost at most $${usd(this.screenshots)}.`));
    if (already) {
      const failed = sum(orders.map((each) => each.failed)), day = dayOf(state.finished_at);
      this.note(failed === 0 || this.limit === null
        ? this.say(`这批 ${day} 已经跑完了，直接用存好的结果，不会再收一次钱。`, `This batch finished on ${day}. These are its saved results; it is not charged again.`)
        : this.say(`这批 ${day} 已经跑完了，这次只补没采到的 ${failed} 条，别的不再收钱。`, `This batch finished on ${day}. Only the ${failed} answer(s) that failed are collected now; the rest is not charged again.`));
    } else if (orders.some((each) => each.sent_at)) {
      const done = orders.filter((each) => each.done).length, waiting = orders.filter((each) => each.jobs.length === 0).length;
      this.note(this.say(`接着上次跑：${done} 单已经取完，${orders.length - done - waiting} 单在跑，${waiting} 单待提交。`, `Continuing: ${done} job(s) finished, ${orders.length - done - waiting} running, ${waiting} to submit.`));
    }
  }

  body(order) {
    return { prompts: order.prompts, engines: this.state.engines, samples: order.samples, ...this.state.options };
  }

  size(order) {
    return order.prompts.length * this.state.engines.length * order.samples;
  }

  async quote(orders) {
    const down = new Set(), repeats = new Map();
    this.screenshots = this.client.source === "cli" && this.state.options.screenshot && !this.state.orders.some((each) => each.sent_at) ? 0 : null;
    for (const each of orders) {
      const quote = await this.client.quote(this.body(each));
      each.max_charge = quote.max_charge;
      if (this.screenshots !== null) this.screenshots += await screenshotCost(this.client, this.body(each), quote);
      for (const engine of quote.unavailable_engines ?? []) down.add(engine);
      for (const one of quote.repeat_notes ?? []) repeats.set(one.engine, this.say(one.message_zh, one.message));
    }
    const names = [...down].sort();
    if (names.length > 0) this.note(this.say(`${names.join("、")} 现在不能用，这部分会记成没采到，不收费；恢复后再运行同一条命令就能补。`, `${names.join(", ")}: not available now. Those answers are recorded as not collected and are free; run the same command later to fill them in.`));
    for (const text of repeats.values()) this.note(text);
  }

  /** The most this batch can still cost: settled jobs at their charge, everything else at its maximum. */
  committed() {
    return sum(this.state.orders.flatMap((each) => (each.jobs.length > 0 ? each.jobs.map((job) => micros(job.pending > 0 ? job.max_charge : job.charged)) : [micros(each.max_charge)])));
  }

  save() {
    write(join(this.folder, "batch.json"), JSON.stringify(this.state, null, 1));
  }

  /** Read the jobs again, with any retry whose receipt was lost. */
  async refresh(order) {
    const first = await this.client.job(order.jobs[0].id), ids = [first.id, ...(first.retry_job_ids ?? [])], found = [seen(first)];
    for (const id of ids.slice(1)) found.push(seen(await this.client.job(id)));
    if (ids.join() !== order.jobs.map((each) => each.id).join()) order.done = false;
    order.jobs = found;
  }

  async collect(room, unsent) {
    const { orders } = this.state, whole = sum(orders.map((each) => this.size(each)));
    for (const each of orders) if (each.done && each.failed > 0) await this.retry(each);
    const queue = [...unsent];
    for (let last = ""; ;) {
      const active = orders.filter((each) => each.jobs.length > 0 && !each.done);
      while (queue.length > 0 && (active.length === 0 || sum(active.map((each) => each.jobs.at(-1).pending)) + this.size(queue[0]) <= room)) {
        if (!(await this.send(queue[0], active.length > 0))) break;
        active.push(queue.shift());
      }
      if (active.length === 0) return;
      let pause = Infinity;
      for (const each of active) pause = Math.min(pause, await this.check(each));
      const back = sum(orders.filter((each) => each.done).map((each) => this.size(each))) + sum(active.filter((each) => !each.done).map((each) => this.size(each) - each.jobs.at(-1).pending));
      const text = this.say(`已提交 ${orders.filter((each) => each.jobs.length > 0).length}/${orders.length} 单，回来 ${thousands(back)}/${thousands(whole)} 条`, `${orders.filter((each) => each.jobs.length > 0).length}/${orders.length} job(s) submitted, ${thousands(back)}/${thousands(whole)} answers back`);
      if (text !== last) this.note((last = text));
      await sleep(pause);
    }
  }

  async send(order, others) {
    const before = order.sent_at;
    order.sent_at = before ?? now();
    this.save(); // Written first: after a crash this job is known to have been sent.
    let job;
    try {
      job = await this.client.ask({ ...this.body(order), maxPrice: order.max_charge, idempotencyKey: order.key });
    } catch (error) {
      if (!refused(error)) throw error;
      // Too dear means no such job exists yet, so the next run may quote it afresh. The key stays the same either way.
      if (error.charged === false && (before === null || error.code === "max_price_exceeded")) {
        order.sent_at = null;
        this.save();
      }
      if (error.code === "job_limit_exceeded" && others) return false; // Room comes back when an earlier job ends.
      throw error;
    }
    order.jobs = [seen(job)];
    this.save();
    if (before === null && job.counts.pending === 0) this.reused += 1; // A new job has everything pending: this one ran before.
    return true;
  }

  /** One look at a running job. Returns how long to wait before the next one. */
  async check(order) {
    const job = await this.client.job(order.jobs.at(-1).id);
    order.jobs[order.jobs.length - 1] = seen(job);
    if (job.counts.pending > 0) return job.retry_after_seconds || 15;
    if (order.jobs.length === 1 && job.retry_job_ids?.length > 0) {
      await this.refresh(order); // Collected again by an earlier run, whose receipt or folder was lost.
      return 0;
    }
    if (job.counts.failed > 0 && (await this.retry(order))) return 0;
    const answers = [], [{ id }] = order.jobs;
    for await (const each of this.client.answers(id, { includeRetries: order.jobs.length > 1 })) answers.push(each);
    if (answers.length !== this.size(order) || answers.some((each) => each.status === "pending")) {
      throw new BatchError(this.say(`任务 ${id} 应该有 ${this.size(order)} 条，取回来 ${answers.length} 条。没有新提交，稍后再运行同一条命令。`, `Job ${id} should have ${this.size(order)} answers and ${answers.length} came back. Nothing new was submitted; run the same command again later.`));
    }
    order.failed = answers.filter((each) => each.status === "failed").length;
    write(rawFile(this.folder, this.state.orders.indexOf(order)), JSON.stringify(answers));
    order.done = true;
    this.save();
    return 0;
  }

  /** Collect only what failed, once per run of the command and within the limit. A failed answer was not charged. */
  async retry(order) {
    if (this.limit === null || this.retryBudget === 0 || this.retried.has(order.key)) return false;
    this.retried.add(order.key);
    let job;
    try {
      const quote = await this.client.quoteRetry(order.jobs[0].id);
      if (!quote.quote_id) return false;
      if (this.retryBudget !== null && micros(quote.max_charge) > this.retryBudget) return false;
      if (this.committed() + micros(quote.max_charge) > this.limit) {
        this.short += micros(quote.max_charge);
        this.skipped += order.jobs.at(-1).failed;
        return false;
      }
      order.done = false;
      this.save(); // Written first, so that a crash right after sending is noticed.
      job = await this.client.retry(order.jobs[0].id, quote.quote_id, { maxPrice: quote.max_charge });
    } catch (error) {
      if (!refused(error) || error.charged !== false) throw error;
      const known = order.jobs.length;
      await this.refresh(order); // A resend can be refused although the first one got through.
      if (order.jobs.length > known) {
        this.save();
        return true;
      }
      const why = error.payload.message ?? error.code;
      this.note(this.say(`没采到的这次补不了：${why}`, `What failed cannot be collected again now: ${why}`));
      return false;
    }
    order.jobs.push(seen(job));
    this.save();
    return true;
  }

  // ---- the folder -----------------------------------------------------------------------------------------------

  async finish(result) {
    const { state } = this, answers = answersIn(this.folder, state);
    const { byClient, charged } = this.tables(answers, await screenshots(this.client, answers, this.note));
    Object.assign(result, { submitted: true, answers, charged: usd(charged), chargedByClient: Object.fromEntries([...byClient].map(([name, row]) => [name, usd(row.charged)])), missing: answers.filter((each) => each.status !== "answered") });
    const counts = statuses(answers);
    const lines = [this.say(`跑完了：${thousands(answers.length)} 条里 ${thousands(counts.answered)} 条有回答，花了 $${usd(charged)}。`, `Done: ${thousands(counts.answered)} of ${thousands(answers.length)} answered, $${usd(charged)} charged.`)];
    if (this.reused > 0) lines.push(this.say(`其中 ${this.reused} 单以前就跑过，取回的是当时的回答，没有再收钱。要新的回答，${state.previous ? "用下面的 again" : `加 --run ${state.run + 1}`}。`, `${this.reused} of the jobs had run before: these are the answers from then, not charged again. For new answers ${state.previous ? "use the again command below" : `add --run ${state.run + 1}`}.`));
    if (byClient.size > 1) for (const [name, row] of byClient) lines.push(`  ${name || this.say("（没写客户）", "(no client)")}  $${usd(row.charged)}`);
    if (this.skipped > 0) {
      const need = (result.needsMaxSpend = usd(this.committed() + this.short));
      lines.push(this.say(`${counts.failed} 条没采到，没收费，见 missing.csv。其中 ${this.skipped} 条这次没去补：补上整批最多到 $${need}，超过上限 $${usd(this.limit)}。要补就运行同一条命令，改成 --max-spend ${need}`,
        `${counts.failed} could not be collected and were not charged: see missing.csv. ${this.skipped} of them were not tried again: with them the batch could cost $${need}, over your limit of $${usd(this.limit)}. To collect them, run the same command with --max-spend ${need}`));
    } else if (counts.failed > 0) lines.push(this.say(`${counts.failed} 条没采到，没收费，见 missing.csv。再运行同一条命令，只补这几条。`, `${counts.failed} could not be collected and were not charged: see missing.csv. Run the same command again to collect only those.`));
    if (counts.refused + counts.no_answer > 0) lines.push(this.say(`${counts.refused} 条拒答、${counts.no_answer} 条没出现 AI 回答，照常收费，不会自动补，也在 missing.csv。`, `${counts.refused} refused and ${counts.no_answer} showed no AI answer. These are charged, are not asked again, and are in missing.csv too.`));
    lines.push(this.say(`结果在 ${this.folder}`, `Results: ${this.folder}`));
    if (state.previous) lines.push(...(await this.compare(result)));
    lines.push(...(await this.whatNext(result)));
    result.summary = lines.join("\n");
    return result;
  }

  tables(answers, links) {
    const byClient = new Map();
    for (const order of this.state.orders) {
      const row = byClient.get(order.client) ?? { jobs: 0, charged: 0 };
      byClient.set(order.client, row);
      row.jobs += order.jobs.length;
      row.charged += sum(order.jobs.map((job) => micros(job.charged)));
    }
    const charged = sum([...byClient.values()].map((each) => each.charged));
    const save = (name, columns, rows) => write(join(this.folder, name), table(columns, rows));
    const key = (each) => [each.client, each.prompt, each.engine, each.sample], cards = (each) => each.citations ?? [];
    const urls = (each, use) => cards(each).filter((source) => useOf(source) === use).map((source) => source.url).join("\n");
    save("answers.csv", ["client", "prompt", "engine", "sample", "status", "text", "sources_used", "sources_listed", "sources_unknown", "captured_at", "answer_id", "job_id", ...extraColumns],
      answers.map((each) => [...key(each), each.status, each.text, urls(each, "used"), urls(each, "listed"), urls(each, "unknown"), each.evidence?.captured_at, each.id, each.job_id, ...extraValues(each, links)]));
    save("sources.csv", ["client", "prompt", "engine", "sample", "use", "position", "title", "domain", "url", "answer_id"],
      answers.flatMap((each) => cards(each).map((source) => [...key(each), useOf(source), source.position, source.title, source.domain, source.url, each.id])));
    const searches = answers.flatMap((each) => (each.search_queries ?? []).map((query, at) => [...key(each), at + 1, query, each.id]));
    if (searches.length > 0) save("searches.csv", ["client", "prompt", "engine", "sample", "position", "search_query", "answer_id"], searches);
    save("missing.csv", ["client", "prompt", "engine", "sample", "status", "charged", "failure_reason", "answer_id"],
      answers.filter((each) => each.status !== "answered").map((each) => [...key(each), each.status, each.status === "failed" ? "no" : "yes", each.failure_reason, each.id]));
    const line = (name, list, jobs, amount) => {
      const { answered, no_answer, refused: declined, failed } = statuses(list);
      return [name, list.length, answered, no_answer, declined, failed, jobs, usd(amount)];
    };
    save("costs.csv", ["client", "answers", "answered", "no_answer", "refused", "failed", "jobs", "charged_usd"], [
      ...[...byClient].map(([name, row]) => line(name, answers.filter((each) => each.client === name), row.jobs, row.charged)),
      line(this.say("合计", "TOTAL"), answers, sum([...byClient.values()].map((each) => each.jobs)), charged),
    ]);
    return { byClient, charged };
  }

  async whatNext(result) {
    const { state } = this, lines = [];
    const sources = `askcrawl sources ${quoted(this.folder)}`;
    result.next.sources = { command: sources };
    lines.push("", this.say("还原这批来源要多少钱？免费报价：", "What would it cost to look up the original posts? Free quote:"), `  ${sources}`);
    try {
      let again = 0;
      for (const each of state.orders) again += micros((await this.client.quote(this.body(each))).max_charge);
      const command = `askcrawl again ${quoted(this.folder)} --max-spend ${usd(again)}`;
      result.next.again = { command, maxCharge: usd(again) };
      lines.push("", this.say(`原样再跑一次，看有什么变化（最多 $${usd(again)}）：`, `Ask it all again and see what changed (at most $${usd(again)}):`), `  ${command}`);
      const added = Object.keys(state.options).length > 0 || !state.source || !existsSync(state.source) ? null : await this.another();
      if (added) {
        const [engine, cost] = added, adding = `askcrawl batch ${quoted(state.source)} --engines ${engine} --samples ${state.samples} --max-spend ${usd(cost)}`;
        result.next.add = { command: adding, maxCharge: usd(cost), engine };
        lines.push(this.say(`同一批题再加一个平台 ${engine}（最多 $${usd(cost)}）：`, `The same questions on one more platform, ${engine} (at most $${usd(cost)}):`), `  ${adding}`,
          this.say("  加题：把新题单独存一张表再跑，只付新题的钱。", "  More questions: put only the new ones in a new table, and pay only for those."));
      }
      const have = spendable(await this.client.account());
      if (again > 0 && have !== null) {
        result.runsLeft = Math.floor(have / again);
        lines.push(result.runsLeft > 0 ? this.say(`这把 Key 剩余额度 $${usd(have)}，够原样再跑 ${result.runsLeft} 次。`, `This key has $${usd(have)} available, enough for ${result.runsLeft} more run(s).`)
          : this.say(`这把 Key 剩余额度 $${usd(have)}，再跑一次还差 $${usd(again - have)}。`, `This key has $${usd(have)} available, $${usd(again - have)} short of another run.`));
      }
    } catch (error) {
      if (!refused(error) && !offline(error)) throw error;
      lines.push(this.say("下一批的报价这次没拿到，结果不受影响。", "The quote for the next batch could not be fetched. The results are not affected."));
    }
    return lines;
  }

  async another() {
    const { state } = this;
    for (const engine of NEXT[state.lang]) {
      if (state.engines.includes(engine)) continue;
      try {
        let cost = 0;
        for (const each of split({ ...state, engines: [engine] }, MAX_ANSWERS)) cost += micros((await this.client.quote({ prompts: each.prompts, engines: [engine], samples: each.samples })).max_charge);
        return [engine, cost];
      } catch (error) {
        if (!refused(error)) throw error; // Refused: not available, or not on trial credit.
      }
    }
    return null;
  }

  // ---- two runs side by side ------------------------------------------------------------------------------------

  async compare(result) {
    const { state } = this, earlier = state.previous;
    if (!existsSync(join(earlier, "batch.json"))) return [this.say(`上一期的文件夹 ${earlier} 不在了，这次没法对比。`, `The earlier folder ${earlier} is gone, so there is nothing to compare with.`)];
    const old = load(earlier);
    this.note(this.say("正在认每条回答推荐了谁（免费）……", "Reading who each answer recommends (free)…"));
    const sides = [answersIn(earlier, old), result.answers], names = await namesIn(this.client, sides);
    const cells = sides.map((side) => groupBy(side, (each) => JSON.stringify([each.client, each.prompt, each.engine])));
    const pages = [];
    for (const key of cells[1].keys()) {
      const cell = JSON.parse(key), good = cells.map((side) => (side.get(key) ?? []).filter((each) => each.status === "answered"));
      const said = good.map((side) => names.count(side)), leaders = said.map((each) => leading(each ?? new Map()));
      const same = leaders[0].some((each) => leaders[1].includes(each)) || leaders[0].length + leaders[1].length === 0;
      const different = Math.min(...good.map((side) => new Set(side.map((each) => (each.text ?? "").trim().replace(/\s+/g, " "))).size));
      // A side without answers has no pages to compare: that is not the same as pages that are gone.
      const whole = good.every((side) => side.length > 0), found = good.map((side) => (whole ? pagesIn(side) : new Map())), used = found.map((side) => [...side].filter(([, row]) => row.used > 0).map(([page]) => page));
      result.changes.push({
        client: cell[0], prompt: cell[1], engine: cell[2], changed: good.some((side) => side.length === 0) || said.includes(null) ? "unknown" : same ? "no" : "yes",
        before: names.show(said[0], good[0].length), after: names.show(said[1], good[1].length), answers_before: good[0].length, answers_after: good[1].length,
        // One question asked in two batches is never called a real change, however many samples: batches differ by themselves.
        verdict: different < JUDGEABLE ? "not_enough" : "single_prompt",
        pages_used_before: whole ? used[0].length : null, pages_used_after: whole ? used[1].length : null, pages_used_both: whole ? used[0].filter((page) => used[1].includes(page)).length : null,
      });
      for (const page of new Set([...found[0].keys(), ...found[1].keys()])) {
        const rows = found.map((side) => side.get(page) ?? { title: null, used: 0, listed: 0, unknown: 0 });
        const where = found.every((side) => side.has(page)) ? "both" : found[0].has(page) ? "gone" : "new";
        pages.push([...cell, where, rows[1].title ?? rows[0].title, page, ...rows.flatMap((row) => [row.used, row.listed, row.unknown])]);
      }
    }
    const save = (name, columns, rows) => write(join(this.folder, name), table(columns, rows));
    const columns = ["client", "prompt", "engine", "changed", "before", "after", "answers_before", "answers_after", "verdict", "pages_used_before", "pages_used_after", "pages_used_both"];
    save("compare-questions.csv", columns, result.changes.map((each) => columns.map((name) => each[name])));
    save("compare-pages.csv", ["client", "prompt", "engine", "change", "title", "url", "before_used", "before_listed", "before_unknown", "after_used", "after_listed", "after_unknown"], pages);
    const { rows: overall, refusals } = await this.overall(old, sides, names);
    save("compare-names.csv", ["client", "name", "engine", "before", "after", "answers_before", "answers_after", "verdict"], overall);

    const moved = result.changes.filter((each) => each.changed === "yes"), unknown = result.changes.filter((each) => each.changed === "unknown").length, nobody = this.say("没推荐谁", "nobody");
    const days = `${dayOf(old.finished_at)} → ${dayOf(state.finished_at)}`;
    const lines = ["", this.say(`和上次比（${days}）：${result.changes.length} 组“题 × 平台”里，${moved.length} 组换了推荐对象${unknown > 0 ? `，${unknown} 组缺回答或没认出来，比不了` : ""}。`,
      `Compared with last time (${days}): ${moved.length} of ${result.changes.length} question and platform pairs changed who comes first${unknown > 0 ? `; ${unknown} could not be compared` : ""}.`)];
    for (const each of moved.slice(0, 10)) lines.push(`  ${[...each.prompt].slice(0, 40).join("")} · ${each.engine}${each.client ? ` · ${each.client}` : ""}\n    ${each.before || nobody} → ${each.after || nobody}`);
    if (moved.length > 10) lines.push(this.say(`  还有 ${moved.length - 10} 组，见 compare-questions.csv`, `  ${moved.length - 10} more in compare-questions.csv`));
    if (moved.length > 0) lines.push(this.say("  单看一道题都说不准：同一道题再问一遍，答案本来就会变。能不能算真变化，看下面合起来的。", "  One question alone proves nothing: asked again, it can answer differently anyway. Look at the totals below."));
    const sure = overall.filter((each) => ["up", "down"].includes(each[7])), few = overall.filter((each) => ["not_enough", "single_prompt"].includes(each[7])).length, level = overall.length - few - sure.length;
    for (const [client, name, engine, was, is, , , verdict] of sure) lines.push(this.say(`  ${verdict === "up" ? "变多了" : "变少了"}：${name} 在 ${engine} 被提到 ${was} → ${is}${client ? `（${client}）` : ""}`, `  ${verdict === "up" ? "More" : "Less"}: ${name} on ${engine}, mentioned in ${was} → ${is}${client ? ` (${client})` : ""}`));
    if (few > 0) lines.push(this.say(`  ${few} 项样本不够，说不准（每个平台至少要 10 道题、两期各 24 份不同的回答）。`, `  ${few} total(s) have too few samples to tell (each platform needs at least 10 questions and 24 different answers in both runs).`));
    if (level > 0) lines.push(this.say(`  ${level} 项样本够，但看不出差别。`, `  ${level} total(s) have enough samples and show no clear difference.`));
    lines.push(...refusals);
    const kind = (name) => pages.filter((each) => each[3] === name && (each[6] > 0 || each[9] > 0)).length;
    lines.push(this.say(`  回答用上的网页：两期都有 ${kind("both")}，这次新出现 ${kind("new")}，这次没了 ${kind("gone")}（compare-pages.csv）。`, `  Pages the answers used: ${kind("both")} in both runs, ${kind("new")} new, ${kind("gone")} gone (compare-pages.csv).`));
    return lines;
  }

  /** How often the five most recommended names are mentioned, per platform. The API decides what counts as a change. */
  async overall(old, sides, names) {
    const rows = [], refusals = [];
    for (const client of new Set(this.state.orders.map((each) => each.client))) {
      const [a, b] = [old, this.state].map((state) => state.orders.filter((each) => each.client === client).flatMap((each) => each.jobs.map((job) => job.id)));
      const total = new Map(), read = sides.map((side) => side.filter((each) => each.client === client && names.has(each)));
      for (const side of read) for (const [name, count] of names.count(side)) total.set(name, (total.get(name) ?? 0) + count);
      if (total.size === 0) { // Say why there is no total instead of leaving it out.
        const any = read.some((side) => side.length > 0);
        refusals.push(this.say(`  ${client || "这批"}没有合起来的对比：${any ? "两期的回答都没推荐谁" : "没认出回答推荐了谁，再运行同一条命令会重新认"}。`,
          `  There are no totals${client ? ` for ${client}` : ""}: ${any ? "no answer in either run recommends anyone" : "who the answers recommend could not be read; run the same command to try again"}.`));
      }
      for (const [name] of ranked(total).slice(0, 5)) {
        let report;
        try {
          report = await this.client.compare({ a, b, brand: name.slice(0, 100), aliases: names.aliases(name) });
        } catch (error) {
          if (!refused(error)) throw error;
          const why = error.payload.message ?? error.code;
          refusals.push(this.say(`  ${client || "这批"}合起来的对比没做成（一次最多比每期 20 单、两期共 5,000 条）：${why}`, `  The totals${client ? ` for ${client}` : ""} could not be compared (at most 20 jobs per run and 5,000 answers in all): ${why}`));
          break;
        }
        for (const row of report.rows) if (row.metric === "mention_rate") rows.push([client, name, row.engine, percent(row.a), percent(row.b), row.a.sample_size, row.b.sample_size, row.verdict]);
      }
    }
    return { rows, refusals };
  }
}

/** Who each answer recommends, read by the API's free recommendations report, with spellings of one name put together. */
async function namesIn(client, sides) {
  const jobs = new Map();
  for (const each of sides.flat()) if (each.status === "answered") jobs.set(each.job_id, [...(jobs.get(each.job_id) ?? []), each.id]);
  const read = async (jobId, answerIds) => {
    try {
      return await client.recommendations({ jobId, answerIds });
    } catch (error) {
      if (!refused(error)) throw error;
      return { answers: [], summary: [] }; // Those answers stay unknown.
    }
  };
  const parts = [...jobs].flatMap(([job, ids]) => Array.from({ length: Math.ceil(ids.length / 20) }, (_, at) => [job, ids.slice(at * 20, at * 20 + 20)]));
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let part = parts.shift(); part; part = parts.shift()) await read(...part);
  }));
  const reports = [], spellings = new Map(), found = new Map();
  for (const job of jobs.keys()) reports.push(await read(job));
  for (const { name, variants } of reports.flatMap((each) => each.summary)) {
    const all = [name, ...variants].map((each) => each.toLowerCase()), same = spellings.get(all.find((each) => spellings.has(each))) ?? name;
    for (const each of all) if (!spellings.has(each)) spellings.set(each, same);
  }
  for (const answer of reports.flatMap((each) => each.answers)) if (answer.names !== null) found.set(answer.answer_id, new Set(answer.names.filter((each) => each.recommended).map((each) => spellings.get(each.name.toLowerCase()) ?? each.name)));
  return {
    has: (answer) => found.has(answer.id),
    /** How many of the answers recommend each name. null when any of them could not be read. */
    count(answers) {
      if (answers.some((each) => !found.has(each.id))) return null;
      const counts = new Map();
      for (const each of answers) for (const name of found.get(each.id)) counts.set(name, (counts.get(name) ?? 0) + 1);
      return counts;
    },
    show: (counts, of) => (counts === null ? "?" : ranked(counts).map(([name, count]) => `${name} ${count}/${of}`).join(", ")),
    aliases: (name) => [...spellings].filter(([each, same]) => same === name && each !== name.toLowerCase() && each.length <= 100).map(([each]) => each).sort(byText).slice(0, 20),
  };
}

// ---- small things -----------------------------------------------------------------------------------------------

const say = (state, zh, en) => (state.lang === "zh" ? zh : en);
const sum = (values) => values.reduce((total, each) => total + each, 0);
// Amounts are added as whole millionths of a dollar.
// Do not log private webhook URLs, tags or brand names.
export function optionSummary(opts) {
  const fields = Object.keys(opts).sort().map((key) => {
    const value = opts[key], flag = (value === false ? "--no-" : "--") + key.replaceAll("_", "-");
    if (["tier", "country", "region", "wait"].includes(key)) return flag + " " + quoted(String(value));
    if (["tags", "brands"].includes(key)) return `${flag.slice(0, -1)} × ${value.length}`;
    return flag;
  });
  return "附加项 / Options: " + fields.join(" ");
}

// Compare the API totals for the same job with and without screenshots.
export async function screenshotCost(client, { screenshot, screenshot_if_mentioned, ...plain }, quote) {
  const base = await client.quote(plain);
  if (digest([...(base.unavailable_engines ?? [])].sort()) !== digest([...(quote.unavailable_engines ?? [])].sort()))
    throw new BatchError("报价时平台状态变了，请重新报价。/ Availability changed. Please quote again.");
  return micros(quote.max_charge) - micros(base.max_charge);
}

export const extraColumns = ["screenshot_url", "share_url", "actual_country", "actual_region"];
export function extraValues(each, links) {
  const actual = each.conditions?.actual;
  return [links?.get(each.id), each.evidence?.share_url, actual?.country, actual?.region];
}

export async function screenshots(client, answers, note) {
  const links = new Map();
  let missed = 0;
  for (const each of answers) {
    if (!each.evidence?.screenshot) continue;
    try {
      const url = (await client.evidence(each.id)).screenshot_url;
      if (url) links.set(each.id, url);
    } catch (error) {
      if (!refused(error) && !offline(error)) throw error;
    }
    if (!links.has(each.id)) missed++;
  }
  if (missed) note(`${missed} 张截图没取到链接，可用回答编号再取。/ ${missed} screenshot link(s) unavailable. Retry with the answer ID.`);
  return links;
}

export const micros = (amount) => Math.round(Number(amount) * 1e6);
export const usd = (value) => (value / 1e6).toFixed(6).replace(/\.?0+$/, "");
const thousands = (value) => value.toLocaleString("en-US");
const percent = (rate) => (rate.value === null ? "" : `${Math.floor(rate.value * 100 + 0.5)}%`);
export const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
};
const now = () => `${new Date().toISOString().slice(0, 19)}Z`;
const dayOf = (moment) => (moment ?? now()).slice(0, 10);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const ranked = (counts) => [...counts].sort((a, b) => b[1] - a[1] || byText(a[0], b[0]));
const leading = (counts) => [...counts].filter(([, count]) => count === Math.max(...counts.values())).map(([name]) => name);
const useOf = (source) => (source.cited === true ? "used" : source.cited === false ? "listed" : "unknown");
export const quoted = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'"'"'`)}'`);
/** A broken connection. fetch reports one as a TypeError with a cause. */
export const offline = (error) => error?.name === "TimeoutError" || error?.name === "AbortError" || (error instanceof TypeError && error.cause !== undefined);
const rawFile = (folder, at) => join(folder, "raw", `${String(at + 1).padStart(3, "0")}.json`);
const seen = (job) => ({ id: job.id, created_at: job.created_at ?? null, max_charge: job.max_charge, charged: job.charged, pending: job.counts.pending, failed: job.counts.failed });
const statuses = (answers) => {
  const counts = { answered: 0, no_answer: 0, refused: 0, failed: 0 };
  for (const each of answers) counts[each.status] += 1;
  return counts;
};

function groupBy(list, keyOf) {
  const groups = new Map();
  for (const each of list) {
    const key = keyOf(each);
    if (groups.has(key)) groups.get(key).push(each);
    else groups.set(key, [each]);
  }
  return groups;
}

/** Every answer in the order of the table, with its client and its number among all runs of the question. */
function answersIn(folder, state) {
  const place = new Map(state.rows.map((each, at) => [JSON.stringify([each.client, each.prompt]), at])), at = (each) => place.get(JSON.stringify([each.client, each.prompt]));
  return state.orders
    .flatMap((order, index) => (!order.done ? [] : JSON.parse(readFileSync(rawFile(folder, index), "utf8")).map((each) => ({ ...each, client: order.client, prompt: order.prompts[each.prompt_index - 1], sample: each.sample.index + order.first - 1 }))))
    .sort((a, b) => at(a) - at(b) || byText(a.engine, b.engine) || a.sample - b.sample);
}

/** The pages behind some answers, and how many of them used each, only listed it, or do not say. */
function pagesIn(answers) {
  const pages = new Map();
  for (const each of answers) {
    for (const [page, cards] of groupBy(each.citations ?? [], (source) => pageOf(source.url))) {
      const row = pages.get(page) ?? { title: null, used: 0, listed: 0, unknown: 0 }, uses = cards.map(useOf);
      pages.set(page, row);
      row.title ||= cards.find((source) => source.title)?.title ?? null;
      row[["used", "listed"].find((use) => uses.includes(use)) ?? "unknown"] += 1;
    }
  }
  return pages;
}

/** One page, whatever tracking tags or position marks were on the link. */
function pageOf(url) {
  const [, head, host, path, search = "", mark = ""] = /^([^:]*:\/\/)?([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(url);
  const query = search.split("&").filter((each) => !/^(utm_|fbclid|gclid|msclkid|srsltid|(ref|spm|from)(=|$))/i.test(each)).join("&");
  return `${head ?? ""}${host.toLowerCase()}${path.replace(/\/+$/, "")}${query ? `?${query}` : ""}${/^[!/]|=/.test(mark) ? `#${mark}` : ""}`;
}

function load(folder) {
  try {
    return JSON.parse(readFileSync(join(folder, "batch.json"), "utf8"));
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    throw new BatchError(`${folder} 不是跑过的文件夹（里面没有 batch.json）。/ ${folder} is not a batch folder: it has no batch.json.`);
  }
}

export function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path); // Whole or not at all.
}

// Spreadsheets run text that starts like this as a formula.
const cell = (value) => {
  const text = value === null || value === undefined ? "" : typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
// The BOM makes Excel read UTF-8.
export const table = (columns, rows) => `\uFEFF${[columns, ...rows].map((row) => `${row.map(cell).join(",")}\r\n`).join("")}`;

/** Only an absent allowance selects wallet funding. Null means read existing jobs only. */
function spendable(account) {
  if (Object.hasOwn(account.key ?? {}, "internal_budget")) {
    const budget = account.key.internal_budget;
    if (!["local", "commercial"].includes(budget?.role) || budget.status !== "active" || typeof budget.remaining !== "string") return null;
    const amount = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,6}))?$/.exec(budget.remaining);
    return amount ? Number(amount[1]) * 1e6 + Number((amount[2] ?? "").padEnd(6, "0")) : null;
  }
  return Math.max(0, Math.min(micros(account.balance), ...Object.values(account.key?.budget ?? {}).filter((each) => each.remaining !== null).map((each) => micros(each.remaining))));
}

export function limitOf(value) {
  const text = String(value).trim().replace(/^\$/, "");
  if (!/^\d+(\.\d+)?$/.test(text)) throw new BatchError(`max-spend has to be an amount in US dollars, such as 20 or 0.5, not ${JSON.stringify(value)}.`);
  return Math.floor(Number(text) * 1e6 + 1e-3);
}
