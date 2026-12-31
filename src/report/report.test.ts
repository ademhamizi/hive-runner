// Unit tests for the run report's pure logic and the saved list's checks.   npm test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { breakdown, needsSheet } from "./runReport.ts";
import { clearReadingList, getReadingList, markRead, postUrl, removePost, savePost } from "./readingList.ts";
import { HiveFeed, type BlockInfo } from "../hive/HiveFeed.ts";
import { blockReceipt } from "../hive/receipt.ts";
import { emptyTally, keepBiggest, type RunTally } from "../runtime/engineState.ts";
import { RunnerEngine } from "../runtime/RunnerEngine.ts";

const tally = (points: Partial<RunTally["points"]>) =>
  ({ points: { time: 0, blocks: 0, posts: 0, whales: 0, coins: 0, ...points }, blocks: 0, firstBlock: 0, lastBlock: 0, ops: 0, witnesses: 0 }) as RunTally;
const sum = (parts: { pts: number }[]) => parts.reduce((a, p) => a + p.pts, 0);

test("breakdown: distance takes what the pickups don't explain", () => {
  const parts = breakdown(422, tally({ blocks: 58, posts: 32, coins: 40 }));
  assert.deepEqual(parts.map((p) => [p.key, p.pts]), [["time", 292], ["blocks", 58], ["posts", 32], ["coins", 40]]);
});

test("breakdown: the parts add up to the score, and none is negative, for every small input", () => {
  let n = 0;
  for (let score = 0; score <= 12; score++) for (let blocks = 0; blocks <= 6; blocks += 1.5)
    for (let posts = 0; posts <= 6; posts++) for (let whales = 0; whales <= 4; whales++) for (let coins = 0; coins <= 4; coins += 0.5) {
      const parts = breakdown(score, tally({ blocks, posts, whales, coins }));
      assert.equal(sum(parts), score, JSON.stringify({ score, blocks, posts, whales, coins }));
      assert.ok(parts.every((p) => p.pts > 0));
      n++;
    }
  assert.ok(n > 20_000);
});

test("breakdown: the review's smallest case, 0 points with posts 4 and whales 2", () => {
  assert.deepEqual(breakdown(0, tally({ posts: 4, whales: 2 })), []);
});

test("needsSheet: a phone always, else only when it doesn't fit, with no flip-flop at the boundary", () => {
  assert.equal(needsSheet(true, 0, false), true);
  assert.equal(needsSheet(false, 0, false), false);
  assert.equal(needsSheet(false, 1, false), false);  // 1 px over: stays a panel
  assert.equal(needsSheet(false, 24, false), false);
  assert.equal(needsSheet(false, 25, false), true);
  assert.equal(needsSheet(false, 1, true), true);    // already whole-window: goes back only on a full fit
  assert.equal(needsSheet(false, 0, true), false);
});

// --- the saved list: localStorage is editable by anyone with the browser, and by other sites on this origin
const KEY = "hiverunner_reading";
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};
const entry = (i: number, more = {}) => ({ author: `author${i}`, permlink: `p${i}`, title: `Post ${i}`, savedAt: i, ...more });
beforeEach(() => store.clear());

test("saved list: 40,000 planted entries are read as 30", () => {
  store.set(KEY, JSON.stringify(Array.from({ length: 40_000 }, (_, i) => entry(i))));
  assert.equal(getReadingList().length, 30);
});

test("saved list: broken entries are dropped and don't use up the 30", () => {
  store.set(KEY, JSON.stringify([null, 7, "x", {}, { author: 1, permlink: "p", title: "t", savedAt: 1 }, ...Array.from({ length: 40 }, (_, i) => entry(i))]));
  assert.deepEqual(getReadingList().map((p) => p.author), Array.from({ length: 30 }, (_, i) => `author${i}`));
});

