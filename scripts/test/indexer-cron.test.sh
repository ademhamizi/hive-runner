#!/usr/bin/env bash
# Tests for scripts/indexer-cron.sh. Every path runs against a pretend GitHub (test/fake-gh) and a
# pretend clock, so no token and no network are needed. Needs bash, flock and timeout (any Linux).
#
#   bash scripts/test/indexer-cron.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="${INDEXER_CRON:-$HERE/../indexer-cron.sh}"   # INDEXER_CRON: test another copy
PASSED=0; FAILED=0; WORLDS=()
trap 'chmod -R u+rwx "${WORLDS[@]}" 2>/dev/null; rm -rf "${WORLDS[@]}"' EXIT
trap 'exit 130' INT   # an interrupted run must not exit 0 and read as a pass

# A fresh world: no state, an active workflow, no runs, a working button, the clock at T.
world() {
  W="$(mktemp -d)"; WORLDS+=("$W"); mkdir -p "$W/bin"
  cp "$HERE/fake-gh" "$W/bin/gh"; cp "$HERE/fake-curl" "$W/bin/curl"; chmod +x "$W/bin/gh" "$W/bin/curl"
  printf 'Contest indexer\tactive\n' > "$W/workflows.tsv"
  : > "$W/runs.tsv"; : > "$W/calls.log"; : > "$W/alerts"; echo ok > "$W/dispatch"
  echo 'GH_TOKEN=not-a-real-token' > "$W/env"; chmod 600 "$W/env"   # as the install step prescribes
  BINPATH="$W/bin:$PATH"
  T=1800000000; ADAPTIVE=""
  echo; echo "== $1"
}

# One cron tick at time T.   tick [--dry-run | --status]   (ALERT_CMD, if set, replaces the alert command;
# ADAPTIVE, if set, is passed as HIVE_RUNNER_ADAPTIVE)
tick() {
  local acmd="cat >> '$W/alerts'"; if [ -n "${ALERT_CMD:-}" ]; then acmd="$ALERT_CMD"; fi
  # timeout wraps env, not the other way round: env resolves its command with the NEW PATH, and one
  # world deliberately removes timeout from it.
  timeout -k 5 30 env PATH="$BINPATH" FAKE_GH_DIR="$W" FAKE_TEST_PID="$$" HIVE_RUNNER_NOW="$T" HIVE_RUNNER_ENV="$W/env" \
      HIVE_RUNNER_STATE_DIR="${STATE_DIR_OVERRIDE:-$W/state}" HIVE_RUNNER_CALL_TIMEOUT=2 \
      HIVE_RUNNER_ALERT_CMD="$acmd" ${ADAPTIVE:+"HIVE_RUNNER_ADAPTIVE=$ADAPTIVE"} \
      "$BASH" "$SCRIPT" "$@" > "$W/out" 2> "$W/err"
  RC=$?
  # 30s is far longer than anything here legitimately takes (the slowest world waits 3s). A tick that
  # hits it has wedged — a FIFO or a symlink the script opened instead of refusing — and the suite
  # must report that as a failure rather than hanging forever, which is what it used to do.
  # EXPECT_KILL: one world kills the script on purpose, and that is 137 too.
  if [ "$RC" = 124 ] || { [ "$RC" = 137 ] && [ -z "${EXPECT_KILL:-}" ]; }; then echo "  !! tick did not return within 30s (wedged)"; fi
}
later()   { T=$(( T + $1 )); }                                   # the clock moves on
finish()  {  # finish <run id> <seconds it took> <conclusion>: GitHub completes a run
  awk -F'\t' -v OFS='\t' -v id="$1" -v s="$2" -v c="$3" '$1 == id { $3 = "completed"; $4 = c; $6 = $5 + s } 1' \
    "$W/runs.tsv" > "$W/runs.new" && mv "$W/runs.new" "$W/runs.tsv"
}
st()      { sed -n "s/^$1=//p" "$W/state/state"; }              # a value from the script's state
presses() { grep -c '^workflow run' "$W/calls.log"; }
calls()   { wc -l < "$W/calls.log"; }
is()      { [ "$1" = "$2" ]; }
has()     { grep -qF -- "$2" "$1"; }
not()     { ! "$@"; }
check() {   # check "<what it proves>" <command...>
  local what="$1"; shift
  if "$@"; then PASSED=$(( PASSED + 1 )); echo "  ok    $what"
  else FAILED=$(( FAILED + 1 )); echo "  FAIL  $what"; echo "        last log line: $(tail -n 1 "$W/state/indexer.log" 2>/dev/null)"; fi
}
# A full cycle: press, the run takes <seconds>, the next tick sees the ACK, the clock moves to the next press.
cycle() { tick; local id; id=$(st pending_id); finish "$id" "$1" success; later $(( $1 + 40 )); tick; T=$(st next_due); }

world "A normal cycle: press, ACK, learn the RTT, stay quiet until due"
tick
check "the first tick presses the button" is "$(presses)" 1
check "and keeps run 1001 as the press in flight" is "$(st pending_id)" 1001
finish 1001 20 success; later 60; tick
check "the next tick sees the run finished: that is the ACK" has "$W/state/indexer.log" "ack: run 1001 finished in 20s"
check "the first sample seeds EstimatedRTT = 20s" is "$(st srtt_ms)" 20000
check "and DevRTT = 10s (half the first sample)" is "$(st rttvar_ms)" 10000
check "timeout = 20 + max(60, 4×10) = 80s" is "$(st rto)" 80
before=$(calls); later 60; tick
check "a tick before the interval makes no GitHub call" is "$(calls)" "$before"
check "and prints nothing, so cron stays quiet while healthy" is "$(cat "$W/out" "$W/err")" ""
later 480; tick
check "10 minutes after the first press, it presses again" is "$(presses)" 2
check "its log lives in the user's own state folder (no root needed)" test -s "$W/state/indexer.log"
check "and is private to that user" is "$(stat -c %a "$W/state/indexer.log")" 600

world "The RTT estimator follows the textbook formulas (RFC 6298)"
cycle 20; cycle 30
check "after 20s, 30s: EstimatedRTT = 7/8·20 + 1/8·30 = 21.25s" is "$(st srtt_ms)" 21250
check "DevRTT = 3/4·10 + 1/4·|20 − 30| = 10s" is "$(st rttvar_ms)" 10000
cycle 12
check "after 12s: EstimatedRTT = 7/8·21.25 + 1/8·12 = 20.09s" is "$(st srtt_ms)" 20093
check "DevRTT = 3/4·10 + 1/4·|21.25 − 12| = 9.81s" is "$(st rttvar_ms)" 9812
check "timeout = 20.09 + max(60, 39.2) = 80s: the 60s tick (G) is the floor" is "$(st rto)" 80
cycle 903
check "one slow run (903s, the slowest real run) widens DevRTT to 228s" is "$(st rttvar_ms)" 228085
check "so the timeout grows to 130.5 + 4·228.1 = 1042s, without a code change" is "$(st rto)" 1042

