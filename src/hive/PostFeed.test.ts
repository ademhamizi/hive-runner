// Unit tests for the post feed.   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { PostFeed, type HivePost } from "./PostFeed.ts";

Object.assign(globalThis, { window: globalThis });

/** What the feed makes of one post body. */
async function read(body: string): Promise<{ post: HivePost; ms: number }> {
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async () => ({ json: async () => ({ result: [{ author: "alice", permlink: "p", title: "A post", body }] }) });
  const feed = new PostFeed();
  try {
    const t = performance.now();
    feed.start();
    let post: HivePost | null = null;
    while (!(post = feed.next())) await new Promise((r) => setImmediate(r));
    return { post, ms: performance.now() - t };
  } finally {
    feed.stop();
    globalThis.fetch = realFetch;
  }
}

// 64 KB is the most a Hive post can hold. Each of these took 2 to 8 seconds in Node 22 before; now it is a few ms.
for (const piece of ["<", "<a ", "[", "![", "[a](", "![a]("]) {
  test(`a 64 KB post of "${piece}" doesn't freeze the game`, async () => {
    const body = piece.repeat(Math.ceil(65_000 / piece.length));
    const ms = Math.min((await read(body)).ms, (await read(body)).ms, (await read(body)).ms); // a busy computer can slow one down
    assert.ok(ms < 100, `took ${Math.round(ms)} ms`);
  });
}

test("a very long post keeps its excerpt and its reading time", async () => {
  const { post } = await read("word ".repeat(12_000)); // 60,000 characters, three times what is read
  assert.equal(post.minutes, 60);
  assert.match(post.excerpt!, /^word word .*word…$/);
});

test("tags, pictures and links are cleaned out of the excerpt", async () => {
  const { post } = await read('<div class="x">Hello</div> ![pic](https://a.b/photo (1).jpeg) from [my blog](https://a.b/c) [![pic](https://a.b/d.png)](https://a.b)<br>today');
  assert.equal(post.excerpt, "Hello .jpeg) from my blog today");
});

test("a lone < doesn't swallow the text up to the next tag", async () => {
  const { post } = await read("I <3 Hive. This stays. <b>And this too.</b>");
  assert.equal(post.excerpt, "I <3 Hive. This stays. And this too.");
});
