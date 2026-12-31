// Achievement facts kept in this browser. Only a cache and this browser's own runs: what an
// achievement needs from the chain is read again on every load, so clearing this loses nothing
// that chain can prove.

import { cleanRun, utcDay, type Facts, type RunFact } from "./achievements.ts";

const KEY = "hiverunner_achievements";
const MAX_RUNS = 2000; // runs kept per account and list, newest first to stay (about 80 bytes each, 150 with proof)

interface Stored {
  local: Array<RunFact & { account: string }>;  // ranked runs here; account "" = played as a guest
  // The last chain read, shown until the next one. One account only: every page on this origin shares
  // the same few MB of storage, so the accounts opened here must not pile up.
  chain: { account: string; runs: RunFact[] } | null;
}

function load(): Stored {
  let raw: Partial<Stored> | null = null;
  try { raw = JSON.parse(localStorage.getItem(KEY) || "null"); } catch { raw = null; }
  const local: Stored["local"] = [];
  for (const r of Array.isArray(raw?.local) ? raw!.local : []) {
    const run = cleanRun(r, (r as RunFact)?.ts);
    if (run && typeof r.account === "string") local.push({ ...run, account: r.account });
  }
  const c = raw?.chain;
  const chain = c && typeof c.account === "string" && Array.isArray(c.runs)
    ? { account: c.account, runs: c.runs.map((r) => cleanRun(r, r?.ts, r?.block, r?.trx)).filter((r): r is RunFact => r !== null) }
    : null;
  return { local, chain };
}
function save(s: Stored) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* full or blocked: the chain still has it */ } }

/**
 * The facts for an account. "" is a guest: this browser's guest runs, nothing known from the chain. Signing
 * in adds to them, so a badge earned as a guest is never hidden by it.
 */
export function factsFor(account: string): Facts {
  const s = load();
  return {
    chain: account && s.chain?.account === account ? s.chain.runs : null,
    local: s.local.filter((r) => r.account === account || r.account === "").map(({ account: _a, ...run }) => run),
    day: utcDay(Date.now() / 1000),
  };
}

export function addLocalRun(account: string, run: RunFact) {
  const s = load();
  s.local.push({ ...run, account });
  // The limit is per account, so one player's runs can't push out another's.
  const own = s.local.filter((r) => r.account === account);
  if (own.length > MAX_RUNS) { const drop = new Set(own.slice(0, -MAX_RUNS)); s.local = s.local.filter((r) => !drop.has(r)); }
  save(s);
}

export function cacheChainRuns(account: string, runs: RunFact[]) {
  save({ ...load(), chain: { account, runs: [...runs].sort((a, b) => a.ts - b.ts).slice(-MAX_RUNS) } });
}
