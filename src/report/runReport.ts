// Run report: the game-over screen that answers "what did I just do, and what did I get?"
//   1. the score, split by where it came from (time, block coins, posts, whale coins, coins)
//   2. the real Hive chain you carried: block numbers, operations, witnesses
//   3. the posts you found, ready to read (they are also kept in the Reading list)
//   4. what to do next: play again, or enter the score in the weekly contest
// Pure DOM, no framework; every bit of Hive data is set as text, never as HTML.
import type { RunTally } from "../runtime/engineState.ts";
import type { HivePost } from "../hive/PostFeed.ts";
import { postUrl } from "./readingList.ts";

export interface ReportData {
  score: number;
  level: number;
  levelName?: string;
  seconds: number;
  bestBefore: number;   // personal best before this run (0 = first run)
  xp: number;           // XP this run earned
  tally?: RunTally;     // runner only
  posts: HivePost[];    // collected this run, in order
  personalFeed: boolean;
  contestBlocker: string; // "" = this score can be entered in the weekly contest
}

export interface ReportActions {
  playAgain(): void;
  close(): void;
  enterContest(): void;
  openedPost(p: HivePost): void;
  avatar(account: string): string;
}

// One colour per score source; the coin colours match the coins in the game.
const SOURCES: { key: keyof RunTally["points"]; icon: string; label: string; color: string }[] = [
  { key: "time", icon: "⏱", label: "Distance", color: "#7fd1c7" },
  { key: "blocks", icon: "⛓", label: "Block coins", color: "#5a9bff" },
  { key: "posts", icon: "📝", label: "Posts", color: "#c86bff" },
  { key: "whales", icon: "🐋", label: "Whale coins", color: "#ffcf3f" },
  { key: "coins", icon: "🪙", label: "Coins", color: "#ff8a5c" },
];

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
const fmt = (n: number) => Math.round(n).toLocaleString();
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Split the final score by source. Pickups are rounded and distance takes the rest,
 *  so the parts always add up to exactly the score on screen. */
function breakdown(score: number, t: RunTally) {
  const parts = SOURCES.map((s) => ({ ...s, pts: s.key === "time" ? 0 : Math.round(t.points[s.key]) }));
  const pickups = parts.reduce((a, p) => a + p.pts, 0);
  parts[0].pts = Math.max(0, score - pickups);
  return parts.filter((p) => p.pts > 0);
}

export function renderRunReport(root: HTMLElement, d: ReportData, act: ReportActions) {
  const scroll = h("div", "rr-scroll");

  // 1 — headline
  const head = h("div", "rr-head");
  head.append(h("h2", "", "Delivery report"));
  const score = h("div", "rr-score", fmt(d.score));
  score.append(h("small", "", " pts"));
  head.append(score);
  const facts = [`Level ${d.level}${d.levelName ? ` · ${d.levelName}` : ""}`, `${clock(d.seconds)} on the chain`];
  if (d.xp > 0) facts.push(`+${d.xp} XP`);
  head.append(h("div", "rr-sub", facts.join("  ·  ")));
  if (d.score > d.bestBefore && d.bestBefore > 0) head.append(h("div", "rr-best", `🏅 New personal best (was ${fmt(d.bestBefore)})`));
  else if (d.bestBefore > 0) head.append(h("div", "rr-muted", `Personal best: ${fmt(Math.max(d.bestBefore, d.score))}`));
  scroll.append(head);

  // 2 — where the points came from
  if (d.tally) {
    const parts = breakdown(d.score, d.tally);
    const sec = h("section", "rr-sec");
    sec.append(h("h3", "", "Where your points came from"));
    const bar = h("div", "rr-bar");
    bar.setAttribute("aria-hidden", "true");
    const legend = h("ul", "rr-legend");
    for (const p of parts) {
      const seg = h("span");
      seg.style.flexGrow = String(p.pts);
      seg.style.background = p.color;
      bar.append(seg);
      const li = h("li");
      const dot = h("i");
      dot.style.background = p.color;
      li.append(dot, `${p.icon} ${p.label} `, h("b", "", fmt(p.pts)));
      legend.append(li);
    }
    sec.append(bar, legend);
    scroll.append(sec);

    // 3 — the chain you carried
    const t = d.tally;
    if (t.blocks > 0) {
      const chain = h("section", "rr-sec");
      chain.append(h("h3", "", "The chain you carried"));
      const p = h("p", "rr-chain");
      p.append(`You ran alongside `, h("b", "", `${t.blocks} real Hive block${t.blocks === 1 ? "" : "s"}`), ` (`);
      const a = h("a", "", `#${t.firstBlock.toLocaleString()}`);
      a.href = `https://hiveblocks.com/b/${t.firstBlock}`;
      a.target = "_blank"; a.rel = "noopener noreferrer";
      a.title = "Look this block up on a Hive block explorer";
      p.append(a, t.lastBlock !== t.firstBlock ? ` → #${t.lastBlock.toLocaleString()}` : "", `), carrying `,
        h("b", "", `${fmt(t.ops)} operations`), ` from `, h("b", "", `${t.witnesses} witness${t.witnesses === 1 ? "" : "es"}`), `.`);
      chain.append(p);
      scroll.append(chain);
    }
  }

  // 4 — posts found this run
  const ps = h("section", "rr-sec");
  ps.append(h("h3", "", d.posts.length ? `📝 ${d.posts.length} post${d.posts.length === 1 ? "" : "s"} found · saved to your 📚 Reading list` : "📝 Posts found"));
  if (d.posts.length) {
    const ul = h("ul", "rr-posts");
    for (const post of d.posts) {
      const li = h("li");
      const a = h("a");
      a.href = postUrl(post);
      a.target = "_blank"; a.rel = "noopener noreferrer";
      const img = h("img"); img.src = act.avatar(post.author); img.alt = ""; img.loading = "lazy";
      const txt = h("span", "rr-ptxt");
      txt.append(h("span", "rr-ptitle", post.title), h("span", "rr-pby", `@${post.author}${post.community ? " · " + post.community : ""}`));
      a.append(img, txt, h("span", "rr-go", "Read ↗"));
      a.addEventListener("click", () => act.openedPost(post));
      li.append(a);
      ul.append(li);
    }
    ps.append(ul);
  } else {
    ps.append(h("p", "rr-muted", `Jump for the purple 📝 coins: each one is a real post ${d.personalFeed ? "from the people you follow" : "just published on Hive"}, and it lands here to read after the run.`));
  }
  scroll.append(ps);

  // 5 — what next
  const foot = h("div", "rr-foot");
  const again = h("button", "rr-again", "↻ Play again");
  again.type = "button";
  again.title = "Play again (Enter)";
  again.addEventListener("click", () => act.playAgain());
  foot.append(again);
  if (!d.contestBlocker) {
    const enter = h("button", "rr-contest", "🏆 Enter weekly contest");
    enter.type = "button";
    enter.addEventListener("click", () => act.enterContest());
    foot.append(enter);
  } else {
    foot.append(h("span", "rr-note", d.contestBlocker));
  }

  const close = h("button", "rr-close", "✕");
  close.type = "button";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close the run report");
  close.addEventListener("click", () => act.close());

  root.replaceChildren(scroll, foot, close);
  root.classList.add("show");
  scroll.scrollTop = 0;
}

export function hideRunReport(root: HTMLElement) {
  root.classList.remove("show");
}
