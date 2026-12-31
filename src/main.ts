import { Application } from "pixi.js";
import type { GameSpec } from "./types/spec.ts";
import { runnerDash } from "./specs/runnerDash.ts";
import { makeActivity, type ActivityInputs } from "./activity/mockActivity.ts";
import { applyHooks } from "./runtime/hooks.ts";
import { createEngine, type ArchetypeEngine } from "./runtime/createEngine.ts";
import { levelArc, type RaceGhost } from "./runtime/RunnerEngine.ts";
import type { EngineState } from "./runtime/FallingEngine.ts";
import { HiveFeed, type BlockInfo } from "./hive/HiveFeed.ts";
import { blockReceipt } from "./hive/receipt.ts";
import { PostFeed, type FeedKind, type HivePost } from "./hive/PostFeed.ts";
import { TOPICS, communitiesOf, getTopics, saveTopics } from "./hive/topics.ts";
import { getGhosts, getCommunities, getCommunityRacers } from "./hive/HiveSocial.ts";
import { postScore, login, hasKeychain } from "./hive/HiveAuth.ts";
import { getEnergyInputs } from "./hive/HiveEnergy.ts";
import { CONTEST, weekId, msUntilWeekEnd, formatCountdown, type LeaderboardFile, type LeaderRow } from "./contest.ts";
import { markPlayed, recordRun, getStreak, getQuests, getDailyBonusLives } from "./daily.ts";
import { resolveCosmetics, applyRun, getLevelInfo, ownedIds, getEquipped, equip, getMilestones } from "./cosmetics/progression.ts";
import { byType, byId, unlockLabel, perkLabel, TYPES, type CosmeticType } from "./cosmetics/catalog.ts";
import { sound } from "./audio/sound.ts";
import { evaluate, newlyUnlocked, type AchievementView } from "./achievements/achievements.ts";
import { fetchChainRuns } from "./achievements/chain.ts";
import { factsFor, addLocalRun, cacheChainRuns } from "./achievements/store.ts";
import { savePost, getReadingList, markRead, removePost, clearReadingList, postKey, postUrl } from "./report/readingList.ts";
import { fitRunReport, focusRunReport, hideRunReport, renderRunReport } from "./report/runReport.ts";

const $ = (id: string) => document.getElementById(id)!;

const currentSpec: GameSpec = runnerDash; // single flagship game

// --- DOM refs ---------------------------------------------------------------
const host = $("stage-host");
const manaSlider = $("mana-slider") as HTMLInputElement;
const opsSlider = $("ops-slider") as HTMLInputElement;
const stepsSlider = $("steps-slider") as HTMLInputElement;
const vBlock = $("v-block");
const vOps = $("v-ops");

// live, read-only Hive block feed — drives the block ticker, pulse, and on-chain event spawns
const hiveFeed = new HiveFeed();
hiveFeed.onBlock = (info) => {
  vBlock.textContent = `#${info.num}`;
  vOps.textContent = `@${info.witness || "?"} · ${info.opCount} ops · ${info.transfers} xfer · ${info.posts} posts${info.topTransfer ? ` · top ${Math.round(info.topTransfer.amount)} ${info.topTransfer.symbol}` : ""}`;
};
hiveFeed.start();

// live, read-only stream of real Hive posts -> background billboards + collectible post-coins.
// Starts on the topics a guest picked, or the global fresh-post firehose; switches to the player's own
// feed once they log in.
const postFeed = new PostFeed();
// The account to restore (or the ?hive= one). Its own feed is on the way, so the topics aren't read for nothing.
const restored = cleanName(new URLSearchParams(location.search).get("hive") || localStorage.getItem("hiverunner_account") || "");
if (!restored) postFeed.setCommunities(communitiesOf(getTopics()));
postFeed.start();
const vBaseline = $("v-baseline");
const vActivity = $("v-activity");
const vBonusFeed = $("v-bonus");
const vEnergy = $("v-energy");
const vBonusLives = $("v-bonuslives");
const vBasket = $("v-basket");
const vScoreMult = $("v-scoremult");

// surface any fatal error on-screen instead of a blank canvas
function showFatal(msg: string) {
  const box = document.createElement("div");
  box.style.cssText = "color:#ff9a9a;background:#1a1420;border:1px solid #402;border-radius:12px;padding:18px 20px;max-width:440px;font-size:13px;line-height:1.5";
  box.textContent = "⚠️ " + msg; // never innerHTML: messages can carry untrusted text
  host.replaceChildren(box);
}
// Dev-only URL switches (?lb=, ?dev=1) must never work on the public origin: ?lb= let a crafted
// link feed the page attacker-controlled leaderboard data.
const IS_LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
// Hive account names are [a-z0-9.-], 3–16 chars. Anything else is not rendered or put in a URL.
const isAccountName = (s: unknown): s is string => typeof s === "string" && /^[a-z0-9.-]{3,16}$/.test(s);
const avatarUrl = (account: string) => `https://images.hive.blog/u/${isAccountName(account) ? account : "null"}/avatar`;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}
window.addEventListener("unhandledrejection", (e) => showFatal("Startup error: " + ((e.reason && e.reason.message) || e.reason)));
window.addEventListener("error", (e) => showFatal("Startup error: " + e.message));

// --- Hive social: ghost racers (#3) + community teams (#4) -------------------
const hiveUser = $("hive-user") as HTMLInputElement;
const communitySelect = $("community-select") as HTMLSelectElement;
const postScoreBtn = $("post-score") as HTMLButtonElement;
const overlayBtn = $("playagain") as HTMLButtonElement; // contextual: Start / Resume / Play again
const startBtn = $("start-btn") as HTMLButtonElement;
const pauseBtn = $("pause-btn") as HTMLButtonElement;
const muteBtn = $("mute-btn") as HTMLButtonElement;
const modeRanked = $("mode-ranked") as HTMLButtonElement;
const modeFree = $("mode-free") as HTMLButtonElement;
const modeNote = $("mode-note");
const loginBtn = $("login-btn") as HTMLButtonElement;
const logoutBtn = $("logout") as HTMLButtonElement;
const energyEl = $("energy");
const hiveStatus = $("hive-status");
const teamRow = $("team-row");
const toast = $("toast");

// --- weekly sponsored contest + all-time board: leaderboard card (read-only, fed by the indexer) ---
const contestEl = $("contest");
const contestWeekEl = $("contest-week");
const contestCountEl = $("contest-count");
const contestPrizeEl = $("contest-prize");
const contestListEl = $("contest-list") as HTMLOListElement;
const contestEmptyEl = $("contest-empty");
const allTimeEmptyEl = $("alltime-empty");
const contestNote = $("contest-note");
let leaderboard: LeaderboardFile | null = null;

const openContest = () => contestEl.classList.add("open");
$("contest-toggle").addEventListener("click", () => contestEl.classList.toggle("open"));
contestPrizeEl.textContent = CONTEST.prizeText;

let boardTab: "week" | "all" = "week";
const boardTabs = { week: $("board-week"), all: $("board-all") };
function showBoard(tab: typeof boardTab) { boardTab = tab; renderContest(); }
boardTabs.week.addEventListener("click", () => showBoard("week"));
boardTabs.all.addEventListener("click", () => showBoard("all"));

// A score this browser posted that the indexer hasn't published yet (shown as a "pending" row).
interface PendingPost { account: string; score: number; week: string; at: number; }
const PENDING_KEY = "hiverunner_pending";
function getPendingPost(): PendingPost | null {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING_KEY) || "null");
    return p && isAccountName(p.account) && Number.isFinite(p.score) && typeof p.week === "string" ? p : null;
  } catch { return null; }
}

