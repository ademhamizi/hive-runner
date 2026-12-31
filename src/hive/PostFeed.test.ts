// Unit tests for the post feed and the topics a guest picks.   npm test
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { PostFeed, type HivePost } from "./PostFeed.ts";
import { TOPICS, communitiesOf, getTopics, saveTopics } from "./topics.ts";

const store = new Map<string, string>();
let storageBlocked = false;
Object.assign(globalThis, {
  window: globalThis,
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { if (storageBlocked) throw new Error("quota"); store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  },
});

// A fake Hive: what each community (or "fresh", or "@account") answers. A function can throw or wait.
type Answer = unknown[] | ((node: string) => unknown);
let hive: Record<string, Answer>;
let asked: string[];
let calls: string[]; // the same, with the node that was asked
let sorts: Set<string>;
let expire: (() => void)[]; // one per request on its way: its time limit runs out
let limits: number[];
const post = (author: string, more = {}) => ({ author, permlink: "p", title: `By ${author}`, body: "Some words", stats: { is_pinned: false }, ...more });
const down = () => { throw new TypeError("down"); };
const settle = () => new Promise((r) => setImmediate(() => setImmediate(() => setImmediate(r))));
const authors = (f: PostFeed) => (f as unknown as { queue: HivePost[] }).queue.map((p) => p.author).sort();
const queue = (f: PostFeed) => (f as unknown as { queue: HivePost[] }).queue;
let feeds: PostFeed[] = [];
const feedOf = async (...communities: string[]) => { const f = new PostFeed(); feeds.push(f); f.setCommunities(communities); f.start(); await settle(); return f; };
const pass = async (ms: number) => { for (let t = 0; t < ms; t += 30_000) { mock.timers.tick(30_000); await settle(); } };

beforeEach(() => {
  store.clear(); storageBlocked = false; asked = []; calls = []; feeds = []; sorts = new Set(); expire = []; limits = [];
  AbortSignal.timeout = (ms) => { const c = new AbortController(); limits.push(ms); expire.push(() => c.abort()); return c.signal; };
  hive = { fresh: [post("fresh1"), post("fresh2")] };
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: { body: string; signal: AbortSignal }) => {
    const { params } = JSON.parse(init.body);
    const key = params.account ? "@" + params.account : params.tag || "fresh";
    asked.push(key); calls.push(`${key} ${url}`); sorts.add(`${key} ${params.sort}`);
    const a = hive[key];
    const cut = new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason)));
    const result = await Promise.race([typeof a === "function" ? a(url) : a, cut]);
    return { json: async () => (result === undefined ? { error: { message: `Tag ${key} does not exist` } } : { result }) };
  };
});
afterEach(() => { for (const f of feeds) f.stop(); mock.timers.reset(); });

test("topics: nine, ten communities, no id twice", () => {
  assert.equal(TOPICS.length, 9);
  const all = TOPICS.flatMap((t) => t.communities);
  assert.equal(all.length, 10);
  assert.equal(new Set(all).size, 10);
  assert.equal(new Set(TOPICS.map((t) => t.id)).size, 9);
  // the ids themselves: each was checked on Hive, and a wrong one would show another community's posts
  assert.deepEqual(Object.fromEntries(TOPICS.map((t) => [t.id, t.communities.join()])), {
    photography: "hive-194913,hive-153349", travel: "hive-163772", food: "hive-120586", gaming: "hive-140217", art: "hive-174301",
    fitness: "hive-193552", finance: "hive-167922", science: "hive-196387", music: "hive-193816",
  });
});

test("topics: the choice is remembered, and clearing it leaves nothing behind", () => {
  assert.deepEqual(getTopics(), []);
  assert.equal(saveTopics(["music", "travel"]), true);
  assert.deepEqual(getTopics(), ["travel", "music"]); // the list's own order
  assert.deepEqual(communitiesOf(getTopics()), ["hive-163772", "hive-193816"]);
  assert.deepEqual(communitiesOf(["photography"]), ["hive-194913", "hive-153349"]); // both of them
  assert.equal(saveTopics([]), true);
  assert.equal(store.size, 0);
});