world "Weak spot 1, carrier sense: a queued or running run means the line is busy"
printf '900\tschedule\tqueued\t-\t%s\t%s\n' $(( T - 30 )) $(( T - 30 )) > "$W/runs.tsv"
tick
check "no press while GitHub's own run is queued" is "$(presses)" 0
check "and the log says why" has "$W/state/indexer.log" "run 900 (schedule) is queued, the line is busy"
sed -i 's/\tqueued\t/\tin_progress\t/' "$W/runs.tsv"; later 60; tick
check "no press while it is running either" is "$(presses)" 0
finish 900 40 success; later 60; tick
check "once it is done, it presses" is "$(presses)" 1

world "Weak spot 1, stop-and-wait: never a second press while the first is unacknowledged"
tick; later 600; tick; later 600; tick
check "run 1001 stays queued for 20 minutes: still only 1 press" is "$(presses)" 1
check "and it is reported as late" has "$W/state/indexer.log" "late: run 1001 is still queued after 1200s"
before=$(calls); later 600; tick
check "while waiting, a tick only asks about runs: 1 GitHub call" is "$(( $(calls) - before ))" 1

world "Weak spot 2, lock: a second copy leaves at once"
mkdir -p "$W/state"; flock "$W/state/lock" sleep 3 & sleep 0.5
tick; wait
check "with the lock held, the tick skips" has "$W/state/indexer.log" "skip: the previous tick is still running (lock held)"
check "and does not touch GitHub" is "$(calls)" 0

world "Weak spot 2, timeout: a GitHub call that never answers is cut off"
echo hang > "$W/dispatch"
start=$(date +%s); tick; took=$(( $(date +%s) - start ))
check "the hung call is cut after 2s (took ${took}s in total)" test "$took" -lt 10
check "it is a failure, with the cause named" has "$W/state/indexer.log" "fail #1: could not press 'Run workflow': GitHub did not answer within 2s"
check "the next try waits 2 minutes" is "$(st next_due)" $(( T + 120 ))

world "Found by the real test: the network dies while a press waits for its ACK"
tick; echo hang > "$W/runlist"; later 60; tick
check "the hung check is a failure" is "$(st fails)" 1
check "and the press is still in flight, not forgotten" is "$(st pending_id)" 1001
later 60; : > "$W/calls.log"; tick
check "a minute later it does not ask again: checks back off too" is "$(calls)" 0
check "so one hang is not counted again every minute" is "$(st fails)" 1
rm "$W/runlist"; finish 1001 20 success; later 60; tick
check "when the network is back, the ACK is still received" has "$W/state/indexer.log" "ack: run 1001 finished in 20s"
check "and the press schedule was not pushed back" is "$(st next_due)" $(( T - 180 + 600 ))

world "Lost press: timeout, retransmission, Karn's rule"
echo lost > "$W/dispatch"
tick; later 60; tick
check "inside the timeout it just waits" is "$(st fails)" 0
later 300; tick
check "after the 300s timeout the press is declared lost" has "$W/state/indexer.log" "lost: no run appeared within 300s of the press"
check "the timer doubles (RFC 6298 §5.5): 600s" is "$(st rto)" 600
check "the next press is marked as a retransmission" is "$(st retried)" 1
echo ok > "$W/dispatch"; later 120; tick
id=$(st pending_id); finish "$id" 25 success; later 60; tick
check "the retransmitted press is acknowledged" has "$W/state/indexer.log" "ack: run $id finished in 25s; no RTT sample (Karn's rule"
check "Karn's rule: its time is not used as an RTT sample" is "$(st srtt_ms)" 0
check "the failure count resets after the ACK" is "$(st fails)" 0

world "NAK: a run that fails counts as a failure"
tick; finish 1001 15 failure; later 60; tick
check "the failed run is a NAK, with its link" has "$W/state/indexer.log" "nak: run 1001 ended 'failure' (https://github.com/hdev-core/hive-runner/actions/runs/1001)"
check "counted as failure #1" is "$(st fails)" 1

world "Weak spot 3, expired token: back off, alert a human once, report recovery"
echo 'fail:HTTP 401: Bad credentials (https://api.github.com/repos/hdev-core/hive-runner/actions/workflows)' > "$W/dispatch"
tick; w1=$(( $(st next_due) - T )); T=$(st next_due)
tick; w2=$(( $(st next_due) - T )); T=$(st next_due)
tick
check "the cause is named in plain words" has "$W/state/indexer.log" "the token was rejected (expired or revoked?)"
check "retries back off: 2 minutes, then 4" is "$w1 $w2" "120 240"
check "after 3 failures in a row, a human is alerted" has "$W/alerts" "3 failures in a row, so the leaderboard is not updating"
check "the alert is also printed, so cron's MAILTO emails it" has "$W/err" "3 failures in a row"
T=$(st next_due); tick
check "a 4th failure does not alert again" is "$(wc -l < "$W/alerts")" 1
check "and the wait stops growing at the normal 10 minutes" is "$(( $(st next_due) - T ))" 600
echo ok > "$W/dispatch"; T=$(st next_due); tick; finish "$(st pending_id)" 20 success; later 60; tick
check "when it works again, a 'recovered' message" has "$W/alerts" "recovered: run"
check "two messages in total, not one every minute" is "$(wc -l < "$W/alerts")" 2

world "Weak spot 5, keepalive: GitHub disabled the workflow after 60 quiet days"
printf 'Contest indexer\tdisabled_inactivity\n' > "$W/workflows.tsv"
tick
check "it switches the workflow back on" grep -q '^workflow enable' "$W/calls.log"
check "tells a human it did" has "$W/alerts" "re-enabled 'Contest indexer'"
check "and carries on with the press" is "$(presses)" 1

world "Weak spot 5, but a person disabled the workflow on purpose"
printf 'Contest indexer\tdisabled_manually\n' > "$W/workflows.tsv"
tick
check "it does not switch it back on" not grep -q '^workflow enable' "$W/calls.log"
check "and does not press" is "$(presses)" 0
check "a person's decision is not an error: no failure counted" is "$(st fails)" 0

world "Older gh that does not report the run id: take the first new dispatch run"
echo ok-no-url > "$W/dispatch"; tick
check "the press is kept with an unknown id" is "$(st pending_id)" 0
finish 1001 18 success; later 60; tick
check "the first dispatch run newer than the press is acknowledged" has "$W/state/indexer.log" "ack: run 1001 finished in 18s"

