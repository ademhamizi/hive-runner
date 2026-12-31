// Tests for scripts/leaderboard-watch.mjs: it must fire on each kind of fault and stay quiet otherwise.
// No network: assess() is pure, and the end-to-end tests run the real script against a pretend Hive node.
//   node --test scripts/test/leaderboard-watch.test.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assess, watchList } from "../leaderboard-watch.mjs";

// The one real score the leaderboard has recorded so far, exactly as it sits on chain.
const REAL = {
  account: "mcfarhat", block: 110776270, ts: 1792010385,   // 2026-10-14 20:39:45 UTC
  payload: { app: "hive-runner/0.4", action: "score", game: "Hive Runner", community: "", score: 4299, contest: "2026-W42",
             level: 5, durationMs: 118795, postCoins: 6, startTs: 1792010245, startBlock: 110776222, nonce: "mv8kph06-m4crl3v2", ts: 1792010372 },
};
const H = 3600;

// A healthy world one hour after the real score: the indexer ran 10 minutes ago and recorded it.
function world(over = {}) {
  const now = REAL.ts + H;
  const lastBlock = REAL.block + 1000;
  return {
    now, head: lastBlock + 200, staleHours: 36, watched: ["mcfarhat"], ops: [REAL],
    board: { updated: (now - 600) * 1000, current: "2026-W42", contests: { "2026-W42": [{ account: "mcfarhat", score: 4299, ts: REAL.ts }] } },
    state: { lastBlock, weeks: { "2026-W42": { mcfarhat: { score: 4299, game: "Hive Runner", ts: REAL.ts, level: 5, durationMs: 118795 } } }, lastRun: {} },
    ...over,
  };
}
const kinds = (r) => r.problems.map((p) => p.split(":")[0]);

// --- staying quiet ---------------------------------------------------------------------------------

test("quiet: the real score is on chain and on the leaderboard", () => {
  const r = assess(world());
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /1 score\(s\) on chain in the last 6 weeks; 1 recorded/);
});

test("quiet: an empty game, where nobody posted and nothing was recorded", () => {
  const w = world();
  const r = assess({ ...w, ops: [], watched: ["greateck-test"], state: { ...w.state, weeks: {} }, board: { ...w.board, contests: {} } });
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /no score has ever been recorded, and the watched accounts posted none since: an empty game, not a fault/);
});

test("quiet: a score posted after the last scan is not missed yet", () => {
  const w = world();
  const r = assess({ ...w, state: { ...w.state, lastBlock: REAL.block - 10, weeks: {} } });
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /1 not scanned yet/);
});

test("quiet: a score the anti-cheat check rejects is not missed", () => {
  const w = world();
  const forged = { ...REAL, payload: { ...REAL.payload, score: 99999 } };   // far too high for a 119 s run
  const r = assess({ ...w, ops: [forged], state: { ...w.state, weeks: {} } });
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /1 rejected by the indexer's own rules/);
});

test("quiet: a lower score in the same week is fine, since only each player's best is kept", () => {
  const lower = { ...REAL, block: REAL.block + 500, ts: REAL.ts + 1500,
                  payload: { ...REAL.payload, score: 100, startBlock: REAL.block + 440, startTs: REAL.ts + 1320, ts: REAL.ts + 1490 } };
  const r = assess(world({ ops: [REAL, lower] }));
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /2 recorded/);
});