test("topics: an edited or broken saved value counts for nothing", () => {
  for (const bad of ["", "{", "null", "5", "\"music\"", "{\"0\":\"music\"}", "[\"<img>\",\"hive-1\",null,7,[\"music\"]]"]) {
    store.set("hiverunner_topics", bad);
    assert.deepEqual(getTopics(), [], bad);
  }
  store.set("hiverunner_topics", JSON.stringify(["x", "music", "music"]));
  assert.deepEqual(getTopics(), ["music"]);
});

test("topics: full or blocked storage says so", () => {
  storageBlocked = true;
  assert.equal(saveTopics(["music"]), false);
});

test("feed: with nothing picked it is today's feed, read every 30 s", async () => {
  const f = await feedOf();
  assert.deepEqual(authors(f), ["fresh1", "fresh2"]);
  assert.equal(f.kind, "fresh");
  await pass(60_000);
  assert.deepEqual(asked, ["fresh", "fresh", "fresh"]);
});

test("feed: picked communities are mixed, without their pinned posts", async () => {
  hive.a = [post("old", { stats: { is_pinned: true } }), post("a1")];
  hive.b = [post("b1"), post("b2"), post("untitled", { title: "" }), null];
  const f = await feedOf("a", "b");
  assert.deepEqual(authors(f), ["a1", "b1", "b2"]);
  assert.equal(f.kind, "topics");
  assert.ok(!asked.includes("fresh"));
});

test("feed: it asks for the newest posts, and keeps every one of them", async () => {
  const many = (who: string) => Array.from({ length: 20 }, (_, i) => post(who + i));
  hive.a = many("a"); hive.b = many("b"); hive["@adem"] = [post("friend")];
  assert.equal(queue(await feedOf("a", "b")).length, 40);
  await feedOf();
  (await feedOf()).setAccount("adem"); await settle();
  assert.deepEqual([...sorts].sort(), ["@adem feed", "a created", "b created", "fresh created"]);
});

test("feed: picked communities are read every 5 minutes, not every 30 s", async () => {
  hive.a = [post("a1")];
  await feedOf("a");
  await pass(270_000);
  assert.deepEqual(asked, ["a"]);
  await pass(30_000);
  assert.deepEqual(asked, ["a", "a"]);
});

test("feed: one community that can't be read doesn't hide the others", async () => {
  hive.a = [post("a1")];
  hive.b = down;
  const f = await feedOf("a", "gone", "b");
  assert.deepEqual(authors(f), ["a1"]);
  assert.equal(f.kind, "topics");
});

test("feed: a community that never answers is given up after a time limit, and the others show", async () => {
  hive.a = [post("a1")];
  hive.silent = () => new Promise(() => {});
  const f = await feedOf("a", "silent");
  assert.deepEqual(authors(f), []);
  for (let node = 0; node < 3; node++) { for (const e of expire) e(); await settle(); }
  assert.deepEqual(authors(f), ["a1"]);
  assert.equal(f.kind, "topics");
  assert.equal(calls.filter((c) => c.startsWith("silent")).length, 3); // every node once
  assert.ok(limits.every((ms) => ms === 20_000));
});

test("feed: without AbortSignal.timeout (an older browser) the feed still works", async () => {
  (AbortSignal as { timeout: unknown }).timeout = undefined;
  const fake = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = (url: string, init: object) => fake(url, { ...init, signal: new AbortController().signal });
  assert.deepEqual(authors(await feedOf()), ["fresh1", "fresh2"]);
});

test("feed: a slow topic read, then the general feed asked for meanwhile: the topics stay", async () => {
  let topicsArrive: (v: unknown) => void = () => {}, generalArrives: (v: unknown) => void = () => {};
  hive.a = () => new Promise((r) => { topicsArrive = r; });
  hive.fresh = () => new Promise((r) => { generalArrives = r; });
  const f = await feedOf("a");
  await pass(30_000); // still nothing from the topic, so this tick asks for the general feed
  assert.deepEqual(asked, ["a", "fresh"]);
  topicsArrive([post("a1")]); await settle();
  generalArrives([post("general")]); await settle();
  assert.deepEqual(authors(f), ["a1"]);
  assert.equal(f.kind, "topics");
});