world "Found by review: a lost press is never ACKed by a run that finished before it"
printf '900\tworkflow_dispatch\tcompleted\tsuccess\t%s\t%s\n' $(( T - 30 )) $(( T - 10 )) > "$W/runs.tsv"
echo lost > "$W/dispatch"      # GitHub accepts the press, no run ever appears
tick; later 60; tick
check "run 900 existed before the press, so it is not taken as the ACK" not has "$W/state/indexer.log" "ack: run 900"
check "and its time is not used as an RTT sample" is "$(st srtt_ms)" 0
later 300; tick
check "after the timeout the press is declared lost" has "$W/state/indexer.log" "lost: no run appeared within 300s"
echo ok-no-url > "$W/dispatch"; T=$(st next_due); tick; finish 1002 20 success; later 60; tick
check "the retransmitted press is matched to its own new run, 1002" has "$W/state/indexer.log" "ack: run 1002 finished in 20s"

world "Found by review: a run stuck in the queue for 12 hours (the reviewer's probe)"
tick; start=$T; alert_at=""
for i in $(seq 720); do   # one tick a minute, as cron runs it; run 1001 never leaves the queue
  later 60; tick
  if [ -z "$alert_at" ] && [ -s "$W/alerts" ]; then alert_at=$(( T - start )); fi
  if [ "$i" = 660 ]; then calls_11h=$(calls); fi
done
check "12 hours later, still only the one press" is "$(presses)" 1
check "a stuck run is not a failure: none counted" is "$(st fails)" 0
check "quiet for the first 3 hours: a short outage is nobody's to fix" test "$alert_at" -ge 10800
check "then one alert, at the first check after 3 hours" test "$alert_at" -le $(( 10800 + 600 ))
check "it names the run and what to do" has "$W/alerts" "stuck: run 1001 has been queued for 3h 00m"
check "one alert in 12 hours, not one per tick" is "$(wc -l < "$W/alerts")" 1
check "late checks back off to every 10 min: 6 GitHub calls in the last hour, not 60" is "$(( $(calls) - calls_11h ))" 6
finish 1001 20 success; later 600; tick
check "when the run finally finishes, a 'recovered' message" has "$W/alerts" "recovered: run 1001 finished fine after 12h"
check "two messages in total" is "$(wc -l < "$W/alerts")" 2

world "Point 6 from review: GitHub's own run stuck in the queue for 12 hours, nothing of ours in flight"
printf '900\tschedule\tqueued\t-\t%s\t%s\n' "$T" "$T" > "$W/runs.tsv"
tick; start=$T; alert_at=""
for i in $(seq 720); do   # one tick a minute; run 900 never leaves the queue
  later 60; tick
  if [ -z "$alert_at" ] && [ -s "$W/alerts" ]; then alert_at=$(( T - start )); fi
  if [ "$i" = 660 ]; then calls_11h=$(calls); fi
done
check "12 hours later, no press: the line was busy all along" is "$(presses)" 0
check "a busy line is not our failure: none counted" is "$(st fails)" 0
check "quiet for the first 3 hours" test "$alert_at" -ge 10800
check "then one alert, at the first check after 3 hours" test "$alert_at" -le $(( 10800 + 600 ))
check "it says how long, names the run and what to do" has "$W/alerts" "stuck: the line has been busy for 3h 0"
check "  (the run named)" has "$W/alerts" "run 900 (schedule) is queued, so no press can go out"
check "one alert in 12 hours, not one per tick" is "$(wc -l < "$W/alerts")" 1
check "checks back off to every 10 min: 12 GitHub calls in the last hour, not 120" is "$(( $(calls) - calls_11h ))" 12
finish 900 20 success; later 600; tick
check "when the line frees, a 'recovered' message" has "$W/alerts" "recovered: the line is free again after 12h"
check "two messages in total" is "$(wc -l < "$W/alerts")" 2
check "and the press goes out" is "$(presses)" 1

# The reviewer's probe on 8db2e60: one run jams the line and GitHub queues a new scheduled run
# behind it every 15 minutes. Keyed to the newest blocker, that never alerted in 12 hours.
world "Re-review of 8db2e60: runs queueing behind a jam do not restart the clock"
cycle 20                                                 # a healthy press first: a success on record
printf '900\tschedule\tin_progress\t-\t%s\t%s\n' "$T" "$T" | cat - "$W/runs.tsv" > "$W/runs.new"; mv "$W/runs.new" "$W/runs.tsv"
start=$(st last_success); alert_at=""; calls_0=$(calls); id=901   # the clock runs from the last success
for i in $(seq 720); do                                  # 12 hours of one-minute ticks
  later 60
  if [ $(( i % 15 )) = 0 ]; then                        # a scheduled run queues behind the jam
    printf '%s\tschedule\tqueued\t-\t%s\t%s\n' "$id" "$T" "$T" | cat - "$W/runs.tsv" > "$W/runs.new"; mv "$W/runs.new" "$W/runs.tsv"
    id=$(( id + 1 ))
  fi
  tick
  if [ -z "$alert_at" ] && [ -s "$W/alerts" ]; then alert_at=$(( T - start )); fi
done
check "the alert fires: one, a little after 3 hours without a success" test -n "$alert_at"
check "  not before 3 hours after it" test "${alert_at:-0}" -ge 10800
check "  and within one check of it" test "${alert_at:-0}" -le $(( 10800 + 600 ))
check "  once in 12 hours" is "$(wc -l < "$W/alerts")" 1
check "it names the run holding the line, not the newest in the queue" has "$W/alerts" "run 900 (schedule) is in_progress"
check "and says how many wait behind it" has "$W/alerts" "more waiting behind it"
check "the backoff reaches its steady state: ~144 calls in 12 hours, not 292" test $(( $(calls) - calls_0 )) -le 160
check "no press went out behind the jam" is "$(presses)" 1

world "Re-review of 8db2e60: a jam that outlasts the 20-run list is still caught"
cycle 20                                                 # the only success, soon pushed off the list
printf '900\tschedule\tin_progress\t-\t%s\t%s\n' "$T" "$T" | cat - "$W/runs.tsv" > "$W/runs.new"; mv "$W/runs.new" "$W/runs.tsv"
for i in $(seq 30); do                                   # 30 runs queue behind it: run 900 and the success drop off
  printf '%s\tschedule\tqueued\t-\t%s\t%s\n' $(( 900 + i )) "$T" "$T" | cat - "$W/runs.tsv" > "$W/runs.new"; mv "$W/runs.new" "$W/runs.tsv"
