#!/usr/bin/env bash
# Trigger the Hive Runner contest indexer from a machine we control, reliably.
#
# WHY THIS EXISTS
# The workflow asks GitHub for a run every 15 minutes (`schedule:`), but GitHub runs scheduled
# workflows best-effort and deprioritises low-activity free repos. Measured on 2026-12-10 over the
# previous 30 days: 88 runs, 8.1 hours apart on average, 25.6 hours at worst. A player posts a score
# and sees nothing for most of a day. `workflow_dispatch` (the "Run workflow" button) is
# user-initiated and is not throttled the same way, so pressing it from an always-on box gives a
# cadence we can rely on.
#
# HOW IT STAYS RELIABLE: TCP'S IDEAS, APPLIED TO ONE BUTTON
# Pressing the button is a request sent across a network that can lose it, so it is treated like one.
#   - Stop-and-wait: at most one press in flight. The next is sent only after the last one is
#     acknowledged, and never while any indexer run is queued or running ("carrier sense").
#   - ACK: a press counts as delivered only when its run appears and finishes successfully.
#     A run that fails is a NAK.
#   - Adaptive timeout: how long to wait for that ACK is learnt from real run times with TCP's
#     estimator (RFC 6298): EstimatedRTT, DevRTT, Timeout = EstimatedRTT + max(G, 4·DevRTT).
#   - Retransmission with exponential backoff: a lost or failed press is retried after 2, 4 and
#     8 minutes, then at the normal pace (HIVE_RUNNER_INTERVAL). It never retries faster than
#     that while things are broken, so GitHub is not hammered. It never waits longer either, so
#     the leaderboard is back within one interval of the fault ending. Checks on a press that is
#     late, or that could not be read, back off the same way.
#   - Karn's rule: a retransmitted press gives no RTT sample (we can't tell which press it answers).
#   - Give up loudly: after HIVE_RUNNER_ALERT_AFTER failures in a row a human is told, once,
#     and told again when it recovers. A short GitHub outage stays quiet (nobody here can fix
#     it), but a press still in flight after 3 hours means the leaderboard is dead: one alert.
#   - Keepalive: if GitHub switched the workflow off for inactivity, it is switched back on.
#   - AIMD (opt-in, HIVE_RUNNER_ADAPTIVE=1): new scores halve the gap to the next press, nothing new
#     adds 5 minutes, always within 5 to 20 minutes. It changes only when the next press goes out.
#
# INSTALL (any always-on Linux box with bash, coreutils (date, stat, timeout, mktemp, realpath),
# flock, env, sh, cron, gh and /proc, plus curl for the adaptive gap; no root needed). The token file
# and the state directory must be owned by this user (or root) and not writable by group or others, and so must every directory
# above them unless it is sticky like /tmp: a name in a directory someone else can write can be
# swapped under us, and so can a whole directory inside a parent someone else can write.
#
#   1. Create a fine-grained token at https://github.com/settings/personal-access-tokens
#      - Repository access: only hdev-core/hive-runner
#      - Permissions: Actions → Read and write. Nothing else.
#      - Set an expiry. When it lapses, this script alerts you rather than failing silently.
#
#   2. Put it somewhere only this user can read:
#        install -m 600 /dev/null ~/.hive-runner-indexer.env
#        echo 'GH_TOKEN=github_pat_...' > ~/.hive-runner-indexer.env
#      That mode is enforced, not advised: this file is sourced as code, so the script refuses to
#      run unless the file is a regular file owned by THIS user (the one whose crontab runs the
#      script) with no group or other bits at all. A root-provisioned secret is refused on
#      ownership: give it to the cron user, or put GH_TOKEN in the crontab instead, which skips
#      this file entirely.
#
#   3. Check it by hand first. This does every check but does not press the button:
#        /path/to/indexer-cron.sh --dry-run
#
#   4. crontab -e   (as that same ordinary user)
#        MAILTO=you@example.com
#        * * * * * /path/to/indexer-cron.sh
#
#      It wakes every minute but presses the button only every HIVE_RUNNER_INTERVAL seconds. Most
#      minutes it reads one small file and exits, with no network call. The one-minute tick is the
#      clock that lets it notice a lost press quickly. It prints nothing unless a human is needed,
#      so cron emails you exactly the alerts. Its own log is ~/.local/state/hive-runner/indexer.log;
#      `indexer-cron.sh --status` shows what it has learnt.
#
# SETTINGS (environment variables, all optional)
#   HIVE_RUNNER_REPO          hdev-core/hive-runner
#   HIVE_RUNNER_WORKFLOW      Contest indexer
#   HIVE_RUNNER_ENV           ~/.hive-runner-indexer.env     the file that sets GH_TOKEN
#   HIVE_RUNNER_STATE_DIR     ~/.local/state/hive-runner     log, state and lock live here
#   HIVE_RUNNER_INTERVAL      600   seconds between presses
#   HIVE_RUNNER_ALERT_AFTER   3     failures in a row before a human is told
#   HIVE_RUNNER_ALERT_CMD     (none) a second alert channel: a command that reads the message on
#                             stdin, e.g. `mail -s hive-runner you@example.com` or a curl to a bot.
#                             It gets 60 seconds, apart from the GitHub call limit below.
#   HIVE_RUNNER_CALL_TIMEOUT  30    seconds any single GitHub call may take
#   HIVE_RUNNER_ADAPTIVE      0     1 = adapt the gap between presses to player activity, 5 to 20
#                                   minutes (AIMD, below). HIVE_RUNNER_INTERVAL is then only the
#                                   starting gap, clamped to those 5 to 20 minutes. Costs one read of
#                                   the public leaderboard per press, with curl and without the token.
#
# USAGE   indexer-cron.sh             one tick (what cron runs)
#         indexer-cron.sh --dry-run   every check, but no press and no re-enable. It writes no state
#                                     and no log (its lines go to the screen), only the empty lock file.
#         indexer-cron.sh --status    what it knows: in-flight press, RTT estimate, timeout, failures

set -euo pipefail
umask 077   # the state, log and lock are this user's business only

