// Achievements: lifetime milestones, derived from facts instead of stored.
//
// The facts come from two places:
//   chain  the account's own `hive-runner` score ops on Hive. Chain can prove these, so a cleared
//          browser loses nothing: they are read again on every load.
//   local  ranked runs this browser has seen, posted or not, so a player who never posts still
//          earns the run badges.
// Each badge takes the LARGER of the two, never their sum: a posted run is in both lists, and adding
// them would count it twice.
//
// Everything in this file is pure (facts in, progress out): no DOM, no fetch, no storage. That keeps
// every predicate testable at its boundary, and leaves the data shape open to minting a badge later:
// `proof` names the chain op that earned it.

export interface RunFact {
  score: number;
  level: number;
  durationMs: number;
  postCoins: number;
  ts: number;       // unix seconds: the block time for a chain run, the wall clock for a local one
  block?: number;   // chain runs only: the block that carried the score op
  trx?: string;     // chain runs only: its transaction id
}
export interface Facts {
  chain: RunFact[] | null; // null = not known: a guest, or an account whose history was never read here
  local: RunFact[];
  day: number;             // today, as a UTC day number (utcDay)
}

export type AchievementKind = "single-run" | "cumulative" | "streak";
export interface Achievement {
  id: string;
  icon: string;
  title: string;
  description: string;
  kind: AchievementKind;
  target: number;
  unit?: string;                       // shown with the progress, e.g. "7/30 s"
  chainOnly?: boolean;                 // counts posted runs only (local runs do not)
  measure: (runs: RunFact[]) => number; // how far a list of runs gets toward `target`; never falls as runs are added
  live?: (runs: RunFact[], day: number) => number; // progress shown while locked, for a badge that can go back to 0
}

const best = (runs: RunFact[], f: (r: RunFact) => number) => runs.reduce((m, r) => Math.max(m, f(r)), 0);
const total = (runs: RunFact[], f: (r: RunFact) => number) => runs.reduce((s, r) => s + f(r), 0);

/** The UTC day a unix time falls on, as a day number. */
export const utcDay = (ts: number) => Math.floor(ts / 86_400);
/** Lengths of the rows of consecutive UTC days with a run, oldest row first, and the day the last one ends. */
function rows(runs: RunFact[]): { lengths: number[]; last: number } {
  const days = [...new Set(runs.map((r) => utcDay(r.ts)))].sort((a, b) => a - b);
  const lengths: number[] = [];
  days.forEach((d, i) => { if (i > 0 && d === days[i - 1] + 1) lengths[lengths.length - 1]++; else lengths.push(1); });
  return { lengths, last: days[days.length - 1] ?? -1 };
}
/** The longest row of days: this earns the badge, and a day missed later doesn't take it away. */
export const longestStreak = (runs: RunFact[]) => rows(runs).lengths.reduce((m, n) => Math.max(m, n), 0);
/** The row that is still going: it ends today, or yesterday when today's score isn't posted yet. */
export function currentStreak(runs: RunFact[], day: number): number {
  const { lengths, last } = rows(runs);
  return last >= day - 1 ? lengths[lengths.length - 1] ?? 0 : 0;
}

export const ACHIEVEMENTS: Achievement[] = [
  { id: "first-post", icon: "⛓", title: "On the chain", description: "Post a score to Hive",
    kind: "cumulative", target: 1, chainOnly: true, measure: (runs) => runs.length },
  { id: "score-1000", icon: "💯", title: "Four digits", description: "Score 1,000 in one run",
    kind: "single-run", target: 1000, measure: (runs) => best(runs, (r) => r.score) },
  { id: "level-5", icon: "🪜", title: "Level 5", description: "Reach level 5 in one run",
    kind: "single-run", target: 5, measure: (runs) => best(runs, (r) => r.level) },
  { id: "survive-120", icon: "⏱", title: "Two minutes", description: "Survive 2 minutes in one run",
    kind: "single-run", target: 120, unit: "s", measure: (runs) => best(runs, (r) => Math.floor(r.durationMs / 1000)) },
  { id: "coins-50", icon: "🪙", title: "Collector", description: "Collect 50 post-coins in total",
    kind: "cumulative", target: 50, measure: (runs) => total(runs, (r) => r.postCoins) },
  { id: "runs-25", icon: "🏃", title: "Regular", description: "Finish 25 ranked runs",
    kind: "cumulative", target: 25, measure: (runs) => runs.length },
  { id: "total-10000", icon: "🏔", title: "Ten thousand", description: "Score 10,000 points in total",
    kind: "cumulative", target: 10000, measure: (runs) => total(runs, (r) => r.score) },
  // Not the 🔥 daily streak: that one counts days played (src/daily.ts); this counts days a score was signed.
  { id: "signed-30", icon: "📅", title: "Thirty days signed", description: "Post a score 30 days in a row (UTC days)",
    kind: "streak", target: 30, unit: "signed days", chainOnly: true, measure: longestStreak, live: currentStreak },
];

