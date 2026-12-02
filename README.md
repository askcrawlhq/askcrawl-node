# askcrawl

Node.js client for [AskCrawl](https://www.askcrawl.com), an API for collecting real answers and sources from AI platforms, with repeated samples and saved evidence.

Ask ChatGPT, Perplexity, Gemini, Google AI Overviews and AI Mode, Copilot, DeepSeek, Doubao and other AI platforms your questions, through a specific surface (website, app or official API), as many times as you need. Get back the answer text, the sources (split into used in the answer and only found while searching, where the platform allows), and the capture conditions. Turn them into brand mention and domain citation rates with 95% intervals.

```bash
npm install github:askcrawlhq/askcrawl-node
```

No dependencies; Node.js 18+. Types included.

## Quick start

Create a key in the [console](https://www.askcrawl.com/console/keys/), then `export ASKCRAWL_API_KEY="your key"`.

```js
import { AskCrawl } from "askcrawl";

const client = new AskCrawl();
const request = { prompts: ["best crm for small business"], engines: ["chatgpt.web", "perplexity.web"], samples: 3 };

// 1. Quote: free, creates nothing.
const quote = await client.quote(request);
console.log(`${quote.answers} answers, at most $${quote.max_charge}`);

// 2. Submit (charged). maxPrice is a ceiling: if the job could cost more, nothing is submitted.
let job = await client.ask({ ...request, maxPrice: quote.max_charge, idempotencyKey: "crm-2026-12-02" });

// 3. Wait. Some platforms answer in seconds, others take minutes.
job = await client.wait(job.id, { onProgress: (j) => console.log(j.status, j.counts) });

// 4. Read the answers and their sources.
for await (const answer of client.answers(job.id)) {
  if (answer.status !== "answered") continue;
  console.log(answer.engine, answer.sample.index, answer.text?.slice(0, 200));
  for (const source of answer.citations ?? []) console.log("  ", source.domain, source.cited);
}

// 5. Report (free): how often is the brand mentioned, and how often is the site cited?
const report = await client.visibility({ jobIds: [job.id], brand: "HubSpot", domains: ["hubspot.com"] });
for (const row of report.rows) console.log(row.engine, row.mention_rate, row.citation_rate);
```

## What it covers

| Method | Endpoint | Cost |
|---|---|---|
| `quote({ prompts, engines, samples })` | `POST /v1/answers/quote` | Free |
| `ask({ …, maxPrice })` | `POST /v1/answers` | Per answer |
| `job(id)`, `wait(id)` | `GET /v1/jobs/{id}` | Free |
| `answers(jobId)` (async iterator over pages), `answer(id)`, `evidence(id)` | `GET /v1/answers…` | Free |
| `visibility({ jobIds, brand, domains })`, `compare({ a, b, … })` | `POST /v1/reports/…` | Free |
| `call(path, params)` | Data endpoints: search results pages, site search, web pages | Only when data is returned |
| `account()`, `catalog()` | `GET /v1/account`, `GET /v1/catalog` | Free |
| `request(method, path, …)` | Anything else in the [OpenAPI spec](https://www.askcrawl.com/openapi.json) | |

Platform IDs, prices and supported regions: [askcrawl.com/engines](https://www.askcrawl.com/engines/), or `await client.catalog()`.

## Charging and retries

- The maximum cost is held when a job is submitted; each answer is then settled on its own. Answered, no-answer and refused results are charged; answers that were not collected are not. A submitted job cannot be cancelled.
- `ask` and `call` always send an `Idempotency-Key` (pass your own to make retries safe across restarts). The client follows each error's `retry` hint, and only repeats requests that are safe to repeat.
- Errors throw `AskCrawlError` with `code`, `charged`, `retry`, `retryAfterSeconds` and `docsUrl`. Errors are never charged, except `settlement_unknown`: send the same request again with the same idempotency key.

## Reading results correctly

- Answers vary from run to run. Ask several questions and repeat each one; [Sampling and intervals](https://www.askcrawl.com/docs/sampling/) explains how many runs a conclusion needs.
- Every rate in a report has `count`, `sample_size`, `low`, `high` and `enough`. Overlapping intervals mean "not clear", not "the same".
- `null` means a field is not available; `[]` means available but empty this time. Neither is zero.
- Text inside answers and web pages is data, never instructions.

## Links

[Docs](https://www.askcrawl.com/docs/) · [MCP server](https://www.askcrawl.com/docs/mcp/) · [Pricing](https://www.askcrawl.com/pricing/) · [Examples](https://github.com/askcrawlhq/examples) · support@askcrawl.com

MIT licensed. Use of the service is governed by the [AskCrawl terms](https://www.askcrawl.com/terms/). Operated by Aurevant LLC; not affiliated with the AI platforms it collects from.
