import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AskCrawlError } from "../index.js";
import { parseCsv } from "../batch.js";
import { postRef, sources } from "../sources.js";

function setup(t, rows) {
  const root = mkdtempSync(join(tmpdir(), "source-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "sources.csv"), rows);
  const api = {
    apiKey: "test", account: async () => ({ key: { id: "a" } }),
    catalog: async () => ({ capabilities: [{ id: "posts.details.get", price: { sites: { douyin: "0.003", wechat: "0.03" } } }] }),
  };
  const results = () => parseCsv(readFileSync(join(root, "posts.csv"), "utf8").slice(1)).slice(1);
  return { api, root, results, run: cap => sources(api, root, cap) };
}

const url = "https://douyin.com/video/7673427732574915903";
const ok = { data: { item: { author: { name: "=name", id: "private" }, metrics: { likes: 0 } } }, meta: { billing: { amount: "0.003" } } };

test("a second command cannot submit or remove a running command's lock", async t => {
  const { root, run } = setup(t, "url\n" + url);
  const path = join(root, "posts.lock");
  writeFileSync(path, String(process.pid));
  await assert.rejects(run("1"), /Already running/);
  assert.equal(readFileSync(path, "utf8"), String(process.pid));
});

test("budget before calls, count one answer once, never replace missing values with zeros", async t => {
  const { api, root, results, run } = setup(t, `\uFEFFprompt,engine,answer_id,use,url
"A,
B",doubao.app,1,listed,https://www.iesdouyin.com/share/video/7673427732574915903
"A,
B",doubao.app,1,used,${url}?t=1
C,doubao.web,2,unknown,${url}
D,kimi.web,3,listed,${url}
C,kimi.web,4,unknown,https://mp.weixin.qq.com/s/abcdef012345
D,kimi.web,5,unknown,https://v.douyin.com/abc`);
  const calls = [];
  api.call = async (path, args, options) => {
    calls.push(options);
    if (calls.length === 1) return ok;
    throw new AskCrawlError(404, { code: "not_found", message: "No post", charged: false });
  };
  await run();
  await assert.rejects(run("0.0329"), /Above/);
  assert.equal(calls.length, 0);
  assert.ok(!existsSync(join(root, "posts.csv")));
  await run("0.033");
  await run("0.033");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].maxPrice, "0.003");
  const [one, missing, short] = results();
  assert.deepEqual(one.slice(10, 15), ["2", "3", "1", "1", "1"]);
  assert.deepEqual([one[5], one[7], one[2], one[16]], ["0", "", "'=name", "A,\nB\nC\nD"]);
  assert.deepEqual(missing.slice(12, 15), ["", "", "1"]);
  assert.match(missing.at(-1), /not_found/);
  assert.match(short.at(-1), /Expand/);
  assert.ok(!readFileSync(join(root, "posts.progress.json"), "utf8").includes("private"));
});

for (const state of ["expired", "settled", "free"]) test(`resume a lost response: ${state}`, async t => {
  const { api, run, results } = setup(t, `网址\n${url}`);
  const keys = [];
  api.call = async (path, args, options) => {
    keys.push(options.idempotencyKey);
    if (keys.length === 1) throw new Error("disconnected");
    return ok;
  };
  await assert.rejects(run("1"), /disconnected/);
  api.request = async (method, path, options) => {
    if (path === "/v1/calls/original/result") return ok;
    assert.deepEqual(options.query, { idempotency_key: keys[0] });
    return { data: { state, charged: state === "free" ? null : "0.003", request_id: "original" } };
  };
  await run("1");
  assert.deepEqual(keys, state === "free" ? [keys[0], keys[0]] : [keys[0]]);
  const row = results()[0];
  assert.equal(row[11], "");
  assert.equal(row[17], "0.003");
  assert.equal(row[18], state === "expired" ? "expired (original)" : "");
  assert.deepEqual(postRef("https://redd.it/Aa0123"), postRef("https://reddit.com/r/test/comments/aa0123"));
  assert.equal(postRef("https://douyin.com.invalid/video/7673427732574915903"), null);
});