done
for i in $(seq 200); do later 60; tick; done             # 3h 20m
check "the success is remembered after it left the list" test "$(st last_success)" -gt 0
check "one alert, though no run on the list is the one jamming" is "$(wc -l < "$W/alerts")" 1
check "it reports how long since the last success" has "$W/alerts" "no indexer run has finished successfully for 3h"

# The case the old per-run clock was defending, re-pointed at the new rule: a success in between
# means the leaderboard did update, so a new jam starts from there.
world "Re-review of 8db2e60: a run that succeeds in between resets the clock"
printf '900\tschedule\tqueued\t-\t%s\t%s\n' "$T" "$T" > "$W/runs.tsv"
tick
for i in $(seq 150); do later 60; tick; done            # run 900 jams the line for 2.5 hours
finish 900 9000 cancelled
printf '901\tschedule\tqueued\t-\t%s\t%s\n' "$T" "$T" | cat - "$W/runs.tsv" > "$W/runs.new"; mv "$W/runs.new" "$W/runs.tsv"
later 60; finish 901 60 success                          # run 901 takes over and succeeds
printf '902\tschedule\tqueued\t-\t%s\t%s\n' "$T" "$T" | cat - "$W/runs.tsv" > "$W/runs.new"; mv "$W/runs.new" "$W/runs.tsv"
for i in $(seq 150); do later 60; tick; done            # then run 902 jams for another 2.5 hours
check "5 hours busy, but a run succeeded 2.5 hours ago: no alert" not test -s "$W/alerts"
check "the success was seen" test "$(st last_success)" -gt 0
for i in $(seq 40); do later 60; tick; done
check "3 hours after that success, one alert" has "$W/alerts" "no indexer run has finished successfully for 3h"
check "naming run 902" has "$W/alerts" "run 902 (schedule) is queued"

world "Nit from re-review: a run already stuck at install counts from its creation"
printf '900\tschedule\tqueued\t-\t%s\t%s\n' $(( T - 7200 )) $(( T - 7200 )) > "$W/runs.tsv"   # queued 2 hours ago
tick; start=$T; alert_at=""
for i in $(seq 90); do later 60; tick; if [ -z "$alert_at" ] && [ -s "$W/alerts" ]; then alert_at=$(( T - start )); fi; done
check "the alert comes about 1 hour after install, not 3" test -n "$alert_at"
check "  between 1 hour and one check later" test "${alert_at:-0}" -ge 3600 -a "${alert_at:-0}" -le $(( 3600 + 600 ))

world "Point 6 from review: a schedule run queued behind our press does not disturb its ACK"
tick                                                                    # press: run 1001 in flight
printf '2000\tschedule\tqueued\t-\t%s\t%s\n' "$T" "$T" >> "$W/runs.tsv"  # GitHub's own run queues behind it
finish 1001 20 success; later 60; tick
check "our run is still ACKed, with its RTT sample" has "$W/state/indexer.log" "ack: run 1001 finished in 20s; EstimatedRTT"
check "and nothing is left in flight" is "$(st pending_since)" 0
later 540; tick
check "then the schedule run holds the line, tracked on its own" is "$(st busy_id)" 2000
check "and no press goes out behind it" is "$(presses)" 1

world "Nit from review: a slow alert command is not cut off by the GitHub time limit"
printf 'Contest indexer\tdisabled_inactivity\n' > "$W/workflows.tsv"
ALERT_CMD="sleep 3; cat >> '$W/alerts'" tick   # GitHub calls get 2s here; this alert takes 3s
check "the alert still arrives" has "$W/alerts" "re-enabled 'Contest indexer'"
check "and is not logged as failed" not has "$W/state/indexer.log" "ALERT_CMD failed"

world "Missing pieces are named, not hidden"
: > "$W/env"; tick
check "no token: says where it belongs" has "$W/state/indexer.log" "GH_TOKEN is not set; put it in $W/env"
world "Missing gh"
mkdir "$W/nogh"; for t in date flock timeout mkdir cat mv wc tr cut sh sed stat env; do ln -s "$(command -v "$t")" "$W/nogh/$t"; done
BINPATH="$W/nogh"; tick
check "no gh: says how to get it" has "$W/state/indexer.log" "gh is not installed: https://cli.github.com"
world "Workflow name is wrong"
printf 'Something else\tactive\n' > "$W/workflows.tsv"; tick
check "says the workflow was not found" has "$W/state/indexer.log" "no workflow named 'Contest indexer' in hdev-core/hive-runner"

world "A typo in a setting stops it with a clear message"
export HIVE_RUNNER_INTERVAL=10m; tick; unset HIVE_RUNNER_INTERVAL
check "it names the setting and the bad value" has "$W/err" "HIVE_RUNNER_INTERVAL must be a whole number, not '10m'"
check "and never reaches GitHub" not test -s "$W/calls.log"

world "--dry-run does every check but changes nothing"
tick --dry-run
check "it says it would press" has "$W/out" "dry-run: every check passed; would press 'Run workflow' on hdev-core/hive-runner"
check "but never presses" is "$(presses)" 0
check "and writes no state" test ! -f "$W/state/state"
check "nor a log: its lines go to the screen only" test ! -f "$W/state/indexer.log"
check "the only file it leaves is the empty lock" is "$(ls "$W/state")" lock

world "--status shows what it has learnt"
cycle 20; later 30; tick --status
check "EstimatedRTT, DevRTT and timeout are shown" has "$W/out" "EstimatedRTT    20.0s, DevRTT 10.0s"
sed 's/^/        /' "$W/out"

# --- adaptive gap (HIVE_RUNNER_ADAPTIVE=1) ----------------------------------------------------------
board() {  # board <score time>...: the public leaderboard (what fake-curl serves) holds one score per time
  { echo '{ "updated": 1, "current": "2027-W02", "contests": { "2027-W02": ['
    local sep=" " t; for t in "$@"; do echo "  $sep{ \"account\": \"p$t\", \"score\": 1000, \"ts\": $t }"; sep=","; done
    echo '] } }'; } > "$W/board"
}
# One cycle: press at T, the run takes 30s, the next tick sees the ACK (and reads the board), the clock
# moves to the next press. GAP is the gap the script chose: the next press minus this one.
acycle() { local p=$T id; tick; id=$(st pending_id); finish "$id" 30 success; later 70; tick; T=$(st next_due); GAP=$(( T - p )); }
NEWEST=1799990000
busy_cycle() { NEWEST=$(( NEWEST + 60 )); board "$NEWEST"; acycle; }   # a player posted since the last read