// Keep only well-formed rows: the file is fetched over the network, so treat it as untrusted.
function cleanBoard(raw: unknown): LeaderboardFile | null {
  const c = (raw as LeaderboardFile | null)?.contests;
  if (!c || typeof c !== "object") return null;
  const isRow = (r: LeaderRow | null) => !!r && isAccountName(r.account) && typeof r.score === "number" && Number.isFinite(r.score);
  const contests: LeaderboardFile["contests"] = {};
  for (const [week, rows] of Object.entries(c)) {
    if (!Array.isArray(rows)) continue;
    contests[week] = rows.filter(isRow);
  }
  const all = (raw as LeaderboardFile).allTime;
  return { ...(raw as LeaderboardFile), contests, allTime: Array.isArray(all) ? all.filter(isRow) : [] };
}

async function loadLeaderboard() {
  const override = IS_LOCAL ? new URLSearchParams(location.search).get("lb") : null; // local dev only
  const url = override || CONTEST.dataUrl;
  try {
    const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`, { cache: "no-store" });
    leaderboard = cleanBoard(await res.json());
  } catch {
    leaderboard = null;
  }
  renderContest();
}

function boardRow(rank: string, account: string, score: number, extraClass = ""): HTMLLIElement {
  const li = el("li", "lb-row" + extraClass);
  const img = el("img", "");
  img.src = avatarUrl(account); img.alt = ""; img.loading = "lazy";
  li.append(el("span", "lb-rank", rank), img, el("span", "lb-name", "@" + account), el("span", "lb-score", score.toLocaleString()));
  return li;
}

function renderContest() {
  const week = weekId();
  contestWeekEl.textContent = "· " + week;
  const weekRows = leaderboard?.contests?.[week] ?? [];
  // our own posted score, until the indexer publishes a row at least that good
  let pending = getPendingPost();
  const published = (rows: LeaderRow[]) => rows.some((r) => r.account === pending!.account && r.score >= pending!.score);
  if (pending && (pending.week !== week || published(weekRows))) {
    localStorage.removeItem(PENDING_KEY);
    pending = null;
  }
  const all = boardTab === "all";
  contestEl.classList.toggle("all", all);
  const rows = all ? leaderboard?.allTime ?? [] : weekRows;
  if (all && pending && published(rows)) pending = null; // good for this week, but not a new all-time best
  for (const [tab, btn] of Object.entries(boardTabs)) {
    btn.classList.toggle("active", tab === boardTab);
    btn.setAttribute("aria-pressed", String(tab === boardTab));
  }
  contestPrizeEl.textContent = all ? CONTEST.allTimeText : CONTEST.prizeText;
  contestNote.textContent = "";
  contestListEl.replaceChildren();
  const empty = !rows.length && !pending;
  contestEmptyEl.style.display = empty && !all ? "block" : "none";
  allTimeEmptyEl.style.display = empty && all ? "block" : "none";
  if (pending) contestListEl.appendChild(boardRow("⏳", pending.account, pending.score, " pending"));
  rows.slice(0, CONTEST.topN).forEach((r, i) => {
    const medal = i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : String(i + 1);
    contestListEl.appendChild(boardRow(medal, r.account, r.score, hiveAccount && r.account === hiveAccount ? " me" : ""));
  });
  if (pending) {
    contestNote.textContent = "⏳ Your score is on-chain and waiting for the next leaderboard update — this can take a few hours.";
  } else if (hiveAccount && rows.length) {
    // if the player is logged in but off the visible top-N, show their standing
    const idx = rows.findIndex((r) => r.account === hiveAccount);
    if (all) {
      contestNote.textContent = idx >= 0
        ? `You're #${idx + 1} all time — best ${rows[idx].score.toLocaleString()}.`
        : "You're not on the all-time board yet.";
    } else {
      contestNote.textContent = idx >= 0
        ? `You're #${idx + 1} of ${rows.length} this week — best ${rows[idx].score.toLocaleString()}.`
        : "You're not on this week's board yet — post a score to enter.";
    }
  }
}

// --- wardrobe (cosmetics/progression) ---------------------------------------
const wardrobeEl = $("wardrobe");
const wardrobeLevel = $("wardrobe-level");
const wardrobeXp = $("wardrobe-xp");
const wardrobeXpFill = $("wardrobe-xpfill");
const wardrobeTabs = $("wardrobe-tabs");
const wardrobeGrid = $("wardrobe-grid");
let wardrobeTab: CosmeticType = "skin";
const TAB_LABELS: Record<CosmeticType, string> = { skin: "Skins", parcel: "Parcels", trail: "Trails", theme: "Themes" };
$("wardrobe-toggle").addEventListener("click", () => wardrobeEl.classList.toggle("open"));

function renderWardrobe() {
  const li = getLevelInfo();
  wardrobeLevel.textContent = `Lv ${li.level}`;
  wardrobeXp.textContent = `${li.intoLevel}/${li.forNext} XP`;
  wardrobeXpFill.style.width = `${Math.round((li.intoLevel / li.forNext) * 100)}%`;
  wardrobeTabs.innerHTML = "";
  for (const t of TYPES) {
    const b = document.createElement("button");
    b.className = "wtab" + (t === wardrobeTab ? " active" : "");
    b.textContent = TAB_LABELS[t];
    b.onclick = () => { wardrobeTab = t; renderWardrobe(); };
    wardrobeTabs.appendChild(b);
  }
  const owned = ownedIds();
  const eq = getEquipped();
  wardrobeGrid.innerHTML = "";
  for (const c of byType(wardrobeTab)) {
    const isOwned = owned.has(c.id);
    const isEq = eq[wardrobeTab] === c.id;
    const d = document.createElement("div");
    d.className = `witem ${c.rarity}${isEq ? " equipped" : ""}${isOwned ? "" : " locked"}`;
    const perk = c.type === "trail" && c.trail?.perk ? `<span class="wperk">⚡ ${perkLabel(c.trail.perk)} <span class="wperk-note">(Free-play)</span></span>` : "";
    d.innerHTML = `<span class="wname">${c.name}</span><span class="wmeta">${isEq ? "✓ equipped" : isOwned ? "tap to equip" : "🔒 " + unlockLabel(c.unlock)}</span>${perk}`;
    if (!isOwned) {
      d.onclick = () => showToast(`🔒 ${c.name} — unlock: ${unlockLabel(c.unlock)}`); // explain why nothing changed
    } else if (!isEq) {
      d.onclick = () => {
        if (!equip(wardrobeTab, c.id)) return;
        renderWardrobe();
        // apply immediately when not mid-run (ready OR game-over → rebuild the preview);
        // mid-run it takes effect on the next run
        if (!started || lastGameOver) { start(false); showToast(`Equipped ${c.name}`); }
        else showToast(`Equipped ${c.name} — applies next run`);
      };
    }
    wardrobeGrid.appendChild(d);
  }
}
renderWardrobe();

// live countdown to Monday 00:00 UTC
function tickCountdown() { contestCountEl.textContent = formatCountdown(msUntilWeekEnd()); }
tickCountdown();
setInterval(tickCountdown, 30000);
void loadLeaderboard();
setInterval(() => { if (!document.hidden) void loadLeaderboard(); }, 5 * 60 * 1000); // the indexer publishes on its own schedule

// --- daily streaks + quests -------------------------------------------------
const questsEl = $("quests");
const streakChip = $("streak-chip");
const questsCountEl = $("quests-count");
const questsListEl = $("quests-list") as HTMLUListElement;
const questsNote = $("quests-note");
$("quests-toggle").addEventListener("click", () => questsEl.classList.toggle("open"));