REPO="${HIVE_RUNNER_REPO:-hdev-core/hive-runner}"
WORKFLOW="${HIVE_RUNNER_WORKFLOW:-Contest indexer}"
ENV_FILE="${HIVE_RUNNER_ENV:-$HOME/.hive-runner-indexer.env}"
STATE_DIR="${HIVE_RUNNER_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/hive-runner}"
INTERVAL="${HIVE_RUNNER_INTERVAL:-600}"
ALERT_AFTER="${HIVE_RUNNER_ALERT_AFTER:-3}"
ALERT_CMD="${HIVE_RUNNER_ALERT_CMD:-}"
CALL_TIMEOUT="${HIVE_RUNNER_CALL_TIMEOUT:-30}"
ADAPTIVE="${HIVE_RUNNER_ADAPTIVE:-0}"

# A typo in a setting must stop here with a clear message. Unchecked, "10m" would crash every
# tick, and a word would count as 0 and press every minute.
for setting in INTERVAL ALERT_AFTER CALL_TIMEOUT; do
  if ! [[ "${!setting}" =~ ^[1-9][0-9]*$ ]]; then
    echo "indexer-cron: HIVE_RUNNER_$setting must be a whole number, not '${!setting}'" >&2; exit 2
  fi
done
if [ "$INTERVAL" -lt 60 ]; then echo "indexer-cron: HIVE_RUNNER_INTERVAL must be at least 60 seconds" >&2; exit 2; fi
if [ "$ADAPTIVE" != 0 ] && [ "$ADAPTIVE" != 1 ]; then echo "indexer-cron: HIVE_RUNNER_ADAPTIVE must be 0 or 1, not '$ADAPTIVE'" >&2; exit 2; fi

# Timer bounds, in seconds. G is RFC 6298's clock granularity: we look once a minute, so a timeout
# finer than one tick means nothing. RTO_MAX is the workflow's own limit (timeout-minutes: 20).
G=60
RTO_INITIAL=300      # before the first real sample, wait 5 minutes for an ACK
RTO_MAX=1200
BACKOFF_MAX=$INTERVAL   # retries never wait longer than a normal press would
STUCK_AFTER=10800    # a press still in flight after 3 hours: the leaderboard is dead, tell a human
ALERT_TIMEOUT=60     # the alert command's own time limit, apart from CALL_TIMEOUT

# The adaptive gap between presses (HIVE_RUNNER_ADAPTIVE=1). clamp_gap is the one place these apply.
GAP_MIN=300          # 5 minutes: never press more often, however busy
GAP_MAX=1200         # 20 minutes: when quiet, a new score still shows within 20 minutes
GAP_STEP=300         # nothing new: add 5 minutes
BOARD_URL="https://raw.githubusercontent.com/$REPO/main/data/leaderboard.json"   # the file the game shows
BOARD_MAX=1048576    # read at most 1 MB of it: 6 weeks of 100 rows, all the indexer keeps, is about 0.1 MB

STATE_FILE="$STATE_DIR/state"
LOG_FILE="$STATE_DIR/indexer.log"
LOCK_FILE="$STATE_DIR/lock"
ERR_FILE="$STATE_DIR/gh.err"

export GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1   # gh must never wait for input or chat

case "${1:-}" in
  "")        MODE=tick ;;
  --dry-run) MODE=dry-run ;;
  --status)  MODE=status ;;
  *) echo "usage: indexer-cron.sh [--dry-run | --status]" >&2; exit 2 ;;
esac
if [ "$MODE" = dry-run ] && ! command -v mktemp >/dev/null 2>&1; then
  echo "hive-runner indexer: mktemp is not installed (package coreutils)" >&2; exit 1
fi
if [ "$MODE" = dry-run ]; then ERR_FILE="$(mktemp)"; trap 'rm -f "$ERR_FILE"' EXIT; fi   # a dry run leaves no trace

# --- state: survives between ticks in a small key=value file --------------------------------------
# Times are Unix seconds. RTT values are milliseconds, so the averages keep their fractions while
# using whole-number maths only (the same trick early TCP implementations used).
S_pending_since=0      # when the unacknowledged press was sent (0 = nothing in flight)
S_pending_id=0         # its run id, when gh reported it (0 = unknown: take the first new dispatch run)
S_retried=0            # 1 if that press is a retransmission (Karn's rule: no RTT sample)
S_srtt_ms=0            # EstimatedRTT (0 = no sample yet)
S_rttvar_ms=0          # DevRTT
S_rto=$RTO_INITIAL     # current timeout
S_next_due=0           # earliest time the next press may be sent
S_check_due=0          # while a press is in flight: earliest time to ask about it again (after a failed or late check)
S_press_after=0        # the newest run id seen just before the press: only a newer run can answer it
S_late_checks=0        # checks so far that found the press late (they back off like failures)
S_fails=0              # failures in a row
S_alerted=0            # 1 while a human has been told and it has not recovered yet
S_last_ack=0           # when a run was last acknowledged
S_last_success=0       # when an indexer run (ours or GitHub's) last finished successfully, as far as we know
S_busy_id=0            # with nothing of ours in flight: the run holding the line busy (0 = the line is free)
S_busy_since=0         # when the line became busy: the oldest waiting run's creation, at the latest our first sight
S_busy_checks=0        # checks so far that found the line busy (they back off like failures)
S_gap=0                # adaptive: seconds from one press to the next (0 = not learnt yet: start at HIVE_RUNNER_INTERVAL, clamped)
S_newest=0             # adaptive: the newest score time on the public leaderboard at the last read (0 = none seen)
KEYS="pending_since pending_id retried srtt_ms rttvar_ms rto next_due check_due press_after late_checks fails alerted last_ack last_success busy_id busy_since busy_checks gap newest"

load_state() {
  [ -f "$STATE_FILE" ] || return 0
  local k v
  while IFS='=' read -r k v; do
    case " $KEYS " in
      *" $k "*) if [[ "$v" =~ ^[0-9]+$ ]]; then printf -v "S_$k" '%s' "$v"; fi ;;
    esac
  done < "$STATE_FILE"
}

# Write the whole record to $1. The status is CAPTURED, not tested with `if !`: bash does not
# report a compound command's failed redirect through `!`, so the obvious spelling of this check
# is dead code (verified on bash 5.3). stderr is dropped so bash's own "Permission denied" does
# not land on top of the message the caller is about to give.
write_state_to() {
  local k var rc=0
  rm -f "$1" 2>/dev/null || true   # never write through a name someone else may have planted
  { for k in $KEYS; do var="S_$k"; echo "$k=${!var}"; done; } 2>/dev/null > "$1" || rc=$?
  return "$rc"
}

