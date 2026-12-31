// Shared runtime state shape reported by every archetype engine.
export interface EngineState {
  score: number;
  lives: number;
  level: number;
  target: number;   // catches (catcher) or seconds (dodger/runner)
  caught: number;   // catcher progress; 0 for time-based games
  elapsed: number;
  over: boolean;
  tally?: RunTally; // where the score came from + the real chain this run crossed (runner only)
}

// The run report's raw numbers. Points are unrounded running totals; the report rounds them.
export interface RunTally {
  points: { time: number; coins: number; blocks: number; posts: number; whales: number };
  blocks: number;      // real Hive blocks sealed while you ran
  firstBlock: number;  // their block numbers, first and last
  lastBlock: number;
  ops: number;         // operations those blocks carried
  witnesses: number;   // distinct witnesses who produced them
}

export function emptyTally(): RunTally {
  return { points: { time: 0, coins: 0, blocks: 0, posts: 0, whales: 0 }, blocks: 0, firstBlock: 0, lastBlock: 0, ops: 0, witnesses: 0 };
}
