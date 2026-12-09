// Chain sonification: turns a Hive block's operation count into a musical note, so a busier
// block literally sounds higher. Every note comes from the A minor pentatonic scale, which has
// no clashing intervals: block coins collected in a row always sound like one melody, never noise.

/** A minor pentatonic, three octaves up from A3 (220 Hz): 15 notes, lowest first. */
const PENTATONIC_STEPS = [0, 3, 5, 7, 10]; // semitones above A within one octave
export const SCALE_HZ: readonly number[] = [0, 1, 2].flatMap((octave) =>
  PENTATONIC_STEPS.map((step) => 220 * 2 ** ((octave * 12 + step) / 12)),
);

/** Ops at which a block reaches the top note. Busier blocks stay on it. */
export const OPS_FOR_TOP_NOTE = 400;
/** Blocks at least this busy add a fifth on top, so a really busy block sounds fuller, not just higher. */
export const BUSY_BLOCK_OPS = 100;

/**
 * Index into SCALE_HZ for a block with `ops` operations, on a log scale: going from 5 to 50 ops
 * moves the pitch as far as going from 40 to 400. That matches how Hive blocks are spread out
 * (most are small, a few are very busy), so ordinary blocks still cover a wide melodic range.
 */
export function noteIndexForOps(ops: number): number {
  const n = Math.min(OPS_FOR_TOP_NOTE, Math.max(1, Math.round(ops)));
  return Math.round((Math.log(n) / Math.log(OPS_FOR_TOP_NOTE)) * (SCALE_HZ.length - 1));
}

/** Frequencies (Hz) a block coin plays: its note, plus a fifth above for very busy blocks. */
export function blockChord(ops: number): number[] {
  const root = SCALE_HZ[noteIndexForOps(ops)];
  return ops >= BUSY_BLOCK_OPS ? [root, root * 1.5] : [root];
}