world "Adaptive gap: off unless asked"
board "$NEWEST"; acycle; acycle
check "without HIVE_RUNNER_ADAPTIVE the gap stays HIVE_RUNNER_INTERVAL (10 min)" is "$GAP" 600
check "and the leaderboard is never read" not has "$W/calls.log" "curl"
ADAPTIVE=yes; tick
check "any value but 0 or 1 stops it with a clear message" has "$W/err" "HIVE_RUNNER_ADAPTIVE must be 0 or 1, not 'yes'"
check "and exit code 2" is "$RC" 2

world "Adaptive gap: a quiet week walks up to the 20-minute ceiling and stays there"
ADAPTIVE=1; board "$NEWEST"   # one old score, nothing new all week
acycle
check "1st ACK, nothing new: 10 → 15 min (+5)" is "$GAP" 900
acycle
check "2nd: 15 → 20 min, the ceiling" is "$GAP" 1200
# The rest of the week, one tick per press: at the ceiling, the ACK and the next press fall in one tick.
end=$(( 1800000000 + 7 * 86400 )); lo=99999; hi=0; n=0
while [ "$T" -lt "$end" ] && [ "$n" -lt 2000 ]; do
  n=$(( n + 1 )); tick
  if [ "$(st pending_since)" = "$T" ]; then   # this tick pressed: note the gap it set
    g=$(( $(st next_due) - T )); if [ "$g" -lt "$lo" ]; then lo=$g; fi; if [ "$g" -gt "$hi" ]; then hi=$g; fi
    finish "$(st pending_id)" 30 success
  fi
  T=$(st next_due)
done
check "the week takes 505 presses, half the 1,008 of a fixed 10 min" is "$(presses)" 505
check "every gap after that was 20 min: it never passed the ceiling" is "$lo $hi" "1200 1200"
check "its only extra call is one leaderboard read per ACK" is "$(grep -c '^curl' "$W/calls.log")" "$(grep -c 'ack: run' "$W/state/indexer.log")"

world "Adaptive gap: a burst of scores takes it to the 5-minute floor in 2 presses"
ADAPTIVE=1; board "$NEWEST"; acycle; acycle
check "quiet first: at the 20-minute ceiling" is "$GAP" 1200
busy_cycle
check "1st press that finds new scores: 20 → 10 min (halved)" is "$GAP" 600
busy_cycle
check "2nd: 10 → 5 min, the floor (from the ceiling it is always 2 presses: 20 / 2 / 2 = 5)" is "$GAP" 300
lo=99999; for i in 1 2 3 4 5 6 7 8 9 10; do busy_cycle; if [ "$GAP" -lt "$lo" ]; then lo=$GAP; fi; done
check "10 more busy presses: it stays at 5 min, never below" is "$lo" 300
tick --status
check "--status shows the gap" has "$W/out" "press gap       5 min (adaptive, 5 to 20)"
acycle
check "when the burst ends it walks back up: 5 → 10 min" is "$GAP" 600
acycle; acycle
check "→ 15 → 20 min, 5 minutes a press" is "$GAP" 1200

world "Adaptive gap: it never leaves 5 to 20 min, whatever the state file says"
ADAPTIVE=1; board "$NEWEST"; RANDOM=7; lo=99999; hi=0
for i in $(seq 40); do
  if [ $(( RANDOM % 2 )) = 0 ]; then busy_cycle; else acycle; fi
  if [ "$GAP" -lt "$lo" ]; then lo=$GAP; fi; if [ "$GAP" -gt "$hi" ]; then hi=$GAP; fi
done
check "40 presses, busy or quiet at random: the gap reached both bounds and never passed them" is "$lo $hi" "300 1200"
got=""
for v in abc -5 "" missing 7 99999 18446744073709551615 0900; do   # a restart after the state file was garbled
  : > "$W/runs.tsv"
  if [ "$v" = missing ]; then printf 'newest=xyz\n' > "$W/state/state"; else printf 'gap=%s\nnewest=xyz\n' "$v" > "$W/state/state"; fi
  tick; got="$got $v:$(( $(st next_due) - T ))"
done
check "garbage or missing gap: restart at 10 min; 7 s → 5 min; huge → 20 min (2^64 − 1 would wrap to −1); '0900' → 15 min" \
  is "$got" " abc:600 -5:600 :600 missing:600 7:300 99999:1200 18446744073709551615:1200 0900:900"
finish "$(st pending_id)" 30 success; later 70; tick
check "a garbage newest-score time is simply re-read from the board at the next ACK" is "$(st newest) $RC" "$NEWEST 0"

world "Adaptive gap: a failed leaderboard read changes nothing else"
ADAPTIVE=1; board "$NEWEST"; acycle
echo fail > "$W/board"; acycle
check "the ACK still counts" has "$W/state/indexer.log" "ack: run 1002 finished in 30s"
check "the log says the read failed, and why" has "$W/state/indexer.log" "adaptive: could not tell from the public leaderboard (curl: (22)"
check "the gap stays where it was (15 min)" is "$GAP" 900
check "it is not a failure: nothing counted, nobody alerted" is "$(st fails) $(cat "$W/alerts")" "0 "
echo hang > "$W/board"; start=$(date +%s); acycle; took=$(( $(date +%s) - start ))
check "a read that hangs leaves the gap where it was" is "$GAP $RC" "900 0"
check "and is cut off after 2s, so it does not hold the lock (took ${took}s in total)" test "$took" -lt 10
echo '<html>Too many requests</html>' > "$W/board"; acycle
check "an answer that is not a leaderboard (an HTML error page) is not read as 'nothing new'" is "$GAP" 900
check "and the log says so" has "$W/state/indexer.log" "(the answer is not a leaderboard)"

world "Adaptive gap: a leaderboard with no score time is 'could not tell', not 'nothing new'"
ADAPTIVE=1; board "$NEWEST"; acycle
check "start: 15 min, and the newest score time is known" is "$GAP $(st newest)" "900 $NEWEST"
board; acycle; acycle; acycle
check "three such reads in a row: the gap stays, it does not walk to 20 min" is "$GAP" 900
check "the newest score time is kept, not reset to 0" is "$(st newest)" "$NEWEST"
check "and the log says why" has "$W/state/indexer.log" "(it holds no score time); the gap stays 15 min"
busy_cycle
check "so the next read that shows a new score still halves the gap: 15 → 7.5 min" is "$GAP" 450

world "Adaptive gap: an oversized answer is cut off, never held in memory"
ADAPTIVE=1; board "$NEWEST"; acycle
echo big > "$W/board"; acycle
check "3 MB: refused, although it holds a new score; the gap stays" is "$GAP $(st newest)" "900 $NEWEST"
check "the ACK still counts" has "$W/state/indexer.log" "ack: run 1002 finished in 30s"
check "and the log says why" has "$W/state/indexer.log" "(the answer is over 1 MB)"
check "the download was stopped early: the 3 MB were never all taken" not test -e "$W/big-sent"