test("quiet: a run that overlaps the player's previous run, which the indexer drops on purpose, is not missed", () => {
  // Run A is posted on Sunday 23:59 (week 42). Run B started 30 s before that and is posted on Monday
  // (week 43). One account can't be in two runs at once, so the indexer drops B and week 43 stays empty.
  const run = (ts, startTs) => ({ ...REAL, ts, block: REAL.block + (ts - REAL.ts) / 3,
                                  payload: { ...REAL.payload, startBlock: undefined, startTs, ts: ts - 5 } });
  const sunday = Date.parse("2026-10-18T23:59:00Z") / 1000;
  const a = run(sunday, sunday - 140), b = run(sunday + 120, sunday - 30);
  const w = world();
  const r = assess({ ...w, now: b.ts + H, ops: [a, b], head: b.block + 1400, board: { ...w.board, updated: (b.ts + H - 600) * 1000 },
                     state: { ...w.state, lastBlock: b.block + 1200, weeks: { "2026-W42": { mcfarhat: { score: 4299, ts: a.ts } } } } });
  assert.equal(r.status, "ok", r.problems.join("\n"));
  assert.match(r.notes.join("\n"), /1 recorded, 0 not scanned yet, 1 rejected by the indexer's own rules/);
});

test("fires: missed, the leaderboard kept a lower score than the player's best", () => {
  const w = world();
  const r = assess({ ...w, state: { ...w.state, weeks: { "2026-W42": { mcfarhat: { score: 100, ts: REAL.ts } } } } });
  assert.deepEqual(kinds(r), ["missed"]);
  assert.match(r.problems[0], /@mcfarhat scored 4299 in block 110776270 \(2026-W42\), but the leaderboard has 100/);
});

test("quiet: 35 hours without a run (the worst real gap was 25.6 h)", () => {
  const w = world();
  const r = assess({ ...w, board: { ...w.board, updated: (w.now - 35 * H) * 1000 }, head: w.state.lastBlock + (35 * H) / 3 });
  assert.equal(r.status, "ok");
});

test("quiet: when no Hive node answers, the chain checks are skipped, not alerted", () => {
  const r = assess(world({ head: null, ops: null }));
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /'behind' was not checked/);
  assert.match(r.notes.join("\n"), /'missed' was not checked/);
});

test("quiet: scores older than the 6 weeks the indexer keeps are not checked", () => {
  const w = world();
  const r = assess({ ...w, now: REAL.ts + 50 * 86400, board: { ...w.board, updated: (REAL.ts + 50 * 86400 - 600) * 1000 },
                     head: w.state.lastBlock + 1, state: { ...w.state, weeks: {} } });
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /0 score\(s\) on chain/);
});

test("quiet: a score from a week the indexer pruned on purpose is not missed", () => {
  // Weeks 43 to 48 all had scores, so the indexer kept those 6 and dropped week 42, as designed.
  const now = REAL.ts + 40 * 86400, w = world();   // 2026-11-23: still within 6 weeks of the real score
  const weeks = Object.fromEntries([43, 44, 45, 46, 47, 48].map((n) => [`2026-W${n}`, { other: { score: 1, ts: now - 86400 } }]));
  const r = assess({ ...w, now, board: { ...w.board, updated: (now - 600) * 1000 }, head: w.state.lastBlock + 1, state: { ...w.state, weeks } });
  assert.equal(r.status, "ok", r.problems.join("\n"));
});

test("quiet: a score posted after the check time is not counted, so a replay sees the chain as it was", () => {
  const w = world(), now = REAL.ts - 60;
  const r = assess({ ...w, now, board: { ...w.board, updated: (now - 600) * 1000 }, state: { ...w.state, lastBlock: REAL.block - 30, weeks: {} } });
  assert.equal(r.status, "ok");
  assert.match(r.notes.join("\n"), /0 score\(s\) on chain/);
});

// --- firing ----------------------------------------------------------------------------------------

test("fires: stale, the indexer has not published for 37 hours", () => {
  const w = world();
  const r = assess({ ...w, board: { ...w.board, updated: (w.now - 37 * H) * 1000 } });
  assert.equal(r.status, "silent");
  assert.deepEqual(kinds(r), ["stale"]);
  assert.match(r.problems[0], /last published 37\.0 h ago \(limit 36 h\)/);
});

