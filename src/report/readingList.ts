// Reading list: every Hive post you collect in a run is kept here, so a post-coin grabbed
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
    return Array.isArray(list) ? list.filter((p) => p && typeof p.author === "string" && typeof p.title === "string") : [];
  } catch {
    return [];
  }
}

function save(list: SavedPost[]) {
  localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX)));
}

/** Add a collected post (or move it back to the top if it is already saved). */
export function savePost(p: HivePost) {
  const list = getReadingList().filter((s) => postKey(s) !== postKey(p));
  list.unshift({ author: p.author, permlink: p.permlink, title: p.title, community: p.community, savedAt: Date.now() });
  save(list);
}

export function markRead(key: string) {
  save(getReadingList().map((s) => (postKey(s) === key ? { ...s, read: true } : s)));
}

export function removePost(key: string) {
  save(getReadingList().filter((s) => postKey(s) !== key));
}

export function clearReadingList() {
  localStorage.removeItem(KEY);
}