export interface AchievementView {
  id: string; icon: string; title: string; description: string; kind: AchievementKind;
  target: number; unit?: string;
  progress: number;        // capped at target
  unlocked: boolean;
  unknown: boolean;        // needs posted runs, and they are not known: show why, not "0/30"
  proof?: { block: number; trx: string; ts: number }; // the chain op that earned it, when chain did
}

/** How far the facts get toward one achievement: the larger of chain and local, never the sum. */
export function progressOf(a: Achievement, facts: Facts): number {
  const chain = a.measure(facts.chain ?? []);
  const local = a.chainOnly ? 0 : a.measure(facts.local);
  return Math.max(chain, local);
}

/** The chain op at which the account's posted runs, oldest first, first reached the target. */
export function proofOf(a: Achievement, chain: RunFact[]): AchievementView["proof"] {
  const runs = chain.filter((r) => r.block !== undefined && r.trx !== undefined).sort((x, y) => x.ts - y.ts);
  if (a.measure(runs) < a.target) return undefined;
  let lo = 1, hi = runs.length; // `measure` never falls as runs are added, so halve the range instead of trying each
  while (lo < hi) {
    const k = (lo + hi) >> 1;
    if (a.measure(runs.slice(0, k)) >= a.target) hi = k; else lo = k + 1;
  }
  const r = runs[lo - 1];
  return { block: r.block!, trx: r.trx!, ts: r.ts };
}

export function evaluate(facts: Facts, list: Achievement[] = ACHIEVEMENTS): AchievementView[] {
  return list.map((a) => {
    const p = progressOf(a, facts);
    const unlocked = p >= a.target;
    const shown = unlocked || !a.live ? p : a.live(facts.chain ?? [], facts.day);
    return {
      id: a.id, icon: a.icon, title: a.title, description: a.description, kind: a.kind,
      target: a.target, unit: a.unit, progress: Math.min(shown, a.target), unlocked,
      unknown: !!a.chainOnly && facts.chain === null,
      proof: unlocked ? proofOf(a, facts.chain ?? []) : undefined,
    };
  });
}

/** Ids unlocked in `after` that were not unlocked in `before`: these get the toast. */
export function newlyUnlocked(before: AchievementView[], after: AchievementView[]): AchievementView[] {
  const had = new Set(before.filter((v) => v.unlocked).map((v) => v.id));
  return after.filter((v) => v.unlocked && !had.has(v.id));
}

const whole = (v: unknown, max: number): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? Math.floor(v) : null;

/**
 * A run from an untrusted source (a chain op's JSON, or localStorage) as a RunFact, or null.
 * Numbers must be finite and in range; nothing is coerced from strings. The bounds only keep nonsense
 * out: a posted score the indexer rejects still counts here. That is harmless while badges are shown to
 * the player alone. Before they are ever shown to others, apply the indexer's rules (checkScore).
 */
export function cleanRun(raw: unknown, ts: number, block?: unknown, trx?: unknown): RunFact | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const score = whole(r.score, 500_000);
  if (score === null || !Number.isFinite(ts)) return null;
  const run: RunFact = {
    score,
    level: whole(r.level, 200) ?? 0,
    durationMs: whole(r.durationMs, 1_800_000) ?? 0,
    postCoins: whole(r.postCoins, 10_000) ?? 0,
    ts: Math.floor(ts),
  };
  // the proof is kept only whole and well-formed; without it the run still counts
  if (Number.isSafeInteger(block) && (block as number) > 0 && typeof trx === "string" && /^[0-9a-f]{40}$/.test(trx)) {
    run.block = block as number; run.trx = trx;
  }
  return run;
}
