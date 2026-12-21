// node --test --experimental-strip-types src/achievements/achievements.test.ts   (Node 22.6+; npm test)
// Every predicate at its boundary: just under, exactly at, just over.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACHIEVEMENTS, evaluate, newlyUnlocked, progressOf, proofOf, cleanRun, type Facts, type RunFact } from "./achievements.ts";
import { parseScoreOps } from "./chain.ts";

const T0 = 1_797_000_000;
const run = (o: Partial<RunFact> = {}): RunFact => ({ score: 0, level: 1, durationMs: 0, postCoins: 0, ts: T0, ...o });
const runs = (n: number, o: Partial<RunFact> = {}) => Array.from({ length: n }, (_, i) => run({ ts: T0 + i, ...o }));
const byId = (id: string) => ACHIEVEMENTS.find((a) => a.id === id)!;
const unlocked = (id: string, facts: Facts) => evaluate(facts).find((v) => v.id === id)!.unlocked;
const local = (l: RunFact[]): Facts => ({ chain: [], local: l });
const chain = (c: RunFact[]): Facts => ({ chain: c, local: [] });

// [id, facts just under, exactly at, just over]
const BOUNDARIES: Array<[string, Facts, Facts, Facts]> = [
  ["first-post", chain([]), chain(runs(1)), chain(runs(2))],
  ["score-1000", local([run({ score: 999 })]), local([run({ score: 1000 })]), local([run({ score: 1001 })])],
  ["level-5", local([run({ level: 4 })]), local([run({ level: 5 })]), local([run({ level: 6 })])],
  ["survive-120", local([run({ durationMs: 119_999 })]), local([run({ durationMs: 120_000 })]), local([run({ durationMs: 121_000 })])],
  ["coins-50", local([run({ postCoins: 25 }), run({ postCoins: 24 })]), local([run({ postCoins: 25 }), run({ postCoins: 25 })]), local([run({ postCoins: 25 }), run({ postCoins: 26 })])],
  ["runs-25", local(runs(24)), local(runs(25)), local(runs(26))],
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
  const facts: Facts = { chain: [run({ postCoins: 30 })], local: [run({ postCoins: 30 })] };
  assert.equal(progressOf(byId("coins-50"), facts), 30);
  assert.equal(unlocked("coins-50", facts), false);
  assert.equal(progressOf(byId("coins-50"), { chain: [run({ postCoins: 40 })], local: [run({ postCoins: 12 })] }), 40);
  assert.equal(progressOf(byId("coins-50"), { chain: [run({ postCoins: 12 })], local: [run({ postCoins: 40 })] }), 40);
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
  const v = evaluate({ chain: [], local: [run({ score: 2000 })] }).find((x) => x.id === "score-1000")!;
  assert.equal(v.unlocked && v.proof, undefined, "earned locally only: no chain proof");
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
    [i, { block: 100 + i, trx_id: `t${i}`, timestamp: "2026-12-20T10:00:00", op: ["custom_json", { id, json, required_auths: [], required_posting_auths: [signer] }] }];
  const score = (s: number) => JSON.stringify({ app: "hive-runner/0.4", action: "score", score: s, level: 3, durationMs: 50_000, postCoins: 2 });
  const history = [
    op("hive-runner", "alice", score(1200), 1),                       // kept
    op("sm_battle", "alice", score(9999), 2),                          // another app
    op("hive-runner", "mallory", score(9999), 3),                      // someone else signed it
    op("hive-runner", "alice", JSON.stringify({ action: "vote" }), 4), // not a score
    op("hive-runner", "alice", "{not json", 5),                        // malformed
    op("hive-runner", "alice", JSON.stringify({ action: "score", score: "9999" }), 6), // string score
    [7, { op: ["transfer", {}] }],                                    // another op type
  ];
  assert.deepEqual(parseScoreOps(history, "alice"), [
    { score: 1200, level: 3, durationMs: 50_000, postCoins: 2, ts: Date.parse("2026-12-20T10:00:00Z") / 1000, block: 101, trx: "t1" },
  ]);
  assert.deepEqual(parseScoreOps({ not: "a list" }, "alice"), []);
});
