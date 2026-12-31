# Leaderboard Integrity / Anti-Cheat

How we keep the weekly on-chain leaderboard honest.

## The core problem

Scores are posted as a `hive-runner` **custom_json**, signed by the player's Keychain. But a signature
proves **who** posted — *never that the score is real*. Keychain signs whatever the client hands it, so
anyone can broadcast `{ "action":"score", "score": 9999999 }` from devtools or a 5-line script and, with a
naïve indexer, top the board.

Client-side "protection" (HMAC, obfuscation, encrypting the payload) does **not** help: the key lives in
the client, so it's extractable. **A 100% client-side game can never be fully trustless.** The realistic
goal is to make cheating *harder than actually playing*, and to **gate the prize money** so a forged score
can never quietly get paid.

## Strategy: layered, staged

### Layer 1 — Plausibility + gated payouts ✅ SHIPPED

Cheap, indexer-side, kills trivial forgery today.

- **Richer signed payload** (`HiveAuth.postScore`, `app: hive-runner/0.3`): now includes `level`,
  `durationMs`, `postCoins`, and a per-run `nonce` alongside `score`.
- **Indexer rejects the impossible** (`plausibleScore()` in `indexer/index.mjs`, the authority):
  - `score > MAX_RATE(210)·durationSec + BASE_SLACK(600)` → too many points for the time survived.
  - `level` inconsistent with `durationMs`, both ways: the level goes up on its own with play time, so
    level 20 in 5 s is impossible, and so is level 1 after 30 minutes (`minTimeForLevel`, with a margin of
    10% and 2 s).
  - `durationMs > 30 min`, or `score > 378,600`, what the longest run could reach at the top rate.
  - **No verifiable duration → only tiny scores accepted**, so a context-less/forged-minimal payload
    can never top the board.
- **Strict types** (added in the Phase 1 launch fixes): `score`, `level` and `durationMs` must be real
  numbers and `level` an integer of 1 or more. Strings, arrays and negative levels used to pass through
  numeric coercion.
- **Anchored to chain time**: the payload (`hive-runner/0.4`) carries `startBlock` (chain head when the
  run began) and `startTs`. The indexer rejects a run whose claimed duration is longer than the time
  between its start and the block it was posted in, and rejects a run that overlaps the same account's
  previous accepted run. A long run can still be backdated once, but not claimed more often than it
  could have been played.
- **Run bound to its account** (client side): Post score is only offered for a Ranked run that was
  started while that account was loaded, so a guest run cannot be posted by logging in afterwards.
  This stops casual misuse only; the client is not a security boundary.
- **Best-per-account** already means spamming submissions can't inflate a standing.
- **Manual pre-payout review**: prizes are paid manually, and the public standings now carry
  `level`/`durationMs`, so top-N winners' runs are sanity-checked before any payout. This bounds the real
  financial risk to ~zero regardless of a cleverer forger.

**Where 210 comes from.** It is the lowest round rate that accepts a perfect run: every coin caught, with the
full ×2 boost, on the busiest blocks of 2026. Measured on 10.4 million blocks (2 January to 30 December), then
played in the real engine on the busiest stretch found for each length:

| Run length | Perfect run on typical blocks | On the busiest blocks | Rate that accepts it (+ 600) |
|---|---|---|---|
| 30 s | 78/s | 6,469 points, 216/s | 196 |
| 1 min | 81/s | 12,844 points, 214/s | 204 |
| 2 min | 84/s | 25,453 points, 212/s | 207 |
| 5 min | 92/s | 62,998 points, 210/s | 208 |
| 10 min | 104/s | 125,119 points, 209/s | 208 |

- **Whale coins set the ceiling, not busy blocks.** On 5 May 2026, 186 of 200 blocks in a row had a
  transfer of 100 or more, each worth 320 points at ×2.
- **Long runs need no limit of their own.** The world speeds up at every level: after 8 minutes an obstacle
  reaches the runner 0.25 s after it appears, after 15 minutes 0.10 s. No one can react to that, so the perfect
  runs of over 20 minutes that would pass 210 a second don't happen.
- **Pausing raises the rate, but not enough to matter.** Blocks keep coming during a pause and the newest one
  drops its coin on resume. A perfect run on typical blocks passes 210 a second only when it pauses more often
  than once per 0.9 s of play. Real play is far from both: the first real score made 36 points a second.

Known weak spot: the bound is still about 6 times what real play reaches, because live block coins are worth
`30 + 1.5 x ops` with no cap and a whale coin 160. Flattening those values in the engine would let it be
tightened.

Residual gap: a determined attacker can still craft a *plausible* fake (a score that fits the bounds).
Layer 2 closes that.

### Layer 2 — Deterministic replay validation (PLANNED, next)

The real integrity layer. Make a valid score require a valid *playthrough*, not just a number.

1. **Seed the engine** — replace `Math.random()` (spawn timing, jitter, trail) with a seeded PRNG, so a
   run is fully determined by `(seed, input timeline)`.
2. **Record the run** — capture the seed + the jump-input timeline (timestamps) and include them (or a
   hash + fetchable blob) with the submission.
3. **Re-simulate in CI** — a GitHub Action replays the recorded inputs headlessly and accepts the score
   **only if the replay reproduces it**. (Reuse the real engine in a headless browser, or extract a
   render-free sim core.)
4. **Ranked score = the deterministic part.** Live-chain bonuses (block/whale/post coins) are
   nondeterministic, so in **Ranked** they stay *visual only* and don't add to the postable score; the
   ranked score is the seeded, reproducible base. (Dovetails with the existing Ranked/Free-play split.)

**Shared foundation:** this seeded-determinism + input-recording is exactly what the shadow-racing **P1
replay-ghost** needs (see [shadow-racing-spec.md](./shadow-racing-spec.md) §5). One refactor, two features.

Residual after Layer 2: a **bot that actually plays well** (generates valid inputs) — the same hard
problem every skill leaderboard has, and far above today's bar. Mitigate with: rate limits, a minimum
on-chain **standing/age** requirement for *prize eligibility* (we already read RC/reputation/energy, which
raises Sybil cost), and the manual prize review from Layer 1.

## Non-goals / notes

- We deliberately do **not** try to hide the payload — transparency is fine; integrity comes from
  validation, not secrecy.
- The indexer already buckets by **block timestamp**, so the *week* a score lands in is tamper-proof even
  though the client sends a `contest` hint.
- Free-play runs are never postable, so their perks/inflated scores never touch the contest.
