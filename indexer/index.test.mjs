// Tests for the indexer's pure functions. Run with `npm test` (node --test, no dependencies).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkScore, plausibleScore, processBlocks, finalize, loadState, loadExcluded, blockNumFromId, minTimeForLevel, weekIdFromDate } from "./index.mjs";

const T0 = 1_790_000_000;              // block time of the post, seconds
const N0 = 110_000_000;                // block number of the post
const ctx = { blockNum: N0, blockTs: T0 };
// a legitimate 90 s, level-4 run that started 40 blocks (120 s) before it was posted
const legit = { action: "score", score: 3200, level: 4, durationMs: 90_000, startBlock: N0 - 40, startTs: T0 - 120 };

const blockId = (n) => n.toString(16).padStart(8, "0") + "0".repeat(32);
const iso = (sec) => new Date(sec * 1000).toISOString().slice(0, 19);
function block(n, sec, ops) {
  return { block_id: blockId(n), timestamp: iso(sec), transactions: [{ operations: ops }] };
}
const scoreOp = (account, payload) => ({
  type: "custom_json_operation",
  value: { id: "hive-runner", required_auths: [], required_posting_auths: [account], json: JSON.stringify(payload) },
});
const fresh = () => ({ lastBlock: 0, weeks: {}, lastRun: {} });

test("accepts a legitimate run", () => {
  assert.equal(checkScore(legit, ctx).ok, true);
});

test("rejects forged scores that used to pass", () => {
  const forged = [
    { score: 9_999_999 },                                                        // over the hard cap
    { score: 500_000, durationMs: 1_665_000 },                                   // hard cap, no level
    { score: 100_000, durationMs: 400_000, level: -50, startBlock: N0 - 200 },   // negative level skipped the level check
    { score: "0x7A120", durationMs: 1_665_000, level: 20, startBlock: N0 - 600 }, // string coerced to 500000
    { score: [500_000], durationMs: 1_665_000, level: 20, startBlock: N0 - 600 }, // array coerced to 500000
    { score: 2_000, durationMs: 1_000, level: 1, startBlock: N0 - 1 },           // 2000 points in one second
    { score: 1_000, level: 20, durationMs: 8_000, startBlock: N0 - 10 },         // level 20 in 8 seconds
    { score: 100_000, level: 1, durationMs: 1_800_000, startBlock: N0 - 700 },   // 30 minutes without leaving level 1
    { score: -5, level: 1, durationMs: 1_000, startBlock: N0 - 1 },
  ];
  for (const p of forged) assert.equal(plausibleScore({ action: "score", ...p }, ctx), false, JSON.stringify(p));
});

// A run of `sec` seconds that was posted right after it ended.
const runOf = (sec, level, score) => ({ action: "score", score, level, durationMs: sec * 1000, startBlock: N0 - Math.ceil(sec / 3) });
const reason = (...run) => checkScore(runOf(...run), ctx).reason;

test("the score limit is 210 points a second plus 600", () => {
  for (const [sec, level] of [[30, 2], [120, 6], [600, 15], [1800, 28]]) {
    const limit = 210 * sec + 600;
    assert.equal(reason(sec, level, limit - 1), undefined);
    assert.equal(reason(sec, level, limit), undefined);
    assert.match(reason(sec, level, limit + 1), sec === 1800 ? /out of range/ : /too high for time survived/); // the hard cap is the longest run's limit
  }
});

test("a perfect run on the busiest blocks of 2026, with the x2 boost, is accepted", () => {
  // [seconds, level, score] with every coin caught, played in the real engine on real blocks (docs/anti-cheat.md)
  for (const run of [[30, 2, 6_469], [60, 4, 12_844], [120, 6, 25_453], [300, 10, 62_998], [600, 15, 125_119]]) assert.equal(reason(...run), undefined, `${run[0]} s`);
});

test("the level must fit the time survived, both ways", () => {
  for (let level = 1; level <= 28; level++) {
    const from = minTimeForLevel(level), to = Math.min(minTimeForLevel(level + 1), 1800); // when the engine shows this level
    for (const sec of [from, (from + to) / 2, to]) assert.equal(reason(sec, level, 100), undefined, `level ${level} at ${sec} s`);
  }
  // level 10 starts at 270 s and ends at 320 s: from 10% and 2 s before to 10% and 2 s after
  assert.equal(reason(241, 10, 100), undefined);
  assert.match(reason(240.99, 10, 100), /level too high/);
  assert.equal(reason(354, 10, 100), undefined);
  assert.match(reason(354.01, 10, 100), /level too low/);
});