test("saved list: an optional field of the wrong type is dropped, the entry stays", () => {
  store.set(KEY, JSON.stringify([entry(1, { community: {}, read: "yes" })]));
  assert.deepEqual(getReadingList(), [{ ...entry(1), community: undefined, read: false }]);
});

test("saved list: malformed JSON, or JSON that isn't a list, reads as empty", () => {
  for (const bad of ["{", "null", "{}", '"x"', "12"]) { store.set(KEY, bad); assert.deepEqual(getReadingList(), []); }
});

test("saved list: saving again moves a post to the top, once; read, remove and clear work", () => {
  const post = (i: number) => ({ author: `author${i}`, permlink: `p${i}`, title: `Post ${i}` }) as Parameters<typeof savePost>[0];
  for (const i of [1, 2, 3, 1]) assert.equal(savePost(post(i)), true);
  assert.deepEqual(getReadingList().map((p) => p.author), ["author1", "author3", "author2"]);
  markRead("author3/p3");
  assert.deepEqual(getReadingList().filter((p) => p.read).map((p) => p.author), ["author3"]);
  removePost("author1/p1");
  assert.equal(getReadingList().length, 2);
  clearReadingList();
  assert.deepEqual(getReadingList(), []);
});

test("saved list: a storage that refuses to write says so instead of throwing", () => {
  const ls = localStorage as unknown as { setItem: unknown }; const real = ls.setItem;
  ls.setItem = () => { throw new Error("QuotaExceededError"); };
  try { assert.equal(savePost({ author: "a", permlink: "b", title: "c" } as Parameters<typeof savePost>[0]), false); } finally { ls.setItem = real; }
});

test("postUrl: a hostile permlink stays inside the path", () => {
  assert.equal(postUrl({ author: "abc", permlink: "javascript:alert(1)/../x" }), "https://peakd.com/@abc/javascript%3Aalert(1)%2F..%2Fx");
});

test("block receipt: the block, its witness and its operations", () => {
  const n = (112144098).toLocaleString();
  assert.equal(blockReceipt({ num: 112144098, witness: "good-karma", opCount: 212 }), `Block #${n} · @good-karma · 212 ops`);
  assert.equal(blockReceipt({ num: 112144098, witness: "good-karma", opCount: 1 }), `Block #${n} · @good-karma · 1 op`);
});

test("block receipt: what is missing is left out, never shown as 0 or blank", () => {
  const n = (112144098).toLocaleString();
  assert.equal(blockReceipt({ num: 112144098, witness: "", opCount: 212 }), `Block #${n} · 212 ops`);
  assert.equal(blockReceipt({ num: 112144098, witness: "good-karma", opCount: 0 }), `Block #${n} · @good-karma`);
  assert.equal(blockReceipt({ num: 112144098, witness: "", opCount: 0 }), `Block #${n}`);
  for (const num of [0, -1, 1.5, NaN, Infinity]) assert.equal(blockReceipt({ num, witness: "good-karma", opCount: 5 }), "");
});

test("block receipt: a long name is cut, so the receipt always fits", () => {
  const long = blockReceipt({ num: 999999999, witness: "a".repeat(500), opCount: 99999 });
  assert.ok(long.includes(`@${"a".repeat(16)} `) && long.length <= 52, long);
});

// --- the run's biggest block and transfer ---
const ID = "a1956af55e7df4f0c488f7944b82d5cafb5a857d";
const block = (num: number, opCount: number, topTransfer?: BlockInfo["topTransfer"]): BlockInfo =>
  ({ num, witness: "w", opCount, transfers: 0, posts: 0, votes: 0, customJsons: 0, topTransfer });
const sent = (amount: number, symbol = "HIVE") => ({ amount, symbol, from: "alice", trx: ID });
const biggest = (...bs: BlockInfo[]) => { const t = emptyTally(); for (const b of bs) keepBiggest(t, b); return t; };

