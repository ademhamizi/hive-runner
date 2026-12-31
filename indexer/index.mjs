// Contest indexer — runs as a scheduled GitHub Action (see .github/workflows/indexer.yml).
//
// Streams new Hive blocks since the last checkpoint, extracts `hive-runner` score
// custom_jsons, buckets each into the contest week of its BLOCK timestamp (so a
// player can't backdate/forward-date a score), keeps each account's best per week
// and best ever, and writes:
//   - indexer/state.json      (checkpoint + full best-score maps, committed)
//   - data/leaderboard.json   (public standings, served to the client via raw GitHub)
// Accounts in indexer/excluded.json are recorded but never published (see docs/operations.md).
//
// No npm deps: uses Node 20+ global fetch. Idempotent and resumable.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const NODES = [
  "https://api.hive.blog",
  "https://api.deathwing.me",
  "https://api.openhive.network",
  "https://techcoderx.com",
];
const CUSTOM_ID = "hive-runner";
const BATCH = 1000;              // blocks per get_block_range call
const MAX_BLOCKS_PER_RUN = 40000; // catch-up cap (~33h of chain) so a run stays bounded
const KEEP_WEEKS = 6;           // how many recent contest weeks to retain
const TOP_PER_WEEK = 100;       // rows per week in the public file
const TOP_ALL_TIME = 100;       // rows of the all-time board in the public file
const RPC_TIMEOUT_MS = 90_000;  // a 1000-block batch is ~15 MB and can take 15–35 s

const STATE_PATH = "indexer/state.json";
const OUT_PATH = "data/leaderboard.json";
const EXCLUDED_PATH = "indexer/excluded.json";

