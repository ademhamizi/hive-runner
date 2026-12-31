#!/usr/bin/env node
// Leaderboard watch (card A3): tells a person when the contest leaderboard has gone silent because
// something broke, and stays quiet when it is silent only because nobody played.
//
// WHAT "SILENT" MEANS
// An empty leaderboard has two possible causes: nobody posted a score (an empty game), or scores were
// posted and the pipeline lost them (a fault). From July to October 2026 the indexer ran 1,301 times
// and found nothing, and the leaderboard file alone cannot tell those two apart. So this watch looks
// for evidence of a fault, from three independent angles, and alerts only on evidence:
//   1. stale   the indexer has not published for more than STALE_HOURS       (it is not running)
//   2. behind  its checkpoint is more than STALE_HOURS of blocks behind the    (it runs, but does not
//              chain head                                                       scan)
//   3. missed  a score that passes the indexer's own rules is on chain, in a   (it scans, but does not
//              block the indexer already scanned, but not on the leaderboard    find)
// Check 3 reads, from the chain, the recent scores of every player the indexer already knows, plus
// HIVE_RUNNER_WATCH_ACCOUNTS, and replays them through the indexer's own processBlocks(). Those
// players are the canaries: whenever any of them plays, the whole pipeline (chain → indexer → public
// file) is checked end to end. A score state.json records must also show in leaderboard.json, the file
// the game reads ("unpublished"). When none of them has posted, an empty leaderboard is an empty game.
// Accounts in indexer/excluded.json are kept off the leaderboard on purpose, so they are not checked.
//
// WHY 36 HOURS (the full numbers are in docs/operations.md)
//   - An hourly check over all 1,530 indexer runs from July to December 2026 would have raised
//     1 false alarm at a 24 h limit and 0 at 30 h. The worst real gap was 25.6 h, so 36 h leaves
//     about 10 h of margin.
//   - One indexer run scans at most 40,000 blocks (about 33 h of chain). Past that, one run can no
//     longer catch up, so at 36 h the leaderboard is really behind, not just late.
//   Lower it when the indexer runs more often.
//
// It reads only public data and needs no credentials: the leaderboard, the indexer's checkpoint and its
// excluded list from raw.githubusercontent.com, and public Hive API nodes.
//
// USAGE   node scripts/leaderboard-watch.mjs [--quiet]
//   exit 0   fine, or an empty game       (--quiet prints nothing in this case)
//   exit 1   silent: a person should look (prints what is wrong and why)
//   exit 2   could not check: the leaderboard files could not be read, after 3 tries
//
// SETTINGS (environment variables, all optional)
//   HIVE_RUNNER_STALE_HOURS     36    hours without progress before it alerts
//   HIVE_RUNNER_WATCH_ACCOUNTS  (none) extra accounts to verify, comma-separated: for example a test
//                               account that posts a score now and then (it needs a posting key, so
//                               whoever runs that account runs that part)
//   HIVE_RUNNER_DATA_URL        the public leaderboard.json (a URL or a local file)
//   HIVE_RUNNER_STATE_URL       the public state.json (a URL or a local file)
//   HIVE_RUNNER_EXCLUDED_URL    the public excluded.json (a URL or a local file)
//   HIVE_RUNNER_NODES           Hive API nodes, comma-separated
//   HIVE_RUNNER_NOW             the time, in Unix seconds (for tests)

import { readFile } from "node:fs/promises";
import { excludedAccounts, processBlocks, weekIdFromDate } from "../indexer/index.mjs";

const RAW = "https://raw.githubusercontent.com/hdev-core/hive-runner/main";
const NODES = ["https://api.hive.blog", "https://api.deathwing.me", "https://api.openhive.network", "https://techcoderx.com"];
const CUSTOM_ID = "hive-runner";
const BLOCK_SECONDS = 3;
const KEEP_WEEKS = 6;             // the indexer keeps this many weeks (indexer/index.mjs), so older scores are gone
const LOOKBACK_S = KEEP_WEEKS * 7 * 86400;
const TOP_PER_WEEK = 100;         // rows per week in leaderboard.json (indexer/index.mjs)
const MAX_ACCOUNTS = 25;          // account histories read per check, most recent players first
// Most recent custom_json ops read per account. For a very active account (other apps' custom_json
// count too) 1,000 ops may not reach back 6 weeks, so an older score of that player is not checked:
// a possible missed alert, never a false one.
const HISTORY_LIMIT = 1000;
const CUSTOM_JSON = 2 ** 18;      // get_account_history filter bit for custom_json operations
const TIMEOUT_MS = 30_000;
const REREAD_MS = 300_000;        // raw.githubusercontent.com caches a file for up to 5 minutes

