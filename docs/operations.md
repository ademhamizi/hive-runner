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
- **No press it cannot record.** A press the state file does not remember is a press the next tick
  sends again — every minute, for as long as the fault lasts. So the state is proved writable first,
  and if it is not (a full disk, a read-only state directory) the press is withheld and the reason is
  alerted instead, every tick, until it is fixed.
- **Keepalive:** a workflow GitHub disabled after 60 days of repo inactivity is switched back on (with
  an alert); one a person disabled is left off.

Needs `bash`, `flock`, `env`, `sh`, `cron`, `gh`, `/proc` and coreutils (`date`, `stat`, `timeout`,
`mktemp`, `realpath`), plus `curl` for the adaptive interval — all present on any ordinary Linux box.
The token file and the state directory must be owned by the user whose crontab runs it (or by root) and must not be writable by group or
others, and neither may any directory above them unless it is sticky like `/tmp`: anyone who can
create names in those directories can swap one under the script between the moment it checks a file
and the moment it opens it, and anyone who can write a parent can swap the whole directory.

Install, as an ordinary user (no root):

```
# 1. a fine-grained token, only hdev-core/hive-runner, Actions: read and write, nothing else
install -m 600 /dev/null ~/.hive-runner-indexer.env
echo 'GH_TOKEN=github_pat_...' > ~/.hive-runner-indexer.env
# that mode is enforced: the file is sourced, so it is refused unless it is a regular file this
# user can read, with no group or other bits. A root-owned secret is accepted if this user can read
# it, and refused on readability if it cannot — so chmod 600 as root locks the cron user out

# 2. check it: every step except the press (it writes no state and no log)
scripts/indexer-cron.sh --dry-run

# 3. crontab -e
MAILTO=you@example.com
* * * * * /path/to/indexer-cron.sh
```

The script wakes every minute but presses only every `HIVE_RUNNER_INTERVAL` seconds (600 by default);
most minutes it reads one small file and exits without a network call. It prints nothing unless a human
is needed, so cron's `MAILTO` delivers exactly the alerts, and `HIVE_RUNNER_ALERT_CMD` gets the alerts too
(it is run without `GH_TOKEN` in its environment and without the lock, so an alert command that
backgrounds something cannot wedge the next tick). **Keep `MAILTO` set even if you wire up
`HIVE_RUNNER_ALERT_CMD`:** the faults that happen before, or because, the state and log cannot be used
reach stderr only — an uncreatable state directory or lock file, a state directory (or one above it)
that others can write, a state name that is not a regular file, an invalid setting, a missing `date`,
and a log that cannot be written. There is nowhere to log those and no state to remember having said
them, so they repeat on stderr every tick until they are fixed. A failed state write is the one
exception in that family: the tick that withholds a press because of it *does* reach `ALERT_CMD`.
Its log and state live in `~/.local/state/hive-runner/`; `indexer-cron.sh --status` shows what it has
learnt. All settings are in the script's header. Tests: `bash scripts/test/indexer-cron.test.sh` (any
Linux; a pretend GitHub, so no token or network needed).

### Adaptive interval (opt-in)

At a fixed 10 minutes the presser runs the indexer 144 times a day, and every run is a commit on `main`,
even when nobody played. With `HIVE_RUNNER_ADAPTIVE=1` (a line in the crontab, next to `MAILTO`), player
activity sets the gap instead. It is AIMD from TCP congestion control, mirrored:

- **New scores halve the gap** (people are waiting to see them). **Nothing new adds 5 minutes.**
- **Always 5 to 20 minutes.** One function, `clamp_gap`, applies the bounds on every use, so no state
  value can move the gap outside them.
- **It moves only the next press.** The timeout, the ACK matching, the stuck alert and the backoff are
  unchanged: a failed press still backs off 2, 4, 8, then `HIVE_RUNNER_INTERVAL` minutes.
- It starts at `HIVE_RUNNER_INTERVAL`, clamped to 5 to 20 minutes. From the ceiling, a burst reaches the floor in 2 presses
  (20, 10, 5); a quiet spell climbs back 5 minutes a press.

**The signal, and what it costs.** Nothing the presser already reads says whether scores arrived: every
run commits, because the checkpoint (`lastBlock`) moves even when nothing was found. So after each ACK it
reads the public `data/leaderboard.json`, the file the game shows, and compares its newest score time with
the one it saw last. That is one request per press, never per tick: raw.githubusercontent.com, not the
API, without the token, about 0.3 KB today. It reads at most 1 MB (6 weeks of 100 rows, all the indexer
keeps, is about 0.1 MB); anything bigger is refused. It needs `curl`. Two limits: only a player's new best changes
the leaderboard, and that host caches for up to 5 minutes, so a new score can count one press late.

