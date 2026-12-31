// PostFeed — read-only stream of real Hive posts, used for two in-game features:
//   • background "billboards" (fresh posts drift by as scenery signposts)
//   • collectible "post-coins" (grab one to surface a real author + title)
// Default source is the global fresh-post firehose (bridge.get_ranked_posts,
// sort:"created"). Once a player loads their account we switch to THEIR feed
// (bridge.get_account_posts, sort:"feed") so the run scrolls through posts from
// the accounts they follow. A guest who picked topics gets the newest posts of those
// communities instead (see topics.ts). All public nodes, no auth.

const NODES = ["https://api.hive.blog", "https://api.deathwing.me", "https://api.openhive.network"];
let nodeIdx = 0;
const NODE_TIMEOUT_MS = 20_000;

async function rpc(method: string, params: unknown): Promise<any> {
  const first = nodeIdx; // communities are read side by side: each call still tries every node once
  for (let attempt = 0; attempt < NODES.length; attempt++) {
    const i = (first + attempt) % NODES.length;
    try {
      const res = await fetch(NODES[i], {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 }),
        signal: AbortSignal.timeout?.(NODE_TIMEOUT_MS), // a node that never answers counts as down (older browsers wait)
      });
      const j = await res.json();
      if (j.error) throw new Error(j.error.message);
      nodeIdx = i;
      return j.result;
    } catch { /* try the next node */ }
  }
  throw new Error("all nodes failed");
}

export interface HivePost {
  author: string;
  permlink: string;
  title: string;
  community?: string; // human-readable community/category, if any
  // What the post card shows when you collect it (all optional: the feed may not have them)
  excerpt?: string;   // first lines of the body, markdown and HTML stripped
  minutes?: number;   // reading time at ~200 words a minute
  votes?: number;
  comments?: number;
  payout?: number;    // pending or paid rewards, in HBD (≈ USD)
  image?: string;     // first image of the post, if any
}

/** Where the posts come from: the accounts you follow, the topics a guest picked, or all of Hive. */
export type FeedKind = "account" | "topics" | "fresh";

// A community gets a few posts an hour and one read is 100 to 380 KB, so picked topics are read again
// after 5 minutes, not 30 s. Even all ten communities then cost about what the fresh feed does.
const TOPICS_EVERY_MS = 5 * 60_000;
const TOPICS_RETRY_MS = 2 * 60_000; // nothing came back: the fresh feed fills in meanwhile

export class PostFeed {
  private queue: HivePost[] = [];
  private idx = 0;
  private lastAuthor = "";
  private account = "";
  private communities: string[] = [];
  private topicsDue = 0;  // when to read the picked communities again
  private shown = "";     // the picked communities the queue came from; "" = any other source
  private timer: number | null = null;

  /** Begin polling the global fresh-post firehose. */
  start() {
    if (this.timer !== null) return;
    void this.refresh();
    this.timer = window.setInterval(() => void this.refresh(), 30000);
  }

  stop() {
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
  }

  /** Switch the source to a specific account's personalised feed (posts from their follows). */
  setAccount(account: string) {
    if (account === this.account) return;
    this.account = account;
    void this.refresh();
  }

  /** A guest's picked communities ([] = the fresh feed). An account's own feed always comes first. */
  setCommunities(ids: string[]) {
    if (ids.join() === this.communities.join()) return;
    this.communities = ids;
    this.topicsDue = 0;
    if (this.timer !== null && !this.account) void this.refresh();
  }

  /** What the player is seeing now: with topics picked but nothing found there, that is still "fresh". */
  get kind(): FeedKind { return this.account ? "account" : this.shown ? "topics" : "fresh"; }

  /** Round-robin the next post to display; null while the queue is still empty.
   *  Skips an immediate repeat of the same author so consecutive billboards clearly differ. */
  next(): HivePost | null {
    if (!this.queue.length) return null;
    let p = this.queue[this.idx % this.queue.length];
    if (this.queue.length > 1 && p.author === this.lastAuthor) {
      this.idx++;
      p = this.queue[this.idx % this.queue.length];
    }
    this.idx++;
    this.lastAuthor = p.author;
    return p;
  }

  /** The newest posts of the picked communities. Hive lists pinned ones first, often years old: skipped.
   *  A community that can't be read is left out, so the others still show. */
  private async readCommunities(ids: string[]): Promise<any[]> {
    const lists = await Promise.all(ids.map((tag) =>
      rpc("bridge.get_ranked_posts", { sort: "created", tag, observer: "" }).catch(() => [])));
    return lists.flat().filter((p) => p?.author && p.title && !p.stats?.is_pinned);
  }