const own = (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined);
const hours = (s) => (s / 3600).toFixed(1);

// --- the decision: pure, so the tests can feed it any situation ------------------------------------

// board  = data/leaderboard.json, state = indexer/state.json, head = chain head block number (or null),
// ops    = recent score ops of the watched accounts, as { account, block, ts, payload } (or null),
// excluded = the accounts kept off the leaderboard on purpose, as a Set,
// now    = Unix seconds. Returns { status: "ok" | "silent" | "unreadable", problems: [], notes: [] }.
export function assess({ board, state, head, ops, now, staleHours = 36, watched = [], unreadAccounts = [], excluded = new Set() }) {
  const problems = [], notes = [];
  if (!board || typeof board.updated !== "number" || typeof board.contests !== "object" || board.contests === null ||
      !state || !Number.isFinite(state.lastBlock) || typeof state.weeks !== "object" || state.weeks === null) {
    return { status: "unreadable", problems: ["the leaderboard or state file does not have the expected shape"], notes };
  }
  const limit = staleHours * 3600;

  // 1. stale: is the indexer publishing at all?
  const age = now - board.updated / 1000;
  if (age > limit) problems.push(`stale: the indexer last published ${hours(age)} h ago (limit ${staleHours} h)`);
  else notes.push(`published ${hours(age)} h ago (limit ${staleHours} h)`);

  // 2. behind: is its checkpoint following the chain?
  if (head == null) notes.push("could not read the chain head from any Hive node, so 'behind' was not checked");
  else {
    const behind = Math.max(0, head - state.lastBlock) * BLOCK_SECONDS;
    if (behind > limit) problems.push(`behind: the checkpoint (block ${state.lastBlock}) is ${hours(behind)} h of blocks behind the chain head (${head})`);
    else notes.push(`checkpoint ${hours(behind)} h behind the chain head`);
  }

  // 3. missed: did every score the indexer should have kept reach the leaderboard?
  if (ops == null) notes.push("could not read account histories from any Hive node, so 'missed' was not checked");
  else {
    if (excluded.size) notes.push(`${excluded.size} excluded account(s) not checked`);
    const kept = Object.keys(state.weeks).sort();
    const oldestKept = kept.length >= KEEP_WEEKS ? kept[0] : null;   // older weeks were pruned on purpose
    const missed = [], unpublished = [];
    let recorded = 0, notScanned = 0, rejected = 0;
    for (const op of replay(ops.filter((o) => o.ts <= now && !excluded.has(o.account)))) {
      if (op.ts < now - LOOKBACK_S) continue;
      if (!op.accepted) { rejected++; continue; }                     // the indexer drops it on purpose
      if (op.block > state.lastBlock) { notScanned++; continue; }     // the next run will reach it
      if (oldestKept && op.week < oldestKept) continue;
      const got = own(own(state.weeks, op.week), op.account);
      if (!got || got.score < Math.floor(op.payload.score)) {
        missed.push(`@${op.account} scored ${op.payload.score} in block ${op.block} (${op.week})${got ? `, but the leaderboard has ${got.score}` : ""}`);
        continue;
      }
      recorded++;
      // The last hop: the checkpoint has the score, but does the file players read show it?
      const shown = published(board, op.week, op.account, got.score);
      if (shown !== true) unpublished.push(`@${op.account}'s ${got.score} (${op.week}) is in state.json, but leaderboard.json ${shown}`);
    }
    if (missed.length) {
      problems.push(`missed: ${missed.length} valid score(s) on chain, in blocks the indexer already scanned, never reached the leaderboard: ${missed.slice(0, 5).join("; ")}`);
    }
    if (unpublished.length) {
      problems.push(`unpublished: ${unpublished.length} recorded score(s) are not in the public file the game reads: ${unpublished.slice(0, 5).join("; ")}`);
    }
    const seen = recorded + notScanned + rejected + missed.length;
    const who = watched.length ? `${watched.length} watched account(s)` : "no watched accounts";
    notes.push(`${who}: ${seen} score(s) on chain in the last ${KEEP_WEEKS} weeks; ${recorded} recorded, ${notScanned} not scanned yet, ${rejected} rejected by the indexer's own rules`);
    if (unreadAccounts.length) notes.push(`could not read the history of: ${unreadAccounts.join(", ")}`);
    if (!seen && !problems.length) {
      const last = Math.max(0, ...Object.values(state.weeks).flatMap((w) => Object.values(w ?? {}).map((s) => s?.ts ?? 0)));
      const since = last ? `the last score was ${Math.floor((now - last) / 86400)} days ago` : "no score has ever been recorded";
      notes.push(watched.length
        ? `${since}, and the watched accounts posted none since: an empty game, not a fault`
        : `${since}. With no accounts to watch, an empty game cannot be told from a fault: set HIVE_RUNNER_WATCH_ACCOUNTS`);
    }
  }
  return { status: problems.length ? "silent" : "ok", problems, notes };
}

