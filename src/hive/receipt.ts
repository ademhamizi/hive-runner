// The receipt for a collected block coin: which real Hive block it was, who produced it, how busy it was.
import type { BlockInfo } from "./HiveFeed.ts";

const NAME_MAX = 16; // the longest Hive account name

/** "Block #112,144,098 · @good-karma · 212 ops". What the feed couldn't read is left out, and without a
 *  block number there is no receipt (""). The caller shows it as text, never as HTML. */
export function blockReceipt(b: Pick<BlockInfo, "num" | "witness" | "opCount">): string {
  if (!Number.isSafeInteger(b.num) || b.num <= 0) return "";
  const parts = [`Block #${b.num.toLocaleString()}`];
  if (b.witness) parts.push(`@${b.witness.slice(0, NAME_MAX)}`);
  if (b.opCount > 0) parts.push(`${b.opCount.toLocaleString()} op${b.opCount === 1 ? "" : "s"}`);
  return parts.join(" · ");
}