  private async refresh() {
    // The source can change while a read is on its way. An answer for the earlier one is then dropped,
    // or a guest's posts could replace the feed of the account that just signed in.
    const { account, communities } = this;
    const picked = account ? "" : communities.join();
    const stale = () => this.account !== account || this.communities !== communities;
    try {
      let raw: any[] = [];
      let from = "";
      if (picked) {
        if (Date.now() >= this.topicsDue) {
          this.topicsDue = Date.now() + TOPICS_EVERY_MS;
          raw = await this.readCommunities(communities);
          if (stale()) return;
          if (raw.length) from = picked;
          else this.topicsDue = Date.now() + TOPICS_RETRY_MS;
        }
        if (!raw.length && this.shown === picked) return; // not due yet, or a bad moment: keep these posts
      }
      if (!raw.length) {
        raw = account
          ? await rpc("bridge.get_account_posts", { sort: "feed", account, limit: 20, observer: account })
          : await rpc("bridge.get_ranked_posts", { sort: "created", tag: "", observer: "" });
        // a slow topic read can be overtaken by the next tick, which then asks for this feed: the topics win
        if (stale() || (picked && this.shown === picked)) return;
      }
      const mapped: HivePost[] = (raw ?? [])
        .filter((p) => p && p.author && p.title)
        .map((p) => {
          const body = String(p.body ?? "");
          const start = body.slice(0, READ_CHARS);
          const text = plainText(start);
          // a longer post: its reading time is estimated from the part that was read
          const words = text ? text.split(" ").length * Math.max(1, body.length / READ_CHARS) : 0;
          // some apps (LeoFinance's) don't list the post's pictures, so look in its text as well
          const image = [p.json_metadata?.image?.[0], /!\[[^[\]]*\]\((https:[^\s)[]+)/.exec(start)?.[1]]
            .find((u) => typeof u === "string" && /^https:\/\/[^\s"'<>]+$/.test(u));
          return {
            author: String(p.author),
            permlink: String(p.permlink ?? ""),
            title: clean(String(p.title)),
            community: clean(String(p.community_title || p.category || "")) || undefined, // capped like the title
            excerpt: text.length > 150 ? text.slice(0, 148).replace(/\s+\S*$/, "") + "…" : text || undefined,
            minutes: words ? Math.max(1, Math.round(words / 200)) : undefined,
            votes: Number(p.stats?.total_votes ?? p.active_votes?.length ?? 0),
            comments: Number(p.children ?? 0),
            payout: Number(p.payout ?? 0),
            image,
          };
        });
      if (mapped.length) {
        // Shuffle so the stream isn't always the same "created" order (whose top slots are
        // recurring daily posts like Power-Up-Day). Keep `idx` advancing across refreshes —
        // resetting it to 0 was making every run restart on the same first post.
        for (let i = mapped.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [mapped[i], mapped[j]] = [mapped[j], mapped[i]];
        }
        this.queue = mapped;
        this.shown = from;
      }
    } catch {
      /* keep the previous queue on failure */
    }
  }
}

/** How much of a post is read for its excerpt and reading time. A Hive post can hold 64 KB. */
const READ_CHARS = 20_000;

/** A post body (markdown + HTML) as one line of plain text, for the excerpt and reading time.
 *  The first three patterns stop at the next "<" or "[": a post full of those would otherwise be
 *  read again from each one to the end, which can freeze the game. */
function plainText(body: string): string {
  return body
    .replace(/<[^<>]*>/g, " ")                 // HTML tags
    .replace(/!\[[^[\]]*\]\([^)[]*\)/g, " ")   // markdown images
    .replace(/\[([^[\]]*)\]\([^)[]*\)/g, "$1") // markdown links → their text
    .replace(/https?:\/\/\S+/g, " ")           // bare URLs (image links, embeds)
    .replace(/&[a-z]+;|&#\d+;/gi, " ")         // HTML entities
    .replace(/[#>*_~`|]+/g, " ")               // headings, quotes, emphasis, tables
    .replace(/(^|\s)(-{1,}|={2,})(?=\s|$)/g, " ") // list dashes and rules (keeps "well-known")
    .replace(/\s+/g, " ")
    .trim();
}

function clean(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 90 ? t.slice(0, 88) + "…" : t;
}