test("feed: a choice that returns nothing falls back to today's feed, and is tried again", async () => {
  for (const nothing of [[], [post("old", { stats: { is_pinned: true } })], [post("untitled", { title: "" })], down, undefined, () => "junk"]) {
    asked = [];
    hive.a = nothing as Answer;
    const f = await feedOf("a");
    assert.deepEqual(authors(f), ["fresh1", "fresh2"]);
    assert.equal(f.kind, "fresh");
    asked = [];
    await pass(90_000);
    assert.deepEqual(asked, ["fresh", "fresh", "fresh"]);
    hive.a = [post("a1")];
    await pass(30_000);
    assert.deepEqual(authors(f), ["a1"]);
    assert.equal(f.kind, "topics");
    f.stop();
  }
});

test("feed: a bad moment later on keeps the topic posts", async () => {
  hive.a = [post("a1")];
  const f = await feedOf("a");
  hive.a = down;
  await pass(330_000);
  assert.deepEqual(authors(f), ["a1"]);
  assert.equal(f.kind, "topics");
});

test("feed: all nodes down keeps what there was, and each node is asked once", async () => {
  hive = { fresh: down, a: down, b: down };
  const f = await feedOf("a", "b"); // read side by side
  assert.deepEqual([...asked].sort(), ["a", "a", "a", "b", "b", "b", "fresh", "fresh", "fresh"]);
  assert.equal(new Set(calls).size, 9);
  assert.equal(f.next(), null);
  assert.equal(f.kind, "fresh");
});

test("feed: a new choice is read at once, the same one isn't read again, and clearing goes back", async () => {
  hive.a = [post("a1")]; hive.b = [post("b1")];
  const f = await feedOf("a");
  f.setCommunities(["a"]); await settle();
  assert.deepEqual(asked, ["a"]);
  f.setCommunities(["b"]); await settle();
  assert.deepEqual(authors(f), ["b1"]);
  f.setCommunities([]); await settle();
  assert.deepEqual(authors(f), ["fresh1", "fresh2"]);
  assert.equal(f.kind, "fresh");
});

test("feed: going from a topic with posts to one without shows today's feed, not the old topic", async () => {
  hive.a = [post("a1")]; hive.b = [];
  const f = await feedOf("a");
  f.setCommunities(["b"]); await settle();
  assert.deepEqual(authors(f), ["fresh1", "fresh2"]);
  assert.equal(f.kind, "fresh");
});

test("feed: communities read side by side each find the node that works, and the next read starts there", async () => {
  let broken = "", good = "", release: () => void = () => {};
  const slow = new Promise<void>((r) => { release = r; });
  hive.b = (node) => { broken ||= node; if (node === broken) down(); good = node; return [post("b1")]; };
  hive.a = async (node) => { broken ||= node; if (node === broken) { await slow; down(); } return node === good ? [post("a1")] : down(); };
  const f = await feedOf("a", "b"); // b has moved on to the good node while a still waits for the broken one
  release(); await settle();
  assert.deepEqual(authors(f), ["a1", "b1"]);
  calls = [];
  f.setCommunities(["b"]); await settle();
  assert.deepEqual(calls, [`b ${good}`]);
});

test("feed: an account keeps its own feed, whatever is picked", async () => {
  hive.a = [post("a1")]; hive["@adem"] = [post("friend")];
  const f = await feedOf("a");
  f.setAccount("adem"); await settle();
  assert.deepEqual(authors(f), ["friend"]);
  assert.equal(f.kind, "account");
  asked = [];
  f.setCommunities(["b"]); await settle();
  assert.deepEqual(asked, []); // nothing to read again for a choice that isn't shown
  await pass(330_000);
  assert.ok(asked.length > 0 && asked.every((k) => k === "@adem"));
});