// Does leaderboard.json show this account's score for this week, at least as high as state.json has it?
// Returns true, or what is wrong. The file keeps only the top TOP_PER_WEEK rows of a week, so a score
// that ranks below a full week's last row is left out on purpose, not lost.
export function published(board, week, account, score) {
  const rows = own(board.contests, week);
  if (!Array.isArray(rows)) return `has no ${week} at all`;
  const row = rows.find((r) => r?.account === account);
  if (row && row.score >= score) return true;
  if (row) return `shows ${row.score}`;
  const lowest = rows.length ? Math.min(...rows.map((r) => Number(r?.score) || 0)) : 0;
  if (rows.length >= TOP_PER_WEEK && lowest >= score) return true;
  return `does not list @${account} in ${week}`;
}

// What the indexer makes of these ops: each one goes, oldest first, through the indexer's own
// processBlocks(), so its anti-cheat check, its one-run-at-a-time rule and its best-score-per-week rule
// apply exactly as in a real run. A copy of those rules here would drift from the real ones.
export function replay(ops) {
  const scratch = { lastBlock: 0, weeks: {}, lastRun: {} };
  return [...ops].sort((a, b) => a.block - b.block).map((op) => {
    const block = {
      block_id: op.block.toString(16).padStart(8, "0"),
      timestamp: new Date(op.ts * 1000).toISOString().slice(0, 19),
      transactions: [{ operations: [["custom_json", { id: CUSTOM_ID, required_auths: [], required_posting_auths: [op.account], json: JSON.stringify(op.payload) }]] }],
    };
    return { ...op, week: weekIdFromDate(new Date(op.ts * 1000)), accepted: processBlocks(scratch, [block]) === 1 };
  });
}

// The players to verify: HIVE_RUNNER_WATCH_ACCOUNTS first, then everyone the indexer knows, newest first.
export function watchList(state, extra = [], excluded = new Set()) {
  const known = Object.values(state?.weeks ?? {}).flatMap((w) => Object.entries(w ?? {}).map(([account, s]) => [account, s?.ts ?? 0]));
  known.sort((a, b) => b[1] - a[1]);
  return [...new Set([...extra, ...known.map(([a]) => a)])].filter((a) => /^[a-z][a-z0-9.-]{2,15}$/.test(a) && !excluded.has(a)).slice(0, MAX_ACCOUNTS);
}

// --- reading the public data -----------------------------------------------------------------------