test("fires: behind, the indexer publishes but its checkpoint stopped moving", () => {
  const w = world();
  const r = assess({ ...w, head: w.state.lastBlock + 44000 });   // 44,000 blocks = 36.7 h of chain
  assert.equal(r.status, "silent");
  assert.deepEqual(kinds(r), ["behind"]);
});

test("fires: missed, the real score was scanned but never reached the leaderboard", () => {
  const w = world();
  const r = assess({ ...w, state: { ...w.state, weeks: {} }, board: { ...w.board, contests: {} } });
  assert.equal(r.status, "silent");
  assert.deepEqual(kinds(r), ["missed"]);
  assert.match(r.problems[0], /@mcfarhat scored 4299 in block 110776270 \(2026-W42\)/);
});

test("fires: a second player's lost score is found even when the two runs overlap in time", () => {
  // The one-run-at-a-time rule is per account: two players can play at the same moment.
  const bob = { ...REAL, account: "bob", block: REAL.block + 1, ts: REAL.ts + 3 };
  const r = assess(world({ ops: [REAL, bob] }));   // the leaderboard has only @mcfarhat
  assert.deepEqual(kinds(r), ["missed"]);
  assert.match(r.problems[0], /@bob scored 4299/);
});

test("fires: a lower threshold suits the 10-minute cron", () => {
  const w = world();
  const r = assess({ ...w, staleHours: 2, board: { ...w.board, updated: (w.now - 3 * H) * 1000 } });
  assert.deepEqual(kinds(r), ["stale"]);
});

// --- the last hop: state.json has the score, does leaderboard.json show it? (fix 1 from review) ----

test("fires: unpublished, state has the score but the published board is empty", () => {
  const w = world();
  const r = assess({ ...w, board: { ...w.board, contests: {} } });
  assert.deepEqual(kinds(r), ["unpublished"]);
  assert.match(r.problems[0], /@mcfarhat's 4299 \(2026-W42\) is in state.json, but leaderboard.json has no 2026-W42 at all/);
});

test("fires: unpublished, the board shows a lower score than state", () => {
  const w = world();
  const r = assess({ ...w, board: { ...w.board, contests: { "2026-W42": [{ account: "mcfarhat", score: 1, ts: REAL.ts }] } } });
  assert.deepEqual(kinds(r), ["unpublished"]);
  assert.match(r.problems[0], /leaderboard.json shows 1/);
});

test("fires: unpublished, the board has a nonsense week only", () => {
  const w = world();
  const r = assess({ ...w, board: { ...w.board, contests: { "1999-W99": "nonsense" } } });
  assert.deepEqual(kinds(r), ["unpublished"]);
});

test("fires: unpublished, the week is there but the player is not", () => {
  const w = world();
  const r = assess({ ...w, board: { ...w.board, contests: { "2026-W42": [{ account: "someone", score: 10, ts: REAL.ts }] } } });
  assert.match(r.problems.join("\n"), /does not list @mcfarhat in 2026-W42/);
});

test("quiet: a full week (100 rows) that ranks the score out leaves it off on purpose", () => {
  const w = world();
  const full = Array.from({ length: 100 }, (_, i) => ({ account: `p${i}`, score: 5000 + i, ts: REAL.ts }));
  const r = assess({ ...w, board: { ...w.board, contests: { "2026-W42": full } } });
  assert.equal(r.status, "ok");
});

test("fires: a full week whose lowest row is below the score still had to list it", () => {
  const w = world();
  const full = Array.from({ length: 100 }, (_, i) => ({ account: `p${i}`, score: 100 + i, ts: REAL.ts }));
  const r = assess({ ...w, board: { ...w.board, contests: { "2026-W42": full } } });
  assert.deepEqual(kinds(r), ["unpublished"]);
});

test("quiet: a higher score on the board than in state is fine (the board is never behind)", () => {
  const w = world();
  const r = assess({ ...w, board: { ...w.board, contests: { "2026-W42": [{ account: "mcfarhat", score: 5000, ts: REAL.ts }] } } });
  assert.equal(r.status, "ok");
});

test("cannot check: a file with the wrong shape", () => {
  const r = assess(world({ state: { weeks: {} } }));
  assert.equal(r.status, "unreadable");
});

test("watch list: extra accounts first, then known players newest first, valid names only, at most 25", () => {
  const weeks = { "2026-W42": { old: { ts: 1 }, newer: { ts: 2 } }, "2026-W43": { newest: { ts: 3 }, "Bad Name": { ts: 4 } } };
  assert.deepEqual(watchList({ weeks }, ["canary"]), ["canary", "newest", "newer", "old"]);
  const many = { w: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`player${i}`, { ts: i }])) };
  assert.equal(watchList({ weeks: many }).length, 25);
});

