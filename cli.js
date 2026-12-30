#!/usr/bin/env node
// askcrawl ask "question" --engine doubao.app
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { AskCrawl, AskCrawlError, BatchError, DEMO_KEY, VERSION } from "./index.js";
import { offline, optionSummary, quoted, screenshotCost, screenshots, usd } from "./batch.js";

const HELP = `Ask real AI platforms and get their answers, sources and cost.

  askcrawl ask "question" ["another question"] --engine ID [--engine ID]

  --engine ID       platform to ask, such as chatgpt.web; repeat it for more
  --samples N       times to ask each question on each platform (default 1)
  --max-price USD   refuse to start if it could cost more (default 1.00)
  --run N           the same command returns the same answers at no extra charge; use 2, 3, ... for a fresh set
  --quote           only quote, free of charge
  --json            print the full answers as JSON
  --csv FILE        save the answers as a table

  askcrawl batch questions.csv --engines ID,ID [--samples N] [--max-spend USD] [--out FOLDER] [--run N]

  Asks a whole table: a CSV file in UTF-8 with a prompt column (题 and 问题 work too) and, if you like, a client column (客户).
  Without --max-spend it only quotes, for free. With it, it submits as many jobs as needed, waits, collects failed answers
  once more and writes answers, sources, gaps and costs to a folder. If the batch could cost more, nothing is submitted.
  Stopped halfway? Run the same command again: it goes on where it stopped and pays for nothing twice.

  Options for ask and batch:
  --screenshot  --thinking  --archive  --tier basic|full  --country US  --region 广东
  --brand NAME (repeatable)  --screenshot-if-mentioned (requires --screenshot and --brand)
  --tag TAG (repeatable)  --webhook-url HTTPS_URL  --wait SECONDS  --no-partial  --no-fallback

  askcrawl sources FOLDER_OR_CSV [--max-spend USD]

  Quote posts from a batch folder or a UTF-8 CSV with a url column. Add --max-spend to run with a total cap.

  askcrawl again FOLDER [--max-spend USD] [--out FOLDER]

  Asks a finished batch again and compares the two runs. Without --max-spend, the limit of the earlier run applies.

examples:
  askcrawl ask "best crm for small business" --engine chatgpt.web --engine perplexity.web
  askcrawl ask "小户型买什么扫地机器人？" --engine doubao.app --samples 3 --csv answers.csv
  askcrawl batch questions.csv --engines doubao.app,deepseek.app --samples 3 --max-spend 20

Set ASKCRAWL_API_KEY to use your own key: https://www.askcrawl.com/console/keys/?utm_source=askcrawl-node
Without a key, saved sample answers are shown. Platform IDs and prices: https://www.askcrawl.com/engines/`;
const note = (text) => console.error(text);

const strings = ["tier", "country", "region", "webhook-url", "wait"];
const switches = ["screenshot", "thinking", "archive", "screenshot-if-mentioned", "no-fallback", "no-partial"];

function extras(values) {
  if (values.tier !== undefined && !["basic", "full"].includes(values.tier)) throw new TypeError("--tier must be basic or full");
  if (values["screenshot-if-mentioned"] && !(values.screenshot && values.brand)) throw new TypeError("--screenshot-if-mentioned requires --screenshot and --brand NAME");
  if (values.wait !== undefined && !/^[0-9]+$/.test(values.wait)) throw new TypeError("--wait must be a non-negative integer");
  const opts = {};
  for (const name of [...strings, ...switches]) {
    if (values[name] === undefined) continue;
    if (name.startsWith("no-")) opts[name.slice(3)] = false;
    else opts[name.replaceAll("-", "_")] = name === "wait" ? Number(values.wait) : values[name];
  }
  if (values.brand) opts.brands = values.brand.map((brand) => ({ brand }));
  if (values.tag) opts.tags = values.tag;
  return Object.fromEntries(Object.entries(opts).sort(([a], [b]) => a < b ? -1 : 1));
}