let nodeIdx = 0;
async function rpc(method, params) {
  let lastErr;
  for (let i = 0; i < NODES.length * 2; i++) {
    try {
      const res = await fetch(NODES[nodeIdx], {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      const j = await res.json();
      if (j.error) throw new Error(JSON.stringify(j.error));
      return j.result;
    } catch (e) {
      lastErr = e;
      nodeIdx = (nodeIdx + 1) % NODES.length;
    }
  }
  throw lastErr;
}

// ISO-week id in UTC — MUST match src/contest.ts weekId().
export function weekIdFromDate(d) {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(
    ((date.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7,
  );
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function normalizeOp(op) {
  if (Array.isArray(op)) return { type: op[0], value: op[1] ?? {} };
  if (!op || typeof op !== "object") return { type: "", value: {} };
  const t = String(op.type ?? "").replace(/_operation$/, "");
  return { type: t, value: op.value ?? {} };
}

// A block's number is the first 4 bytes of its id.
export function blockNumFromId(id) {
  const n = parseInt(String(id ?? "").slice(0, 8), 16);
  return Number.isFinite(n) ? n : 0;
}

// --- anti-cheat: plausibility layer (the indexer is the authority; the client is never trusted) ---
// A signature proves WHO posted, not that a score is real. We can't fully validate a client-side
// game here (that's the planned deterministic-replay layer — see docs/anti-cheat.md), but we can
// reject the physically IMPOSSIBLE, and anchor a run to real chain time so a long run can't be
// claimed out of thin air more often than it could actually be played.
const MAX_RATE = 210;          // points/second: what a perfect run needs on 2026's busiest blocks (docs/anti-cheat.md)
const BASE_SLACK = 600;        // flat allowance for early pickups; also the cap for context-less runs
const MAX_DURATION_S = 1800;   // a single run realistically can't exceed ~30 min
const HARD_CAP = MAX_RATE * MAX_DURATION_S + BASE_SLACK; // the longest run at the top rate
const BLOCK_SECONDS = 3;
const BLOCK_SLACK_S = 60;      // allowance on the startBlock anchor (block feed lag)
const CLOCK_SLACK_S = 180;     // allowance on the startTs anchor (client clock skew)

// Minimum seconds to legitimately REACH a level: you must survive each level's target first
// (targetForLevel(L) = 10 + 4*L in RunnerEngine). Keep in sync with the engine.
export function minTimeForLevel(level) {
  let t = 0;
  for (let i = 1; i < level; i++) t += 10 + 4 * i;
  return t;
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

// Checks a score payload against its own run context and against `ctx`, the block that carried
// it ({ blockNum, blockTs } — both from the chain, not the client). Types are strict on purpose:
// strings, arrays and negative levels used to slip through numeric coercion.
// Returns { ok, reason?, startSec? } where startSec is the run's start in chain time.
export function checkScore(payload, ctx) {
  const no = (reason) => ({ ok: false, reason });
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return no("not an object");
  const score = payload.score;
  if (!isNum(score) || score < 0 || score > HARD_CAP) return no("score out of range or not a number");

  // Without verifiable run context we can't bound the score, so only tiny scores are accepted:
  // a context-less (legacy or forged-minimal) submission can never top the board.
  const tiny = score <= BASE_SLACK;
  const { durationMs, level, startBlock, startTs } = payload;
  if (!isNum(durationMs) || !isNum(level)) return tiny ? { ok: true } : no("missing run context");

  if (durationMs < 0 || durationMs > MAX_DURATION_S * 1000) return no("duration out of range");
  if (!Number.isInteger(level) || level < 1 || level > 200) return no("bad level");
  const durS = durationMs / 1000;
  if (durS + 2 < minTimeForLevel(level) * 0.9) return no("level too high for time survived");
  // The level goes up on its own with play time, so it can't be behind either.
  if (durS - 2 > minTimeForLevel(level + 1) * 1.1) return no("level too low for time survived");
  if (score > MAX_RATE * durS + BASE_SLACK) return no("score too high for time survived");

  // Anchor to real time: the run must fit between its start and the block it was posted in.
  if (!ctx) return { ok: true };
  let windowS, startSec;
  if (isNum(startBlock) && startBlock > 0) {
    if (startBlock > ctx.blockNum) return no("start block is in the future");
    const elapsed = (ctx.blockNum - startBlock) * BLOCK_SECONDS;
    windowS = elapsed + BLOCK_SLACK_S;
    startSec = ctx.blockTs - elapsed;
  } else if (isNum(startTs) && startTs > 0) {
    if (startTs > ctx.blockTs + CLOCK_SLACK_S) return no("start time is in the future");
    windowS = ctx.blockTs - startTs + CLOCK_SLACK_S;
    startSec = startTs;
  } else {
    return tiny ? { ok: true } : no("missing start anchor");
  }
  if (durS > windowS) return no("run is longer than the time since it started");
  return { ok: true, startSec };
}

export const plausibleScore = (payload, ctx) => checkScore(payload, ctx).ok;

export function loadState(path, publishedPath) {
  const s = existsSync(path) ? readState(path) : { lastBlock: 0, weeks: {}, lastRun: {} };
  // A checkpoint with no all-time bests is normal only until the board is first published. After
  // that it means they were lost (a deleted file, or one restored from before the board existed),
  // and the weeks alone can't rebuild them: weeks are pruned.
  if (!Object.keys(s.allTime ?? {}).length && publishedAllTime(publishedPath) > 0) {
    throw new Error(`${path} has no all-time bests but ${publishedPath} does — refusing to overwrite standings`);
  }
  return s;
}

// How many all-time rows the public file shows right now.
function publishedAllTime(path) {
  if (!path || !existsSync(path)) return 0;
  try { return JSON.parse(readFileSync(path, "utf8"))?.allTime?.length ?? 0; }
  catch (e) { throw new Error(`${path} is unreadable (${e.message}) — can't tell if all-time bests were lost`); }
}

function readState(path) {
  // An unreadable checkpoint must stop the run. Falling back to an empty state here would
  // rescan from "an hour ago" and publish an empty leaderboard over the real one.
  let s;
  try { s = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { throw new Error(`${path} is unreadable (${e.message}) — refusing to overwrite standings`); }
  if (!s || typeof s !== "object" || typeof s.weeks !== "object" || s.weeks === null || !Number.isFinite(s.lastBlock)) {
    throw new Error(`${path} has an unexpected shape — refusing to overwrite standings`);
  }
  if (s.allTime !== undefined && (typeof s.allTime !== "object" || s.allTime === null || Array.isArray(s.allTime) ||
      Object.values(s.allTime).some((e) => !isNum(e?.score)))) {
    throw new Error(`${path} has an unexpected allTime — refusing to overwrite standings`);
  }
  s.lastRun ||= {};
  return s;
}

// The accounts whose scores are kept off every board, as a Set. A name that can't be one is an error,
// so a typo doesn't leave the score up without a word.
export function excludedAccounts(list) {
  if (!Array.isArray(list)) throw new Error("the excluded list must be an array of account names");
  const bad = list.findIndex((a) => typeof a !== "string" || !/^[a-z][a-z0-9.-]{2,15}$/.test(a));
  if (bad >= 0) throw new Error(`the excluded list has ${JSON.stringify(list[bad])}, which is not a Hive account name`);
  return new Set(list);
}

// A list that can't be read stops the run: publishing without it would put a removed score back.
export function loadExcluded(path) {
  try { return excludedAccounts(JSON.parse(readFileSync(path, "utf8"))); }
  catch (e) { throw new Error(`${path}: ${e.message} — refusing to publish without the excluded list`); }
}

function saveJson(path, obj) {
  const dir = dirname(path);
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2) + "\n");
}

// Own-property lookup: an account named "constructor" must not resolve to Object.prototype.
const own = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : undefined);

// Keep an account's best entry on a board. On a tie the earlier run stays.
function keepBest(board, account, entry) {
  if (!isNum(entry?.score)) return;
  const cur = own(board, account);
  if (!cur || entry.score > cur.score) board[account] = entry;
}

// state.allTime[account] = the account's best run ever, same fields as a week's entry. It is never
// pruned. Every run fills it from all the weeks still kept, not only from the new scores, so scores
// posted while this board was missing or switched off are picked up again.
function updateAllTime(state) {
  state.allTime ??= {};
  for (const week of Object.keys(state.weeks).sort()) {
    for (const [account, entry] of Object.entries(state.weeks[week])) keepBest(state.allTime, account, entry);
  }
  return state.allTime;
}

// state.weeks[week][account] = { score, game, ts, level, durationMs, block, trx }  (ts = block time, seconds)
// level/durationMs are retained for the manual pre-payout review of top scorers; block/trx lead back to
// the score on chain.
export function recordScore(state, week, account, entry) {
  if (!Object.hasOwn(state.weeks, week)) state.weeks[week] = {};
  keepBest(state.weeks[week], account, entry);
}

// Process a batch of blocks (as returned by block_api.get_block_range) into `state`.
// Returns the number of valid score ops recorded. Pure over `state` — unit-testable.
export function processBlocks(state, blocks) {
  state.lastRun ||= {};
  let found = 0;
  for (const blk of blocks ?? []) {
    const ts = blk?.timestamp ? new Date(blk.timestamp + "Z") : null;
    const week = ts && !Number.isNaN(ts.getTime()) ? weekIdFromDate(ts) : null;
    if (!week) continue;
    const blockTs = Math.floor(ts.getTime() / 1000);
    const ctx = { blockNum: blockNumFromId(blk.block_id), blockTs };
    for (const [i, tx] of (blk.transactions ?? []).entries()) {
      for (const rawOp of tx?.operations ?? []) {
        const { type, value } = normalizeOp(rawOp);
        if (type !== "custom_json" || value.id !== CUSTOM_ID) continue;
        const account = value.required_posting_auths?.[0] ?? value.required_auths?.[0];
        if (typeof account !== "string" || !account) continue;
        let payload;
        try { payload = JSON.parse(value.json); } catch { continue; }
        if (payload?.action !== "score") continue;
        const check = checkScore(payload, ctx); // reject the impossible (anti-cheat plausibility layer)
        if (!check.ok) continue;
        // One account can't be in two runs at once: a run that started before the account's
        // previous accepted run was posted is rejected. This is what makes a forged long run
        // cost real time — it can only be claimed once per that much wall-clock time.
        const prevEnd = own(state.lastRun, account);
        if (check.startSec !== undefined && prevEnd !== undefined && check.startSec < prevEnd - 5) continue;
        if (check.startSec !== undefined) state.lastRun[account] = blockTs;
        const game = typeof payload.game === "string" ? payload.game.slice(0, 40) : "";
        const level = Number.isInteger(payload.level) ? payload.level : 0;
        const durationMs = isNum(payload.durationMs) ? Math.floor(payload.durationMs) : 0;
        const trx = String(blk.transaction_ids?.[i] ?? "");
        recordScore(state, week, account, { score: Math.floor(payload.score), game, ts: blockTs, level, durationMs, block: ctx.blockNum, trx });
        found++;
      }
    }
  }
  return found;
}

async function main() {
  const state = loadState(STATE_PATH, OUT_PATH);
  const excluded = loadExcluded(EXCLUDED_PATH);
  const head = (await rpc("condenser_api.get_dynamic_global_properties", [])).head_block_number;
  if (!head) throw new Error("no head block");

  // First run: start ~1h back so we don't rescan chain history that predates the game.
  const from = state.lastBlock ? state.lastBlock + 1 : Math.max(1, head - 1200);
  const to = Math.min(head, from + MAX_BLOCKS_PER_RUN - 1);
  if (from > head) { console.log("nothing new; head", head); return finalize(state, head, true, excluded); }

  let scanned = 0, found = 0;
  for (let start = from; start <= to; start += BATCH) {
    const count = Math.min(BATCH, to - start + 1);
    const r = await rpc("block_api.get_block_range", { starting_block_num: start, count });
    const blocks = r?.blocks ?? [];
    found += processBlocks(state, blocks);
    scanned += blocks.length;
    // A node that is behind the one that reported `head` returns a short batch with no error.
    // Stop here and checkpoint only what we actually received, so the rest is scanned next run
    // instead of being skipped for good.
    if (blocks.length < count) { console.log(`short batch at ${start}: got ${blocks.length}/${count}; resuming next run`); break; }
  }

  if (scanned > 0) state.lastBlock = from + scanned - 1;
  console.log(`scanned ${scanned} blocks (${from}..${from + scanned - 1} of head ${head}), found ${found} score ops`);
  finalize(state, head, true, excluded);
}

// Public rows of a board: best score first, and on a tie whoever got there first.
function topRows(board, max, excluded) {
  return Object.entries(board)
    .filter(([account]) => !excluded.has(account))
    .map(([account, v]) => ({ account, score: v.score, game: v.game, ts: v.ts, level: v.level ?? 0, durationMs: v.durationMs ?? 0 }))
    .sort((a, b) => b.score - a.score || a.ts - b.ts)
    .slice(0, max);
}

export function finalize(state, head, write = true, excluded = new Set()) {
  const allTime = updateAllTime(state); // before pruning: a week about to go may hold someone's best
  // prune old weeks
  const weeks = Object.keys(state.weeks).sort();
  while (weeks.length > KEEP_WEEKS) delete state.weeks[weeks.shift()];
  // prune the per-account "last run" markers (only recent ones matter for the overlap check)
  const cutoff = Math.floor(Date.now() / 1000) - 2 * 86400;
  for (const [account, ts] of Object.entries(state.lastRun ?? {})) if (ts < cutoff) delete state.lastRun[account];

  // build the public standings file
  const contests = {};
  for (const [week, accounts] of Object.entries(state.weeks)) contests[week] = topRows(accounts, TOP_PER_WEEK, excluded);
  const out = { updated: Date.now(), current: weekIdFromDate(new Date()), contests, allTime: topRows(allTime, TOP_ALL_TIME, excluded) };

  if (write) {
    saveJson(STATE_PATH, state);
    saveJson(OUT_PATH, out);
    console.log(`wrote ${OUT_PATH} · current ${out.current} · ${Object.keys(contests).length} week(s) · ${out.allTime.length} all-time · ${excluded.size} excluded · headBlock ${head}`);
  }
  return out;
}

// Only stream the chain when run directly (`node indexer/index.mjs`), not when imported by tests.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("index.mjs")) {
  main().catch((e) => { console.error("indexer failed:", e); process.exit(1); });
}