test("quiet: an excluded account's score is off the leaderboard on purpose", () => {
  const w = world(), eve = { ...REAL, account: "eve" };
  const excluded = new Set(["eve"]);
  const gone = { ...w, ops: [REAL, eve], excluded };                       // on chain, on neither file
  assert.equal(assess(gone).status, "ok");
  assert.match(assess(gone).notes.join("\n"), /1 excluded account\(s\) not checked/);
  assert.deepEqual(kinds(assess({ ...gone, excluded: new Set() })), ["missed"]);   // the control
  assert.deepEqual(kinds(assess({ ...gone, state: { ...w.state, weeks: {} } })), ["missed"]);   // everyone else is still checked
  assert.deepEqual(watchList({ weeks: { w: { eve: { ts: 2 }, bob: { ts: 1 } } } }, ["eve", "carol"], excluded), ["carol", "bob"]);
});

// --- the real script, end to end, against a pretend Hive node --------------------------------------

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "leaderboard-watch.mjs");
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function files(board, state, excluded = []) {
  const d = mkdtempSync(join(tmpdir(), "leaderboard-watch-")); dirs.push(d);
  writeFileSync(join(d, "leaderboard.json"), JSON.stringify(board));
  writeFileSync(join(d, "state.json"), JSON.stringify(state));
  writeFileSync(join(d, "excluded.json"), JSON.stringify(excluded));
  return { HIVE_RUNNER_DATA_URL: join(d, "leaderboard.json"), HIVE_RUNNER_STATE_URL: join(d, "state.json"), HIVE_RUNNER_EXCLUDED_URL: join(d, "excluded.json") };
}

async function fakeHive(t, head, ops) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { method, params } = JSON.parse(body);
      let result = null;
      if (method === "condenser_api.get_dynamic_global_properties") result = { head_block_number: head };
      if (method === "condenser_api.get_account_history") {
        result = ops.filter((o) => (o.auths ?? [o.account]).includes(params[0])).map((o, i) => [i, {
          block: o.block, timestamp: new Date(o.ts * 1000).toISOString().slice(0, 19),
          op: ["custom_json", { id: "hive-runner", required_auths: [], required_posting_auths: o.auths ?? [o.account], json: JSON.stringify(o.payload) }],
        }]);
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

function run(env, args = []) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}