async function suggest(client, { values, request, table }, error) {
  // A corrected command only quotes. Never echo a webhook URL, which may contain tokens.
  const opts = { ...values.options };
  if (error.code !== "parameter_not_supported" || !Object.hasOwn(opts, error.payload.param)) return false;
  const engines = request?.engines ?? [...new Set(values.engines.split(",").map((s) => s.trim()).filter(Boolean))].sort();
  for (;;) {
    const { param, message } = error.payload;
    note(`${message} (--${param.replaceAll("_", "-")})`);
    delete opts[param];
    if (param === "screenshot") delete opts.screenshot_if_mentioned;
    try {
      await client.quote({ prompts: ["test"], engines, ...opts });
      break;
    } catch (other) {
      if (other.code !== "parameter_not_supported" || !Object.hasOwn(opts, other.payload.param)) return true;
      error = other;
    }
  }
  const command = request ? ["askcrawl", "ask", ...request.prompts, "--quote", ...engines.flatMap((e) => ["--engine", e])]
    : ["askcrawl", "batch", table.from, "--engines", values.engines, ...(values.out ? ["--out", values.out] : [])];
  command.push("--samples", values.samples, "--run", values.run);
  for (const [key, v] of Object.entries(opts)) {
    if (key === "webhook_url") continue;
    if (key === "brands") for (const item of v) command.push("--brand", item.brand);
    else if (key === "tags") for (const item of v) command.push("--tag", item);
    else if (typeof v === "boolean") command.push((v ? "--" : "--no-") + key.replaceAll("_", "-"));
    else command.push("--" + key, String(v));
  }
  note("未提交，未收费。去掉不支持的选项后免费报价。/ Nothing submitted or charged. Quote without unsupported options:\n" + command.map(quoted).join(" "));
  return true;
}

function read(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      ...Object.fromEntries(strings.map((name) => [name, { type: "string" }])),
      ...Object.fromEntries(switches.map((name) => [name, { type: "boolean" }])),
      brand: { type: "string", multiple: true }, tag: { type: "string", multiple: true }, quote: { type: "boolean" },
      engine: { type: "string", multiple: true }, samples: { type: "string", default: "1" }, "max-price": { type: "string", default: "1.00" }, run: { type: "string", default: "1" },
      engines: { type: "string" }, "max-spend": { type: "string" }, out: { type: "string" },
      json: { type: "boolean" }, csv: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" },
    },
  });
  const [command, ...prompts] = positionals;
  if (values.help || values.version) return { values };
  if (command === "sources") {
    if (prompts.length !== 1 || argv.some(arg => arg.startsWith("-") && !/^--max-spend(?:=|$)/.test(arg))) {
      throw new TypeError("Write: askcrawl sources FOLDER_OR_CSV [--max-spend USD]");
    }
    return { values, source: prompts[0] };
  }
  values.options = extras(values);
  if (command === "again" && Object.keys(values.options).length) throw new TypeError("again uses saved options");
  if (command !== "ask" && values.quote) throw new TypeError("--quote is only for ask. For batch omit --max-spend.");
  const counted = () => {
    for (const name of ["samples", "run"]) if (!/^[1-9]\d*$/.test(values[name])) throw new TypeError(`--${name} has to be a whole number, 1 or more`);
  };
  if (command === "batch" || command === "again") {
    if (prompts.length !== 1) throw new TypeError(command === "batch" ? "Write: askcrawl batch questions.csv --engines doubao.app --max-spend 20" : "Write: askcrawl again FOLDER");
    counted();
    return { values, table: { command, from: prompts[0] } };
  }
  if (command !== "ask" || prompts.length === 0) throw new TypeError('Write: askcrawl ask "your question" --engine chatgpt.web');
  if (!values.engine) throw new TypeError("Add --engine, such as --engine chatgpt.web. Platform IDs: https://www.askcrawl.com/engines/");
  counted();
  return { values, request: { prompts, engines: values.engine, samples: Number(values.samples), ...values.options } };
}

const GO_ON = "已提交的照常跑，不会丢。再运行同一条命令就接着跑，不会重复收费。/ Jobs already submitted go on. Run the same command again to continue; nothing is charged twice.";

async function runTable(client, { command, from }, values) {
  process.once("SIGINT", () => {
    note(`\n停下了 / Stopped.\n${GO_ON}`);
    process.exit(130);
  });
  const options = { maxSpend: values["max-spend"], out: values.out, onProgress: note };
  try {
    const done = await (command === "again" ? client.again(from, options) : client.batch({ questions: from, engines: (values.engines ?? "").split(","), samples: Number(values.samples), run: Number(values.run), ...values.options, ...options }));
    console.log(done.summary);
    return !done.submitted || done.missing.length < done.planned ? 0 : 1;
  } catch (error) {
    if (error instanceof BatchError) note(error.message);
    else if (error instanceof AskCrawlError) {
      if (await suggest(client, { values, table: { from } }, error)) return 1;
      const { problems = [], required } = error.payload;
      note([error.message, ...problems.map((each) => `  ${each}`), ...(required ? [`  Needs $${required}`] : []), GO_ON].join("\n"));
    } else if (!offline(error)) throw error;
    else note(`断线了 / No reply: ${error.cause?.message ?? error.message}\n${GO_ON}`);
    return 1;
  }
}

