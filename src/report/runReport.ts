// Run report: the game-over screen that answers "what did I just do, and what did I get?"
//   1. the score, split by where it came from (time, block coins, posts, whale coins, coins)
//   2. the real Hive chain you carried: block numbers, operations, witnesses
//   3. the posts you found, ready to read (they are also kept in the 📚 saved list)
//   4. what to do next: play again, or enter the score in the weekly contest
// Pure DOM, no framework; every bit of Hive data is set as text, never as HTML.
import type { RunTally } from "../runtime/engineState.ts";
import type { FeedKind, HivePost } from "../hive/PostFeed.ts";
import { postUrl } from "./readingList.ts";

export interface ReportData {
  score: number;
  level: number;
  levelName?: string;
  seconds: number;      // clock time from start to death, pauses included: the blocks below cover the same stretch
  bestBefore: number;   // personal best before this run (0 = first run)
  xp: number;           // XP this run earned
  tally?: RunTally;     // runner only
  posts: HivePost[];    // collected this run, in order, each post once
  saved: number;        // posts in the 📚 saved list (this browser)
  feed: FeedKind;       // where the posts in the run came from
  contestBlocker: string; // "" = this score can be entered in the weekly contest
  holdMs: number;       // Play again stays disabled this long: players are still mashing jump as they die
}

export interface ReportActions {
  playAgain(): void;
  close(): void;
  enterContest(): void;
  openedPost(p: HivePost): void;
  openSaved(): void;
  avatar(account: string): string;
}

// One colour per score source; the coin colours match the coins in the game.
const POSTS_FROM: Record<FeedKind, string> = { account: "from the people you follow", topics: "from the topics you picked", fresh: "just published on Hive" };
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
// Hive seals a block every 3 s. A run this long with none read means the nodes didn't answer.
const UNREAD_AFTER_S = 10;
const SHEET_SLACK_PX = 24;
function explorerLink(path: string, text: string, title: string) {
  const a = h("a", "", text);
  a.href = `https://explore.openhive.network/${path}`;
  a.target = "_blank"; a.rel = "noopener noreferrer";
  a.title = title;
  return a;
}
const fmt = (n: number) => Math.round(n).toLocaleString();
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Split the final score by source. Pickups are rounded and distance takes the rest, so the parts
 *  always add up to exactly the score on screen. If the rounded pickups alone pass the score (a death
 *  with almost no distance), the largest parts give back the difference, each down to 0 at most. */
export function breakdown(score: number, t: RunTally) {
  const parts = SOURCES.map((s) => ({ ...s, pts: s.key === "time" ? 0 : Math.round(t.points[s.key]) }));
  const pickups = parts.reduce((a, p) => a + p.pts, 0);
  parts[0].pts = Math.max(0, score - pickups);
  let over = pickups - score;
  for (const p of [...parts].sort((a, b) => b.pts - a.pts)) {
    if (over <= 0) break;
    const cut = Math.min(p.pts, over);
    p.pts -= cut; over -= cut;
  }
  return parts.filter((p) => p.pts > 0);
}