function renderQuests() {
  const streak = getStreak();
  streakChip.textContent = `🔥 ${streak}`;
  streakChip.title = `${streak}-day streak`;
  const quests = getQuests();
  const done = quests.filter((q) => q.done).length;
  questsCountEl.textContent = `${done}/${quests.length}`;
  questsListEl.innerHTML = "";
  for (const q of quests) {
    const li = document.createElement("li");
    li.className = "quest" + (q.done ? " done" : "");
    const pct = Math.round((q.progress / q.target) * 100);
    li.innerHTML =
      `<span class="qx">${q.done ? "✅" : "◻️"}</span>` +
      `<span class="qlabel">${q.label}</span>` +
      `<span class="qbar"><span class="qfill" style="width:${pct}%"></span></span>` +
      `<span class="qnum">${Math.min(q.progress, q.target)}/${q.target}</span>`;
    questsListEl.appendChild(li);
  }
  const bonus = getDailyBonusLives();
  questsNote.textContent = bonus > 0
    ? `Streak + quests give you +${bonus} bonus ${bonus === 1 ? "life" : "lives"} each run 🎁`
    : "Keep a daily streak and finish quests to earn bonus lives.";
}
renderQuests();

let hiveAccount = "";
let realEnergy: ActivityInputs | null = null; // live on-chain energy inputs when logged in
let postCoinsThisRun = 0; // for the "collect N post-coins" daily quest
let runPosts: HivePost[] = []; // the posts collected this run, for the run report
// The run in progress: who started it and when (wall clock + chain head), fixed at run start.
interface RunStart { account: string; ranked: boolean; startTs: number; startBlock: number; }
// A finished run waiting to be posted. It survives restarts, equips and mode changes, and is only
// replaced when another run finishes (or cleared once posted) — one stray tap can't discard it.
interface FinishedRun extends RunStart { score: number; level: number; durationMs: number; postCoins: number; }
let runStart: RunStart | null = null;
let runStartMs = 0; // the same moment in ms, for the run report's clock
let finishedRun: FinishedRun | null = null;
let gameOverAt = 0;       // performance.now() at game over — taps right after death are ignored
let reportAt = 0;      // when the run report last appeared: a slow device needs a moment to build it
let lastGameOver = false;
// Ranked (default): trail perks OFF, score postable to the weekly contest (fair).
// Free-play: trail perks ON, score NOT contest-eligible.
let mode: "ranked" | "free" = localStorage.getItem("hiverunner_mode") === "free" ? "free" : "ranked";
let started = false;   // has the current run begun?
let paused = false;
let overlayMode: "start" | "resume" | "playagain" | "none" = "none";

function showToast(msg: string) {
  toast.textContent = msg;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2200);
}

// --- achievements: lifetime milestones, derived from the chain + this browser's runs -------
const achEl = $("achievements");
const achToggle = $("achievements-toggle");
const achCount = $("achievements-count");
const achList = $("achievements-list") as HTMLUListElement;
const achNote = $("achievements-note");
const achToast = $("ach-toast");
let achAccount = "";        // whose achievements are shown ("" = a guest)
let achViews: AchievementView[] = evaluate(factsFor(""));
let achNoteText = "Sign in with your Hive account to count your posted scores too. Ranked runs in this browser count already.";
let achToastTimer = 0;
let achRead = 0;            // the newest chain read: an older one that answers late is dropped
achToggle.addEventListener("click", () => {
  achToggle.setAttribute("aria-expanded", String(achEl.classList.toggle("open")));
});

function renderAchievements() {
  achCount.textContent = `${achViews.filter((v) => v.unlocked).length}/${achViews.length}`;
  achList.replaceChildren(...achViews.map((v) => {
    const li = el("li", `ach ${v.unlocked ? "unlocked" : "locked"}`);
    const num = v.unlocked ? "✓"
      : v.unknown ? (achAccount ? "not read from Hive yet" : "sign in and post a score")
      : `${v.progress.toLocaleString()}/${v.target.toLocaleString()}${v.unit ? " " + v.unit : ""}`;
    const text = el("span", "atext");
    text.append(el("span", "atitle", v.title), el("span", "adesc", ` · ${v.description}`));
    const bar = el("span", "abar");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", `${v.title} progress`);
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(v.target));
    bar.setAttribute("aria-valuenow", String(v.progress));
    bar.setAttribute("aria-valuetext", v.unlocked ? "unlocked" : num);
    const fill = el("span", "afill");
    fill.style.width = `${Math.round((v.progress / v.target) * 100)}%`;
    bar.append(fill);
    const numEl = el("span", "anum", num);
    if (v.proof) numEl.title = `Proved on chain: block ${v.proof.block.toLocaleString()}`;
    li.append(el("span", "aicon", v.unlocked ? v.icon : "🔒"), text, numEl, bar);
    return li;
  }));
  achNote.textContent = achNoteText;
}

// Recompute from the facts. With `announce`, badges that just changed to unlocked get the toast.
function refreshAchievements(announce: boolean) {
  const after = evaluate(factsFor(achAccount));
  const fresh = announce ? newlyUnlocked(achViews, after) : [];
  achViews = after;
  renderAchievements();
  if (fresh.length) {
    achToast.textContent = `🏅 Achievement unlocked: ${fresh.map((v) => v.title).join(", ")}`;
    achToast.classList.add("show");
    clearTimeout(achToastTimer);
    achToastTimer = window.setTimeout(() => achToast.classList.remove("show"), 3500);
  }
}

// Read the account's posted runs from the chain. The cached read shows at once; the fresh one
// replaces it. A first load stays quiet (no toasts for badges earned earlier or on another device).
async function loadChainAchievements(account: string, announce: boolean) {
  achAccount = account;
  const read = ++achRead;
  achNoteText = "Reading your posted scores from Hive…";
  try {
    refreshAchievements(false);
    const { runs, since } = await fetchChainRuns(account);
    if (read !== achRead) return; // switched account, or a newer read started, meanwhile
    cacheChainRuns(account, runs);
    const here = factsFor(account).local.length;
    achNoteText = `From your ${runs.length} posted ${runs.length === 1 ? "score" : "scores"} on Hive and ${here} ranked ${here === 1 ? "run" : "runs"} in this browser.${since === undefined ? "" : ` This account is very active, so only scores since ${new Date(since * 1000).toLocaleDateString()} were read.`}`;
    refreshAchievements(announce);
  } catch {
    if (read !== achRead) return;
    achNoteText = "Couldn't read your posted scores from Hive just now, so this shows your last read and this browser's runs.";
    renderAchievements();
  }
}
renderAchievements();

// --- story intro (Keepers of the Chain) — skippable, shown once, replayable via 📖 Story ----
// A native modal: focus moves in and back, Esc closes it, and the page behind it is inert.
const introEl = $("intro") as HTMLDialogElement;
let storyPaused = false; // the story paused this run, so closing it resumes; a run the player paused stays paused
const showIntro = () => {
  if (introEl.open) return;
  // Reopened before the last close event arrived: the run is still paused by the story, so keep the flag.
  if (started && !paused && !lastGameOver) { storyPaused = true; togglePause(); }
  introEl.showModal();
};
const hideIntro = () => introEl.close();
introEl.addEventListener("close", () => {
  if (introEl.open) return; // already reopened: this event belongs to the earlier close
  if (storyPaused) { storyPaused = false; togglePause(); }
  try { localStorage.setItem("hiverunner_intro", "1"); } catch { /* storage full or blocked: the story shows again next time */ }
});
// The engine and this page listen for keys on window, which a modal doesn't stop. Catch them first, so
// nothing jumps (or mutes) behind the story; what the keys do in the card itself still works.
// The topic list needs the same: Space ticks a box there.
for (const type of ["keydown", "keyup"]) addEventListener(type, (e) => { if (introEl.open || topicsDialog.open) e.stopPropagation(); }, true);
$("intro-begin").addEventListener("click", hideIntro);
$("story-btn").addEventListener("click", showIntro);
// Enter held on "Begin delivery" (or on the topics' "Done") closes the dialog, focus returns here, and the key
// repeat would reopen it.
for (const id of ["story-btn", "topics-open"]) $(id).addEventListener("keydown", (e) => { if (e.repeat && e.key === "Enter") e.preventDefault(); });
if (!localStorage.getItem("hiverunner_intro") || new URLSearchParams(location.search).get("intro") === "1") showIntro();

