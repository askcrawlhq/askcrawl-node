#!/usr/bin/env node
// askcrawl ask "question" --engine doubao.app
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { AskCrawl, AskCrawlError, BatchError, DEMO_KEY, VERSION } from "./index.js";
import { offline } from "./batch.js";

const HELP = `Ask real AI platforms and get their answers, sources and cost.

  askcrawl ask "question" ["another question"] --engine ID [--engine ID]

  --engine ID       platform to ask, such as chatgpt.web; repeat it for more
  --samples N       times to ask each question on each platform (default 1)
  --max-price USD   refuse to start if it could cost more (default 1.00)
  --run N           the same command returns the same answers at no extra charge; use 2, 3, ... for a fresh set
  --json            print the full answers as JSON
  --csv FILE        save the answers as a table

  askcrawl batch questions.csv --engines ID,ID [--samples N] [--max-spend USD] [--out FOLDER] [--run N]

  Asks a whole table: a CSV file in UTF-8 with a prompt column (题 and 问题 work too) and, if you like, a client column (客户).
  Without --max-spend it only quotes, for free. With it, it submits as many jobs as needed, waits, collects failed answers
  once more and writes answers, sources, gaps and costs to a folder. If the batch could cost more, nothing is submitted.
  Stopped halfway? Run the same command again: it goes on where it stopped and pays for nothing twice.

  askcrawl again FOLDER [--max-spend USD] [--out FOLDER]

  Asks a finished batch again and compares the two runs. Without --max-spend, the limit of the earlier run applies.

examples:
  askcrawl ask "best crm for small business" --engine chatgpt.web --engine perplexity.web
  askcrawl ask "小户型买什么扫地机器人？" --engine doubao.app --samples 3 --csv answers.csv
  askcrawl batch questions.csv --engines doubao.app,deepseek.app --samples 3 --max-spend 20

Set ASKCRAWL_API_KEY to use your own key: https://www.askcrawl.com/console/keys/?utm_source=askcrawl-node
Without a key, saved sample answers are shown. Platform IDs and prices: https://www.askcrawl.com/engines/`;
const note = (text) => console.error(text);

function read(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      engine: { type: "string", multiple: true }, samples: { type: "string", default: "1" }, "max-price": { type: "string", default: "1.00" }, run: { type: "string", default: "1" },
      engines: { type: "string" }, "max-spend": { type: "string" }, out: { type: "string" },
      json: { type: "boolean" }, csv: { type: "string" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" },
    },
  });
  const [command, ...prompts] = positionals;
  if (values.help || values.version) return { values };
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
  return { values, request: { prompts, engines: values.engine, samples: Number(values.samples) } };
}

const GO_ON = "已提交的照常跑，不会丢。再运行同一条命令就接着跑，不会重复收费。/ Jobs already submitted go on. Run the same command again to continue; nothing is charged twice.";

async function runTable(client, { command, from }, values) {
  process.once("SIGINT", () => {
    note(`\n停下了 / Stopped.\n${GO_ON}`);
    process.exit(130);
  });
  const options = { maxSpend: values["max-spend"], out: values.out, onProgress: note };
  try {
    const done = await (command === "again" ? client.again(from, options) : client.batch({ questions: from, engines: (values.engines ?? "").split(","), samples: Number(values.samples), run: Number(values.run), ...options }));
    console.log(done.summary);
    return !done.submitted || done.missing.length < done.planned ? 0 : 1;
  } catch (error) {
    if (error instanceof BatchError) note(error.message);
    else if (error instanceof AskCrawlError) {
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
    note(`${error.message}\n\n${HELP}`);
    return 2;
  }
  const { values, request, table } = given;
  if (!request && !table) {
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
  if (table) return runTable(client, table, values);
  const hash = createHash("sha256").update(JSON.stringify([request.prompts, request.engines, request.samples])).digest("hex").slice(0, 16);
  let run;
  process.once("SIGINT", () => {
    note("\nStopped. The job goes on: run the same command again to read it. It is not charged twice.");
    process.exit(130);
  });
  try {
    if (apiKey === DEMO_KEY) note("DEMO: ASKCRAWL_API_KEY is not set, so these are saved sample answers to other questions. Nothing was collected or charged.");
    else {
      const quote = await client.quote(request);
      if (Number(quote.max_charge) <= Number(values["max-price"])) note(`${quote.answers} answer(s), at most $${quote.max_charge}. Waiting; some platforms take minutes.`);
    }
    let last = -1;
    const onProgress = (job) => {
      if (job.counts.pending !== last) note(`${(last = job.counts.pending)} of ${job.total} still running`);
    };
    run = await client.askMany({ ...request, maxPrice: values["max-price"], idempotencyKey: `cli-${hash}-run-${values.run}`, onProgress });
  } catch (error) {
    if (error instanceof AskCrawlError) {
      const { problems = [], required } = error.payload;
      note([error.message, ...problems.map((each) => `  ${each}`), ...(required ? [`  Needs $${required}`] : []), ...(error.charged === false ? ["Nothing was charged."] : [])].join("\n"));
    } else note(`No reply: ${error.cause?.message ?? error.message}\nRun the same command again: it picks up the same job and is not charged twice.`);
    return 1;
  }
  if (values.csv) {
    await run.toCsv(values.csv);
    note(`Saved ${run.length} row(s) to ${values.csv}`);
  }
  if (values.json) console.log(JSON.stringify({ job_id: run.jobId, charged: run.charged, demo: run.demo, answers: run.answers }, null, 2));
  else if (!values.csv) show(run);
  if (!run.demo) note(`Charged $${run.charged} for job ${run.jobId} (submitted ${run.jobs[0].created_at.slice(0, 16).replace("T", " ")} UTC). Same command, same answers, no new charge; add --run ${Number(values.run) + 1} to ask again.`);
  if (run.failed.length > 0) note(`${run.failed.length} of ${run.length} answer(s) could not be collected and were not charged.`);
  return run.failed.length < run.length ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
