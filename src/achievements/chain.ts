// The account's own posted runs, read from Hive: the provable half of the achievement facts.
// Public nodes, read-only, no keys. The parser is pure, so it is tested without a network.

import { cleanRun, type RunFact } from "./achievements.ts";

const NODES = ["https://api.hive.blog", "https://api.deathwing.me", "https://api.openhive.network"];
const CUSTOM_JSON = 2 ** 18;   // get_account_history filter bit for custom_json operations
const PAGE = 1000;             // the most one history call returns
const MAX_PAGES = 3;           // up to 3,000 of the account's custom_json ops (newest first)
let nodeIdx = 0;

async function rpc(method: string, params: unknown): Promise<unknown> {
  for (let attempt = 0; attempt < NODES.length; attempt++) {
    try {
      const res = await fetch(NODES[nodeIdx], {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
      });
      const j = await res.json();
      if (j.error) throw new Error(j.error.message);
      return j.result;
    } catch {
      nodeIdx = (nodeIdx + 1) % NODES.length;
    }
  }
  throw new Error("all nodes failed");
}

/**
 * Score runs in one page of condenser get_account_history: `hive-runner` custom_json ops whose
 * signer is `account` and whose action is "score". Anything malformed is skipped, never coerced.
 */
export function parseScoreOps(history: unknown, account: string): RunFact[] {
  if (!Array.isArray(history)) return [];
  const runs: RunFact[] = [];
  for (const entry of history) {
    const h = Array.isArray(entry) ? entry[1] : null;
    const op = h?.op;
    if (!Array.isArray(op) || op[0] !== "custom_json") continue;
    const v = op[1];
    if (!v || v.id !== "hive-runner") continue;
    const signer = v.required_posting_auths?.[0] ?? v.required_auths?.[0];
    if (signer !== account || typeof v.json !== "string") continue;
    let payload: unknown;
    try { payload = JSON.parse(v.json); } catch { continue; }
    if ((payload as { action?: unknown } | null)?.action !== "score") continue;
    const ts = Date.parse(`${h.timestamp}Z`) / 1000;
    const block = typeof h.block === "number" ? h.block : undefined;
    const trx = typeof h.trx_id === "string" ? h.trx_id : undefined;
    const run = cleanRun(payload, ts, block, trx);
    if (run) runs.push(run);
  }
  return runs;
}

/**
 * All the account's posted runs that the newest MAX_PAGES pages of its custom_json history hold.
 * `complete` is false when older history was left unread (an account with very many custom_json ops).
 */
export async function fetchChainRuns(account: string): Promise<{ runs: RunFact[]; complete: boolean }> {
  const runs: RunFact[] = [];
  let start = -1;
  for (let page = 0; page < MAX_PAGES; page++) {
    const limit = start === -1 ? PAGE : Math.min(PAGE, start + 1);
    const history = await rpc("condenser_api.get_account_history", [account, start, limit, CUSTOM_JSON, 0]);
    if (!Array.isArray(history) || history.length === 0) return { runs, complete: true };
    runs.push(...parseScoreOps(history, account));
    const lowest = Math.min(...history.map((e) => (Array.isArray(e) && typeof e[0] === "number" ? e[0] : Infinity)));
    if (history.length < limit || !Number.isFinite(lowest) || lowest <= 0) return { runs, complete: true };
    start = lowest - 1;
  }
  return { runs, complete: false };
}