// A short outage of raw.githubusercontent.com is not worth an alert, so a URL gets 3 tries, 15 s apart.
async function load(where, tries = 3) {
  if (!/^https?:\/\//.test(where)) return JSON.parse(await readFile(where, "utf8"));
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(where, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`${where}: HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
}

async function rpc(nodes, method, params) {
  let last;
  for (const node of nodes) {
    try {
      const res = await fetch(node, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const j = await res.json();
      if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 200));
      return j.result;
    } catch (e) { last = e; }
  }
  throw last ?? new Error("no Hive nodes configured");
}

// Recent `hive-runner` score ops of each account, from its public history (custom_json ops only).
async function recentScores(nodes, accounts) {
  const ops = [], unread = [];
  for (const account of accounts) {
    try {
      const history = await rpc(nodes, "condenser_api.get_account_history", [account, -1, HISTORY_LIMIT, CUSTOM_JSON, 0]);
      for (const [, entry] of history ?? []) {
        const [type, value] = entry?.op ?? [];
        if (type !== "custom_json" || value?.id !== CUSTOM_ID) continue;
        if ((value.required_posting_auths?.[0] ?? value.required_auths?.[0]) !== account) continue;
        let payload; try { payload = JSON.parse(value.json); } catch { continue; }
        if (payload?.action !== "score") continue;
        ops.push({ account, block: entry.block, ts: Math.floor(Date.parse(entry.timestamp + "Z") / 1000), payload });
      }
    } catch { unread.push(account); }
  }
  return { ops: unread.length === accounts.length && accounts.length ? null : ops, unread };
}

async function main() {
  const env = process.env;
  const quiet = process.argv.includes("--quiet");
  const now = env.HIVE_RUNNER_NOW ? Number(env.HIVE_RUNNER_NOW) : Math.floor(Date.now() / 1000);
  const staleHours = env.HIVE_RUNNER_STALE_HOURS ? Number(env.HIVE_RUNNER_STALE_HOURS) : 36;
  if (!(staleHours > 0)) { console.error(`leaderboard-watch: HIVE_RUNNER_STALE_HOURS must be a positive number, not '${env.HIVE_RUNNER_STALE_HOURS}'`); process.exit(2); }
  const nodes = (env.HIVE_RUNNER_NODES || NODES.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
  const extra = (env.HIVE_RUNNER_WATCH_ACCOUNTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const stamp = new Date(now * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

  const dataUrl = env.HIVE_RUNNER_DATA_URL || `${RAW}/data/leaderboard.json`;
  const stateUrl = env.HIVE_RUNNER_STATE_URL || `${RAW}/indexer/state.json`;
  const excludedUrl = env.HIVE_RUNNER_EXCLUDED_URL || `${RAW}/indexer/excluded.json`;
  const readFiles = async () => {
    try { return await Promise.all([load(dataUrl), load(stateUrl), load(excludedUrl).then(excludedAccounts)]); } catch (e) {
      console.log(`Leaderboard watch, ${stamp}: COULD NOT CHECK\n  could not read the leaderboard files: ${e.message}`);
      process.exit(2);
    }
  };
  let [board, state, excluded] = await readFiles();
  const head = await rpc(nodes, "condenser_api.get_dynamic_global_properties", []).then((r) => r?.head_block_number ?? null, () => null);
  const watched = watchList(state, extra, excluded);
  const { ops, unread } = await recentScores(nodes, watched);
  let r = assess({ board, state, head, ops, now, staleHours, watched, unreadAccounts: unread, excluded });
  // raw.githubusercontent.com caches each file for up to 5 minutes, so just after a publish one can be
  // newer than the others. Before saying "unpublished", read them again.
  if (r.problems.some((p) => p.startsWith("unpublished:")) && [dataUrl, stateUrl].some((u) => /^https?:\/\//.test(u))) {
    await new Promise((res) => setTimeout(res, REREAD_MS));
    [board, state, excluded] = await readFiles();
    r = assess({ board, state, head, ops, now, staleHours, watched, unreadAccounts: unread, excluded });
  }

  if (r.status === "ok" && quiet) process.exit(0);
  const title = { ok: "OK", silent: "SILENT, a person should look", unreadable: "COULD NOT CHECK" }[r.status];
  console.log(`Leaderboard watch, ${stamp}: ${title}`);
  for (const p of r.problems) console.log(`  ${p}`);
  for (const n of r.notes) console.log(`  ${n}`);
  process.exit(r.status === "ok" ? 0 : r.status === "silent" ? 1 : 2);
}

if (process.argv[1]?.endsWith("leaderboard-watch.mjs")) main();