function show(run) {
  for (const each of run) {
    console.log(`\n## ${each.engine}${each.sample.of > 1 ? ` · run ${each.sample.index} of ${each.sample.of}` : ""}\n> ${each.prompt}\n`);
    console.log(
      each.status === "failed" ? `[not collected: ${each.failure_reason}; not charged]`
      : each.status === "no_answer" ? "[no AI answer appeared]"
      : each.status !== "answered" ? "[the AI declined to answer]"
      : each.text ?? each.markdown);
    const sources = each.citations ?? [];
    for (const [title, cited] of [["Sources used in the answer", true], ["Found while searching, not used", false], ["Listed as sources (the platform does not say which were used)", null]]) {
      const rows = sources.filter((source) => source.cited === cited);
      if (rows.length > 0) console.log(`\n${title}:\n${rows.map((source) => `- ${source.title ?? source.domain}  ${source.url}`).join("\n")}`);
    }
  }
  console.log();
}

async function main(argv) {
  let given;
  try {
    given = read(argv);
  } catch (error) {
    note(error.message.startsWith("--") ? error.message : `${error.message}\n\n${HELP}`);
    return 2;
  }
  const { values, request, table, source } = given;
  if (!request && !table && source === undefined) {
    console.log(values.version ? `askcrawl ${VERSION}` : HELP);
    return 0;
  }
  const apiKey = process.env.ASKCRAWL_API_KEY || DEMO_KEY;
  // ASKCRAWL_BASE_URL is for testing against another server.
  let client;
  try {
    client = new AskCrawl({ apiKey, source: "cli", ...(process.env.ASKCRAWL_BASE_URL ? { baseUrl: process.env.ASKCRAWL_BASE_URL } : {}) });
  } catch (error) {
    note(`ASKCRAWL_API_KEY: ${error.message}`);
    return 2;
  }
  if (source !== undefined) {
    const { sources } = await import("./sources.js");
    try {
      await sources(client, source, values["max-spend"]);
      return 0;
    } catch (error) {
      note(error instanceof BatchError ? error.message : `${error.message}\n请用同一把 Key 重跑原命令 / Run the same command again with the same key`);
      return 1;
    }
  }
  if (table) return runTable(client, table, values);
  const identity = [request.prompts, request.engines, request.samples];
  if (Object.keys(values.options).length) identity.push(values.options);
  const hash = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
  let run;
  process.once("SIGINT", () => {
    note("\nStopped. The job goes on: run the same command again to read it. It is not charged twice.");
    process.exit(130);
  });
  try {
    if (apiKey !== DEMO_KEY || values.quote || Object.keys(values.options).length) {
      const quote = await client.quote(request);
      if (values.quote || Object.keys(values.options).length || Number(quote.max_charge) <= Number(values["max-price"])) note(`${quote.answers} answer(s), at most $${quote.max_charge}.${values.quote ? " Quote only." : Object.keys(values.options).length ? "" : " Waiting; some platforms take minutes."}`);
      if (Object.keys(values.options).length) note(optionSummary(values.options));
      if (values.screenshot) note(`其中截图最多 / Screenshots cost at most $${usd(await screenshotCost(client, request, quote))}.`);
      if (values.quote) return 0;
    }
    if (apiKey === DEMO_KEY) note("DEMO: ASKCRAWL_API_KEY is not set, so these are saved sample answers to other questions. Nothing was collected or charged.");
    let last = -1;
    const onProgress = (job) => {
      if (job.counts.pending !== last) note(`${(last = job.counts.pending)} of ${job.total} still running`);
    };
    run = await client.askMany({ ...request, maxPrice: values["max-price"], idempotencyKey: `cli-${hash}-run-${values.run}`, onProgress });
  } catch (error) {
    if (error instanceof BatchError) note(error.message);
    else if (error instanceof AskCrawlError) {
      if (await suggest(client, given, error)) return 1;
      const { problems = [], required } = error.payload;
      note([error.message, ...problems.map((each) => `  ${each}`), ...(required ? [`  Needs $${required}`] : []), ...(error.charged === false ? ["Nothing was charged."] : [])].join("\n"));
    } else note(`No reply: ${error.cause?.message ?? error.message}\nRun the same command again: it picks up the same job and is not charged twice.`);
    return 1;
  }
  if (values.csv) {
    await run.toCsv(values.csv, await screenshots(client, run.answers, note));
    note(`Saved ${run.length} row(s) to ${values.csv}`);
  }
  if (values.json) console.log(JSON.stringify({ job_id: run.jobId, charged: run.charged, demo: run.demo, answers: run.answers }, null, 2));
  else if (!values.csv) show(run);
  if (!run.demo) note(`Charged $${run.charged} for job ${run.jobId} (submitted ${run.jobs[0].created_at.slice(0, 16).replace("T", " ")} UTC). Same command, same answers, no new charge; add --run ${Number(values.run) + 1} to ask again.`);
  if (run.failed.length > 0) note(`${run.failed.length} of ${run.length} answer(s) could not be collected and were not charged.`);
  return run.failed.length < run.length ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