// Block-coin pickup → a receipt for that real block. It takes the hint's place on the ground strip for a
// moment: nothing on the track ever crosses it, and the post card (in the sky) can't cover it.
const receiptEl = $("receipt");
const RECEIPT_MS = 2500;
let receiptTimer = 0;
const hideReceipt = () => { clearTimeout(receiptTimer); receiptEl.classList.remove("show"); };
function showReceipt(info: BlockInfo) {
  const text = blockReceipt(info);
  if (!text) return;
  receiptEl.textContent = text;
  receiptEl.classList.add("show");
  clearTimeout(receiptTimer);
  receiptTimer = window.setTimeout(hideReceipt, RECEIPT_MS);
}

// Post-coin pickup → a card with the real post: who wrote it, what it says, how it's doing on
// Hive, and what grabbing it gave you. Open it with a click, a tap or Enter; Esc or ✕ dismisses.
// It stays 8 s (the bar along the bottom), and the countdown stops while you point at it,
// focus it, or the run is paused.
const postCard = $("post-card");
const pcLink = $("pc-link") as HTMLAnchorElement;
const pcClose = $("pc-close") as HTMLButtonElement;
const POST_CARD_MS = 8000;
const postCardOpen = () => postCard.classList.contains("show");
const FEED_LABEL: Record<FeedKind, string> = { account: "Your feed", topics: "Your topics", fresh: "Fresh on Hive" };
let cardPost: HivePost | null = null;
const hidePostCard = () => postCard.classList.remove("show");
// `collected` is false only for the ?pt=1 dev preview: a post nobody grabbed is neither counted nor saved.
function showPostCard(post: HivePost, points = 0, collected = true) {
  const author = isAccountName(post.author) ? post.author : "";
  let saved = false;
  cardPost = author ? post : null; // never leave the previous post behind for this card's click
  if (collected) {
    if (author) {
      postCoinsThisRun++; // a post-coin was just collected (drives a daily quest)
      // kept to read after the run; the feed repeats posts, so the report lists each one once
      if (!runPosts.some((p) => postKey(p) === postKey(post))) runPosts.push(post);
      saved = savePost(post);
      renderSavedCount();
    }
  }
  pcLink.href = author
    ? `https://peakd.com/@${author}` + (post.permlink ? "/" + encodeURIComponent(post.permlink) : "")
    : "https://peakd.com";
  // the post's own picture (through Hive's image proxy), else the author's avatar
  const img = el("img", ""); img.id = "pc-img"; img.alt = "";
  img.addEventListener("error", () => { img.src = avatarUrl(author); }, { once: true });
  img.src = post.image ? `https://images.hive.blog/120x120/${post.image}` : avatarUrl(author);
  const source = FEED_LABEL[postFeed.kind];
  const who = el("span", "pc-who", `📝 ${source} · @${author}`);
  if (post.community) who.append(" · ", el("bdi", "", post.community)); // isolated: see the title below
  const title = el("span", "pc-title", post.title);
  title.dir = "auto"; // right-to-left titles set their own direction
  const stats = [
    post.votes ? `👍 ${post.votes}` : "",
    post.comments ? `💬 ${post.comments}` : "",
    post.payout && post.payout >= 0.01 ? `💰 $${post.payout.toFixed(2)}` : "",
    post.minutes ? `⏱ ${post.minutes} min read` : "",
  ].filter(Boolean).join("  ·  ") || "Just posted: be one of the first readers";
  const gain = el("span", "pc-gain", points ? `+${points} pts ` : "");
  // a post the report can't list (its author isn't an account name) isn't counted here either
  const kept = !author ? "" : `· #${postCoinsThisRun} this run${saved ? " · saved to 📚" : ""}`;
  gain.append(el("small", "", collected ? kept : "· preview, not saved"));
  const cta = el("span", "pc-cta");
  cta.append(el("span", "pc-key", "Read · Enter ↵"), el("span", "pc-touch", "Tap to read"));
  const foot = el("span", "pc-foot");
  foot.append(gain, cta);
  const body = post.excerpt ? [el("span", "pc-excerpt", post.excerpt)] : [];
  for (const b of body) b.dir = "auto";
  pcLink.replaceChildren(img, who, title, ...body, el("span", "pc-stats", stats), foot);
  pcLink.title = "Opens on PeakD in a new tab; the run pauses while you read";
  // restart the countdown bar; when it runs out, the card hides
  postCard.style.setProperty("--pc-ms", `${POST_CARD_MS}ms`);
  postCard.classList.remove("show");
  void postCard.offsetWidth;
  postCard.classList.add("show");
}
// Reading takes the player's eyes off the run: pause it, so they don't lose a life.
const pauseToRead = () => { if (started && !paused && !lastGameOver) togglePause(); };
function onPostOpened() {
  pauseToRead();
  pcLink.querySelector(".pc-cta")?.replaceChildren("Opened ✓");
  if (cardPost) postOpened(cardPost);
}
// A post opened from the card, the run report or the saved list counts as read.
function postOpened(p: HivePost) {
  markRead(postKey(p));
  if (savedDialog.open) setTimeout(renderSavedList, 0); // after the click has opened the link
}