world "Adaptive gap: the 1 MB limit counts bytes, not characters"
ADAPTIVE=1; board "$NEWEST"; acycle
echo wide > "$W/board"; export LC_ALL=C.UTF-8; acycle; unset LC_ALL
check "over 1 MB in 0.26 million characters: refused, not cut and read as 'nothing new'" is "$GAP $(st newest)" "900 $NEWEST"
check "and the log says why" has "$W/state/indexer.log" "(the answer is over 1 MB)"

world "Adaptive gap: an absurdly long score time in the state file is ignored, quietly"
ADAPTIVE=1; board "$NEWEST"; acycle; sed -i 's/^newest=.*/newest=18446744073709551615/' "$W/state/state"
tick; id=$(st pending_id); finish "$id" 30 success; later 70; tick
check "nothing on stderr, which cron would mail" is "$(cat "$W/err")" ""
check "and the real score time takes its place" is "$(st newest)" "$NEWEST"

world "Adaptive gap: if the script dies while adapting, the ACK is already saved"
ADAPTIVE=1; board "$NEWEST"; acycle; due=$T
tick; id=$(st pending_id); finish "$id" 30 success; later 70; echo die > "$W/board"; EXPECT_KILL=1 tick
if [ "$RC" != 137 ]; then echo "  (note: the kill missed the script this time, exit code $RC)"; fi   # seen in a few % of runs on one box
check "killed in the middle of the read: nothing is in flight any more, and the ACK time is on record" is "$(st pending_since) $(st last_ack)" "0 $T"
check "the next press keeps the gap it had (15 min)" is "$(( $(st next_due) - due ))" 900
T=$(st next_due); tick
check "and it goes out: a crash here cannot wedge the presser" is "$(presses)" 3

world "Adaptive gap: the starting gap is HIVE_RUNNER_INTERVAL, clamped to 5 to 20 min"
got=""
for v in 120 600 1800; do
  : > "$W/runs.tsv"; rm -rf "$W/state"; ADAPTIVE=1; export HIVE_RUNNER_INTERVAL=$v; tick; unset HIVE_RUNNER_INTERVAL
  got="$got $v:$(( $(st next_due) - T ))"
done
check "2 min → 5, 10 min → 10, 30 min → 20" is "$got" " 120:300 600:600 1800:1200"

world "Adaptive gap: it moves only the next press; the backoff keeps its own limit"
ADAPTIVE=1; board "$NEWEST"; acycle; busy_cycle; busy_cycle
check "at the 5-minute floor" is "$GAP" 300
echo 'fail:HTTP 502: Bad Gateway' > "$W/dispatch"; waits=""
for i in 1 2 3 4; do tick; waits="$waits $(( $(st next_due) - T ))"; T=$(st next_due); done
check "failed presses still back off 2, 4, 8, then 10 min (HIVE_RUNNER_INTERVAL), not the adaptive 5" is "$waits" " 120 240 480 600"

world "The sourced env file at the documented mode 600 is accepted"
chmod 600 "$W/env"; tick
check "the install the header prescribes works" is "$(presses)" 1

world "An env file others can read is refused: the token stops being a secret"
chmod 640 "$W/env"; tick
check "it refuses to source it, and says how to fix it" has "$W/state/indexer.log" "refusing to source it: chmod 600"
check "naming the mode it found" has "$W/state/indexer.log" "(mode 640)"
check "it presses nothing" is "$(presses)" 0
check "and reaches GitHub for nothing at all" not test -s "$W/calls.log"
later 120; tick; later 240; tick
check "after three refusals in a row a human is told" has "$W/alerts" "failures in a row"

world "An env file group-writable is refused: someone else would choose what runs"
chmod 620 "$W/env"; tick
check "it refuses to source it" has "$W/state/indexer.log" "refusing to source it: chmod 600"
check "and presses nothing" is "$(presses)" 0

world "An env file world-writable is refused as well"
chmod 602 "$W/env"; tick
check "it refuses to source it" has "$W/state/indexer.log" "refusing to source it: chmod 600"
check "and presses nothing" is "$(presses)" 0

world "Mode 700 is fine: only the group and other bits matter"
chmod 700 "$W/env"; tick
check "an executable-but-private file is still private" is "$(presses)" 1

world "An env file owned by someone else is refused"
if [ "$(id -u)" = 0 ]; then
  echo "  skip  (running as root: every file is this user's)"
else
  env HIVE_RUNNER_ENV=/etc/hostname PATH="$BINPATH" FAKE_GH_DIR="$W" HIVE_RUNNER_NOW="$T" \
      HIVE_RUNNER_STATE_DIR="$W/state" HIVE_RUNNER_CALL_TIMEOUT=2 \
      "$BASH" "$SCRIPT" > "$W/out" 2> "$W/err" || true
  check "it refuses a file it does not own" has "$W/state/indexer.log" "refusing to source it"
  check "and presses nothing" is "$(presses)" 0
fi

world "A press that cannot be recorded is not sent: a full disk must not become 60 presses an hour"
if [ "$(id -u)" = 0 ]; then
  echo "  skip  (running as root: a read-only directory is still writable)"
else
  cycle 20                           # one healthy cycle first, so a state and a lock already exist
  before=$(presses)
  chmod 500 "$W/state"               # no new file can be created here: a full disk, in effect
  T=$(st next_due); tick
  check "the press is withheld, because it could not be recorded" is "$(presses)" "$before"
  check "it says so on stderr, where cron mails it" has "$W/err" "cannot write"
  check "and the write branch is what caught it, not the rename" has "$W/err" "the record could not be written"
  check "and names the directory to look at" has "$W/err" "$W/state"
  check "the tick fails, so cron does not think it went fine" not is "$RC" 0
  later 60; tick
  check "the next tick presses nothing either" is "$(presses)" "$before"
  chmod 700 "$W/state"               # the disk is fixed
  later 60; tick
  check "once the state can be written, it presses" is "$(presses)" "$(( before + 1 ))"
  check "and remembers that press" is "$(st pending_since)" "$T"
fi

world "--dry-run reports an unwritable state instead of claiming it would press"
if [ "$(id -u)" = 0 ]; then
  echo "  skip  (running as root: a read-only directory is still writable)"
else
  tick --dry-run                     # a first dry run, which creates the lock file
  check "it would press while the state folder is writable" has "$W/out" "every check passed; would press"
  chmod 500 "$W/state"
  tick --dry-run
  check "with the folder read-only it says it would NOT press" has "$W/out" "would NOT press"
  check "and no longer claims every check passed" not has "$W/out" "every check passed; would press"
  chmod 700 "$W/state"
