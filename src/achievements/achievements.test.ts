// npm test bundles this with esbuild (it comes with vite), then runs it with node --test.
// Every predicate at its boundary: just under, exactly at, just over.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACHIEVEMENTS, currentStreak, evaluate, longestStreak, newlyUnlocked, progressOf, proofOf, cleanRun, utcDay, type Facts, type RunFact } from "./achievements.ts";
import { fetchChainRuns, parseScoreOps } from "./chain.ts";

const T0 = 1_797_000_000;
const DAY = 86_400;
const D0 = utcDay(T0);
const run = (o: Partial<RunFact> = {}): RunFact => ({ score: 0, level: 1, durationMs: 0, postCoins: 0, ts: T0, ...o });
const runs = (n: number, o: Partial<RunFact> = {}) => Array.from({ length: n }, (_, i) => run({ ts: T0 + i, ...o }));
const byId = (id: string) => ACHIEVEMENTS.find((a) => a.id === id)!;
const unlocked = (id: string, facts: Facts) => evaluate(facts).find((v) => v.id === id)!.unlocked;
const local = (l: RunFact[]): Facts => ({ chain: [], local: l, day: D0 });
const chain = (c: RunFact[] | null, day = D0): Facts => ({ chain: c, local: [], day });
/** One posted run on each of these days, counted from D0 (0 = that day, -1 = the day before). */
const onDays = (...days: number[]) => days.map((d) => run({ ts: (D0 + d) * DAY + 3600, block: D0 + d, trx: `d${d}` }));
const lastDays = (n: number) => onDays(...Array.from({ length: n }, (_, i) => i - n + 1)); // n days, ending on D0

// [id, facts just under, exactly at, just over]
const BOUNDARIES: Array<[string, Facts, Facts, Facts]> = [
  ["first-post", chain([]), chain(runs(1)), chain(runs(2))],
  ["score-1000", local([run({ score: 999 })]), local([run({ score: 1000 })]), local([run({ score: 1001 })])],
  ["level-5", local([run({ level: 4 })]), local([run({ level: 5 })]), local([run({ level: 6 })])],
  ["survive-120", local([run({ durationMs: 119_999 })]), local([run({ durationMs: 120_000 })]), local([run({ durationMs: 121_000 })])],
  ["coins-50", local([run({ postCoins: 25 }), run({ postCoins: 24 })]), local([run({ postCoins: 25 }), run({ postCoins: 25 })]), local([run({ postCoins: 25 }), run({ postCoins: 26 })])],
  ["runs-25", local(runs(24)), local(runs(25)), local(runs(26))],
  ["signed-30", chain(lastDays(29)), chain(lastDays(30)), chain(lastDays(31))],
  ["total-10000", local([run({ score: 5000 }), run({ score: 4999 })]), local([run({ score: 5000 }), run({ score: 5000 })]), local([run({ score: 5000 }), run({ score: 5001 })])],
];

test("every achievement has a boundary test, and there are at least 6", () => {
  assert.ok(ACHIEVEMENTS.length >= 6);
  assert.deepEqual(BOUNDARIES.map((b) => b[0]).sort(), ACHIEVEMENTS.map((a) => a.id).sort());
});

for (const [id, under, at, over] of BOUNDARIES) {
  test(`${id}: locked just under, unlocked exactly at and just over`, () => {
    assert.equal(unlocked(id, under), false, "just under");
    assert.equal(unlocked(id, at), true, "exactly at");
    assert.equal(unlocked(id, over), true, "just over");
  });
}

test("single-run badges need one run, not a total: two 600-point runs are not 1,000 in one run", () => {
  assert.equal(unlocked("score-1000", local([run({ score: 600 }), run({ score: 600 })])), false);
});

test("119.999 s counts as 119 s: survival is whole seconds", () => {
  assert.equal(progressOf(byId("survive-120"), local([run({ durationMs: 119_999 })])), 119);
});

test("chain and local take the larger, never the sum (a posted run is in both lists)", () => {
  const facts: Facts = { chain: [run({ postCoins: 30 })], local: [run({ postCoins: 30 })], day: D0 };
  assert.equal(progressOf(byId("coins-50"), facts), 30);
  assert.equal(unlocked("coins-50", facts), false);
  assert.equal(progressOf(byId("coins-50"), { chain: [run({ postCoins: 40 })], local: [run({ postCoins: 12 })], day: D0 }), 40);
  assert.equal(progressOf(byId("coins-50"), { chain: [run({ postCoins: 12 })], local: [run({ postCoins: 40 })], day: D0 }), 40);
});