// --- 📚 Saved posts: every post collected in a run, kept to read later ---------------------
// No resident panel: a small "📚 N saved" button (here, and in the run report) opens the list in a
// dialog. The list is only built when it is opened, so a pickup mid-run costs one count update.
const runReportEl = $("run-report");
const savedOpenBtn = $("saved-open") as HTMLButtonElement;
const savedDialog = $("saved") as HTMLDialogElement;
const savedListEl = $("saved-list");
const savedClear = $("saved-clear") as HTMLButtonElement;
const savedNote = $("saved-note");
const SAVED_NOTE = savedNote.textContent ?? "";
const savedPosts = () => getReadingList().filter((p) => isAccountName(p.author));
function renderSavedCount() {
  const n = savedPosts().length;
  // both ways in: the page's button and, while it is up, the run report's
  for (const b of [savedOpenBtn, runReportEl.querySelector<HTMLButtonElement>(".rr-saved")]) {
    if (b) { b.hidden = n === 0; b.textContent = `📚 ${n} saved`; }
  }
}
// A change that couldn't be stored leaves the row on screen, so say why.
function noteStored(ok: boolean) {
  savedNote.textContent = ok ? SAVED_NOTE : "This browser's storage is full or blocked, so the list can't be changed.";
  savedNote.classList.toggle("warn", !ok);
}
function openSaved() {
  pauseToRead(); // like the post card: it stays paused until the player presses Resume
  noteStored(true);
  renderSavedList();
  if (!savedDialog.open) savedDialog.showModal(); // modal: focus moves in, Esc closes, the page is inert
}
savedOpenBtn.addEventListener("click", openSaved);
$("saved-close").addEventListener("click", () => savedDialog.close());
// A tap outside the box closes it too: a phone has no Esc key. The press must start outside as well, so
// dragging out of the list (selecting a title) doesn't close it.
function closeOnOutsideTap(dialog: HTMLDialogElement) {
  const outside = (e: MouseEvent) => {
    const r = dialog.getBoundingClientRect();
    return e.target === dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  let pressedOutside = false;
  dialog.addEventListener("pointerdown", (e) => { pressedOutside = outside(e); });
  dialog.addEventListener("click", (e) => { if (pressedOutside && outside(e)) dialog.close(); });
}
closeOnOutsideTap(savedDialog);
savedDialog.addEventListener("close", () => { renderSavedCount(); if (runReportEl.classList.contains("show")) focusRunReport(runReportEl); });
savedClear.addEventListener("click", () => { noteStored(clearReadingList()); renderSavedList(); });
function ago(ts: number): string {
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
function renderSavedList() {
  const list = savedPosts();
  renderSavedCount(); // a remove or "Clear all" updates the button at once
  const unread = list.filter((p) => !p.read).length;
  $("saved-count").textContent = !list.length ? "empty" : unread ? `${list.length} saved · ${unread} unread` : `${list.length} saved · all read`;
  savedClear.hidden = !list.length;
  if (!list.length) {
    savedListEl.replaceChildren(el("li", "rl-empty", "Grab the purple 📝 coins in a run: each one is a real Hive post, saved here to read later."));
    return;
  }
  savedListEl.replaceChildren(...list.map((p) => {
    const li = el("li", p.read ? "rl-item read" : "rl-item");
    const a = el("a", "rl-link");
    a.href = postUrl(p); a.target = "_blank"; a.rel = "noopener noreferrer";
    const img = el("img", ""); img.src = avatarUrl(p.author); img.alt = ""; img.loading = "lazy";
    const txt = el("span", "rl-txt");
    const title = el("span", "rl-title", p.title);
    title.dir = "auto"; // right-to-left titles set their own direction
    const by = el("span", "rl-by", `@${p.author}`);
    if (p.community) by.append(" · ", el("bdi", "", p.community)); // isolated, so it can't reorder the rest
    by.append(` · ${ago(p.savedAt)}${p.read ? " · ✓ read" : ""}`);
    txt.append(title, by);
    a.append(img, txt);
    a.addEventListener("click", () => postOpened(p));
    const x = el("button", "rl-x", "✕");
    x.type = "button"; x.title = "Remove"; x.setAttribute("aria-label", `Remove "${p.title}"`);
    x.addEventListener("click", () => { noteStored(removePost(postKey(p))); renderSavedList(); });
    li.append(a, x);
    return li;
  }));
}
renderSavedCount();

// --- 🎯 Topics: a signed-out player picks what the posts are about -------------------------
// Once an account is loaded the posts come from the people it follows, so the button goes away.
const topicsOpenBtn = $("topics-open") as HTMLButtonElement;
const topicsDialog = $("topics") as HTMLDialogElement;
const topicsClear = $("topics-clear") as HTMLButtonElement;
const topicsNote = $("topics-note");
const TOPICS_NOTE = topicsNote.textContent ?? "";
let topics = getTopics();
const topicBoxes = TOPICS.map((t) => {
  const box = el("input", ""); box.type = "checkbox"; box.value = t.id;
  const row = el("label", "topic");
  row.append(box, el("span", "", t.icon), el("span", "", t.label));
  $("topics-list").append(row);
  return box;
});
function renderTopics() {
  topicsOpenBtn.hidden = postFeed.kind === "account";
  topicsOpenBtn.textContent = !topics.length ? "🎯 Pick topics" : `🎯 ${topics.length} topic${topics.length === 1 ? "" : "s"}`;
  for (const box of topicBoxes) box.checked = topics.includes(box.value);
  topicsClear.hidden = !topics.length;
}
function setTopics(ids: string[]) {
  topics = ids;
  const stored = saveTopics(ids);
  topicsNote.textContent = stored ? TOPICS_NOTE : "This browser's storage is full or blocked, so your choice lasts until you close the page.";
  topicsNote.classList.toggle("warn", !stored);
  renderTopics();
}
topicsOpenBtn.addEventListener("click", () => { pauseToRead(); renderTopics(); topicsDialog.showModal(); });
$("topics-list").addEventListener("change", () => setTopics(topicBoxes.filter((b) => b.checked).map((b) => b.value)));
topicsClear.addEventListener("click", () => { setTopics([]); topicBoxes[0].focus(); }); // the button just hid itself
$("topics-done").addEventListener("click", () => topicsDialog.close());
closeOnOutsideTap(topicsDialog);
// read once, when the choice is made, not at every tick
topicsDialog.addEventListener("close", () => postFeed.setCommunities(communitiesOf(topics)));

// --- Run report: shown over the stage when a run ends -------------------------------------
// The report is modal, so everything behind it is inert while it is up: a stray click on Ranked/Free-play
// or the wardrobe would restart the scene and throw the run's summary away. The page dims to show it.
function setBehindReport(inert: boolean) {
  const stage = $("stage-host");
  for (const n of [...$("app").children, ...stage.children]) {
    if (n !== stage && n !== runReportEl) (n as HTMLElement).inert = inert;
  }
}
function hideReport() {
  hideRunReport(runReportEl);
  setBehindReport(false);
}
addEventListener("resize", () => { if (runReportEl.classList.contains("show")) fitRunReport(runReportEl); });
// Closing the report leaves the finished scene with the usual "Play again" button.
function closeRunReport() {
  hideReport();
  if (lastGameOver) { setOverlay("playagain"); overlayBtn.focus(); }
}
// While the report is up it holds keyboard focus: Tab cycles inside it, so nothing it covers
// (the page controls, the username box) can be reached or typed into.
function trapReportFocus(e: KeyboardEvent) {
  e.preventDefault();
  const items = [...runReportEl.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), .rr-scroll")];
  const i = items.indexOf(document.activeElement as HTMLElement); // -1: anything outside the report
  const next = i === -1 ? (e.shiftKey ? items.length - 1 : 0) : (i + (e.shiftKey ? items.length - 1 : 1)) % items.length;
  items[next].focus();
}
pcLink.addEventListener("click", onPostOpened);
pcClose.addEventListener("click", hidePostCard);
$("pc-timer").addEventListener("animationend", hidePostCard);
// Postable = a finished Ranked run that was started while this same account was loaded.
function postBlocker(): string {
  const r = finishedRun;
  if (!r) return "Finish a Ranked run to post a score";
  if (!r.ranked) return "Free-play runs aren't contest-eligible — switch to Ranked to post a score";
  if (!hiveAccount) return "Load your Hive account, then play a run to post it";
  if (r.account !== hiveAccount) return "That run wasn't started as @" + hiveAccount + " — play a run while logged in to post it";
  return "";
}
function updatePostBtn() {
  const why = postBlocker();
  postScoreBtn.disabled = why !== "";
  postScoreBtn.title = why;
  postScoreBtn.textContent = !why && finishedRun ? `Post score · ${finishedRun.score.toLocaleString()}` : "Post score";
}

// Ranked ⇄ Free-play. Free-play turns on the equipped trail's perk but makes the run non-postable.
function renderMode() {
  modeRanked.classList.toggle("active", mode === "ranked");
  modeFree.classList.toggle("active", mode === "free");
  modeNote.textContent = mode === "free" ? "perks on · not contest-eligible" : "perks off · contest-eligible";
}
function setMode(m: "ranked" | "free") {
  if (mode === m) return;
  mode = m;
  localStorage.setItem("hiverunner_mode", m);
  renderMode();
  showToast(m === "free" ? "✨ Free-play — trail perks on (not contest-eligible)" : "🏆 Ranked — fair run, contest-eligible");
  if (!started || lastGameOver) start(false); // rebuild the ready run so perks match the new mode
  updatePostBtn();
}
modeRanked.addEventListener("click", () => setMode("ranked"));
modeFree.addEventListener("click", () => setMode("free"));
renderMode();

function setOverlay(mode: "start" | "resume" | "playagain" | "none") {
  overlayMode = mode;
  if (mode === "none") { overlayBtn.style.display = "none"; return; }
  overlayBtn.textContent = mode === "start" ? "▶ Start" : mode === "resume" ? "▶ Resume" : "↻ Play again";
  overlayBtn.style.display = "block";
}
function updatePauseBtn() {
  // "playing" lets short landscape screens hide the page chrome while a run is live
  document.body.classList.toggle("playing", started && !lastGameOver && !paused);
  pauseBtn.disabled = !started || lastGameOver;
  pauseBtn.textContent = paused ? "▶ Resume" : "⏸ Pause";
  postCard.classList.toggle("hold", paused); // a collected post waits while the run is paused
}
function markRunStart() {
  runStartMs = Date.now();
  runStart = { account: hiveAccount, ranked: mode === "ranked", startTs: Math.floor(runStartMs / 1000), startBlock: hiveFeed.blockNum || 0 };
}
function beginPlay() {
  started = true; paused = false; setOverlay("none"); updatePauseBtn();
  sound.startMusic();
  markRunStart();
  const { streak, increased } = markPlayed(); // count today's play toward the streak
  if (increased) { showToast(`🔥 ${streak}-day streak!`); renderQuests(); }
}
function resumePlay() { setPaused(false); setOverlay("none"); updatePauseBtn(); sound.resumeMusic(); }
function setPaused(v: boolean) { paused = v; if (engine) engine.paused = v; }
function togglePause() {
  if (!started || lastGameOver) return;
  setPaused(!paused);
  setOverlay(paused ? "resume" : "none");
  updatePauseBtn();
  if (paused) sound.pauseMusic(); else sound.resumeMusic();
}

// Sound on/off, remembered across reloads. The M key does the same.
function renderMute() {
  muteBtn.textContent = sound.muted ? "🔇 Sound off" : "🔊 Sound on";
  muteBtn.setAttribute("aria-pressed", String(sound.muted));
}
function toggleMute() { sound.toggleMute(); renderMute(); }

// In-world ghost racing: you chase REAL scores rendered as translucent runners on the track —
// your personal best + the leaderboard rival one rank above you, plus (when a Team is picked)
// the top-scoring member of that pool who's on the weekly board. Overtakes fire these toasts.
const FOLLOWS_OPT = "__follows__";
const onGhostPass = (label: string) => showToast(`🏁 Passed ${label}!`);
const onRaceWon = () => showToast("🏆 You beat every rival's score!");
let teamMembers: string[] = []; // accounts in the selected Team pool (follows or a community)

// Assemble up to 3 real-score ghosts to chase, nearest target first. No real score → no ghost.
function computeGhosts(): RaceGhost[] {
  const out: RaceGhost[] = [];
  const seen = new Set<string>();
  const add = (g: RaceGhost) => { if (!seen.has(g.id)) { seen.add(g.id); out.push(g); } };

  const best = getMilestones().bestScore;
  if (best > 0) add({ id: "pb", label: "Your best", avatar: hiveAccount || "null", score: best, color: 0x8dff9e });

  const rows = leaderboard?.contests?.[weekId()] ?? [];
  if (rows.length) {
    // the rival one rank above you (or the lowest entry, if you're not yet on the board / a guest)
    const idx = hiveAccount ? rows.findIndex((r) => r.account === hiveAccount) : -1;
    const rival = idx > 0 ? rows[idx - 1] : rows[rows.length - 1];
    if (rival && rival.account !== hiveAccount) add({ id: "lb:" + rival.account, label: "@" + rival.account, avatar: rival.account, score: rival.score, color: 0x5a9bff });
    // the top-scoring member of the selected Team pool (the Team dropdown's real effect)
    if (teamMembers.length) {
      const top = rows.find((r) => teamMembers.includes(r.account) && r.account !== hiveAccount);
      if (top) add({ id: "lb:" + top.account, label: "@" + top.account + " ⭐", avatar: top.account, score: top.score, color: 0xffcf3f });
    }
  }
  // first-timer with no real targets yet: a neutral goal line (not a fabricated person)
  if (!out.length) add({ id: "goal", label: "Goal", avatar: "null", score: 250, color: 0x9fd3ff });

  return out.sort((a, b) => a.score - b.score).slice(0, 3);
}

async function loadHive(user: string) {
  if (!user) return;
  hiveStatus.textContent = "loading…";
  try {
    const follows = await getGhosts(user, 6);
    teamMembers = follows.map((g) => g.name); // default Team pool = accounts you follow
    postFeed.setAccount(user); // billboards + post-coins now surface posts from accounts you follow
    renderTopics();
    hiveAccount = user;
    void loadChainAchievements(user, false); // their posted runs, re-read from the chain; it needs nothing below
    const comms = await getCommunities(user);
    communitySelect.innerHTML = "";
    // first option keeps the default pool (your follows); picking a community swaps the pool
    const followOpt = document.createElement("option");
    followOpt.value = FOLLOWS_OPT; followOpt.textContent = "My follows";
    communitySelect.appendChild(followOpt);
    for (const c of comms.slice(0, 20)) {
      const o = document.createElement("option");
      o.value = c.name; o.textContent = c.title;
      communitySelect.appendChild(o);
    }
    teamRow.style.display = "inline-flex";
    hiveStatus.textContent = `@${user} · racing your best + rivals`;
    localStorage.setItem("hiverunner_account", user); // persist session
    logoutBtn.style.display = "inline-block";
    renderContest(); // highlight the player's row / standing now that we know who they are
    updatePostBtn();
    void loadEnergy(user); // real on-chain energy powers the next run
  } catch {
    hiveStatus.textContent = "couldn't load @" + user;
    postFeed.setCommunities(communitiesOf(topics)); // still a guest: their topics come back
    renderTopics();
  }
}

// Switching the Team dropdown swaps the rival pool: "My follows" → accounts you follow;
// a community → that community's recent active posters. Posting still targets the community.
// The pool's top-scoring member (if on the board) becomes a ghost you race next run.
async function switchTeam() {
  if (!hiveAccount) return;
  const val = communitySelect.value;
  const label = val === FOLLOWS_OPT ? "your follows" : (communitySelect.options[communitySelect.selectedIndex]?.text ?? val);
  hiveStatus.textContent = `loading ${label}…`;
  try {
    const pool = val === FOLLOWS_OPT ? await getGhosts(hiveAccount, 6) : await getCommunityRacers(val, 6);
    teamMembers = pool.map((g) => g.name);
    hiveStatus.textContent = `@${hiveAccount} · rivals from ${label}`;
    if (!started || lastGameOver) start(false); // refresh the ready-scene ghosts to the new pool
  } catch {
    hiveStatus.textContent = `couldn't load ${label}`;
  }
}
communitySelect.addEventListener("change", () => void switchTeam());

// Read the player's live Hive energy (RC/mana + 24h ops + Actifit steps) and show it.
async function loadEnergy(user: string) {
  try {
    energyEl.style.display = "inline-flex";
    energyEl.textContent = "⚡ …";
    realEnergy = await getEnergyInputs(user);
    const a = makeActivity(realEnergy);
    energyEl.textContent = `⚡ ${a.energy}/15 · ${Math.round(a.vitality * 100)}%`;
    if (!started) start(false); // the ready scene was built with guest defaults — rebuild with the real values
    energyEl.title = `Live Hive energy — RC/mana ${realEnergy.manaPct.toFixed(0)}% · ${realEnergy.ops24h} ops/24h · ${realEnergy.steps.toLocaleString()} Actifit steps → energy ${a.energy}/15. Powers bonus lives, jump & score multiplier.`;
  } catch { /* keep whatever we had */ }
}

function cleanName(s: string) { return s.trim().replace(/^@/, "").toLowerCase(); }

// Keychain login: prove ownership by signing a challenge, then load the account.
// (Score posts are Keychain-signed too, so the leaderboard is tamper-proof either way;
// this just gives a real verified session + persists it.)
async function doLogin() {
  const user = cleanName(hiveUser.value);
  if (!user) { hiveStatus.textContent = "enter your @username first"; return; }
  if (!hasKeychain()) { hiveStatus.textContent = "no Keychain — using read-only"; await loadHive(user); return; }
  hiveStatus.textContent = "check Hive Keychain…";
  const r = await login(user);
  if (!r.ok) { hiveStatus.textContent = "login failed: " + (r.error ?? ""); return; }
  localStorage.setItem("hiverunner_verified", user);
  await loadHive(user);
}
loginBtn.addEventListener("click", () => void doLogin());
logoutBtn.addEventListener("click", () => {
  localStorage.removeItem("hiverunner_account");
  localStorage.removeItem("hiverunner_verified");
  location.reload();
});
$("hive-load").addEventListener("click", () => loadHive(cleanName(hiveUser.value)));
hiveUser.addEventListener("keydown", (e) => { if (e.key === "Enter") void doLogin(); });
postScoreBtn.addEventListener("click", async () => {
  const run = finishedRun;
  if (!run || postBlocker()) return;
  if (!hasKeychain()) {
    hiveStatus.textContent = "Posting needs Hive Keychain — install the browser extension, or on a phone open this page inside the Keychain app's browser.";
    showToast("Hive Keychain not found");
    return;
  }
  postScoreBtn.disabled = true;
  hiveStatus.textContent = "posting score…";
  const community = communitySelect.value === FOLLOWS_OPT ? "" : communitySelect.value;
  const r = await postScore(run.account, community, run.score, currentSpec.meta.title, weekId(),
    { level: run.level, durationMs: run.durationMs, postCoins: run.postCoins, startTs: run.startTs, startBlock: run.startBlock });
  hiveStatus.textContent = r.ok ? "score posted on-chain ✓" : "post failed: " + (r.error ?? "");
  showToast(r.ok ? "✓ Score entered in this week's contest" : "Post failed");
  if (r.ok) {
    const pending: PendingPost = { account: run.account, score: run.score, week: weekId(), at: Date.now() };
    localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    if (finishedRun === run) finishedRun = null; // posted — nothing left to post until the next run ends
    openContest();
    showBoard("week"); // the score was entered in this week's contest: show it there
    // the op needs a few blocks to show in account history; then "On the chain" can unlock
    setTimeout(() => { if (achAccount === run.account) void loadChainAchievements(run.account, true); }, 20_000);
  }
  updatePostBtn();
});
overlayBtn.addEventListener("click", () => {
  if (performance.now() - gameOverAt < DEATH_TAP_GUARD_MS) return;
  if (overlayMode === "playagain") start(true);
  else if (overlayMode === "resume") resumePlay();
  else beginPlay();
});
startBtn.addEventListener("click", () => { if (!started && !lastGameOver) beginPlay(); else start(true); });
pauseBtn.addEventListener("click", () => togglePause());
// Restart → rebuild the ready scene with the currently-equipped cosmetics (preview them anew)
$("restart-scene").addEventListener("click", () => { start(false); showToast("↻ Scene reset — showing your equipped look"); });
if (restored) { hiveUser.value = restored; void loadHive(restored); } // restore session (or ?hive= override)
else renderTopics();

// --- Pixi app + game lifecycle ---------------------------------------------
const DEATH_TAP_GUARD_MS = 900; // players mash jump as they die; don't let that restart the run
const app = new Application();
let engine: ArchetypeEngine | null = null;

// NOTE: no top-level await — that deadlocks Pixi's async init in the Vite prod bundle
// (works in dev, hangs in build). Boot is a fire-and-forget async function instead.
async function boot() {
  try {
    await app.init({
      width: currentSpec.world.width,
      height: currentSpec.world.height,
      background: parseBg(currentSpec.world.palette?.[2]) ?? 0x101018,
      antialias: true,
      // The world is 640x480 logical and CSS now scales the canvas past 1000px on a desktop,
      // so render into a 1280x960 buffer or the upscale is visibly soft. Flat 2x rather than
      // devicePixelRatio: this is a 60fps game and a retina multiplier would quadruple the
      // fill cost for sharpness nobody asked for. Raise it if large screens still look soft.
      // autoDensity stays off — CSS owns the displayed size, Pixi owns the pixel buffer.
      resolution: 2,
      autoDensity: false,
      preference: "webgl", // WebGL is universally stable; WebGPU can fail to init on some GPUs
    });
  } catch (err) {
    showFatal("Renderer failed to start: " + ((err as Error)?.message ?? String(err)));
    return;
  }
  host.appendChild(app.canvas);
  host.appendChild(overlayBtn); // keep the button in the host, layered above the canvas
  // tap the game to start / resume / restart (mobile-friendly); this listener runs before the
  // engine's jump listener, so stopImmediatePropagation prevents an accidental jump.
  app.canvas.addEventListener("pointerdown", (e) => {
    if (lastGameOver) { e.stopImmediatePropagation(); if (performance.now() - gameOverAt >= DEATH_TAP_GUARD_MS) start(true); }
    else if (!started) { e.stopImmediatePropagation(); beginPlay(); }
    else if (paused) { e.stopImmediatePropagation(); resumePlay(); }
  });
  // canvas fits the remaining flex space automatically (CSS max-width/height keep aspect)

  // dev panel (mock activity sliders) is hidden from players; show with ?dev=1
  if (IS_LOCAL && new URLSearchParams(location.search).get("dev") === "1") {
    $("panel").style.display = "block";
    $("app").style.height = "auto"; // let the page scroll to reach the dev panel
    contestEl.classList.add("open"); // show the contest card expanded while developing
    questsEl.classList.add("open");
    wardrobeEl.classList.add("open");
  }

  // Pixi's RAF loop; the engine only advances when a run is started and not paused
  app.ticker.add((t) => { if (engine && started && !paused) engine.update(t.deltaMS); });

  $("apply-btn").addEventListener("click", () => start(true));
  $("restart-btn").addEventListener("click", () => start(true));
  const qp = new URLSearchParams(location.search);
  // dev: force-equip cosmetics for preview/sharing, e.g. ?equip=skin_sky,theme_neon (owned only)
  const eq = qp.get("equip");
  if (eq) for (const id of eq.split(",")) { const c = byId(id.trim()); if (c) equip(c.type, c.id); }
  // Sound: armed for the first tap/key (nothing loads, so the first frame is never delayed)
  sound.install();
  renderMute();
  muteBtn.addEventListener("click", toggleMute);
  addEventListener("keydown", (e) => {
    if (savedDialog.open) return; // the saved list is a native modal: it handles its own keys (Esc closes it)
    const t = e.target as HTMLElement | null;
    if (e.key === "Tab" && runReportEl.classList.contains("show")) { trapReportFocus(e); return; }
    const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
    if (typing) return;
    // Space scrolls the run report, but not while the player is still mashing (or holding) jump as they die:
    // that would carry them past their own score.
    if (e.key === " " && runReportEl.classList.contains("show") && !(t instanceof Element && t.closest("a, button"))
      && (e.repeat || performance.now() - reportAt < DEATH_TAP_GUARD_MS)) { e.preventDefault(); return; }
    if (e.key === "m" || e.key === "M") toggleMute();
    // a collected post opens with Enter (new tab, run pauses) and closes with Esc
    else if (e.key === "Enter" && !e.repeat && postCardOpen() && t !== pcClose) {
      e.preventDefault();
      window.open(pcLink.href, "_blank", "noopener,noreferrer");
      onPostOpened();
    } else if (e.key === "Escape" && postCardOpen()) hidePostCard();
    else if (e.key === "Escape" && runReportEl.classList.contains("show")) closeRunReport();
    // the run report: Enter plays again. Focus stays inside the report, so the only exception is a link or
    // button in it, where Enter does what that control says (open the post, enter the contest, close).
    else if (e.key === "Enter" && !e.repeat && runReportEl.classList.contains("show") && !(t instanceof Element && runReportEl.contains(t) && t.closest("a, button"))) {
      e.preventDefault();
      overlayBtn.click(); // same path as the Play again button, including the just-died tap guard
    }
  });

  start(false); // set up the flagship game in a "ready" state — press Start to play
  if (qp.get("play") === "1") { hideIntro(); beginPlay(); } // dev: skip the story card and the Start overlay
  if (qp.get("pt") === "1") showPostCard({ author: "yalloveme", permlink: "sample", title: "NOT EVERY CROWN BELONGS TO A KING", community: "Hive", excerpt: "A short story about power, patience and the people who quietly hold a community together when nobody is watching…", votes: 42, comments: 7, payout: 3.18, minutes: 4 }, 20, false); // dev: preview the post card (not collected, not saved)
}

function start(autostart = false) {
  // tear down previous run
  engine?.destroy();
  app.stage.removeChildren();

  lastGameOver = false;
  paused = false;
  started = autostart;
  sound.setTheme(currentSpec.world.audioTheme); // each game's spec picks its sound (chiptune, arcade, calm or none)
  if (autostart) sound.startMusic(); else sound.stopMusic();
  postCoinsThisRun = 0;
  runPosts = [];
  hideReceipt();
  hideReport();
  if (autostart) markRunStart(); else runStart = null;
  updatePostBtn();

  $("game-title").textContent = currentSpec.meta.title;
  $("archetype-label").textContent = currentSpec.meta.archetype;
  $("hint").textContent = currentSpec.meta.archetype === "runner"
    ? "Tap for a hop · hold for the full jump\ntouch, Space or ↑ · grab credits · never drop the block"
    : "Move with pointer or ← → keys";
  app.renderer.background.color = parseBg(currentSpec.world.palette?.[2]) ?? 0x101018;

  // real on-chain energy when logged in; otherwise the dev sliders (defaults for guests)
  const inputs: ActivityInputs = realEnergy ?? {
    ops24h: Number(opsSlider.value),
    manaPct: Number(manaSlider.value),
    steps: Number(stepsSlider.value),
  };
  const activity = makeActivity(inputs);
  const applied = applyHooks(currentSpec, activity);
  applied.bonusLives += getDailyBonusLives(); // streak + completed-quest bonus lives

  // update the live debug panel
  const b = activity.breakdown;
  vBaseline.textContent = `+${b.baseline}`;
  vActivity.textContent = `+${b.activity}`;
  vBonusFeed.textContent = `+${b.bonus}`;
  vEnergy.textContent = `${activity.energy}  ·  vitality ${(activity.vitality * 100).toFixed(0)}%`;
  vBonusLives.textContent = `+${applied.bonusLives}`;
  vBasket.textContent = `×${applied.basketWidthFactor}`;
  vScoreMult.textContent = `×${applied.scoreMultiplier}`;

  engine = createEngine(app, applied.effectiveSpec, applied.bonusLives, applied.scoreMultiplier, onState, hiveFeed, postFeed, showPostCard, resolveCosmetics(), computeGhosts(), onGhostPass, onRaceWon, mode === "free", showReceipt);
  engine.mount();

  setOverlay(autostart ? "none" : "start"); // show "▶ Start" over the ready scene
  updatePauseBtn();
}

function onState(s: EngineState) {
  if (s.over && !lastGameOver) {
    lastGameOver = true;
    gameOverAt = performance.now();
    // keep this result postable until it is posted or the next run finishes
    if (runStart) finishedRun = { ...runStart, score: s.score, level: s.level, durationMs: s.elapsed, postCoins: postCoinsThisRun };
    // advance daily quests with this run's results
    const done = recordRun({ score: s.score, level: s.level, surviveSec: s.elapsed / 1000, postCoins: postCoinsThisRun });
    for (const label of done) showToast(`🎯 Quest complete: ${label}`);
    renderQuests(); // reflect updated progress (not just completions)
    // progression: award XP, surface level-ups + newly-unlocked cosmetics
    const bestBefore = getMilestones().bestScore; // read before this run updates it
    const prog = applyRun({ score: s.score, level: s.level, postCoins: postCoinsThisRun, streak: getStreak() });
    if (prog.leveledUp) showToast(`⭐ Level ${prog.newLevel}!`);
    for (const c of prog.newlyUnlocked) showToast(`🎁 Unlocked: ${c.name}`);
    renderWardrobe();
    // achievements count ranked runs only: the same rules as the contest (no trail perks)
    if (runStart?.ranked) {
      const { account } = runStart;
      const run = { score: s.score, level: s.level, durationMs: s.elapsed, postCoins: postCoinsThisRun, ts: Math.floor(Date.now() / 1000) };
      // not in the frame the player dies in: with thousands of runs kept, this takes several ms
      setTimeout(() => { addLocalRun(account, run); if (account === achAccount || !account) refreshAchievements(true); });
    }
    setOverlay("playagain");
    updatePauseBtn();
    updatePostBtn();
    // the run report replaces the bare "Play again" button; this run's posts are listed in it
    hidePostCard();
    overlayBtn.style.display = "none";
    // Clock time, not s.elapsed (play time, which the contest uses): Hive keeps sealing blocks during a pause,
    // and the report prints this next to the number of blocks sealed.
    const seconds = Math.max(s.elapsed, Date.now() - runStartMs) / 1000;
    setBehindReport(true); // at once, so nothing behind can be clicked while the report is on its way
    // This runs inside the engine's update(), in the frame the player dies in. Building the report there froze
    // that frame, the longer the more posts were found, so it is built in the next one.
    requestAnimationFrame(() => {
      if (!lastGameOver) return; // the scene was restarted in between
      renderRunReport(runReportEl, {
        score: s.score, level: s.level, levelName: s.tally ? levelArc(s.level).name : undefined, seconds,
        bestBefore, xp: prog.xpGained, tally: s.tally, posts: runPosts, saved: savedPosts().length,
        feed: postFeed.kind, contestBlocker: postBlocker(), holdMs: DEATH_TAP_GUARD_MS,
      }, {
        playAgain: () => overlayBtn.click(),
        close: closeRunReport,
        enterContest: () => postScoreBtn.click(),
        openedPost: postOpened,
        openSaved,
        avatar: avatarUrl,
      });
      reportAt = performance.now();
    });
  }
}

void boot();

function parseBg(s?: string): number | null {
  if (!s) return null;
  const n = parseInt(s.replace("#", ""), 16);
  return Number.isNaN(n) ? null : n;
}