test("feed: a slow answer for an earlier source never replaces the current one", async () => {
  let answer: (v: unknown) => void = () => {};
  hive.a = () => new Promise((r) => { answer = r; });
  hive.b = [post("b1")]; hive["@adem"] = [post("friend")];
  const f = await feedOf("a");
  const lateA = answer;
  f.setCommunities(["b"]); await settle();
  lateA([post("late")]); await settle();
  assert.deepEqual(authors(f), ["b1"]);
  f.setCommunities(["a"]); await settle();
  f.setAccount("adem"); await settle();
  answer([post("late")]); await settle();
  assert.deepEqual(authors(f), ["friend"]);
  assert.equal(f.kind, "account");
  // the same for the fresh feed: signing in while it is on its way
  hive.fresh = () => new Promise((r) => { answer = r; });
  const g = await feedOf();
  g.setAccount("adem"); await settle();
  answer([post("late")]); await settle();
  assert.deepEqual(authors(g), ["friend"]);
});

test("feed: a picture comes from the post's details, else from its text, else there is none", async () => {
  const img = (n: string) => `https://images.hive.blog/${n}.png`;
  hive.fresh = [
    post("a", { json_metadata: { image: [img("meta")] }, body: `![x](${img("body")})` }),
    post("b", { body: `Hello ![a chart](${img("body")}) and ![two](${img("two")})` }),
    post("c", { json_metadata: { image: [] }, body: `![](${img("body")} "title")` }),
    post("d", { body: "No picture, a [link](https://example.com/x.png)" }),
    post("e", { body: "![x](javascript:alert(1)) ![y](http://plain.example/x.png)" }),
    post("f", { body: "![x](https://a.example/\"onload=1)" }),
    post("g", { json_metadata: { image: [""] }, body: `![x](${img("body")})` }),
    post("h", { json_metadata: { image: ["not a link"] }, body: `![x](${img("body")})` }),
  ];
  const f = await feedOf();
  const by = Object.fromEntries(queue(f).map((p) => [p.author, p.image]));
  assert.deepEqual(by, { a: img("meta"), b: img("body"), c: img("body"), d: undefined, e: undefined, f: undefined, g: img("body"), h: img("body") });
});

// --- cleaning the text of a post ---------------------------------------------------------------------------
const read = async (body: string) => { hive.fresh = [post("alice", { body })]; const t = performance.now(); const p = queue(await feedOf())[0]; return { post: p, ms: performance.now() - t }; };

// 64 KB is the most a Hive post can hold. Each of these took 2 to 8 seconds in Node 22 before; now it is a few ms.
for (const piece of ["<", "<a ", "[", "![", "[a](", "![a]("]) {
  test(`text: a 64 KB post of "${piece}" doesn't freeze the game`, async () => {
    const body = piece.repeat(Math.ceil(65_000 / piece.length));
    const ms = Math.min((await read(body)).ms, (await read(body)).ms, (await read(body)).ms); // a busy computer can slow one down
    assert.ok(ms < 100, `took ${Math.round(ms)} ms`);
  });
}

test("text: a very long post keeps its excerpt and its reading time", async () => {
  const { post: p } = await read("word ".repeat(12_000)); // 60,000 characters, three times what is read
  assert.equal(p.minutes, 60);
  assert.match(p.excerpt!, /^word word .*word…$/);
});

test("text: tags, pictures and links are cleaned out of the excerpt", async () => {
  const { post: p } = await read('<div class="x">Hello</div> ![pic](https://a.b/photo (1).jpeg) from [my blog](https://a.b/c) [![pic](https://a.b/d.png)](https://a.b)<br>today');
  assert.equal(p.excerpt, "Hello .jpeg) from my blog today");
});

test("text: a lone < doesn't swallow the text up to the next tag", async () => {
  const { post: p } = await read("I <3 Hive. This stays. <b>And this too.</b>");
  assert.equal(p.excerpt, "I <3 Hive. This stays. And this too.");
});