test("'On the chain' counts posted runs only: local runs never unlock it", () => {
  assert.equal(unlocked("first-post", local(runs(100))), false);
});

test("progress is capped at the target, for the '7/30' display", () => {
  const v = evaluate(local([run({ score: 9999 })])).find((x) => x.id === "score-1000")!;
  assert.equal(v.progress, 1000);
});

test("proof: the chain op at which the posted runs, oldest first, first reached the target", () => {
  const c = [
    run({ score: 5000, ts: T0 + 30, block: 30, trx: "c" }),
    run({ score: 4000, ts: T0 + 10, block: 10, trx: "a" }),
    run({ score: 2000, ts: T0 + 20, block: 20, trx: "b" }),
  ];
  assert.deepEqual(proofOf(byId("total-10000"), c), { block: 30, trx: "c", ts: T0 + 30 }); // 4000+2000 < 10000 <= +5000
  assert.deepEqual(proofOf(byId("score-1000"), c), { block: 10, trx: "a", ts: T0 + 10 });  // the oldest run over 1,000
  assert.equal(proofOf(byId("level-5"), c), undefined);                                     // never reached
  const v = evaluate(local([run({ score: 2000 })])).find((x) => x.id === "score-1000")!;
  assert.equal(v.unlocked && v.proof, undefined, "earned locally only: no chain proof");
});

const signed = (f: Facts) => evaluate(f).find((v) => v.id === "signed-30")!;

test("the streak counts UTC days: many posts in one day are one day, in any order", () => {
  const day = [run({ ts: D0 * DAY }), run({ ts: D0 * DAY + DAY - 1 }), run({ ts: D0 * DAY + 50 })]; // 00:00:00 to 23:59:59
  assert.equal(longestStreak(day), 1);
  assert.equal(longestStreak([run({ ts: D0 * DAY - 1 }), run({ ts: D0 * DAY })]), 2, "one second apart, over midnight UTC");
  assert.equal(longestStreak(onDays(0, -2, -1, -2)), 3);
  assert.equal(longestStreak(onDays(0, -1, -1, -2)), 3, "two posts on a day in the middle don't split the row");
  assert.equal(longestStreak([]), 0);
});

test("a missed day ends the row: 29 + 1 day is not 30 in a row", () => {
  const gap = [...onDays(...Array.from({ length: 29 }, (_, i) => i - 30)), ...onDays(0)]; // day -1 is missing
  assert.equal(longestStreak(gap), 29);
  assert.equal(signed(chain(gap)).unlocked, false);
  assert.equal(signed(chain(gap)).progress, 1, "shows the row that is still going, not the lost one");
});

test("the row is still going until a whole UTC day is missed", () => {
  const seven = lastDays(7);
  assert.equal(currentStreak(seven, D0), 7, "posted today");
  assert.equal(currentStreak(seven, D0 + 1), 7, "today's score is not posted yet");
  assert.equal(currentStreak(seven, D0 + 2), 0, "yesterday was missed");
  assert.equal(currentStreak([], D0), 0);
});

test("30 days once is enough: missing days later doesn't lock it again, and the proof is day 30", () => {
  const v = signed(chain(lastDays(31), D0 + 200));
  assert.equal(v.unlocked, true);
  assert.equal(v.progress, 30);
  const earlier = onDays(...Array.from({ length: 30 }, (_, i) => i - 80)); // 30 in a row, then a break, then 2 days
  assert.equal(signed(chain([...earlier, ...onDays(-1, 0)])).unlocked, true);
  assert.deepEqual(v.proof, { block: D0 - 1, trx: "d-1", ts: (D0 - 1) * DAY + 3600 }); // 31 days ending on D0: the 30th is D0 - 1
});

test("runs that were only played, not posted, never count as signed days", () => {
  assert.equal(signed({ chain: [], local: lastDays(60), day: D0 }).progress, 0);
});

