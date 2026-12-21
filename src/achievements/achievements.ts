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
export interface Facts { chain: RunFact[]; local: RunFact[]; }

export type AchievementKind = "single-run" | "cumulative";
export interface Achievement {
  id: string;
  icon: string;
  title: string;
  description: string;
  kind: AchievementKind;
  target: number;
  unit?: string;                       // shown with the progress, e.g. "7/30 s"
  chainOnly?: boolean;                 // counts posted runs only (local runs do not)
  measure: (runs: RunFact[]) => number; // how far a list of runs gets toward `target`
}

const best = (runs: RunFact[], f: (r: RunFact) => number) => runs.reduce((m, r) => Math.max(m, f(r)), 0);
const total = (runs: RunFact[], f: (r: RunFact) => number) => runs.reduce((s, r) => s + f(r), 0);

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
];

export interface AchievementView {
  id: string; icon: string; title: string; description: string; kind: AchievementKind;
  target: number; unit?: string;
  progress: number;        // capped at target
  unlocked: boolean;
  proof?: { block: number; trx: string; ts: number }; // the chain op that earned it, when chain did
}

/** How far the facts get toward one achievement: the larger of chain and local, never the sum. */
export function progressOf(a: Achievement, facts: Facts): number {
  const chain = a.measure(facts.chain);
  const local = a.chainOnly ? 0 : a.measure(facts.local);
  return Math.max(chain, local);
}

/** The chain op at which the account's posted runs, oldest first, first reached the target. */
export function proofOf(a: Achievement, chain: RunFact[]): AchievementView["proof"] {
  const runs = chain.filter((r) => r.block !== undefined && r.trx !== undefined).sort((x, y) => x.ts - y.ts);
  for (let k = 1; k <= runs.length; k++) {
    if (a.measure(runs.slice(0, k)) >= a.target) {
      const r = runs[k - 1];
      return { block: r.block!, trx: r.trx!, ts: r.ts };
    }
  }
  return undefined;
}

export function evaluate(facts: Facts, list: Achievement[] = ACHIEVEMENTS): AchievementView[] {
  return list.map((a) => {
    const p = progressOf(a, facts);
    const unlocked = p >= a.target;
    return {
      id: a.id, icon: a.icon, title: a.title, description: a.description, kind: a.kind,
      target: a.target, unit: a.unit, progress: Math.min(p, a.target), unlocked,
      proof: unlocked ? proofOf(a, facts.chain) : undefined,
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
 * Numbers must be finite and in range; nothing is coerced from strings. The bounds are the
 * indexer's own outer limits (score 500,000, 30 minutes, level 200).
 */
export function cleanRun(raw: unknown, ts: number, block?: number, trx?: string): RunFact | null {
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
  if (block !== undefined && trx !== undefined) { run.block = block; run.trx = trx; }
  return run;
}
