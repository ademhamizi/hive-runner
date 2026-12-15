# Operations

How the live pieces run, and what to do when they don't.

## The leaderboard pipeline

1. A player posts a score: a `hive-runner` custom_json signed with Hive Keychain.
2. The **Contest indexer** workflow (`.github/workflows/indexer.yml`) scans new Hive blocks, validates
   each score (`indexer/index.mjs`, see [anti-cheat.md](./anti-cheat.md)) and commits
   `data/leaderboard.json` and `indexer/state.json` to `main`.
3. The game fetches `data/leaderboard.json` from raw.githubusercontent.com on load and every 5 minutes.
   Until the indexer has published a posted score, the game shows it as a "pending" row from the
   player's own browser storage.

## Indexer cadence

The workflow asks for a run every 15 minutes, but GitHub runs scheduled workflows on a best-effort
basis. Measured in October 2026, runs were 3 to 9 hours apart. A posted score therefore takes hours
to appear, and the game tells players so.

Measured again on 2026-10-14 across 8 consecutive runs: gaps of 2.9 to 7.5 hours, averaging 5.5 —
roughly a 20x shortfall against the requested cadence.

The `schedule:` cron was moved off the quarter hour (`7,22,37,52` rather than `*/15`) because almost
every cron on GitHub is written `*/15` or `*/5`, so :00 :15 :30 :45 are the most contended slots on
the platform. That is a mitigation, not a fix — scheduled events are best-effort by design.

For a cadence you can rely on, trigger `workflow_dispatch` from a machine you control. That event is
user-initiated and is not throttled the same way. Use **`scripts/indexer-cron.sh`**, which keeps the
token out of the crontab, skips a trigger when a run is already active, and reports the usual causes
of failure (expired token, missing Actions scope, workflow disabled after 60 days of repo inactivity)
rather than failing silently:

```
*/10 * * * * /path/to/indexer-cron.sh >> /var/log/hive-runner-indexer.log 2>&1
```

Install notes, including the exact token scope, are in the script's header. Runs are serialised by the
workflow's concurrency group, so an overlapping trigger queues rather than stacking.

### Why this matters more than it looks

On 2026-10-14 the first real score reached the leaderboard, after 1,301 indexer runs over 3.5 months
had found nothing. Until a second player arrives, every one of those runs is still a no-op — so the
thing worth watching is not whether the indexer runs, but whether it ever finds anything. The
leaderboard watch below does that.

## Leaderboard watch

`scripts/leaderboard-watch.mjs` fails when the leaderboard has gone silent because something broke.
`.github/workflows/leaderboard-watch.yml` runs it every 6 hours. It reads only public data (the two
files the game reads, and public Hive nodes), so it needs no credentials.

An empty leaderboard is not a fault on its own: from July to October 2026 it was empty because nobody
played. So the watch alerts only on evidence of a fault:

| Check | Fires when | Means |
|---|---|---|
| stale | the indexer has not published for 36 h | it is not running |
| behind | its checkpoint is 36 h of blocks behind the chain head | it runs, but does not scan |
| missed | a score that passes the indexer's own rules is on chain, in a block it already scanned, but not in `state.json` | it scans, but does not find |
| unpublished | a score `state.json` records is not in `leaderboard.json`, the file the game reads (or shows lower) | it finds, but does not publish |

For "missed", the watch reads the recent scores of every player the indexer already knows, plus any
account in `HIVE_RUNNER_WATCH_ACCOUNTS`. It replays them through the indexer's own `processBlocks()`, so
the anti-cheat check, the one-run-at-a-time rule and the best-score-per-week rule apply exactly as in a
real run. When none of those players has posted, it reports an empty game, not a fault.

"Unpublished" allows for two things. The file keeps only the top 100 per week, so a score ranked below a
full week's last row is left out on purpose. And raw.githubusercontent.com caches each file for up to 5
minutes, so just after a publish one file can be newer than the other: the watch reads both again after
5 minutes before it alerts.

**Why 36 hours.** An hourly check over all 1,530 indexer runs from July to December 2026 would have
raised this many false alarms:

| Limit | 12 h | 18 h | 24 h | 30 h | 36 h |
|---|---|---|---|---|---|
| False alarms | 11 | 3 | 1 | 0 | 0 |

Method: a check every hour from 1 Jul to 11 Dec 2026, each against the newest `leaderboard.json` in git
history (its `updated` time). A false alarm is one stretch of hours in a row over the limit. Counting
gaps between runs from the Actions API instead (14 Aug to 14 Dec) gives 15 to 16 at 12 h; the rows from 18 h up
are the same either way.

The worst real gap between runs was 25.6 h, so 36 h leaves about 10 h of margin. One run scans at most
40,000 blocks (about 33 h of chain), so past 36 h a single run can no longer catch up. When the indexer
runs more often, lower the limit with `HIVE_RUNNER_STALE_HOURS`.

**When it fires**, the run log names the check and the numbers.
- **stale** or **behind**: look at the indexer's latest runs; see the next section.
- **unpublished**: the checkpoint has the score but the public file does not. The bug is in the step that
  builds `leaderboard.json` from `state.json` (`finalize()` in `indexer/index.mjs`).
- **missed**: the log names the account, block and week. Find why the indexer dropped that score before
  paying prizes for that week. Once fixed, set `lastBlock` in `indexer/state.json` to before that block
  and re-run.

**Could not check** (the files could not be read, after 3 tries) is not "broken". One such check is
only a warning on the run; two in a row, 6 hours apart, fail it, so a real outage still turns red. The
workflow keeps the previous result in the Actions cache.

**Who gets the alert.** GitHub notifies the person who created a scheduled workflow, or, after that,
whoever edited its `cron:` line or disabled and re-enabled it. To get the alerts yourself, disable and
re-enable "Leaderboard watch" once in the Actions tab. The script also runs from any machine with
Node 20 and nothing else; run there, it also covers a GitHub outage that stops both workflows.

**Its blind spot.** Until a known player posts again, "missed" has nothing to check. A test account
that posts a score now and then, added to `HIVE_RUNNER_WATCH_ACCOUNTS`, closes that gap. Posting needs
that account's key, so whoever owns the account runs that part.

## When the indexer fails

- **"state.json is unreadable / has an unexpected shape"**: the checkpoint is corrupt. The run stops on
  purpose so it cannot publish an empty leaderboard over the real one. Restore `indexer/state.json`
  from git history and re-run.
- **"short batch"** in the log: a node was behind the one that reported the head block. The run
  checkpoints only the blocks it received and the next run resumes from there. No action needed.
- **Push failed after 3 attempts**: `main` kept moving during the run. The next run rescans the same
  blocks (scanning is idempotent), so nothing is lost.

## Before paying prizes

The public standings carry each top run's `level` and `durationMs`. Review the top scorers before any
payout. Until replay validation exists (see anti-cheat.md), a score that fits the plausibility bounds
can still be forged, so the review and a small prize pool are the real protection.

## Tests

`npm test` runs the indexer's unit tests (`indexer/index.test.mjs`, no dependencies). The indexer
workflow runs them before every scan.

`node --test scripts/test/leaderboard-watch.test.mjs` runs the watch's tests: each check firing, and
staying quiet when it should, with no network. The watch workflow runs them before every check, so a
change to the indexer that breaks the watch shows up as a red run.