test("a guest's chain badges are 'unknown', not 0/30; an account with no posts is a real 0", () => {
  const guest = evaluate(chain(null)).filter((v) => v.unknown).map((v) => v.id);
  assert.deepEqual(guest, ACHIEVEMENTS.filter((a) => a.chainOnly).map((a) => a.id));
  assert.equal(evaluate(chain([])).some((v) => v.unknown), false);
});

test("proof finds the same op as trying every prefix, for every badge", () => {
  let x = 7; const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n;
  for (let round = 0; round < 40; round++) {
    const c = Array.from({ length: 60 }, (_, i) => run({ score: rnd(1400), level: 1 + rnd(6), durationMs: rnd(130_000), postCoins: rnd(4), ts: (D0 + rnd(45)) * DAY + i, block: i, trx: `r${i}` }));
    const sorted = [...c].sort((a, b) => a.ts - b.ts);
    for (const a of ACHIEVEMENTS) {
      const k = sorted.findIndex((_, i) => a.measure(sorted.slice(0, i + 1)) >= a.target);
      assert.equal(proofOf(a, c)?.trx, k < 0 ? undefined : sorted[k].trx, a.id);
    }
  }
});

test("newlyUnlocked: only the badges that changed from locked to unlocked get a toast", () => {
  const before = evaluate(local([run({ score: 999, level: 5 })]));
  const after = evaluate(local([run({ score: 999, level: 5 }), run({ score: 1000 })]));
  assert.deepEqual(newlyUnlocked(before, after).map((v) => v.id), ["score-1000"]);
  assert.deepEqual(newlyUnlocked(after, after), []);
});

test("cleanRun rejects untrusted shapes instead of coercing them", () => {
  assert.equal(cleanRun({ score: "1000" }, T0), null, "a string is not a score");
  assert.equal(cleanRun({ score: -1 }, T0), null);
  assert.equal(cleanRun({ score: NaN }, T0), null);
  assert.equal(cleanRun({ score: 500_001 }, T0), null, "over the indexer's hard cap");
  assert.equal(cleanRun([1000], T0), null);
  assert.equal(cleanRun(null, T0), null);
  assert.equal(cleanRun({ score: 10 }, NaN), null, "no time");
  assert.deepEqual(cleanRun({ score: 10.7, level: "9", durationMs: -5 }, T0), { score: 10, level: 0, durationMs: 0, postCoins: 0, ts: T0 });
});

test("parseScoreOps keeps only this account's hive-runner score ops", () => {
  const op = (id: string, signer: string, json: string, i: number) =>
    [i, { block: 100 + i, trx_id: `t${i}`, timestamp: "2026-12-20T10:00:00", op: { type: "custom_json_operation", value: { id, json, required_auths: [], required_posting_auths: [signer] } } }];
  const score = (s: number) => JSON.stringify({ app: "hive-runner/0.4", action: "score", score: s, level: 3, durationMs: 50_000, postCoins: 2 });
  const history = [
    op("hive-runner", "alice", score(1200), 1),                       // kept
    op("sm_battle", "alice", score(9999), 2),                          // another app
    op("hive-runner", "mallory", score(9999), 3),                      // someone else signed it
    op("hive-runner", "alice", JSON.stringify({ action: "vote" }), 4), // not a score
    op("hive-runner", "alice", "{not json", 5),                        // malformed
    op("hive-runner", "alice", JSON.stringify({ action: "score", score: "9999" }), 6), // string score
    [7, { op: { type: "transfer_operation", value: {} } }],           // another op type
    null, [8], [9, null], [10, { op: null }],                         // not entries at all
  ];
  assert.deepEqual(parseScoreOps(history, "alice"), [
    { score: 1200, level: 3, durationMs: 50_000, postCoins: 2, ts: Date.parse("2026-12-20T10:00:00Z") / 1000, block: 101, trx: "t1" },
  ]);
  assert.deepEqual(parseScoreOps({ not: "a list" }, "alice"), []);
});

