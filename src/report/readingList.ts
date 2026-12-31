// Saved posts (📚): every Hive post you collect in a run is kept here, so a post-coin grabbed
// mid-jump is a post you can still read after the run. Stored in this browser only
// (localStorage), newest first, capped so it never grows without limit.
import type { HivePost } from "../hive/PostFeed.ts";

export interface SavedPost {
  author: string;
  permlink: string;
  title: string;
  community?: string;
  savedAt: number;
  read?: boolean; // opened from the game at least once
}

const KEY = "hiverunner_reading";
const MAX = 30;

export const postKey = (p: { author: string; permlink: string }) => `${p.author}/${p.permlink}`;

/** The post on PeakD. Account names are validated by the caller's data source; the permlink is encoded. */
export function postUrl(p: { author: string; permlink: string }): string {
  return `https://peakd.com/@${encodeURIComponent(p.author)}` + (p.permlink ? "/" + encodeURIComponent(p.permlink) : "");
}

export function getReadingList(): SavedPost[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(list)) return [];
    // localStorage is editable by anyone with the browser: an entry needs its required fields in the right
    // type, and an optional field of the wrong type is dropped.
    return list
      .filter((p) => p && typeof p.author === "string" && typeof p.permlink === "string"
        && typeof p.title === "string" && Number.isFinite(p.savedAt))
      .slice(0, MAX) // the cap holds on read too: something else may have written the key
      .map((p) => ({
        author: p.author, permlink: p.permlink, title: p.title, savedAt: p.savedAt,
        community: typeof p.community === "string" ? p.community : undefined,
        read: p.read === true,
      }));
  } catch {
    return [];
  }
}

// Every change returns whether it was really stored, so the page never claims a save that didn't happen.
function save(list: SavedPost[]): boolean {
  // A full or blocked storage must never break a run: the post just isn't kept (as in daily.ts).
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX))); return true; } catch { return false; }
}

/** Add a collected post (or move it back to the top if it is already saved). */
export function savePost(p: HivePost): boolean {
  const list = getReadingList().filter((s) => postKey(s) !== postKey(p));
  list.unshift({ author: p.author, permlink: p.permlink, title: p.title, community: p.community, savedAt: Date.now() });
  return save(list);
}

export function markRead(key: string): boolean {
  return save(getReadingList().map((s) => (postKey(s) === key ? { ...s, read: true } : s)));
}

export function removePost(key: string): boolean {
  return save(getReadingList().filter((s) => postKey(s) !== key));
}

export function clearReadingList(): boolean {
  try { localStorage.removeItem(KEY); return true; } catch { return false; }
}
