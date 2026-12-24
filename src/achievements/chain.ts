// The account's own posted runs, read from Hive: the provable half of the achievement facts.
// Public nodes, read-only, no keys. The parser is pure, so it is tested without a network.
//
// The published leaderboard keeps one best score per week, so the days a score was posted are only in
// the account's own history. It is asked for custom_json only: unfiltered, one page of an active
// account can be less than a week, and a 30-day streak would be cut short without a sign.

import { cleanRun, type RunFact } from "./achievements.ts";

const NODES = ["https://api.hive.blog", "https://api.deathwing.me", "https://api.openhive.network"];
const CUSTOM_JSON = 2 ** 18;   // operation_filter_low bit for custom_json (operation 18)
const PAGE = 1000;             // the most one history call returns (about half a megabyte)
const MAX_PAGES = 10;          // so an account with thousands of custom_json a day can't spin
const FIRST_DAY = Date.UTC(2026, 6, 1) / 1000; // the game's first commit: no score op is older

export interface ChainRead {
  runs: RunFact[];
  since?: number; // set when the page limit was reached: nothing older than this (unix seconds) was read
}

type Entry = [number, { timestamp: string; block?: unknown; trx_id?: unknown; op?: { type?: unknown; value?: Record<string, any> } }];

async function historyPage(node: string, account: string, start: number, limit: number): Promise<Entry[]> {
  const res = await fetch(node, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "account_history_api.get_account_history", id: 1,
      params: { account, start, limit, operation_filter_low: CUSTOM_JSON } }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = await res.json();
  const history = j?.result?.history;
  if (!Array.isArray(history)) throw new Error(j?.error?.message ?? "no history in the answer");
  return history;
}

const unixTime = (t: unknown) => Date.parse(`${t}Z`) / 1000; // chain times are UTC, without the Z

/**
 * Score runs in one page of account history: `hive-runner` custom_json ops whose signer is `account`
 * and whose action is "score". Anything malformed is skipped, never coerced.
 */
export function parseScoreOps(history: unknown, account: string): RunFact[] {
  if (!Array.isArray(history)) return [];
  const runs: RunFact[] = [];
  for (const entry of history) {
    const h = Array.isArray(entry) ? entry[1] : null;
    if (h?.op?.type !== "custom_json_operation") continue;
    const v = h.op.value;
    if (!v || v.id !== "hive-runner") continue;
    const signer = v.required_posting_auths?.[0] ?? v.required_auths?.[0];
    if (signer !== account || typeof v.json !== "string") continue;
    let payload: unknown;
    try { payload = JSON.parse(v.json); } catch { continue; }
    if ((payload as { action?: unknown } | null)?.action !== "score") continue;
    const block = typeof h.block === "number" ? h.block : undefined;
    const trx = typeof h.trx_id === "string" ? h.trx_id : undefined;
    const run = cleanRun(payload, unixTime(h.timestamp), block, trx);
    if (run) runs.push(run);
  }
  return runs;
}

/** Page backwards from the newest op to the game's first day, the start of the account, or MAX_PAGES. */
async function readFrom(node: string, account: string): Promise<ChainRead> {
  const runs: RunFact[] = [];
  let start = -1, since = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const limit = start === -1 ? PAGE : Math.min(PAGE, start + 1);
    const history = await historyPage(node, account, start, limit);
    runs.push(...parseScoreOps(history, account));
    if (history.length < limit) return { runs };
    const [seq, oldest] = history[0]; // a page is oldest first
    since = unixTime(oldest?.timestamp);
    if (!Number.isInteger(seq) || !Number.isFinite(since) || (start !== -1 && seq > start)) throw new Error("history out of order");
    if (seq === 0 || since < FIRST_DAY) return { runs };
    start = seq - 1;
  }
  return { runs, since };
}

/**
 * The account's posted runs. One read stays on one node: nodes number the same history differently
 * (seen: 2 to 179 apart), so carrying on elsewhere from the same number could skip a day.
 */
export async function fetchChainRuns(account: string): Promise<ChainRead> {
  let error: unknown;
  for (const node of NODES) {
    try { return await readFrom(node, account); } catch (e) { error = e; }
  }
  throw error;
}