// --- reading the history, with a fake node ---------------------------------------------------------
type Fake = (node: string, p: { account: string; start: number; limit: number; operation_filter_low: number }) => unknown;
async function withNodes<T>(fake: Fake, f: (calls: Array<{ node: string; start: number; limit: number }>) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: Array<{ node: string; start: number; limit: number }> = [];
  globalThis.fetch = (async (url: unknown, init: { body: string }) => {
    const q = JSON.parse(init.body);
    assert.equal(q.method, "account_history_api.get_account_history");
    assert.equal(q.params.operation_filter_low, 262144, "custom_json only");
    assert.ok(q.params.limit >= 1 && q.params.limit <= 1000 && (q.params.start === -1 || q.params.limit <= q.params.start + 1), "a call nodes accept");
    const node = new URL(String(url)).host;
    calls.push({ node, start: q.params.start, limit: q.params.limit });
    return new Response(JSON.stringify(fake(node, q.params)));
  }) as typeof fetch;
  try { return await f(calls); } finally { globalThis.fetch = real; }
}
/** An account with `n` custom_json ops, `perDay` of them a day up to D0; every `every`-th is a score. */
const account = (n: number, perDay: number, every: number, shift = 0): Fake => (_node, p) => {
  const top = n - 1 + shift, from = p.start === -1 ? top : Math.min(p.start, top);
  const history = [];
  for (let seq = Math.max(shift, from - p.limit + 1); seq <= from; seq++) {
    const i = seq - shift, ts = (D0 + 1) * DAY - 1 - Math.floor(((n - 1 - i) * DAY) / perDay);
    history.push([seq, { block: i, trx_id: `t${i}`, timestamp: new Date(ts * 1000).toISOString().slice(0, 19), op: { type: "custom_json_operation",
      value: { id: i % every ? "sm_battle" : "hive-runner", json: JSON.stringify({ action: "score", score: 10 }), required_auths: [], required_posting_auths: ["alice"] } } }]);
  }
  return { result: { history } };
};

test("one call is enough for a small account, and for one with no history", async () => {
  await withNodes(account(40, 1, 1), async (calls) => {
    const r = await fetchChainRuns("alice");
    assert.deepEqual([r.runs.length, r.since, calls.length], [40, undefined, 1]);
    assert.equal(longestStreak(r.runs), 40);
  });
  await withNodes(() => ({ result: { history: [] } }), async () => assert.deepEqual(await fetchChainRuns("alice"), { runs: [] }));
});

test("a busy account: 35 signed days spread over 7 pages are all found, none twice", async () => {
  await withNodes(account(7000, 200, 200), async (calls) => { // 200 ops a day, one of them a score
    const r = await fetchChainRuns("alice");
    assert.equal(calls.length > 1 && new Set(r.runs.map((x) => x.trx)).size === r.runs.length, true);
    assert.equal(longestStreak(r.runs), 35);
    assert.equal(r.since, undefined);
  });
});

test("paging stops at the game's first day, not at the account's", async () => {
  await withNodes(account(50_000, 10, 10), async (calls) => { // 5,000 days of history
    const r = await fetchChainRuns("alice");
    assert.equal(r.since, undefined);
    assert.ok(calls.length <= 3, `${calls.length} calls`);
  });
});

test("the page limit holds for a very busy account, and the read says where it stopped", async () => {
  await withNodes(account(500_000, 2000, 2000), async (calls) => { // 2,000 ops a day: 10 pages are 5 days
    const r = await fetchChainRuns("alice");
    assert.equal(calls.length, 10);
    assert.equal(utcDay(r.since!), D0 - 4);
    assert.equal(longestStreak(r.runs), 5);
  });
});

test("a node that fails halfway: the read starts over on the next node, whose numbers differ", async () => {
  const first = account(3000, 100, 100), second = account(3000, 100, 100, 179); // the same history, numbered 179 higher
  let n = 0;
  await withNodes((node, p) => (node === "api.hive.blog" ? (++n > 1 ? { error: { message: "busy" } } : first(node, p)) : second(node, p)), async (calls) => {
    const r = await fetchChainRuns("alice");
    assert.equal(longestStreak(r.runs), 30);
    assert.equal(r.runs.length, 30);
    assert.deepEqual(calls.filter((c) => c.node !== "api.hive.blog").map((c) => c.start)[0], -1);
  });
});

test("an answer without a history is a failure, never 'no scores'", async () => {
  await withNodes(() => ({ result: {} }), async (calls) => {
    await assert.rejects(fetchChainRuns("alice"));
    assert.equal(calls.length, 3, "every node was asked");
  });
  // a node that repeats the same page instead of going back must not count it again
  const page = account(5000, 100, 100);
  await withNodes((node, p) => page(node, { ...p, start: -1, limit: 1000 }), async () => assert.rejects(fetchChainRuns("alice")));
});