fi

world "The env file is checked and sourced through ONE descriptor, so \$PATH cannot substitute another"
mkdir -p "$W/pathdir"
echo 'GH_TOKEN=the-real-one' > "$W/myenv"; chmod 600 "$W/myenv"
printf 'GH_TOKEN=substituted\ntouch "%s/PWNED"\n' "$W" > "$W/pathdir/myenv"; chmod 666 "$W/pathdir/myenv"
( cd "$W" && env PATH="$W/bin:$W/pathdir:$PATH" FAKE_GH_DIR="$W" HIVE_RUNNER_NOW="$T" \
    HIVE_RUNNER_ENV=myenv HIVE_RUNNER_STATE_DIR="$W/state" HIVE_RUNNER_CALL_TIMEOUT=2 \
    "$BASH" "$SCRIPT" > "$W/out" 2> "$W/err" ) || true
check "a slash-less HIVE_RUNNER_ENV reads the file in the cwd, not the one on \$PATH" test ! -e "$W/PWNED"
check "and the tick gets on with its work" is "$(presses)" 1

world "A file this user cannot read is refused through fail, not a bare bash error"
for m in 000 100 200; do
  chmod "$m" "$W/env"; : > "$W/calls.log"; tick
  check "mode $m: refused with the remedy named" has "$W/state/indexer.log" "cannot be opened for reading by this user"
  check "mode $m: and nothing is pressed" is "$(presses)" 0
  later 600
done
chmod 600 "$W/env"
check "the refusals were counted, so a human is alerted" has "$W/alerts" "failures in a row"

world "Anything that is not a regular file at \$ENV_FILE is named as such, and never opened"
mkfifo "$W/fifoenv"
env PATH="$BINPATH" FAKE_GH_DIR="$W" HIVE_RUNNER_NOW="$T" HIVE_RUNNER_ENV="$W/fifoenv" \
    HIVE_RUNNER_STATE_DIR="$W/state" HIVE_RUNNER_CALL_TIMEOUT=2 \
    timeout 10 "$BASH" "$SCRIPT" > "$W/out" 2> "$W/err"; RC=$?
check "a FIFO is refused, and does not hang the tick on open" is "$RC" 1
check "the message says what is wrong with it" has "$W/state/indexer.log" "is not a regular file"
check "and nothing is pressed" is "$(presses)" 0
mkdir -p "$W/direnv"; later 600
env PATH="$BINPATH" FAKE_GH_DIR="$W" HIVE_RUNNER_NOW="$T" HIVE_RUNNER_ENV="$W/direnv" \
    HIVE_RUNNER_STATE_DIR="$W/state" HIVE_RUNNER_CALL_TIMEOUT=2 \
    timeout 10 "$BASH" "$SCRIPT" > "$W/out" 2> "$W/err" || true
check "a directory is refused the same way" has "$W/state/indexer.log" "is not a regular file"

world "A stale, unwritable state.tmp is cleared, never renamed over the live state"
# On the ACK path save_state is the tick's last act, so nothing repairs a bad write afterwards:
# this is where a dropped redirect status turns into the planted record BECOMING the live state.
tick                                      # press
id=$(st pending_id); finish "$id" 20 success; later 60
printf 'next_due=1\nfails=9\nsrtt_ms=999000\n' > "$W/state/state.tmp"; chmod 400 "$W/state/state.tmp"
tick                                      # the ACK, with the stale .tmp in the way
check "the ACK is recorded" is "$(st last_ack)" "$T"
check "the stale record did not become the state" is "$(st fails)" 0
check "the RTT learnt from this very ACK is in the state" is "$(st srtt_ms)" 20000
check "and no .tmp is left behind" test ! -e "$W/state/state.tmp"

world "An unwritable state on the ACK path says so instead of stalling silently"
tick                                      # press, so there is something in flight
id=$(st pending_id); finish "$id" 20 success; later 60
chmod 500 "$W/state"
tick
check "the ACK tick fails loudly" not is "$RC" 0
check "and cron is told why" has "$W/err" "cannot write"
chmod 700 "$W/state"

world "The withheld press reaches the operator's own alert channel, not only cron mail"
cycle 20
chmod 500 "$W/state"; T=$(st next_due); tick
check "HIVE_RUNNER_ALERT_CMD is invoked for this fault too" has "$W/alerts" "a press could not be recorded"
check "and cron's MAILTO gets it as well" has "$W/err" "a press could not be recorded"
chmod 700 "$W/state"

world "A lock that cannot be created is explained, not left to bash"
mkdir -p "$W/state"; chmod 500 "$W/state"
tick
check "it names the lock file and where to look" has "$W/err" "cannot create the lock file"
check "and says nothing raw about permissions" not has "$W/err" "Permission denied"
check "nothing is pressed" is "$(presses)" 0
chmod 700 "$W/state"

world "A log that cannot be written sends its lines to stderr rather than losing them"
cycle 20
chmod 400 "$W/state/indexer.log"; T=$(st next_due); tick
check "the press still happens" is "$(presses)" 2
check "and the line nobody could log is on stderr instead" has "$W/err" "sent: pressed 'Run workflow'"
check "with nothing raw about permissions alongside it" not has "$W/err" "Permission denied"
chmod 600 "$W/state/indexer.log"

world "The state files are never written through a name someone else planted"
echo "VICTIM" > "$W/victim"
cycle 20
ln -sf "$W/victim" "$W/state/state.probe"; ln -sf "$W/victim" "$W/state/state.tmp"
tick --dry-run
check "a dry run does not write through the planted .probe" is "$(cat "$W/victim")" "VICTIM"
later 60; tick
check "nor does a real press write through the planted .tmp" is "$(cat "$W/victim")" "VICTIM"

world "The alert command is not handed the token"
echo 'HTTP 401' > "$W/dispatch"
ALERT_CMD="printenv GH_TOKEN >> '$W/leak'" tick; later 120
ALERT_CMD="printenv GH_TOKEN >> '$W/leak'" tick; later 240
ALERT_CMD="printenv GH_TOKEN >> '$W/leak'" tick
check "the alert fired" has "$W/state/indexer.log" "ALERT: 3 failures in a row"
check "but GH_TOKEN was not in its environment" test ! -s "$W/leak"

world "A token file in a directory others can write is refused: a name there can be swapped under us"
mkdir -p "$W/open"; cp "$W/env" "$W/open/env"; chmod 600 "$W/open/env"; chmod 777 "$W/open"
env PATH="$BINPATH" FAKE_GH_DIR="$W" HIVE_RUNNER_NOW="$T" HIVE_RUNNER_ENV="$W/open/env" \
    HIVE_RUNNER_STATE_DIR="$W/state" HIVE_RUNNER_CALL_TIMEOUT=2 \
    "$BASH" "$SCRIPT" > "$W/out" 2> "$W/err" || true
