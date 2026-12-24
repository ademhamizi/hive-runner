// Achievement facts kept in this browser. Only a cache and this browser's own runs: what an
// achievement needs from the chain is read again on every load, so clearing this loses nothing
// that chain can prove.

import { cleanRun, utcDay, type Facts, type RunFact } from "./achievements.ts";

const KEY = "hiverunner_achievements";
const MAX_LOCAL = 2000; // runs kept per browser (~80 bytes each)

interface Stored {
  local: Array<RunFact & { account: string }>;  // ranked runs here; account "" = played as a guest
  chain: Record<string, RunFact[]>;             // last chain read per account, shown until the next one
}

function load(): Stored {
  let raw: Partial<Stored> | null = null;
  try { raw = JSON.parse(localStorage.getItem(KEY) || "null"); } catch { raw = null; }
  const local: Stored["local"] = [];
  for (const r of Array.isArray(raw?.local) ? raw!.local : []) {
    const run = cleanRun(r, (r as RunFact)?.ts);
    if (run && typeof r.account === "string") local.push({ ...run, account: r.account });
  }
  const chain: Stored["chain"] = {};
  if (raw?.chain && typeof raw.chain === "object") {
    for (const [account, runs] of Object.entries(raw.chain)) {
      if (!Array.isArray(runs)) continue;
      chain[account] = runs.map((r) => cleanRun(r, r?.ts, r?.block, r?.trx)).filter((r): r is RunFact => r !== null);
    }
  }
  return { local, chain };
}
function save(s: Stored) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* full or blocked: the chain still has it */ } }

/** The facts for an account ("" = a guest: this browser's guest runs only, nothing known from the chain). */
export function factsFor(account: string): Facts {
  const s = load();
  return {
    chain: account && Object.hasOwn(s.chain, account) ? s.chain[account] : null,
    local: s.local.filter((r) => r.account === account).map(({ account: _a, ...run }) => run),
    day: utcDay(Date.now() / 1000),
  };
}

export function addLocalRun(account: string, run: RunFact) {
  const s = load();
  s.local.push({ ...run, account });
  if (s.local.length > MAX_LOCAL) s.local = s.local.slice(-MAX_LOCAL);
  save(s);
}

export function cacheChainRuns(account: string, runs: RunFact[]) {
  const s = load();
  s.chain[account] = runs;
  save(s);
}