test("the one real score on the board is still accepted", () => {
  const real = { app: "hive-runner/0.4", action: "score", game: "Hive Runner", community: "", score: 4299, contest: "2026-W42", level: 5,
                 durationMs: 118795, postCoins: 6, startTs: 1792010245, startBlock: 110776222, nonce: "mv8kph06-m4crl3v2", ts: 1792010372 };
  assert.equal(checkScore(real, { blockNum: 110776270, blockTs: 1792010385 }).ok, true);
});

test("a long run cannot be claimed without the time having passed", () => {
  // 27-minute run "started" 10 blocks (30 s) ago
  const p = { ...legit, score: 300_000, level: 26, durationMs: 1_620_000, startBlock: N0 - 10 };
  assert.match(checkScore(p, ctx).reason, /longer than the time since it started/);
  // start block in the future
  assert.equal(plausibleScore({ ...legit, startBlock: N0 + 5 }, ctx), false);
  // no anchor at all: only tiny scores get through
  const { startBlock, startTs, ...noAnchor } = legit;
  assert.equal(plausibleScore(noAnchor, ctx), false);
  assert.equal(plausibleScore({ ...noAnchor, score: 300 }, ctx), true);
});

test("falls back to the wall-clock anchor when the block feed was down", () => {
  assert.equal(plausibleScore({ ...legit, startBlock: 0 }, ctx), true);
  assert.equal(plausibleScore({ ...legit, startBlock: 0, startTs: T0 + 3600 }, ctx), false);
  assert.equal(plausibleScore({ ...legit, startBlock: 0, durationMs: 600_000, startTs: T0 - 120 }, ctx), false);
});

test("context-less submissions can only post tiny scores", () => {
  assert.equal(plausibleScore({ score: 300 }, ctx), true);
  assert.equal(plausibleScore({ score: 2063 }, ctx), false);
});

test("processBlocks records a real wire-format score and keeps the best per account", () => {
  const state = fresh();
  const n = processBlocks(state, [
    block(N0, T0, [scoreOp("alice", legit)]),
    block(N0 + 100, T0 + 300, [scoreOp("alice", { ...legit, score: 1500, startBlock: N0 + 60 })]),
  ]);
  assert.equal(n, 2);
  const week = weekIdFromDate(new Date(T0 * 1000));
  assert.equal(state.weeks[week].alice.score, 3200);
  assert.equal(state.weeks[week].alice.level, 4);
});

test("rejects a run that overlaps the account's previous run", () => {
  const state = fresh();
  const n = processBlocks(state, [
    block(N0, T0, [scoreOp("mallory", legit)]),
    // posted 30 s later, but claims to have started 5 minutes earlier — while the first run was live
    block(N0 + 10, T0 + 30, [scoreOp("mallory", { ...legit, score: 50_000, level: 10, durationMs: 290_000, startBlock: N0 - 90 })]),
  ]);
  assert.equal(n, 1);
  assert.equal(state.weeks[weekIdFromDate(new Date(T0 * 1000))].mallory.score, 3200);
});

test("survives hostile and malformed input", () => {
  const state = fresh();
  const bad = (json) => ({ type: "custom_json_operation", value: { id: "hive-runner", required_posting_auths: ["eve"], json } });
  const blocks = [
    null,
    { block_id: blockId(N0), timestamp: "not a date", transactions: [{ operations: [scoreOp("eve", legit)] }] },
    { block_id: blockId(N0), timestamp: iso(T0), transactions: [null, { operations: [null, 7, bad("null"), bad("42"), bad("[1,2]"), bad("{oops")] }] },
    block(N0, T0, [{ type: "custom_json_operation", value: { id: "hive-runner", required_posting_auths: [{}], json: JSON.stringify(legit) } }]),
  ];
  assert.equal(processBlocks(state, blocks), 0);
});

test("an account named like an Object.prototype key is recorded", () => {
  const state = fresh();
  assert.equal(processBlocks(state, [block(N0, T0, [scoreOp("constructor", legit)])]), 1);
  const out = finalize(state, N0, false);
  assert.equal(out.contests[weekIdFromDate(new Date(T0 * 1000))][0].account, "constructor");
});

// --- all-time board ---------------------------------------------------------
const WEEK_S = 7 * 86400;
const weekAt = (i) => weekIdFromDate(new Date((T0 + i * WEEK_S) * 1000));
// `account` posts a legitimate run `i` weeks after T0 (`later` = blocks after the first one of that week)
const post = (i, account, score, later = 0) => {
  const n = N0 + i * (WEEK_S / 3) + later;
  return block(n, T0 + i * WEEK_S + later * 3, [scoreOp(account, { ...legit, score, startBlock: n - 40 })]);
};
const allTime = (state) => finalize(state, N0, false).allTime;