check "the directory is named, with the fix" has "$W/state/indexer.log" "can be written by group or others"
check "and nothing is pressed" is "$(presses)" 0
chmod 700 "$W/open"; later 600
env PATH="$BINPATH" FAKE_GH_DIR="$W" HIVE_RUNNER_NOW="$T" HIVE_RUNNER_ENV="$W/open/env" \
    HIVE_RUNNER_STATE_DIR="$W/state" HIVE_RUNNER_CALL_TIMEOUT=2 \
    "$BASH" "$SCRIPT" > "$W/out" 2> "$W/err" || true
check "a private directory is fine" is "$(presses)" 1

world "The state directory is held to the same rule as the token file"
tick                                       # a healthy tick first, so the directory exists
chmod 777 "$W/state"; later 600; tick
# Stderr, not the log: the refusal must come BEFORE anything is written in the suspect directory,
# so there is deliberately nothing to log it with. (A symlinked log is the whole point.)
check "a world-writable state directory is refused" has "$W/err" "can be written by group or others"
check "and the refusal is not written into the suspect directory" not has "$W/state/indexer.log" "can be written by group or others"
check "and no second press goes out" is "$(presses)" 1
chmod 700 "$W/state"

world "A state file that is a directory is refused, not renamed into"
mkdir -p "$W/state/state"
tick
check "it says which name is wrong" has "$W/err" "is not a regular file"
check "and presses nothing, instead of pressing every minute" is "$(presses)" 0
rmdir "$W/state/state"

world "The token never rides out inside gh's own error text"
cat > "$W/bin/gh" <<EOS
#!/usr/bin/env bash
echo "error: proxy rejected request Authorization=Bearer \$GH_TOKEN" >&2
exit 1
EOS
chmod +x "$W/bin/gh"
echo 'GH_TOKEN=ghp_SECRET_abcdef1234567890' > "$W/env"; chmod 600 "$W/env"
tick
check "the failure is reported" has "$W/state/indexer.log" "fail #1"
check "but the token is masked in it" not has "$W/state/indexer.log" "ghp_SECRET_abcdef1234567890"
check "and the mask is visible, so nobody wonders what was there" has "$W/state/indexer.log" "***"
later 120; tick; later 240; tick
check "nor does it reach the alert channel" not has "$W/alerts" "ghp_SECRET_abcdef1234567890"

world "The lock is never handed to a child, which would wedge every later tick"
echo 'HTTP 401' > "$W/dispatch"            # three failures in a row, so the alert command runs
acmd="readlink -v /proc/self/fd/9 > '$W/childfd9' 2>&1; printenv GH_TOKEN >> '$W/childenv'; cat > /dev/null"
ALERT_CMD="$acmd" tick; later 120
ALERT_CMD="$acmd" tick; later 240
ALERT_CMD="$acmd" tick
check "the alert fired, so the child really ran" has "$W/state/indexer.log" "ALERT: 3 failures in a row"
check "the child has no fd 9 at all" not has "$W/childfd9" "lock"
check "and no GH_TOKEN either" test ! -s "$W/childenv"

world "The lock is not handed to gh either, only to the alert command"
cat > "$W/bin/gh" <<EOS
#!/usr/bin/env bash
{ echo ran; readlink -v /proc/self/fd/9; } > '$W/ghfd9' 2>&1
echo "error: nope" >&2
exit 1
EOS
chmod +x "$W/bin/gh"
tick
check "gh really ran" has "$W/ghfd9" "ran"
check "and it had no fd 9" not has "$W/ghfd9" "lock"

world "A token wrapped across two lines is still masked"
cat > "$W/bin/gh" <<EOS
#!/usr/bin/env bash
echo "error: proxy rejected request Authorization=Bearer \${GH_TOKEN:0:12}" >&2
echo "\${GH_TOKEN:12} (continued)" >&2
exit 1
EOS
chmod +x "$W/bin/gh"
echo 'GH_TOKEN=ghp_SECRET_abcdef1234567890' > "$W/env"; chmod 600 "$W/env"
tick; later 120; tick; later 240; tick
check "the pieces are not rejoined into the token in the log" not has "$W/state/indexer.log" "ghp_SECRET_a bcdef1234567890"
check "nor is the token itself there in any form" not has "$W/state/indexer.log" "bcdef1234567890"
check "nor does either reach the alert channel" not has "$W/alerts" "bcdef1234567890"

world "A world-writable state directory is refused BEFORE anything is written in it"
echo "please do not truncate me" > "$W/victim"
mkdir -p "$W/state"; chmod 777 "$W/state"
ln -s "$W/victim" "$W/state/lock"
tick
check "the directory is refused" has "$W/err" "can be written by group or others"
check "and the symlinked lock was never truncated" has "$W/victim" "please do not truncate me"
check "and nothing was appended into it either" not has "$W/victim" "hive-runner indexer"
check "and nothing is pressed" is "$(presses)" 0
rm -f "$W/state/lock"; chmod 700 "$W/state"

world "A parent directory others can write is refused too"
mkdir -p "$W/open/inner"; chmod 777 "$W/open"; chmod 700 "$W/open/inner"
STATE_DIR_OVERRIDE="$W/open/inner" tick
check "it names the parent, not just the leaf" has "$W/err" "is above"
check "and says how to fix it" has "$W/err" "chmod go-w"
check "and presses nothing" is "$(presses)" 0

world "gh.err is checked like every other name in the state directory"
mkdir -p "$W/state"; mkfifo "$W/state/gh.err"
tick
check "a FIFO there is refused, not opened" has "$W/err" "is not a regular file"
check "rather than wedging the tick while holding the lock" is "$(presses)" 0
rm -f "$W/state/gh.err"

world "A missing timeout is named like the other missing tools"
mkdir "$W/noto"; for t in date flock mkdir cat mv wc tr cut sh sed stat env; do ln -s "$(command -v "$t")" "$W/noto/$t"; done
cp "$W/bin/gh" "$W/noto/gh"; chmod +x "$W/noto/gh"
BINPATH="$W/noto"; tick
check "it says which tool and which package" has "$W/state/indexer.log" "timeout is not installed (package coreutils)"

echo
refused="$(cat "${WORLDS[@]/%//refused}" 2>/dev/null || true)"   # fake-curl refuses any call but the right one
check "every leaderboard read used the right address and flags" is "$refused" ""

echo
echo "$PASSED passed, $FAILED failed"
[ "$FAILED" = 0 ]
