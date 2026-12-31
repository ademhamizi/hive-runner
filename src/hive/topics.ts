// The topics a signed-out player can pick, so billboards and post-coins show posts they care about.
// Each one is one or two active Hive communities. The choice stays in this browser.

export interface Topic {
  id: string;            // stored in the browser: don't rename
  icon: string;
  label: string;
  communities: string[]; // Hive community ids
}

export const TOPICS: readonly Topic[] = [
  { id: "photography", icon: "📷", label: "Photography", communities: ["hive-194913", "hive-153349"] }, // Photography Lovers, PhotoFeed
  { id: "travel", icon: "🧭", label: "Travel", communities: ["hive-163772"] },                          // Worldmappin
  { id: "food", icon: "🍲", label: "Food", communities: ["hive-120586"] },                              // Foodies Bee Hive
  { id: "gaming", icon: "🎮", label: "Gaming", communities: ["hive-140217"] },                          // Hive Gaming
  { id: "art", icon: "🎨", label: "Art", communities: ["hive-174301"] },                                // Sketchbook
  { id: "fitness", icon: "🏃", label: "Fitness", communities: ["hive-193552"] },                        // Actifit
  { id: "finance", icon: "📈", label: "Crypto and finance", communities: ["hive-167922"] },             // LeoFinance
  { id: "science", icon: "🔬", label: "Science", communities: ["hive-196387"] },                        // StemSocial
  { id: "music", icon: "🎵", label: "Music", communities: ["hive-193816"] },                            // Music
];

const KEY = "hiverunner_topics";

/** The saved choice, in the list's order. Anyone can edit localStorage, so only known topics count. */
export function getTopics(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(saved) ? TOPICS.filter((t) => saved.includes(t.id)).map((t) => t.id) : [];
  } catch {
    return [];
  }
}

/** False when the browser's storage is full or blocked: the choice then lasts until the page closes. */
export function saveTopics(ids: string[]): boolean {
  try {
    if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids));
    else localStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}

export const communitiesOf = (ids: string[]): string[] =>
  TOPICS.filter((t) => ids.includes(t.id)).flatMap((t) => t.communities);