test("all-time: keeps each account's best run across weeks", () => {
  const state = fresh();
  processBlocks(state, [post(0, "alice", 3200), post(0, "bob", 1000), post(1, "alice", 2000), post(1, "bob", 2500)]);
  const at = (i) => T0 + i * WEEK_S;
  assert.deepEqual(allTime(state), [
    { account: "alice", score: 3200, game: "", ts: at(0), level: 4, durationMs: 90_000 }, // a worse later week changes nothing
    { account: "bob", score: 2500, game: "", ts: at(1), level: 4, durationMs: 90_000 },   // a better one replaces it
  ]);
  assert.equal(state.weeks[weekAt(1)].alice.score, 2000); // the weekly boards are separate
});

test("all-time: a best outlives its week", () => {
  const state = fresh();
  for (let i = 0; i < 8; i++) {
    processBlocks(state, [post(i, `player${i}`, 3000 - i)]);
    finalize(state, N0, false);
  }
  const out = finalize(state, N0, false);
  assert.deepEqual(Object.keys(out.contests).sort(), [2, 3, 4, 5, 6, 7].map(weekAt));
  assert.deepEqual(out.allTime.map((r) => r.account), [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `player${i}`));
});

test("all-time: a checkpoint from before the board starts from the weeks it has", () => {
  const state = fresh();
  for (let i = 0; i < 6; i++) processBlocks(state, [post(i, "alice", 2000 + (i === 0 ? 900 : i)), post(i, `player${i}`, 1000)]);
  delete state.allTime;
  // the first run after the update also brings a 7th week, which pushes week 0 out
  processBlocks(state, [post(6, "alice", 1500)]);
  const out = finalize(state, N0, false);
  assert.equal(out.contests[weekAt(0)], undefined);
  assert.deepEqual([out.allTime[0].account, out.allTime[0].score, out.allTime[0].ts], ["alice", 2900, T0]);
  assert.equal(out.allTime.length, 7);
  // and with no new score at all: seeded before the 7th week pushes week 0 out
  const quiet = fresh();
  processBlocks(quiet, [post(0, "alice", 3200), ...[1, 2, 3, 4, 5, 6].map((i) => post(i, "bob", 1000))]);
  delete quiet.allTime;
  assert.deepEqual(allTime(quiet).map((r) => [r.account, r.score]), [["alice", 3200], ["bob", 1000]]);
});

test("all-time: best first, the earlier run wins a tie, 100 rows at most", () => {
  const state = fresh();
  processBlocks(state, [post(0, "late", 3000, 500), post(0, "early", 3000), post(0, "top", 3100, 900)]);
  processBlocks(state, [post(1, "early", 3000)]); // the same score again keeps the first date
  assert.deepEqual(allTime(state).map((r) => [r.account, r.ts]), [["top", T0 + 2700], ["early", T0], ["late", T0 + 1500]]);
  processBlocks(state, Array.from({ length: 120 }, (_, i) => post(2, `p${i}`, 100 + i, i)));
  const rows = allTime(state);
  assert.equal(rows.length, 100);
  assert.equal(rows[99].score, 100 + 120 - 97); // the lowest ones are cut
  assert.equal(Object.keys(state.allTime).length, 123); // but stay in the checkpoint
});

test("all-time: a rejected score doesn't get in", () => {
  const state = fresh();
  processBlocks(state, [post(0, "alice", 3200), post(1, "alice", 499_999), post(1, "eve", 9_999_999)]);
  assert.deepEqual(allTime(state).map((r) => [r.account, r.score]), [["alice", 3200]]);
});

test("all-time: scanning the same blocks twice changes nothing", () => {
  const blocks = [post(0, "alice", 3200), post(0, "constructor", 900), post(1, "alice", 2000)];
  const state = fresh();
  processBlocks(state, blocks);
  const once = allTime(state);
  state.lastRun = {};
  processBlocks(state, blocks);
  assert.deepEqual(allTime(state), once);
  assert.equal(once.length, 2);
});

