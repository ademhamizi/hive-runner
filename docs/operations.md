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
roughly a 20x shortfall against the requested cadence. On 2026-12-10, over the previous 30 days:
88 runs, 8.1 hours apart on average, 25.6 hours at worst. It is getting worse, not better.

The `schedule:` cron was moved off the quarter hour (`7,22,37,52` rather than `*/15`) because almost
every cron on GitHub is written `*/15` or `*/5`, so :00 :15 :30 :45 are the most contended slots on
the platform. That is a mitigation, not a fix — scheduled events are best-effort by design.

For a cadence you can rely on, trigger `workflow_dispatch` from a machine you control. That event is
user-initiated and is not throttled the same way. Use **`scripts/indexer-cron.sh`**. It treats each
press of "Run workflow" like a message on an unreliable network, borrowing TCP's answers:

- **Stop-and-wait with an ACK.** One press in flight at a time; it counts as delivered only when its
  run finishes successfully. No press while any run is queued or running.
- **A timeout learnt from real run times** (RFC 6298: EstimatedRTT, DevRTT,
  timeout = EstimatedRTT + max(60 s, 4·DevRTT)). A press whose run never appears is declared lost
  and retried.
- **Exponential backoff** on failure (2, 4, 8 min, then every 10 min), and **one alert** after 3 failures in a row
  (an expired token, a missing Actions scope, GitHub down), then one "recovered" message.
- **A stuck run is reported, once.** A short GitHub outage stays quiet (nobody here can fix it), but a
  press still in flight after 3 hours raises one alert, then "recovered" when it clears. Checks on a
  late run back off like retries, so a stuck run costs 6 GitHub calls an hour, not 60. The same goes
  for GitHub's own scheduled run holding the line: checks back off, and if no indexer run has finished
  successfully for 3 hours while the line is busy, one alert names the run holding it. The clock follows
  the last success, not the blocking run, so new runs queueing behind a jam do not restart it. That is
  not counted as a failure.
- **A lock and a time limit on every GitHub call**, so copies can't pile up.
- **Keepalive:** a workflow GitHub disabled after 60 days of repo inactivity is switched back on (with
  an alert); one a person disabled is left off.

Install, as an ordinary user (no root):

```
# 1. a fine-grained token, only hdev-core/hive-runner, Actions: read and write, nothing else
install -m 600 /dev/null ~/.hive-runner-indexer.env
echo 'GH_TOKEN=github_pat_...' > ~/.hive-runner-indexer.env

# 2. check it: every step except the press (it writes no state and no log)
scripts/indexer-cron.sh --dry-run

# 3. crontab -e
MAILTO=you@example.com
* * * * * /path/to/indexer-cron.sh
```

The script wakes every minute but presses only every `HIVE_RUNNER_INTERVAL` seconds (600 by default);
most minutes it reads one small file and exits without a network call. It prints nothing unless a human
is needed, so cron's `MAILTO` delivers exactly the alerts (`HIVE_RUNNER_ALERT_CMD` adds another channel).
Its log and state live in `~/.local/state/hive-runner/`; `indexer-cron.sh --status` shows what it has
learnt. All settings are in the script's header. Tests: `bash scripts/test/indexer-cron.test.sh` (any
Linux; a pretend GitHub, so no token or network needed).

### Why this matters more than it looks

On 2026-10-14 the first real score reached the leaderboard, after 1,301 indexer runs over 3.5 months
had found nothing. Until a second player arrives, every one of those runs is still a no-op — so the
thing worth watching is not whether the indexer runs, but whether it ever finds anything. A leaderboard
that reports `contests: {}` for N consecutive weeks should notify someone; nothing does that today.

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