test("biggest block: the most operations wins, the first one on a tie, none when all were empty", () => {
  assert.deepEqual(biggest(block(1, 5), block(2, 9), block(3, 9), block(4, 8)).busiest, { block: 2, ops: 9 });
  assert.equal(biggest(block(1, 0), block(2, 0)).busiest, undefined);
});

test("biggest transfer: the largest amount wins, the first one on a tie, none when nothing was sent", () => {
  const t = biggest(block(1, 1, sent(5)), block(2, 1, sent(12.5, "HBD")), block(3, 1, sent(12.5)), block(4, 1));
  assert.deepEqual(t.topTransfer, { block: 2, amount: 12.5, symbol: "HBD", from: "alice", trx: ID });
  assert.equal(biggest(block(1, 3), block(2, 1, sent(0)), block(3, 1, sent(NaN)), block(4, 1, sent(7, "?"))).topTransfer, undefined);
});

test("run: every block the engine reads can become the run's biggest", () => {
  const run = { tally: emptyTally(), witnessesSeen: new Set<string>() };
  const { tallyBlock } = RunnerEngine.prototype as unknown as { tallyBlock(b: BlockInfo, startHead: number): void };
  tallyBlock.call(run, block(101, 5, sent(3)), 100);
  tallyBlock.call(run, block(102, 2, sent(8)), 100);
  assert.deepEqual(run.tally.busiest, { block: 101, ops: 5 });
  assert.equal(run.tally.topTransfer?.block, 102);
});

const parse = (b: unknown): BlockInfo => (new HiveFeed() as unknown as { parse(n: number, b: unknown): BlockInfo }).parse(7, b);
const transfer = (amount: unknown, from: unknown = "alice") => ({ operations: [{ type: "transfer_operation", value: { from, to: "bob", amount } }] });
const hive = (n: number) => ({ amount: String(n * 1000), precision: 3, nai: "@@000000021" });

test("feed: a block's biggest transfer keeps the id of its own transaction", () => {
  const ids = ["1", "2", "3"].map((c) => c.repeat(40));
  assert.deepEqual(parse({ transactions: [transfer(hive(1)), transfer(hive(30)), transfer(hive(2))], transaction_ids: ids }).topTransfer,
    { amount: 30, symbol: "HIVE", from: "alice", trx: ids[1] });
});

test("feed: a sender, an id or an amount that can't be right is left out", () => {
  for (const id of [undefined, null, 5, "", "xyz", ID + "0", ID.toUpperCase(), "../" + ID])
    assert.equal(parse({ transactions: [transfer(hive(3))], transaction_ids: [id] }).topTransfer?.trx, "", String(id));
  assert.equal(parse({ transactions: [transfer(hive(3))] }).topTransfer?.trx, "");
  for (const from of [null, 5, "<img src=x>", "a".repeat(500), "UPPER"]) assert.equal(parse({ transactions: [transfer(hive(3), from)] }).topTransfer?.from, "", String(from));
  // an amount that isn't a number doesn't hide the real transfer after it
  assert.equal(parse({ transactions: [transfer({ amount: "x", precision: 3, nai: "@@000000021" }), transfer(hive(3))] }).topTransfer?.amount, 3);
  // nor does one no account could hold: a broken node can send any number
  for (const amount of ["1e308 HIVE", "1000000000001.000 HIVE", "-5.000 HIVE", { amount: "1" + "0".repeat(300), precision: 3, nai: "@@000000021" }, { amount: "-9000", precision: 3, nai: "@@000000021" }])
    assert.equal(parse({ transactions: [transfer(amount), transfer(hive(3))] }).topTransfer?.amount, 3, JSON.stringify(amount));
  assert.equal(parse({ transactions: [transfer("1000000000000.000 HIVE")] }).topTransfer?.amount, 1e12);
  assert.equal(parse({ transactions: [transfer("-5.000 HIVE")] }).topTransfer?.amount, 0); // on its own, so nothing larger hides it
});