test("all-time: every run fills it from the weeks, not only the first one", () => {
  // the board was switched off for a while, so scores reached the weeks only
  const state = fresh();
  processBlocks(state, [post(0, "alice", 3000)]);
  finalize(state, N0, false);
  const old = structuredClone(state.allTime);
  processBlocks(state, [post(1, "alice", 3300), post(1, "bob", 800)]);
  state.allTime = old;
  assert.deepEqual(allTime(state).map((r) => [r.account, r.score]), [["alice", 3300], ["bob", 800]]);
});

test("all-time: on a tie the earlier week counts, whatever order the file has them in", () => {
  const state = fresh();
  processBlocks(state, [post(1, "alice", 3000), post(2, "alice", 3000)]);
  state.weeks = Object.fromEntries(Object.entries(state.weeks).reverse());
  assert.deepEqual(Object.keys(state.weeks), [weekAt(2), weekAt(1)]);
  assert.equal(allTime(state)[0].ts, T0 + WEEK_S);
});

test("each score keeps the block and transaction it came from", () => {
  const state = fresh();
  const blk = post(0, "alice", 3200);
  blk.transactions.unshift({ operations: [] });
  blk.transaction_ids = ["aa".repeat(20), "bb".repeat(20)];
  processBlocks(state, [blk, post(1, "bob", 1000)]); // the second block comes without ids
  const rows = allTime(state);
  assert.deepEqual([state.allTime.alice.block, state.allTime.alice.trx], [N0, "bb".repeat(20)]);
  assert.deepEqual([state.allTime.bob.block, state.allTime.bob.trx], [N0 + WEEK_S / 3, ""]);
  assert.equal("trx" in rows[0], false); // the public file stays as small as it was
});

test("a week's entry without a score never reaches the all-time board", () => {
  const state = { ...fresh(), weeks: { [weekAt(0)]: { alice: {}, bob: null } } };
  processBlocks(state, [post(1, "alice", 900)]);
  state.weeks[weekAt(0)] = { alice: {} };
  assert.deepEqual(allTime(state).map((r) => [r.account, r.score]), [["alice", 900]]);
});

test("an excluded account is on no board, even after it posts again", () => {
  const state = fresh();
  const boards = (excluded) => {
    const out = finalize(state, N0, false, new Set(excluded));
    return [...Object.values(out.contests), out.allTime].map((rows) => rows.map((r) => `${r.account} ${r.score}`).join(", "));
  };
  processBlocks(state, [post(0, "alice", 3000), post(0, "eve", 4000)]);
  assert.deepEqual(boards(["eve"]), ["alice 3000", "alice 3000"]);
  processBlocks(state, [post(1, "eve", 4100)]);
  assert.deepEqual(boards(["eve"]), ["alice 3000", "", "alice 3000"]);
  assert.deepEqual(boards([]), ["eve 4000, alice 3000", "eve 4100", "eve 4100, alice 3000"]); // off the list: back again
});

test("a bad excluded list stops the run", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "indexer-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "excluded.json");
  const load = (text) => { writeFileSync(path, text); return loadExcluded(path); };
  assert.deepEqual([...load('["eve", "a.b-c1"]')], ["eve", "a.b-c1"]);
  assert.equal(load("[]").size, 0);
  assert.throws(() => loadExcluded(join(dir, "none.json")), /refusing to publish without the excluded list/);
  for (const bad of ["", "[", "{}", "null", '"eve"']) assert.throws(() => load(bad), /refusing to publish/, bad);
  for (const bad of ['["@eve"]', '["Eve"]', '["eve "]', '["ev"]', "[null]", '["bob", 7]']) assert.throws(() => load(bad), /not a Hive account name/, bad);
  assert.ok(loadExcluded(fileURLToPath(new URL("excluded.json", import.meta.url)))); // the real one
});

