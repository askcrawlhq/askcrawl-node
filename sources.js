// One row per post. Only a run with an explicit cap can request post details.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { AskCrawlError, DEMO_KEY } from "./index.js";
import { alive, BatchError, micros, parseCsv, quoted, table, usd, write } from "./batch.js";

const rules = JSON.parse(readFileSync(new URL("post-links.json", import.meta.url), "utf8")).map(({ site, host, paths }) => ({
  site, host: new RegExp(host), paths: paths.map(([path, kind, fold]) => [new RegExp(path, fold ? "i" : ""), kind, fold]),
}));
const metrics = ["likes", "comments", "favorites", "shares", "views"];
const columns = ["url", "platform", "author", "title", "published_at", ...metrics, "ai_count", "answer_count",
  "used", "listed_only", "unknown", "engines", "prompts", "charged_usd", "reason"];
const UNSUPPORTED = "请先展开短链接，或换成支持的原帖网址 / Expand short links or supply a supported post URL";
const WAIT = "请用同一把 Key 重跑原命令 / Run the same command again with the same key";

export function postRef(url) {
  if (!/^https?:\/\//.test(url) || url.length > 2048) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const { hostname: host, pathname: path, searchParams: params } = parsed;
  const rule = rules.find(r => r.host.test(host));
  if (!rule || parsed.username || parsed.password) return null;
  const { site, paths } = rule;
  if (site === "youtube" && (host === "youtu.be" || path === "/watch")) {
    const id = host === "youtu.be" ? path.slice(1, 12) : params.get("v") ?? "";
    return /^[\w-]{11}$/.test(id) ? [site, "video:" + id] : null;
  }
  if (host === "redd.it") {
    const id = /^\/([0-9a-z]+)\/?$/i.exec(path)?.[1];
    return id ? [site, "post:" + id.toLowerCase()] : null;
  }
  if (site === "wechat" && path === "/s") {
    const parts = ["__biz", "mid", "idx", "sn"].map(k => params.get(k));
    return parts.every(Boolean) ? [site, "article:" + parts.slice(0, 3).join("_")] : null;
  }
  for (const [pattern, kind, fold] of paths) {
    const id = pattern.exec(path)?.slice(1).find(Boolean);
    if (id) return [site, kind + ":" + (fold ? id.toLowerCase() : id)];
  }
  return null;
}

export function readSources(path) {
  const [header = [], ...rows] = parseCsv(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  const heads = header.map(h => h.trim().toLowerCase());
  const column = heads.find(h => ["url", "网址", "链接", "来源网址"].includes(h));
  if (!column) throw new BatchError("CSV 第一行要有 url、网址或链接 / CSV needs a url column");
  const posts = new Map();
  for (const cells of rows) {
    const row = Object.fromEntries(heads.map((h, i) => [h, cells[i] ?? ""]));
    const url = row[column].trim();
    if (!url) continue;
    const [site, identity] = postRef(url) ?? ["", url];
    const key = site + ":" + identity;
    if (!posts.has(key)) posts.set(key, { site, url, answers: new Map(), engines: new Set(), prompts: new Set() });
    const post = posts.get(key);
    if (row.engine) post.engines.add(row.engine);
    if (row.prompt) post.prompts.add(row.prompt);
    if (row.answer_id) {
      const rank = row.use === "used" ? 2 : row.use === "listed" ? 1 : 0;
      post.answers.set(row.answer_id, Math.max(rank, post.answers.get(row.answer_id) ?? 0));
    }
  }
  return posts;
}

function output({ url, site, answers, engines, prompts }, saved = {}) {
  const { item = {}, reason = saved.item ? "" : site ? WAIT : UNSUPPORTED } = saved;
  const counts = [2, 1, 0].map(rank => answers.size ? [...answers.values()].filter(v => v === rank).length : null);
  if (counts[2] === answers.size) counts[0] = counts[1] = null;
  return [item.url || url, site, item.author, item.title, item.published_at, ...metrics.map(key => item[key]),
    engines.size ? new Set([...engines].map(e => e.split(".")[0])).size : null, answers.size || null,
    ...counts, [...engines].join("\n"), [...prompts].join("\n"), saved.cost == null ? null : usd(saved.cost), reason];
}

const receipt = async (client, key) => (await client.request("GET", "/v1/calls", { query: { idempotency_key: key }, safe: true })).data;

async function fetchPost(client, job, resume) {
  // After expiry the same key would buy the post again. Never send another paid request in that case.
  const prior = resume ? await receipt(client, job.key) : { state: "free" };
  let paid = prior.charged, response;
  if (["expired", "failed", "retry_refused"].includes(prior.state)) {
    return { cost: micros(paid ?? "0"), reason: `${prior.error_code || prior.state} (${prior.request_id})` };
  }
  if (prior.state === "settled") {
    response = await client.request("GET", `/v1/calls/${prior.request_id}/result`, { safe: true });
  } else if (prior.state === "free" || prior.state === "retryable") {
    try {
      response = await client.call("/v1/posts/details/get", { url: job.url }, { maxPrice: usd(job.price), idempotencyKey: job.key });
    } catch (error) {
      if (!(error instanceof AskCrawlError) || error.charged !== false || !["not_found", "invalid_params", "parameter_not_supported", "upstream_failed", "upstream_busy", "timeout"].includes(error.code)) throw error;
      return { cost: 0, reason: `${error.code}: ${error.payload.message}` };
    }
  } else throw new BatchError(WAIT);
  if (response.meta.replayed && paid == null) paid = (await receipt(client, job.key)).charged;
  const cost = micros(paid ?? response.meta.billing.amount);
  const item = response.data.item;
  if (!item) return { cost, reason: "未取到原帖 / No public post returned" };
  const fields = { url: item.url, title: item.title, published_at: item.published_at, author: item.author?.name };
  for (const key of metrics) fields[key] = item.metrics?.[key];
  return { cost, item: fields };
}

export async function sources(client, name, limit) {
  const path = statSync(name, { throwIfNoEntry: false })?.isDirectory() ? join(name, "sources.csv") : name;
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new BatchError("找不到网址表或 sources.csv / URL file or sources.csv not found");
  const posts = readSources(path);
  const file = parse(path), stem = join(file.dir, file.base === "sources.csv" ? "posts" : file.name + ".posts");
  if (limit === undefined) return run(client, name, posts, stem, limit);
  const lock = stem + ".lock";
  if (existsSync(lock)) {
    const pid = readFileSync(lock, "utf8").trim();
    if (/^\d+$/.test(pid) && !alive(Number(pid))) unlinkSync(lock);
  }
  try { writeFileSync(lock, String(process.pid), { flag: "wx" }); }
  catch (error) {
    if (error.code === "EEXIST") throw new BatchError("这张表正在运行 / Already running");
    throw error;
  }
  try { await run(client, name, posts, stem, limit); }
  finally { unlinkSync(lock); }
}

async function run(client, name, posts, stem, limit) {
  if (limit !== undefined && !/^\d+(?:\.\d{1,6})?$/.test(limit)) throw new BatchError("--max-spend 请填美元金额 / Enter a USD amount, e.g. 0.50");
  const out = stem + ".csv", state = stem + ".progress.json";
  if (existsSync(out) && !existsSync(state)) throw new BatchError(`缺少进度文件 / Missing progress file: ${state}`);
  const saved = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : {};
  const waiting = [...posts].filter(([key, p]) => p.site && saved[key]?.cost == null);
  if (Object.entries(saved).some(([key, v]) => v.cost == null && !posts.has(key))) {
    throw new BatchError("还有一条请求待核对，请恢复原网址表 / Restore the original file to check a pending call");
  }
  const prices = waiting.length ? (await client.catalog()).capabilities.find(c => c.id === "posts.details.get").price.sites : {};
  const costs = new Map();
  for (const [key, p] of waiting) {
    if (!costs.has(p.site)) costs.set(p.site, []);
    costs.get(p.site).push(saved[key]?.price ?? micros(prices[p.site]));
  }
  const sum = values => values.reduce((a, b) => a + b, 0);
  const paid = () => sum(Object.values(saved).map(v => v.cost ?? 0));
  const total = paid() + sum([...costs.values()].flat());
  if (!Number.isSafeInteger(total) || total < 0) throw new BatchError("无法确认费用 / Cannot confirm price");
  const skipped = [...posts.values()].filter(post => !post.site).length;
  console.log(`去重后 / Unique: ${posts.size} · 跳过 / Skipped: ${skipped}`);
  if (skipped) console.log(UNSUPPORTED);
  for (const [site, amounts] of costs) console.log(`${site} × ${amounts.length}  $${usd(sum(amounts))}`);
  console.log(`已记账 / Recorded: $${usd(paid())} · 整批最多 / Batch cap: $${usd(total)}`);
  if (limit === undefined) {
    console.log(`仅报价，确认后运行 / Quote only. To run:\n  askcrawl sources ${quoted(name)} --max-spend ${usd(total)}`);
    return;
  }
  if (micros(limit) < total) throw new BatchError("超过预算，未提交 / Above --max-spend. Nothing submitted.");
  if (waiting.length && client.apiKey === DEMO_KEY) throw new BatchError("请设置 ASKCRAWL_API_KEY / Set ASKCRAWL_API_KEY");
  const keyId = waiting.length ? (await client.account()).key.id : null;
  const save = () => write(state, JSON.stringify(saved));
  try {
    if (!existsSync(state)) save();
    for (const [key, post] of waiting) {
      const resume = !!saved[key];
      if (!resume) {
        saved[key] = { key: "sources-" + randomUUID().replaceAll("-", ""), url: post.url, price: micros(prices[post.site]), key_id: keyId };
        save();
      }
      if (saved[key].key_id !== keyId) throw new BatchError(WAIT);
      saved[key] = await fetchPost(client, saved[key], resume);
      save();
    }
  } finally {
    write(out, table(columns, [...posts].map(([key, p]) => output(p, saved[key]))));
  }
  const retrieved = [...posts.keys()].filter(key => saved[key]?.item).length;
  console.log(`${out} · 已还原 / Retrieved: ${retrieved} · 已记账 / Recorded: $${usd(paid())}`);
}