**State and restarts.** Two values in the state file. `gap` is the seconds from one press to the next
(0 = not learnt yet, start at `HIVE_RUNNER_INTERVAL`); `newest` is the newest score time at the last read.
A missing or garbled `gap` restarts at `HIVE_RUNNER_INTERVAL`, and an out-of-range one is clamped. A
missing `newest` costs at most one halving: the next read counts as nothing new and learns it again. If a
read fails, or the leaderboard holds no score time, both values stay as they were; the log says so, and it is
not a failure. The ACK is saved before the read, so nothing that goes wrong here can cost it. Switched off, the next
press goes back to `HIVE_RUNNER_INTERVAL` (the two values stay in the file, unused). `--status` shows the gap.

**What to expect.** A simulation over 200 weeks, with the rule as built and the real time each run took
to answer (indexer runs from 1 Jul to 19 Dec 2026, median 25 s). Only the first row is real player activity;
the other three are assumed.

| Week | Runs a day, fixed 10 min → adaptive | Average wait for a score to show |
|---|---|---|
| Real so far: 1 score in 24 weeks | 144 → 72 | 6.8 → 7.5 min |
| Assumed: ~5 sessions a day | 144 → 78 | 5.5 → 7.7 to 9.8 min |
| Assumed: ~25 sessions a day | 144 → about 100 | 5.5 → 5.9 to 7.5 min |
| Assumed: ~5 sessions a day, plus a 60-score Sunday rush | 144 → 80 | 5.5 → 6.4 to 8.0 min |

Each range runs from a fresh leaderboard read to one 5 minutes stale. For comparison, a plain
`HIVE_RUNNER_INTERVAL=1200` also gives 72 runs a day, but an average wait of 10.4 to 10.5 min in every
assumed week. Install with the fixed interval first, watch the real thing, then switch this on.

### Why this matters more than it looks

On 2026-10-14 the first real score reached the leaderboard, after 1,301 indexer runs over 3.5 months
had found nothing. Until a second player arrives, every one of those runs is still a no-op — so the
thing worth watching is not whether the indexer runs, but whether it ever finds anything. The
leaderboard watch below does that.

## Leaderboard watch

`scripts/leaderboard-watch.mjs` fails when the leaderboard has gone silent because something broke.
`.github/workflows/leaderboard-watch.yml` runs it every 6 hours. It reads only public data (files in
this repo, and public Hive nodes), so it needs no credentials.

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
Accounts in `indexer/excluded.json` are not checked (see [Removing a score](#removing-a-score)).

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
- **"state.json has no all-time bests"**: `allTime` is gone from the checkpoint but the public file still
  shows it. The weeks cannot rebuild it, because only the last 6 are kept. Restore the newest
  `indexer/state.json` that has an `allTime` and re-run; the indexer rescans from that checkpoint.
- **"refusing to publish without the excluded list"**: `indexer/excluded.json` is missing or has a mistake,
  named in the message. Fix it and re-run.
- **"short batch"** in the log: a node was behind the one that reported the head block. The run
  checkpoints only the blocks it received and the next run resumes from there. No action needed.
- **Push failed after 3 attempts**: `main` kept moving during the run. The next run rescans the same
  blocks (scanning is idempotent), so nothing is lost.

## Removing a score

A week's scores drop out after 6 weeks, but an all-time best stays for good. To remove a score, add the
account to `indexer/excluded.json` and commit:

```json
["account-name"]
```

- From the next indexer run on, the account is off the weekly and the all-time boards, whatever it posts
  later. To apply it at once, run the "Contest indexer" workflow by hand.
- The leaderboard watch reads the same list, so it doesn't report the score as missed.
- The scores stay in `indexer/state.json`, with the block and transaction they came from. Take the name off
  the list and the next run shows them again.
- Don't delete entries from `state.json` instead: the account's next post would bring it back, and the
  watch would report the deleted score.

## Before paying prizes

The public standings carry each top run's `level` and `durationMs`. Review the top scorers before any
payout. Until replay validation exists (see anti-cheat.md), a score that fits the plausibility bounds
can still be forged, so the review and a small prize pool are the real protection.

## Tests

`npm test` runs the indexer's unit tests (`indexer/index.test.mjs`, no dependencies), then the badges'
(`src/achievements/achievements.test.ts`) and the run report's (`src/report/report.test.ts`), both bundled
with Vite's esbuild, so run `npm install` first. The indexer workflow runs the indexer's tests before
every scan.

`node --test scripts/test/leaderboard-watch.test.mjs` runs the watch's tests: each check firing, and
staying quiet when it should, with no network. The watch workflow runs them before every check, so a
change to the indexer that breaks the watch shows up as a red run.