test("a bad checkpoint stops the run instead of replacing the standings", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "indexer-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const statePath = join(dir, "state.json"), outPath = join(dir, "leaderboard.json");
  const load = (state, out) => {
    for (const [path, v] of [[statePath, state], [outPath, out]]) {
      rmSync(path, { force: true });
      if (v !== undefined) writeFileSync(path, typeof v === "string" ? v : JSON.stringify(v));
    }
    return loadState(statePath, outPath);
  };
  const row = { account: "alice", score: 3200, game: "", ts: T0, level: 4, durationMs: 90_000 };
  const { account, ...entry } = row;
  const weeks = { [weekAt(0)]: { alice: entry } };
  const good = { lastBlock: N0, weeks, allTime: { alice: entry }, lastRun: {} };
  const before = { updated: 1, current: weekAt(0), contests: { [weekAt(0)]: [row] } }; // published before this board existed
  const published = { ...before, allTime: [row] };

  // fine: a normal run, the first run after the update, a brand-new repo, a board nobody is on yet
  assert.deepEqual(load(good, published), good);
  assert.deepEqual(load({ lastBlock: N0, weeks }, before).weeks, weeks);
  assert.equal(load(undefined, undefined).lastBlock, 0);
  assert.equal(load({ lastBlock: N0, weeks: {}, allTime: {} }, { ...before, contests: {}, allTime: [] }).lastBlock, N0);

  // unreadable or misshapen
  assert.throws(() => load("{oops", published), /unreadable/);
  assert.throws(() => load({ lastBlock: N0 }, published), /unexpected shape/);
  for (const bad of [null, [], "x", 7, { alice: {} }, { alice: null }, { alice: entry, bob: { score: "9" } }]) assert.throws(() => load({ ...good, allTime: bad }, published), /unexpected allTime/);
  // the bests are gone while the public file still shows some
  const lost = /no all-time bests/;
  assert.throws(() => load(undefined, published), lost);                        // checkpoint deleted
  assert.throws(() => load({ lastBlock: N0, weeks }, published), lost);         // restored from before the board
  assert.throws(() => load({ ...good, allTime: {} }, published), lost);         // emptied
  assert.throws(() => load({ lastBlock: N0, weeks }, "{oops"), /can't tell/);   // no way to know
});

// The real script in a folder of its own, with a pretend Hive node: `blocks` are the only ones it has.
function runIndexer(t, { state, out, excluded = [], blocks = [], head }) {
  const dir = mkdtempSync(join(tmpdir(), "indexer-"));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const d of ["indexer", "data"]) mkdirSync(join(dir, d));
  const files = { "indexer/state.json": state, "data/leaderboard.json": out, "indexer/excluded.json": excluded };
  for (const [name, v] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(v));
  const node = `globalThis.fetch = async (_, { body }) => { const { method, params: p } = JSON.parse(body); const blocks = ${JSON.stringify(blocks)};
    return { json: async () => ({ result: method.endsWith("get_block_range") ? { blocks: blocks.slice(0, p.count) } : { head_block_number: ${head} } }) }; };`;
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(node)}`, fileURLToPath(new URL("index.mjs", import.meta.url))], { cwd: dir, encoding: "utf8" });
  const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  return { code: r.status, log: r.stdout + r.stderr, state: read("indexer/state.json"), out: read("data/leaderboard.json") };
}

test("the script: excluded accounts stay off the board, with and without new blocks", (t) => {
  const state = fresh();
  processBlocks(state, [post(0, "alice", 3000), post(0, "eve", 4000)]);
  const out = finalize(state, N0, false);
  state.lastBlock = N0;
  const names = (r) => [r.code, r.out.allTime.map((x) => x.account).join(), r.out.contests[weekAt(0)].map((x) => x.account).join(), r.log.includes("1 excluded")];
  assert.deepEqual(names(runIndexer(t, { state, out, excluded: ["eve"], head: N0 })), [0, "alice", "alice", true]);
  const next = block(N0 + 1, T0 + 3, [scoreOp("eve", { ...legit, score: 5000, startBlock: N0 + 1 })]);
  next.transactions[0].operations.push(scoreOp("bob", { ...legit, startBlock: N0 - 39 }));
  const r = runIndexer(t, { state, out, excluded: ["eve"], head: N0 + 1, blocks: [next] });
  assert.deepEqual(names(r), [0, "bob,alice", "bob,alice", true]);
  assert.equal(r.state.lastBlock, N0 + 1);
  const bad = runIndexer(t, { state, out, excluded: ["@eve"], head: N0 });
  assert.equal(bad.code, 1);
  assert.deepEqual(bad.out, out);
});

test("the script: stops and writes nothing when the all-time bests are gone", (t) => {
  const state = fresh();
  processBlocks(state, [post(0, "alice", 3000)]);
  const out = finalize(state, N0, false);
  const lost = { ...state, lastBlock: N0, allTime: {} };
  const r = runIndexer(t, { state: lost, out, head: N0 });
  assert.equal(r.code, 1);
  assert.match(r.log, /no all-time bests/);
  assert.deepEqual([r.state, r.out], [lost, out]);
});

test("helpers", () => {
  assert.equal(blockNumFromId("05f5e100ac3678bffba47c0d194680d6d933b3b7"), 100_000_000);
  assert.equal(minTimeForLevel(10), 270);
  assert.equal(weekIdFromDate(new Date("2026-07-06T12:00:00Z")), "2026-W28");
});