# Say it on stderr, every time, so cron mails it. save_state has seven callers and only the press
# consults its result; the other six can do nothing but abort the tick under `set -e`, silently,
# now that bash's own diagnostic is suppressed. The ACK path is one of them and is the common
# case — a full disk while a press is in flight must not be a quiet stall.
state_write_failed() {
  echo "hive-runner indexer: cannot write $STATE_FILE ($1). Check free space and the permissions on $STATE_DIR." >&2
}

save_state() {
  if [ "$MODE" = dry-run ]; then return 0; fi
  if ! write_state_to "$STATE_FILE.tmp"; then
    rm -f "$STATE_FILE.tmp" 2>/dev/null || true
    state_write_failed "the record could not be written"
    return 1
  fi
  # A rename is atomic: a crash never leaves half a state. It needs the directory, not the file.
  if ! mv -f "$STATE_FILE.tmp" "$STATE_FILE" 2>/dev/null; then
    rm -f "$STATE_FILE.tmp" 2>/dev/null || true
    state_write_failed "the record could not replace it"
    return 1
  fi
}

# Can this tick's state be written at all? A press that cannot be remembered is a press we send
# again: the next tick would load an empty state (nothing in flight, next_due 0) and press once a
# minute — 60 dispatches an hour — for as long as the disk stays full. So it is checked before
# pressing, not after. A dry run writes no state, so it rehearses the real thing on a throwaway
# name: the whole record, then the rename, then the cleanup. An empty file would prove nothing,
# because creating one still succeeds on a full disk, which is the fault being checked for.
state_writable() {
  if [ "$MODE" != dry-run ]; then save_state; return $?; fi
  if ! write_state_to "$STATE_FILE.tmp"; then rm -f "$STATE_FILE.tmp" 2>/dev/null || true; return 1; fi
  if ! mv -f "$STATE_FILE.tmp" "$STATE_FILE.probe" 2>/dev/null; then
    rm -f "$STATE_FILE.tmp" 2>/dev/null || true; return 1
  fi
  rm -f "$STATE_FILE.probe" 2>/dev/null || true
}

# --- output ----------------------------------------------------------------------------------------
log() {
  local line
  line="$(date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ)  $*"
  if [ "$MODE" = dry-run ]; then echo "$line"; return 0; fi   # a dry run leaves the log alone
  # If even the log cannot be written, the line goes to stderr instead of dying here or vanishing:
  # a refusal nobody can read is the same as no refusal. The order matters and is the same trap as in
  # write_state_to: stderr is redirected BEFORE the append, or bash's own "Permission denied" (with a
  # line number) lands on top of the line. It must stay a simple command: wrapped in braces, the
  # failure would not be reported at all and the fallback would be dead code.
  if ! echo "$line" 2>/dev/null >> "$LOG_FILE"; then echo "$line" >&2
  elif [ -t 1 ]; then echo "$line"; fi   # cron sees nothing: no tty
}

alert() {
  log "ALERT: $*"
  if [ "$MODE" = dry-run ]; then return 0; fi
  echo "hive-runner indexer: $*" >&2          # cron emails anything printed (set MAILTO)
  if [ -n "$ALERT_CMD" ]; then
    # 9>&-: an alert command that backgrounds anything would otherwise hold the lock and silently
    # stop every later tick. env -u is hygiene, not a boundary: the token is still in this process,
    # and an alert command running as this user could read the env file itself.
    if ! printf 'hive-runner indexer: %s\n' "$*" | timeout -k 5 "$ALERT_TIMEOUT" env -u GH_TOKEN sh -c "$ALERT_CMD" 9>&-; then
      log "warning: HIVE_RUNNER_ALERT_CMD failed"
    fi
  fi
}

hm() { printf '%dh %02dm' $(( $1 / 3600 )) $(( $1 % 3600 / 60 )); }   # 10860 -> 3h 01m

# Exponential backoff: wait 2, 4, 8 minutes after the 1st, 2nd, 3rd try, then BACKOFF_MAX each time.
backoff_wait() {
  local n=$1
  if [ "$n" -gt 6 ]; then n=6; fi
  n=$(( 60 << n )); if [ "$n" -gt "$BACKOFF_MAX" ]; then n=$BACKOFF_MAX; fi
  echo "$n"
}