export function renderRunReport(root: HTMLElement, d: ReportData, act: ReportActions) {
  // The part that scrolls takes the focus and is a Tab stop, so the arrow keys, Page Down and End work in it.
  const scroll = h("div", "rr-scroll quiet");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "group");
  scroll.setAttribute("aria-label", "Run summary");
  scroll.addEventListener("blur", () => scroll.classList.remove("quiet"), { once: true }); // no focus ring until the player tabs
  scroll.addEventListener("scroll", () => markMore(scroll), { passive: true });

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
  const parts = d.tally ? breakdown(d.score, d.tally) : [];
  if (parts.length) {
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
  }

  // 3 — the chain you carried
  if (d.tally && d.tally.blocks > 0) {
    const t = d.tally;
    const chain = h("section", "rr-sec");
    chain.append(h("h3", "", "The chain you carried"));
    const p = h("p", "rr-chain");
    // Block numbers are consecutive, so the span is an exact count of the blocks sealed during the run.
    // Ops and witnesses come from the blocks the game read; when it missed some, the text says so.
    const span = t.lastBlock - t.firstBlock + 1;
    p.append(`You ran alongside `, h("b", "", `${span.toLocaleString()} real Hive block${span === 1 ? "" : "s"}`), ` (`);
    p.append(explorerLink(`block/${t.firstBlock}`, `#${t.firstBlock.toLocaleString()}`, "Look this block up on a Hive block explorer"), t.lastBlock !== t.firstBlock ? ` → #${t.lastBlock.toLocaleString()}` : "",
      t.blocks >= span ? `)` : `). The ${t.blocks.toLocaleString()} the game read`);
    if (t.ops > 0) {
      p.append(t.blocks >= span ? `, carrying ` : ` carried `, h("b", "", `${fmt(t.ops)} operation${t.ops === 1 ? "" : "s"}`));
      if (t.witnesses > 0) p.append(` from `, h("b", "", `${t.witnesses} witness${t.witnesses === 1 ? "" : "es"}`));
    } else if (t.blocks < span) p.append(` carried no operations`);
    p.append(`.`);
    chain.append(p);
    // the run's two high points, each linked to the real thing; a run without one has no row for it
    const picks = h("ul", "rr-picks");
    if (t.busiest) {
      const li = h("li", "", "Biggest block: ");
      li.append(explorerLink(`block/${t.busiest.block}`, `#${t.busiest.block.toLocaleString()}`, "Look this block up on a Hive block explorer"),
        ` · ${fmt(t.busiest.ops)} operation${t.busiest.ops === 1 ? "" : "s"}`);
      picks.append(li);
    }
    if (t.topTransfer) {
      const { amount, symbol, from, trx, block } = t.topTransfer;
      const li = h("li", "", "Biggest transfer: ");
      li.append(explorerLink(trx ? `tx/${trx}` : `block/${block}`, `${amount.toLocaleString(undefined, { maximumFractionDigits: 3 })} ${symbol}`, "Look this transfer up on a Hive block explorer"),
        from ? ` · sent by @${from}` : "");
      picks.append(li);
    }
    if (picks.children.length) chain.append(picks);
    scroll.append(chain);
  } else if (d.tally && d.seconds >= UNREAD_AFTER_S) {
    const chain = h("section", "rr-sec");
    chain.append(h("h3", "", "The chain you carried"), h("p", "rr-chain", "The game couldn't read Hive during this run, so there are no blocks to show."));
    scroll.append(chain);
  }

  // 4 — posts found this run (each once), and the way into everything saved so far
  const ps = h("section", "rr-sec");
  const psHead = h("div", "rr-pshead");
  psHead.append(h("h3", "", d.posts.length ? `📝 ${d.posts.length} post${d.posts.length === 1 ? "" : "s"} found` : "📝 Posts found"));
  if (d.saved > 0) {
    const open = h("button", "rr-saved", `📚 ${d.saved} saved`);
    open.type = "button";
    open.title = "Every post you have collected, kept in this browser";
    open.addEventListener("click", () => act.openSaved());
    psHead.append(open);
  }
  ps.append(psHead);
  if (d.posts.length) {
    const ul = h("ul", "rr-posts");
    for (const post of d.posts) {
      const li = h("li");
      const a = h("a");
      a.href = postUrl(post);
      a.target = "_blank"; a.rel = "noopener noreferrer";
      const img = h("img"); img.src = act.avatar(post.author); img.alt = ""; img.loading = "lazy";
      const txt = h("span", "rr-ptxt");
      const by = h("span", "rr-pby", `@${post.author}`);
      if (post.community) by.append(" · ", h("bdi", "", post.community)); // isolated: a right-to-left name can't reorder the line
      const title = h("span", "rr-ptitle", post.title);
      title.dir = "auto"; // Hive has right-to-left titles: let each one set its own direction
      txt.append(title, by);
      a.append(img, txt, h("span", "rr-go", "Read ↗"));
      a.addEventListener("click", () => act.openedPost(post));
      li.append(a);
      ul.append(li);
    }
    ps.append(ul);
  } else {
    ps.append(h("p", "rr-muted", `Jump for the purple 📝 coins: each one is a real post ${POSTS_FROM[d.feed]}, and it lands here to read after the run.`));
  }
  scroll.append(ps);

  // 5 — what next
  const foot = h("div", "rr-foot");
  const again = h("button", "rr-again", "↻ Play again");
  again.type = "button";
  again.title = "Play again (Enter)";
  again.addEventListener("click", () => act.playAgain());
  if (d.holdMs > 0) { // shown disabled while it would ignore a click, not live-looking and inert
    again.disabled = true;
    setTimeout(() => { again.disabled = false; }, d.holdMs);
  }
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
  fitRunReport(root);
  focusRunReport(root); // keyboard focus moves into the report (it holds focus until closed)
}

/** Put the keyboard focus on the part that scrolls. */
export function focusRunReport(root: HTMLElement) {
  root.querySelector<HTMLElement>(".rr-scroll")?.focus({ preventScroll: true });
}

// While there is more below, the bottom edge fades out: on a phone the scrollbar is invisible.
function markMore(scroll: HTMLElement) {
  scroll.classList.toggle("more", scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 4);
}

/** Does the report need the whole window? `overflow` is how many px don't fit over the stage. Going back
 *  takes a full fit, so a window dragged across the boundary doesn't swap the layout at every pixel. */
export function needsSheet(phone: boolean, overflow: number, isSheet: boolean): boolean {
  return phone || overflow > (isSheet ? 0 : SHEET_SLACK_PX);
}

/** Where the report sits: over the stage when all of it fits there, else on the whole window ("sheet").
 *  Measured, not guessed from screen sizes, so no window shape can leave it squeezed into a short stage.
 *  Call it again when the window changes size. */
export function fitRunReport(root: HTMLElement) {
  const scroll = root.querySelector<HTMLElement>(".rr-scroll");
  if (!scroll) return;
  const wasSheet = root.classList.contains("sheet");
  root.classList.remove("sheet");
  document.body.classList.remove("report-sheet"); // measure the page as it normally is, scrollbars included
  const sheet = needsSheet(matchMedia("(max-width: 560px)").matches, scroll.scrollHeight - scroll.clientHeight, wasSheet);
  root.classList.toggle("sheet", sheet);
  // toasts move above the sheet's buttons, so they never cover the score
  document.body.classList.toggle("report-sheet", sheet);
  document.body.style.setProperty("--rr-foot", `${root.querySelector<HTMLElement>(".rr-foot")?.offsetHeight ?? 0}px`);
  markMore(scroll);
}

export function hideRunReport(root: HTMLElement) {
  root.classList.remove("show", "sheet");
  document.body.classList.remove("report-sheet");
}