test("end to end: healthy exits 0, and --quiet prints nothing", async (t) => {
  const w = world();
  const env = { ...files(w.board, w.state), HIVE_RUNNER_NODES: await fakeHive(t, w.head, [REAL]), HIVE_RUNNER_NOW: String(w.now) };
  const r = await run(env, ["--quiet"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
});

test("end to end: a lost first score is caught through HIVE_RUNNER_WATCH_ACCOUNTS", async (t) => {
  const w = world();   // the indexer recorded nobody, so only an account named in the setting is checked
  const env = { ...files(w.board, { ...w.state, weeks: {} }), HIVE_RUNNER_NODES: await fakeHive(t, w.head, [REAL]),
                HIVE_RUNNER_WATCH_ACCOUNTS: "mcfarhat", HIVE_RUNNER_NOW: String(w.now) };
  const r = await run(env, ["--quiet"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /SILENT, a person should look/);
  assert.match(r.out, /missed: 1 valid score\(s\)/);
});

test("end to end: a score kept off the board by the excluded list is no alert, a bad list exits 2", async (t) => {
  const w = world(), hidden = { ...w.board, contests: { "2026-W42": [] } };   // recorded, not published
  const node = await fakeHive(t, w.head, [REAL]);
  const go = (excluded) => run({ ...files(hidden, w.state, excluded), HIVE_RUNNER_NODES: node, HIVE_RUNNER_NOW: String(w.now) });
  const [on, off, bad] = await Promise.all([go(["mcfarhat"]), go([]), go(["@mcfarhat"])]);
  assert.equal(on.code, 0);
  assert.match(on.out, /1 excluded account\(s\) not checked/);
  assert.equal(off.code, 1);
  assert.match(off.out, /unpublished: 1/);
  assert.equal(bad.code, 2);
  assert.match(bad.out, /not a Hive account name/);
});

test("end to end: a known player's next score is lost, with no setting needed", async (t) => {
  const w = world(), later = 6 * 86400;   // six days later, in week 2026-W43
  const next = { ...REAL, block: REAL.block + later / 3, ts: REAL.ts + later,
                 payload: { ...REAL.payload, contest: "2026-W43", startBlock: REAL.block + later / 3 - 48, startTs: REAL.ts + later - 140, ts: REAL.ts + later - 13 } };
  const now = next.ts + H, state = { ...w.state, lastBlock: next.block + 1000 };   // scanned past it, still only W42 recorded
  const env = { ...files({ ...w.board, updated: (now - 600) * 1000 }, state),
                HIVE_RUNNER_NODES: await fakeHive(t, state.lastBlock + 200, [REAL, next]), HIVE_RUNNER_NOW: String(now) };
  const r = await run(env);
  assert.equal(r.code, 1);
  assert.match(r.out, /missed: 1 valid score\(s\).*@mcfarhat scored 4299 in block 110949070 \(2026-W43\)/);
  assert.match(r.out, /1 recorded/);
});

test("end to end: an unreadable leaderboard exits 2", async () => {
  const w = world();
  const env = { ...files(w.board, w.state), HIVE_RUNNER_DATA_URL: join(tmpdir(), "no-such-leaderboard.json"), HIVE_RUNNER_NOW: String(w.now) };
  const r = await run(env);
  assert.equal(r.code, 2);
  assert.match(r.out, /COULD NOT CHECK/);
});

test("end to end: every Hive node down is not an alert", async () => {
  const w = world();
  const env = { ...files(w.board, w.state), HIVE_RUNNER_NODES: "http://127.0.0.1:9", HIVE_RUNNER_NOW: String(w.now) };
  const r = await run(env);
  assert.equal(r.code, 0);
  assert.match(r.out, /'behind' was not checked/);
  assert.match(r.out, /'missed' was not checked/);   // and not "an empty game", which would hide the outage
});

test("end to end: a score signed for another account is credited to that account only", async (t) => {
  // An op signed by [bob, mcfarhat] shows up in both histories; the indexer credits the first signer.
  const w = world();
  const shared = { ...REAL, account: "bob", auths: ["bob", "mcfarhat"] };
  const state = { ...w.state, weeks: { "2026-W42": { bob: { score: 4299, ts: REAL.ts } } } };
  const board = { ...w.board, contests: { "2026-W42": [{ account: "bob", score: 4299, ts: REAL.ts }] } };   // as the indexer publishes it
  const env = { ...files(board, state), HIVE_RUNNER_NODES: await fakeHive(t, w.head, [shared]),
                HIVE_RUNNER_WATCH_ACCOUNTS: "mcfarhat", HIVE_RUNNER_NOW: String(w.now) };
  const r = await run(env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 watched account\(s\): 1 score\(s\) on chain in the last 6 weeks; 1 recorded/);
});