# The gap from one press to the next: HIVE_RUNNER_INTERVAL, or with HIVE_RUNNER_ADAPTIVE=1 the learnt gap.
# Every use goes through clamp_gap, so no state value, however garbled, can move it outside 5 to 20 min.
clamp_gap() {
  local g=$1
  if [ "${#g}" -gt 9 ]; then g=$GAP_MAX; fi   # absurdly long: it would overflow the maths below
  g=$(( 10#$g ))                              # "0900" is 900, not an octal error
  if [ "$g" -lt "$GAP_MIN" ]; then g=$GAP_MIN; fi
  if [ "$g" -gt "$GAP_MAX" ]; then g=$GAP_MAX; fi
  echo "$g"
}
press_gap() {
  if [ "$ADAPTIVE" != 1 ]; then echo "$INTERVAL"; return 0; fi
  if [ "$S_gap" = 0 ]; then clamp_gap "$INTERVAL"; else clamp_gap "$S_gap"; fi
}

# AIMD, borrowed from TCP congestion control and mirrored. TCP halves its window on the urgent signal
# (a loss) and grows it one step on the calm one. Here the urgent signal is new scores (people are
# playing and waiting to see them), so the gap halves; nothing new adds 5 minutes. Runs after an ACK,
# once that ACK is saved: the gap is only advice, so nothing that goes wrong here may cost the ACK.
# The signal: the newest score time on the public leaderboard, the file the game shows. Nothing the
# presser already reads carries it (every run commits, because the checkpoint moves), so this is one
# extra read per press: raw.githubusercontent.com, not the API, without the token. That host caches
# for up to 5 minutes, so a new score may count one press late. "Could not tell" is not "nothing new":
# if the read fails, or holds no score time, the gap and the newest score time both stay as they were.
adapt() {
  local LC_ALL=C   # ${#body} must count bytes, like head -c: in UTF-8 it counts characters, and a cut body could pass
  local gap body newest="" known note why="" rc=0
  gap=$(press_gap)
  # head bounds what is ever held in memory: one byte past the limit is enough to know it is too big,
  # and closing the pipe stops the download.
  body="$(timeout -k 5 "$CALL_TIMEOUT" curl -fsS --max-time "$CALL_TIMEOUT" "$BOARD_URL" 2> "$ERR_FILE" | head -c $(( BOARD_MAX + 1 )))" || rc=$?
  if [ "${#body}" -gt "$BOARD_MAX" ]; then why="the answer is over $(( BOARD_MAX / 1048576 )) MB"
  elif [ "$rc" != 0 ]; then why="$(tr '\n' ' ' < "$ERR_FILE" | cut -c1-120)"; why="${why:-no answer within ${CALL_TIMEOUT}s}"
  elif [[ "$body" != *'"contests"'* ]]; then why="the answer is not a leaderboard"
  else
    newest="$(printf '%s' "$body" | grep -o '"ts": *[0-9]*' | tr -dc '0-9\n' | sort -n | tail -n 1 || true)"
    if ! [[ "$newest" =~ ^[0-9]{1,15}$ ]]; then why="it holds no score time"; fi
  fi
  if [ -n "$why" ]; then
    log "adaptive: could not tell from the public leaderboard ($why); the gap stays $(( gap / 60 )) min"
    return 0
  fi
  known=$S_newest; if [ "${#known}" -gt 15 ]; then known=0; fi   # absurdly long: bash can't compare it
  if [ "$known" != 0 ] && [ "$newest" -gt "$known" ]; then
    S_gap=$(clamp_gap $(( gap / 2 ))); note="new scores"
  else
    S_gap=$(clamp_gap $(( gap + GAP_STEP ))); note="nothing new"
  fi
  S_newest=$newest
  log "adaptive: $note on the leaderboard; the next press goes $(( S_gap / 60 )) min after the last"
}

secs() { printf '%d.%ds' $(( $1 / 1000 )) $(( $1 % 1000 / 100 )); }   # 21250 ms -> 21.2s

# A failed tick: count it, back off exponentially, tell a human once at the threshold, stop here.
fail() {
  local wait
  S_fails=$(( S_fails + 1 ))
  wait=$(backoff_wait "$S_fails")
  # A failed check on a press still in flight backs off the checks only; the press keeps its slot.
  if [ "$S_pending_since" != 0 ]; then S_check_due=$(( NOW + wait )); else S_next_due=$(( NOW + wait )); fi
  log "fail #$S_fails: $1; next try in $(( wait / 60 )) min"
  if [ "$S_fails" -ge "$ALERT_AFTER" ] && [ "$S_alerted" = 0 ]; then
    S_alerted=1
    alert "$S_fails failures in a row, so the leaderboard is not updating. Latest: $1"
  fi
  save_state
  exit 1
}

# A file is only as safe as the directory it sits in: anyone who can create names there can swap one
# under us between the check and the open. (Measured in review: a symlink flipped in that window ran
# attacker code 9 times in 40 ticks before the descriptor fix, and can still wedge a tick on a FIFO.)
# Owned by this user or by root, and not writable by group or others. Nothing else will do.
# One call has to run before the log, the lock and the state exist, because it is the directory
# holding all three that is under suspicion: fail() would write into it to complain about it.
refuse_early() { echo "hive-runner indexer: $1" >&2; exit 1; }

require_private_dir() {   # require_private_dir <dir> <what it holds> [early]
  local d="$1" what="$2" report=fail st owner mode p
  if [ "${3:-}" = early ]; then report=refuse_early; fi
  st="$(stat -L -c '%u %a' "$d" 2>/dev/null || true)"
  if [ -z "$st" ]; then "$report" "could not read the permissions of $d, which holds $what"; fi
  owner="${st%% *}"; mode="${st##* }"
  if ! [[ "$mode" =~ ^[0-7]+$ ]]; then "$report" "could not read the mode of $d ('$mode'), which holds $what"; fi
  if [ "$owner" != "$EUID" ] && [ "$owner" != 0 ]; then
    "$report" "$d holds $what but is owned by uid $owner, neither this user (uid $EUID) nor root; refusing to use it"
  fi
  if [ $(( 8#$mode & 8#022 )) -ne 0 ]; then
    "$report" "$d holds $what and can be written by group or others (mode $mode), so a name in it can be swapped under us; refusing to use it: chmod go-w $d"
  fi
  # And every directory above it. A parent that others can write is a parent in which this whole
  # directory can be renamed away and a prepared one put in its place, which defeats the check above.
  # The sticky bit is the exception, because it is precisely the rule that stops anyone removing a
  # name that is not theirs: /tmp is 1777 and safe, a plain 777 parent is not.
  p="$(realpath -e "$d" 2>/dev/null || echo "$d")"
  case "$p" in /*) ;; *) p="$PWD/$p" ;; esac
  while [ "$p" != / ]; do
    p="${p%/*}"; if [ -z "$p" ]; then p=/; fi
    st="$(stat -L -c '%u %a' "$p" 2>/dev/null || true)"
    if [ -z "$st" ]; then break; fi      # an ancestor we cannot read is one we cannot judge or fix
    mode="${st##* }"
    if ! [[ "$mode" =~ ^[0-7]+$ ]]; then break; fi
    if [ $(( 8#$mode & 8#022 )) -ne 0 ] && [ $(( 8#$mode & 8#1000 )) -eq 0 ]; then
      "$report" "$p is above $d, which holds $what, and can be written by group or others (mode $mode) without the sticky bit, so $d itself can be swapped under us; refusing to use it: chmod go-w $p"
    fi
  done
}

# --- talking to GitHub -----------------------------------------------------------------------------
# Every call has a deadline, so a hung network can never leave a stuck copy behind.
GH_OUT=""; GH_ERR=""; GH_RC=0
gh_call() {
  GH_RC=0
  GH_OUT="$(timeout -k 5 "$CALL_TIMEOUT" gh "$@" 2> "$ERR_FILE" 9>&-)" || GH_RC=$?   # 9>&-: never hand the lock to a child
  GH_ERR="$(cat "$ERR_FILE" 2>/dev/null || true)"
  # gh redacts its own messages, but a proxy or transport error can quote the Authorization header
  # back at us, and GH_ERR is interpolated into failures that reach the log and HIVE_RUNNER_ALERT_CMD.
  if [ -n "${GH_TOKEN:-}" ]; then GH_ERR="${GH_ERR//"$GH_TOKEN"/***}"; GH_OUT="${GH_OUT//"$GH_TOKEN"/***}"; fi
  # The literal is not enough. explain() joins these lines with spaces, so a token that gh wrapped
  # across two lines is reassembled AFTER the substitution above and rides out whole (measured in
  # review: "ghp_SECRET_a bcdef1234567890" in the log and in the alert). Match it whitespace-
  # insensitively as well, and mask anything else token-shaped in case the quoted token is not ours.
  if [ -n "${GH_TOKEN:-}" ]; then
    local tok_re
    tok_re="$(printf '%s' "$GH_TOKEN" | tr -cd 'A-Za-z0-9_' | sed 's/./&[[:space:]]*/g')"
    if [ -n "$tok_re" ]; then
      # -z: the whole text in one pattern space, so [[:space:]] matches the newline the wrap put
      # there. Per-line sed cannot see across it, which is exactly how the wrapped token got out.
      GH_ERR="$(printf '%s' "$GH_ERR" | sed -zE "s/$tok_re/***/g")"
      GH_OUT="$(printf '%s' "$GH_OUT" | sed -zE "s/$tok_re/***/g")"
    fi
  fi
  GH_ERR="$(printf '%s' "$GH_ERR" | sed -zE 's/(gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}/***/g')"
  GH_OUT="$(printf '%s' "$GH_OUT" | sed -zE 's/(gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}/***/g')"
  # gh's raw text held the token: empty the file rather than removing it, because the directory may
  # be read-only by then and a missing gh.err would make the next tick's own redirect fail.
  : 2>/dev/null > "$ERR_FILE" || true
  return "$GH_RC"
}

# Turn gh's error text into the likely cause and what to do about it.
explain() {
  local text="$GH_ERR $GH_OUT"
  if [ "$GH_RC" = 124 ] || [ "$GH_RC" = 137 ]; then echo "GitHub did not answer within ${CALL_TIMEOUT}s"; return 0; fi
  case "$text" in
    *"HTTP 401"*|*"Bad credentials"*)
      echo "the token was rejected (expired or revoked?); put a new one in $ENV_FILE" ;;
    *"HTTP 403"*|*"Resource not accessible"*|*"rate limit"*)
      echo "the token may not act on $REPO (it needs Actions: read and write), or GitHub is rate-limiting" ;;
    *"HTTP 404"*|*"Not Found"*|*"could not find"*|*"Could not resolve"*)
      echo "repo or workflow not found; check HIVE_RUNNER_REPO and HIVE_RUNNER_WORKFLOW" ;;
    *) echo "gh exited $GH_RC: $(printf '%s' "$text" | tr '\n' ' ' | cut -c1-200)" ;;
  esac
}

# Recent runs, newest first, one per line: id  event  status  conclusion  created  updated
RUNS=""; HAVE_RUNS=0
RUNS_JQ='.[] | [.databaseId, .event, .status, (if (.conclusion // "") == "" then "-" else .conclusion end), (.createdAt | fromdateiso8601), (.updatedAt | fromdateiso8601)] | @tsv'
get_runs() {
  if [ "$HAVE_RUNS" = 1 ]; then return 0; fi
  if ! gh_call run list --repo "$REPO" --workflow "$WORKFLOW" --limit 20 \
         --json databaseId,event,status,conclusion,createdAt,updatedAt --jq "$RUNS_JQ"; then
    fail "could not list runs: $(explain)"
  fi
  RUNS="$GH_OUT"; HAVE_RUNS=1
  # Remember the newest success. It is kept in state, so it is not lost when a long queue of
  # waiting runs pushes every finished run off this 20-run list.
  local id event status conclusion created updated
  while IFS=$'\t' read -r id event status conclusion created updated; do
    if [ "$conclusion" = success ] && [[ "$updated" =~ ^[0-9]+$ ]] && [ "$updated" -gt "$S_last_success" ]; then
      S_last_success=$updated
    fi
  done <<< "$RUNS"
}

# The run our in-flight press created: by id when gh told us, otherwise the newest workflow_dispatch
# run with an id above every run we could see before pressing. Run ids only grow, so a run that
# existed before the press (even one that finished a second earlier) can never be taken for its ACK.
find_pending_run() {
  R_id=""; R_status=""; R_conclusion=""; R_created=0; R_updated=0
  local id event status conclusion created updated
  while IFS=$'\t' read -r id event status conclusion created updated; do
    if [ -z "$id" ]; then continue; fi
    if { [ "$S_pending_id" != 0 ] && [ "$id" = "$S_pending_id" ]; } ||
       { [ "$S_pending_id" = 0 ] && [ "$event" = workflow_dispatch ] && [ "$id" -gt "$S_press_after" ]; }; then
      R_id=$id; R_status=$status; R_conclusion=$conclusion; R_created=$created; R_updated=$updated
      return 0
    fi
  done <<< "$RUNS"
}

# TCP's retransmission-timeout estimator (RFC 6298; Kurose & Ross §3.5.3), in whole milliseconds:
#   DevRTT       = 3/4 · DevRTT       + 1/4 · |EstimatedRTT − SampleRTT|     (β = 1/4)
#   EstimatedRTT = 7/8 · EstimatedRTT + 1/8 · SampleRTT                     (α = 1/8)
#   Timeout      = EstimatedRTT + max(G, 4 · DevRTT), at most RTO_MAX
# The first sample seeds EstimatedRTT = SampleRTT and DevRTT = SampleRTT / 2, as the RFC says.
update_rtt() {
  local sample=$(( $1 * 1000 )) diff spread
  if [ "$S_srtt_ms" = 0 ]; then
    S_srtt_ms=$sample; S_rttvar_ms=$(( sample / 2 ))
  else
    diff=$(( S_srtt_ms - sample )); if [ "$diff" -lt 0 ]; then diff=$(( -diff )); fi
    S_rttvar_ms=$(( (3 * S_rttvar_ms + diff) / 4 ))   # uses the old EstimatedRTT, as the RFC orders it
    S_srtt_ms=$(( (7 * S_srtt_ms + sample) / 8 ))
  fi
  spread=$(( 4 * S_rttvar_ms )); if [ "$spread" -lt $(( G * 1000 )) ]; then spread=$(( G * 1000 )); fi
  S_rto=$(( (S_srtt_ms + spread) / 1000 )); if [ "$S_rto" -gt "$RTO_MAX" ]; then S_rto=$RTO_MAX; fi
}

print_status() {
  local inflight="no" rtt="no sample yet" next="now" ack="never" success="none seen" alerted=""
  if [ "$S_pending_since" != 0 ]; then inflight="yes, sent $(( NOW - S_pending_since ))s ago"; fi
  if [ "$S_srtt_ms" != 0 ]; then rtt="$(secs "$S_srtt_ms"), DevRTT $(secs "$S_rttvar_ms")"; fi
  if [ "$S_next_due" -gt "$NOW" ]; then next="in $(( S_next_due - NOW ))s"; fi
  if [ "$S_last_ack" != 0 ]; then ack="$(( (NOW - S_last_ack) / 60 )) min ago"; fi
  if [ "$S_last_success" != 0 ]; then success="$(( (NOW - S_last_success) / 60 )) min ago"; fi
  if [ "$S_alerted" = 1 ]; then alerted=" (a human has been alerted)"; fi
  echo "repo            $REPO, workflow \"$WORKFLOW\""
  echo "press in flight $inflight"
  echo "EstimatedRTT    $rtt"
  echo "timeout         ${S_rto}s"
  echo "failures        $S_fails in a row$alerted"
  echo "next press      $next"
  if [ "$ADAPTIVE" = 1 ]; then echo "press gap       $(( $(press_gap) / 60 )) min (adaptive, 5 to 20)"; fi
  echo "last ACK        $ack"
  echo "last success    $success (any indexer run)"
  echo "log             $LOG_FILE"
}

# --- one tick --------------------------------------------------------------------------------------
if ! mkdir -p "$STATE_DIR" 2>/dev/null; then
  echo "hive-runner indexer: cannot create $STATE_DIR, so nothing can be recorded. Check free space and the permissions on its parent." >&2
  exit 1
fi
# This runs BEFORE the lock probe, the name checks and the first log line, because all three write
# into this directory: checking it afterwards would mean a world-writable directory had already had
# a symlinked lock truncated, or the refusal itself appended into a victim file, before we refused.
require_private_dir "$STATE_DIR" "the state, the log and the lock" early
# The state, the log and the lock all live here, and the log carries gh's error text. A directory
# others can write is one where any of those names can be a symlink to somewhere else by the time
# we write. None of these may be a directory either: renaming a file onto a directory name SUCCEEDS
# by moving it inside, which would leave save_state reporting success while the state never loads —
# the 60-presses-an-hour fault this script exists to avoid, silently.
for state_name in "$STATE_FILE" "$STATE_FILE.tmp" "$STATE_FILE.probe" "$LOG_FILE" "$LOG_FILE.1" "$LOCK_FILE" "$ERR_FILE"; do
  if [ -e "$state_name" ] && [ ! -f "$state_name" ]; then
    echo "hive-runner indexer: $state_name is not a regular file; refusing to use it." >&2
    exit 1
  fi
done
if ! command -v date >/dev/null 2>&1; then refuse_early "date is not installed (package coreutils)"; fi
NOW="${HIVE_RUNNER_NOW:-$(date -u +%s)}"   # HIVE_RUNNER_NOW lets the tests set the clock

if [ "$MODE" = status ]; then load_state; print_status; exit 0; fi

# 1. One copy at a time: if the previous tick is still busy (say a slow GitHub), this one leaves.
if ! command -v flock >/dev/null 2>&1; then load_state; fail "flock is not installed (package util-linux)"; fi
if ! command -v stat >/dev/null 2>&1; then load_state; fail "stat is not installed (package coreutils)"; fi
if ! command -v timeout >/dev/null 2>&1; then load_state; fail "timeout is not installed (package coreutils)"; fi
# `exec 9> "$LOCK_FILE" 2>/dev/null` would redirect THIS SHELL's stderr to /dev/null for the rest
# of the run — exec's redirections are the shell's own — and every later alert would vanish. So the
# file is tried with an ordinary append first, and exec runs only once that is known to work.
if ! : 2>/dev/null >> "$LOCK_FILE"; then
  echo "hive-runner indexer: cannot create the lock file $LOCK_FILE. Check free space and the permissions on $STATE_DIR." >&2
  exit 1
fi
exec 9> "$LOCK_FILE"
if ! flock -n 9; then log "skip: the previous tick is still running (lock held)"; exit 0; fi
load_state

# 2. The common case: nothing in flight and not due yet. No network, no log line, done.
if [ "$MODE" = tick ] && [ "$S_pending_since" = 0 ] && [ "$NOW" -lt "$S_next_due" ]; then exit 0; fi
# A press is in flight and the last check on it failed or found it late: back off, as for a failed press.
if [ "$MODE" = tick ] && [ "$S_pending_since" != 0 ] && [ "$NOW" -lt "$S_check_due" ]; then exit 0; fi

if [ "$MODE" = tick ] && [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt 1048576 ]; then mv -f "$LOG_FILE" "$LOG_FILE.1"; fi

# 3. Credentials and tools.
# The env file is sourced, so whatever is in it runs here as this user: anyone who can write it
# chooses what this script does, and anyone who can read it has the token. The header asks for
# `install -m 600`; this is what makes that instruction load-bearing rather than advisory.
#
# It is opened ONCE and every check is made on that descriptor, because checking a path and then
# sourcing the same path are two separate resolutions. Anyone who can create names in the file's
# directory can swap a symlink between the two (won in 10 of 40 ticks in review), and `.` searches
# $PATH for a name with no slash in it, which substitutes a different file with no race at all.
# /dev/fd/8 reopens the same inode, so a replaced path cannot be what gets executed.
case "$ENV_FILE" in */*) ;; *) ENV_FILE="./$ENV_FILE" ;; esac
if [ -e "$ENV_FILE" ] && [ ! -f "$ENV_FILE" ]; then
  # Never open a FIFO or a device here: it would block this tick and every later one behind the lock.
  fail "$ENV_FILE is not a regular file; refusing to source it"
fi
if [ -f "$ENV_FILE" ]; then
  env_dir="${ENV_FILE%/*}"; if [ -z "$env_dir" ]; then env_dir=/; fi   # no dirname dependency for this
  require_private_dir "$env_dir" "the token file"
  if ! exec 8< "$ENV_FILE"; then
    fail "$ENV_FILE cannot be opened for reading by this user; refusing to source it (chmod 600 $ENV_FILE)"
  fi
  if [ ! -e /proc/self/fd/8 ]; then
    exec 8<&-
    fail "could not inspect $ENV_FILE through /proc/self/fd (is /proc mounted?); refusing to source it"
  fi
  if [ ! -f /proc/self/fd/8 ]; then exec 8<&-; fail "$ENV_FILE is not a regular file; refusing to source it"; fi
  env_stat="$(stat -L -c '%a %u' /proc/self/fd/8 2>/dev/null || true)"
  if [ -z "$env_stat" ]; then exec 8<&-; fail "could not read the permissions of $ENV_FILE; refusing to source it"; fi
  env_mode="${env_stat%% *}"; env_owner="${env_stat##* }"
  if ! [[ "$env_mode" =~ ^[0-7]+$ ]]; then exec 8<&-; fail "could not read the mode of $ENV_FILE ('$env_mode'); refusing to source it"; fi
  if [ "$env_owner" != "$EUID" ]; then
    exec 8<&-
    fail "$ENV_FILE is owned by uid $env_owner, not by this user (uid $EUID); refusing to source it"
  fi
  if [ $(( 8#$env_mode & 8#077 )) -ne 0 ]; then
    exec 8<&-
    fail "$ENV_FILE is readable or writable by group or others (mode $env_mode), and it is sourced as code; refusing to source it: chmod 600 $ENV_FILE"
  fi
  # shellcheck disable=SC1090,SC1091
  . /dev/fd/8
  exec 8<&-
fi
if [ -z "${GH_TOKEN:-}" ]; then fail "GH_TOKEN is not set; put it in $ENV_FILE (see this script's header)"; fi
export GH_TOKEN
if ! command -v gh >/dev/null 2>&1; then fail "gh is not installed: https://cli.github.com"; fi

# 4. A press is in flight: wait for its ACK (stop-and-wait), or declare it lost after the timeout.
if [ "$S_pending_since" != 0 ]; then
  get_runs
  find_pending_run
  waited=$(( NOW - S_pending_since ))
  if [ -z "$R_id" ]; then
    if [ "$waited" -le "$S_rto" ]; then
      if [ "$MODE" = dry-run ]; then log "dry-run: the last press is still waiting for its run (${waited}s)"; fi
      exit 0
    fi
    # Timeout and no run at all: the press was lost. Double the timer (RFC 6298 §5.5) and retransmit.
    lost_after=$S_rto
    S_pending_since=0; S_pending_id=0; S_retried=1
    S_rto=$(( S_rto * 2 )); if [ "$S_rto" -gt "$RTO_MAX" ]; then S_rto=$RTO_MAX; fi
    fail "lost: no run appeared within ${lost_after}s of the press; will press again"
  elif [ "$R_status" != completed ]; then
    if [ "$waited" -gt "$S_rto" ]; then
      # Late. Ask again less and less often, as after a failed check: a run stuck for hours would
      # otherwise cost a GitHub call every minute. A late run is not a failure, so nothing is counted.
      S_late_checks=$(( S_late_checks + 1 ))
      wait=$(backoff_wait "$S_late_checks")
      S_check_due=$(( NOW + wait ))
      log "late: run $R_id is still $R_status after ${waited}s (timeout ${S_rto}s); next check in $(( wait / 60 )) min"
      # A short GitHub outage stays quiet: nobody here can fix it. But carrier sense keeps a stuck
      # run in place forever, so after STUCK_AFTER the leaderboard is dead and a human is told, once.
      if [ "$waited" -ge "$STUCK_AFTER" ] && [ "$S_alerted" = 0 ]; then
        S_alerted=1
        alert "stuck: run $R_id has been $R_status for $(hm "$waited"), so the leaderboard is not updating (https://github.com/$REPO/actions/runs/$R_id). If GitHub is not having an outage (https://www.githubstatus.com), cancel that run so a new press can go out."
      fi
      save_state
    fi
    exit 0   # alive but not finished: pressing again would only queue a duplicate
  elif [ "$R_conclusion" = success ]; then
    took=$(( R_updated - R_created ))
    if [ "$S_retried" = 1 ]; then
      note="no RTT sample (Karn's rule: it answers a retransmitted press)"
    else
      if [ "$took" -gt 0 ]; then update_rtt "$took"; fi
      note="EstimatedRTT $(secs "$S_srtt_ms"), DevRTT $(secs "$S_rttvar_ms"), timeout now ${S_rto}s"
    fi
    log "ack: run $R_id finished in ${took}s; $note"
    if [ "$S_alerted" = 1 ]; then
      if [ "$S_fails" -gt 0 ]; then alert "recovered: run $R_id finished fine after $S_fails failure(s) in a row"
      else alert "recovered: run $R_id finished fine after $(hm "$waited") in flight"; fi
    fi
    pressed_at=$S_pending_since
    S_fails=0; S_alerted=0; S_retried=0; S_pending_since=0; S_pending_id=0; S_last_ack=$NOW
    save_state   # the ACK is on disk before anything optional runs
    if [ "$ADAPTIVE" = 1 ]; then adapt; S_next_due=$(( pressed_at + $(press_gap) )); save_state; fi
  else
    S_pending_since=0; S_pending_id=0
    fail "nak: run $R_id ended '$R_conclusion' (https://github.com/$REPO/actions/runs/$R_id)"
  fi
fi

if [ "$MODE" = tick ] && [ "$NOW" -lt "$S_next_due" ]; then exit 0; fi

# 5. Keepalive. GitHub switches workflows off after 60 days without repo activity, the way an idle
#    TCP connection gets dropped. Nobody chose that, so switch it back on and say so. If a person
#    disabled it, leave it off: that was a decision.
if ! gh_call workflow list --all --repo "$REPO" --json name,state --jq '.[] | [.name, .state] | @tsv'; then
  fail "could not read the workflow's state: $(explain)"
fi
wf_state=missing
while IFS=$'\t' read -r name state; do
  if [ "$name" = "$WORKFLOW" ]; then wf_state=$state; fi
done <<< "$GH_OUT"
case "$wf_state" in
  active) ;;
  disabled_inactivity)
    if [ "$MODE" = dry-run ]; then
      log "dry-run: would re-enable '$WORKFLOW' (GitHub disabled it for inactivity)"
    elif gh_call workflow enable "$WORKFLOW" --repo "$REPO"; then
      alert "re-enabled '$WORKFLOW': GitHub had disabled it after 60 days without repo activity"
    else
      fail "could not re-enable '$WORKFLOW': $(explain)"
    fi ;;
  disabled_manually)
    log "skip: '$WORKFLOW' was disabled by a person on GitHub; leaving it off"
    S_next_due=$(( NOW + INTERVAL )); save_state; exit 0 ;;
  missing) fail "no workflow named '$WORKFLOW' in $REPO" ;;
  *) fail "workflow '$WORKFLOW' is '$wf_state' on GitHub" ;;
esac

# 6. Carrier sense: listen before talking. Any run still queued or running (ours or GitHub's own
#    schedule) means the line is busy. That is not our failure, so nothing is counted, but it is
#    watched like a late run: checks back off (2, 4, 8 min, then every BACKOFF_MAX). The backoff is a
#    deliberate trade: once the line frees, the press can go out up to BACKOFF_MAX (one interval)
#    late, in exchange for 6 checks an hour instead of 60 while the line is jammed.
#    The alert is keyed to staleness, not to which run holds the line: one alert when no indexer run
#    has finished successfully for STUCK_AFTER and the line is still busy. GitHub queues each new
#    scheduled run behind a stuck one (concurrency group, no cancel), so the newest waiting run keeps
#    changing; a clock per run would restart with each and never fire. A run that does succeed in
#    between resets the clock, because then the leaderboard did update. With no success on record,
#    the clock starts when the oldest waiting run was created, not when this script first looked.
#    Nothing here touches a press in flight: this step is only reached when none is.
get_runs
busy_id=""; busy_event=""; busy_status=""; waiting=0; oldest_created=$NOW
while IFS=$'\t' read -r id event status _ created _; do   # newest first
  if [ -z "$id" ] || [ "$status" = completed ]; then continue; fi
  waiting=$(( waiting + 1 ))
  if [[ "$created" =~ ^[0-9]+$ ]] && [ "$created" -lt "$oldest_created" ]; then oldest_created=$created; fi
  # The run holding the line is the one running; failing that, the oldest one waiting. Reading
  # newest first, each older run replaces the last, until a running one is found and kept.
  if [ "$busy_status" != in_progress ]; then busy_id=$id; busy_event=$event; busy_status=$status; fi
done <<< "$RUNS"
if [ -n "$busy_id" ]; then
  if [ "$S_busy_id" = 0 ]; then S_busy_since=$oldest_created; S_busy_checks=0; fi   # a new busy spell
  S_busy_id=$busy_id
  S_busy_checks=$(( S_busy_checks + 1 ))
  wait=$(backoff_wait "$S_busy_checks")
  S_next_due=$(( NOW + wait ))
  behind=""; if [ "$waiting" -gt 1 ]; then behind=", $(( waiting - 1 )) more waiting behind it"; fi
  log "skip: run $busy_id ($busy_event) is $busy_status$behind, the line is busy; next check in $(( wait / 60 )) min"
  stale_from=$S_last_success; if [ "$stale_from" = 0 ]; then stale_from=$S_busy_since; fi
  stale_for=$(( NOW - stale_from ))
  if [ "$stale_for" -ge "$STUCK_AFTER" ] && [ "$S_alerted" = 0 ]; then
    S_alerted=1
    since="no indexer run has finished successfully for $(hm "$stale_for")"
    if [ "$S_last_success" = 0 ]; then since="the line has been busy for $(hm "$stale_for") with no successful run seen"; fi
    alert "stuck: $since, and run $busy_id ($busy_event) is $busy_status$behind, so no press can go out and the leaderboard is not updating (https://github.com/$REPO/actions/runs/$busy_id). If GitHub is not having an outage (https://www.githubstatus.com), cancel that run."
  fi
  save_state
  exit 0
fi
if [ "$S_busy_id" != 0 ]; then
  # An alert raised by failures is answered by the next ACK instead.
  if [ "$S_alerted" = 1 ] && [ "$S_fails" = 0 ]; then
    alert "recovered: the line is free again after $(hm $(( NOW - S_busy_since ))) busy (run $S_busy_id was holding it last)"
    S_alerted=0
  fi
  S_busy_id=0; S_busy_since=0; S_busy_checks=0
fi

# 7. Send: press the button, and wait for the ACK on later ticks.
# Prove first that the press can be remembered: an unrecorded press is repeated by every tick that
# follows, and 60 presses an hour is a worse fault than no press at all.
if ! state_writable; then
  if [ "$MODE" = dry-run ]; then
    log "dry-run: every other check passed, but $STATE_FILE cannot be written, so it would NOT press"
    exit 1
  fi
  # Nothing here can be said "once": remembering that it was already said needs the very file that
  # is broken. So it repeats every tick, through alert() rather than a bare echo — an operator who
  # set HIVE_RUNNER_ALERT_CMD did so precisely to not depend on cron mail, and this is the fault
  # this guard exists for.
  alert "cannot write $STATE_FILE, so a press could not be recorded and would repeat every minute. Not pressing. Check free space and the permissions on $STATE_DIR."
  exit 1
fi
if [ "$MODE" = dry-run ]; then log "dry-run: every check passed; would press 'Run workflow' on $REPO"; exit 0; fi
press_after=0   # the newest run that exists before this press; only a newer one can be its ACK
while IFS=$'\t' read -r id _; do
  if [[ "$id" =~ ^[0-9]+$ ]] && [ "$id" -gt "$press_after" ]; then press_after=$id; fi
done <<< "$RUNS"
if ! gh_call workflow run "$WORKFLOW" --repo "$REPO"; then fail "could not press 'Run workflow': $(explain)"; fi
run_id=0
if [[ "$GH_OUT $GH_ERR" =~ /actions/runs/([0-9]+) ]]; then run_id="${BASH_REMATCH[1]}"; fi
S_pending_since=$NOW; S_pending_id=$run_id; S_next_due=$(( NOW + $(press_gap) )); S_check_due=0
S_press_after=$press_after; S_late_checks=0
label="run id not reported, will take the first dispatch run newer than run $press_after"; if [ "$run_id" != 0 ]; then label="run $run_id"; fi
log "sent: pressed 'Run workflow' ($label); waiting for its ACK, timeout ${S_rto}s"
if ! save_state; then
  alert "pressed 'Run workflow' but could not record it, so the next tick will not know about that press and may send another. Check free space and the permissions on $STATE_DIR."
  exit 1
fi
