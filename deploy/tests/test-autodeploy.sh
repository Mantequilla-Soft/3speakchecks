#!/usr/bin/env bash
# Tests for checker-autodeploy (the pull tick), run against a sandbox: a throwaway git
# origin standing in for github.com (url.insteadOf), a checkout of it, and stubs for
# checker-deploy (which it calls), the GitHub API and the canary (curl), runuser and
# systemctl. Real git, node and flock.
# The script under test is a copy whose paths are rewritten into the sandbox; the copy is
# checked for leftover real paths before anything runs.
#
#   bash test-autodeploy.sh          all cases
#   bash test-autodeploy.sh canary   only cases whose name contains "canary"
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
SRC="${AUTODEPLOY_SCRIPT:-$HERE/../checker-autodeploy}"
ONLY="${1:-}"
ROOT=$(mktemp -d); trap 'rm -rf "$ROOT"' EXIT
GIT_ID=(-c user.name=tibfox -c user.email=tibfox@gmail.com)
REAL_PATH="$PATH"
GH_URL=https://github.com/Mantequilla-Soft/3speakchecks.git

patch_script() {
  local s
  s=$(sed \
    -e "s|^CONF=.*|CONF=$SB/checker-deploy.conf|" \
    -e "s|^STATE_DIR=.*|STATE_DIR=$SB/state|" \
    -e "s|^LOG=.*|LOG=$SB/deploy.log|" \
    -e "s|^LOCK=.*|LOCK=$SB/auto.lock|" \
    -e "s|^DEPLOY=.*|DEPLOY=$SB/checker-deploy|" \
    -e "s|^SYS_PATH=.*|SYS_PATH=$SB/bin:$REAL_PATH|" \
    "$SRC")
  if grep -nE '/etc/|/var/|/run/|/mnt/|/opt/|/usr/local/sbin/checker-deploy' <<<"$s" | grep -vE '^[0-9]+:(#|SYS_PATH=)'; then
    echo "the patched script still references real paths (above); update patch_script"; exit 1
  fi
  printf '%s\n' "$s" > "$SB/auto"; chmod +x "$SB/auto"
}

stub() {   # name path: a logging stub with $SB baked in
  { echo '#!/usr/bin/env bash'; echo "SB=$SB"; cat; } > "$2"
  chmod +x "$2"
}

make_stubs() {
  stub runuser "$SB/bin/runuser" <<'EOF'
[ "$1" = -u ] && shift 2
[ "$1" = -- ] && shift
exec "$@"
EOF
  stub systemctl "$SB/bin/systemctl" <<<'exit 0'
  # checker-deploy: logged; ctl/deploy_rc sets its exit code; on success it fast-forwards
  # the checkout like the real one does.
  stub checker-deploy "$SB/checker-deploy" <<'EOF'
echo "checker-deploy $*" >> "$SB/calls.log"
rc=$(cat "$SB/ctl/deploy_rc" 2>/dev/null || echo 0)
if [ "$rc" = 0 ]; then git -C "$SB/repo" merge -q --ff-only "$2"; else echo "2026-01-01T00:00:00Z [test deploy x] FAILED: smoke /feeds/new -> 500" >&2; fi
exit "$rc"
EOF
  # curl: the GitHub API answers from ctl/tests.<sha> (success|failure|pending|none|
  # cancelled|pr-only), the canary from ctl/canary (a JSON body), a webhook (-K) is logged.
  stub curl "$SB/bin/curl" <<'EOF'
url=; kfile=; data=
while [ $# -gt 0 ]; do
  case "$1" in -K) kfile=$2; shift ;; -d) data=$2; shift ;; -o|--max-time|-H|-w) shift ;; http*) url=$1 ;; esac; shift
done
if [ -n "$kfile" ]; then echo "webhook $(cat "$kfile") $data" >> "$SB/calls.log"; exit 0; fi
case "$url" in
  https://api.github.com/repos/Mantequilla-Soft/3speakchecks/actions/workflows/tests.yml/runs\?head_sha=*)
    sha=${url#*head_sha=}; sha=${sha%%&*}
    echo "api $sha" >> "$SB/calls.log"
    [ -f "$SB/ctl/api_fail" ] && exit 22
    st=$(cat "$SB/ctl/tests.$sha" 2>/dev/null || echo none)
    run() { printf '{"head_sha":"%s","event":"%s","head_branch":"main","status":"%s","conclusion":%s}' "$sha" "$1" "$2" "$3"; }
    case "$st" in
      none) r= ;;
      success) r=$(run push completed '"success"') ;;
      failure) r=$(run push completed '"failure"') ;;
      cancelled) r=$(run push completed '"cancelled"') ;;
      pending) r=$(run push in_progress null) ;;
      pr-only) r=$(run pull_request completed '"success"') ;;
    esac
    printf '{"total_count":1,"workflow_runs":[%s]}' "$r"; exit 0 ;;
  */health/latency)
    echo "canary" >> "$SB/calls.log"
    [ -f "$SB/ctl/canary" ] || exit 7
    cat "$SB/ctl/canary"; exit 0 ;;
esac
echo "unexpected curl $url" >> "$SB/calls.log"; exit 6
EOF
}

commit() {   # dir message [file content]...
  local d=$1 m=$2; shift 2
  while [ $# -gt 1 ]; do mkdir -p "$d/$(dirname "$1")"; printf '%s\n' "$2" > "$d/$1"; git -C "$d" add "$1"; shift 2; done
  git -C "$d" "${GIT_ID[@]}" commit -q -m "$m"
  git -C "$d" rev-parse HEAD
}

setup() {   # fresh sandbox: origin with 1 commit, checkout at it; $1 = canary origin or ''
  SB=$(mktemp -d "$ROOT/sb.XXXX")
  mkdir -p "$SB/bin" "$SB/nodebin" "$SB/ctl" "$SB/state"
  # node alone in its own folder: NODE_BIN goes first on PATH, and node's real folder
  # (e.g. /usr/bin) would hide the stubs.
  ln -s "$(command -v node)" "$SB/nodebin/node"
  git init -q -b main "$SB/work"
  BASE=$(commit "$SB/work" base server.js 'console.log(1)')
  git clone -q --bare "$SB/work" "$SB/origin.git"
  git -C "$SB/work" remote add origin "$SB/origin.git"
  git clone -q "$SB/origin.git" "$SB/repo"
  # The checkout's origin reads as GitHub (the script checks it); git fetches the sandbox.
  git -C "$SB/repo" remote set-url origin "$GH_URL"
  git -C "$SB/repo" config "url.$SB/origin.git.insteadOf" "$GH_URL"
  cat > "$SB/checker-deploy.conf" <<EOF
NAME=test
REPO=$SB/repo
UNIT=test-checker
RUN_AS=$(id -un)
NODE_BIN=$SB/nodebin
PORT=3131
EXPECT_PRIMARY=true
CANARY_URL=${1:-}
EOF
  make_stubs; patch_script
}
push() { git -C "$SB/work" push -q origin main; }
tick() { OUT=$("$SB/auto" "$@" 2>&1); RC=$?; }
head_of() { git -C "$SB/repo" rev-parse HEAD; }
calls() { cat "$SB/calls.log" 2>/dev/null; }
reset_calls() { : > "$SB/calls.log"; }
tests_are() { echo "$2" > "$SB/ctl/tests.$1"; }
canary_runs() {   # commit uptime_s [ok]
  printf '{"ok":%s,"instance":"us","primary":false,"db_ms":1,"commit":"%s","uptime_s":%s}' "${3:-true}" "$1" "$2" > "$SB/ctl/canary"
}
want() { [ -z "$ONLY" ] || [[ "$1" == *"$ONLY"* ]]; }

if want nothing; then t nothing-new; setup
  tick
  assert_eq "$RC" 0 "tick ok"
  assert_not_contains "$(calls)" "api" "no API call when main has nothing new"
  assert_not_contains "$(calls)" "checker-deploy" "no deploy"
fi

if want happy; then t happy; setup
  NEW=$(commit "$SB/work" "feat: two" server.js 'console.log(2)'); push; tests_are "$NEW" success
  tick
  assert_eq "$RC" 0 "tick ok"
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "deploys exactly the main tip"
  assert_eq "$(head_of)" "$NEW" "checkout at the new commit"
  assert_contains "$(cat "$SB/deploy.log")" "deploying ${NEW:0:8} (feat: two)" "logged with the title"
  reset_calls; tick
  assert_not_contains "$(calls)" "checker-deploy" "the next tick does nothing"
  assert_not_contains "$(calls)" "api" "and asks no API"
fi

if want tip; then t tip-only; setup
  A=$(commit "$SB/work" a server.js 'console.log(2)'); B=$(commit "$SB/work" b server.js 'console.log(3)'); push
  tests_are "$A" success; tests_are "$B" success
  tick
  assert_contains "$(calls)" "checker-deploy deploy $B" "the newest commit is deployed"
  assert_not_contains "$(calls)" "checker-deploy deploy $A" "not the one before it"
fi

if want tests; then t tests-pending; setup
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" pending
  tick; tick
  assert_not_contains "$(calls)" "checker-deploy" "no deploy while Tests run"
  assert_eq "$(grep -c 'waiting for Tests' "$SB/deploy.log")" 1 "said once, not every tick"
  tests_are "$NEW" success; tick
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "deploys once Tests passed"
fi

if want tests; then t tests-none; setup
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push
  tick
  assert_not_contains "$(calls)" "checker-deploy" "no Tests run yet: no deploy"
  assert_contains "$(cat "$SB/deploy.log")" "waiting for Tests" "waits"
fi

if want tests; then t tests-pr-run-does-not-count; setup
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" pr-only
  tick
  assert_not_contains "$(calls)" "checker-deploy" "a pull_request run of the same commit is not enough"
fi

if want tests; then t tests-failed; setup
  echo /dev/null > "$SB/hookfile"
  NEW=$(commit "$SB/work" "feat: bad" server.js 'console.log(2)'); push; tests_are "$NEW" failure
  tick
  assert_not_contains "$(calls)" "checker-deploy" "no deploy when Tests failed"
  assert_contains "$(cat "$SB/deploy.log")" "Tests failure" "logged"
  reset_calls; tick
  assert_not_contains "$(calls)" "api" "a failed result is not asked again on every tick"
  # 15 minutes later (someone may have re-run it):
  sed -i -E 's/ [0-9]+$/ 1/' "$SB/state/tests"; tests_are "$NEW" success
  tick
  assert_contains "$(calls)" "api $NEW" "asked again after a while"
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "a re-run that passed deploys"
fi

if want tests; then t tests-cancelled-then-newer; setup
  A=$(commit "$SB/work" a server.js 'console.log(2)'); push; tests_are "$A" cancelled
  tick
  assert_not_contains "$(calls)" "checker-deploy" "cancelled Tests: no deploy"
  B=$(commit "$SB/work" b server.js 'console.log(3)'); push; tests_are "$B" success
  tick
  assert_contains "$(calls)" "checker-deploy deploy $B" "the newer commit deploys"
fi

if want api; then t api-down; setup
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" success
  touch "$SB/ctl/api_fail"
  tick; tick
  assert_eq "$RC" 0 "tick still exits 0 (the timer keeps going)"
  assert_not_contains "$(calls)" "checker-deploy" "no deploy without a Tests answer"
  assert_eq "$(grep -c 'GitHub API not readable' "$SB/deploy.log")" 1 "said once"
  rm "$SB/ctl/api_fail"; tick
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "deploys when the API answers again"
fi

if want failed; then t deploy-failed; setup
  printf 'https://discord.test/api/webhooks/1/abc\n' > "$SB/hook"; chmod 600 "$SB/hook"
  echo "NOTIFY_WEBHOOK_FILE=$SB/hook" >> "$SB/checker-deploy.conf"
  NEW=$(commit "$SB/work" "feat: boom" server.js 'console.log(2)'); push; tests_are "$NEW" success
  echo 1 > "$SB/ctl/deploy_rc"
  tick
  assert_eq "$RC" 0 "tick exits 0"
  assert_eq "$(cat "$SB/state/failed")" "$NEW" "the failed commit is recorded"
  assert_contains "$(calls)" "webhook url = \"https://discord.test/api/webhooks/1/abc\"" "webhook URL passed through a config, not argv"
  assert_contains "$(calls)" "deploy of ${NEW:0:8} FAILED (feat: boom)" "the message names the commit"
  assert_contains "$(calls)" "smoke /feeds/new" "and the reason"
  reset_calls; tick
  assert_not_contains "$(calls)" "checker-deploy" "a failed commit is not tried again"
  "$SB/auto" retry >/dev/null 2>&1; echo 0 > "$SB/ctl/deploy_rc"; tick
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "retry tries it again"
  assert_no_file "$SB/state/failed" "and clears the failure"
  assert_contains "$(calls)" "deployed ${NEW:0:8}" "success message"
fi

if want failed; then t deploy-failed-newer-commit; setup
  A=$(commit "$SB/work" a server.js 'console.log(2)'); push; tests_are "$A" success
  echo 1 > "$SB/ctl/deploy_rc"; tick
  echo 0 > "$SB/ctl/deploy_rc"
  B=$(commit "$SB/work" b server.js 'console.log(3)'); push; tests_are "$B" success
  reset_calls; tick
  assert_contains "$(calls)" "checker-deploy deploy $B" "a newer commit is deployed after a failure"
fi

if want lock; then t deploy-lock-busy; setup
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" success
  echo 3 > "$SB/ctl/deploy_rc"; tick
  assert_no_file "$SB/state/failed" "a busy lock is not a failure"
  echo 0 > "$SB/ctl/deploy_rc"; reset_calls; tick
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "tried again next tick"
fi

if want canary; then t canary-waits; setup https://canary.test
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" success
  canary_runs "$BASE" 5000
  tick; tick
  assert_not_contains "$(calls)" "checker-deploy" "no deploy while the canary runs the old commit"
  assert_eq "$(grep -c "runs ${BASE:0:8}, not ${NEW:0:8}" "$SB/deploy.log")" 1 "the reason, said once"
  assert_eq "$(grep -c "api $NEW" "$SB/calls.log")" 1 "Tests asked once, then cached"
  canary_runs "$NEW" 20; tick
  assert_not_contains "$(calls)" "checker-deploy" "not while the canary has run it only 20 s"
  canary_runs "$NEW" 20 false; tick
  assert_not_contains "$(calls)" "checker-deploy" "not while the canary reports ok:false"
  canary_runs "$NEW" 200; tick
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "deploys once the canary has run it 180 s"
  assert_no_file "$SB/state/canary_since" "wait state cleared"
fi

if want canary; then t canary-newer; setup https://canary.test
  A=$(commit "$SB/work" a server.js 'console.log(2)'); push; tests_are "$A" success
  git -C "$SB/repo" fetch -q origin
  B=$(commit "$SB/work" b server.js 'console.log(3)'); git -C "$SB/work" push -q origin "$B:refs/heads/next"
  git -C "$SB/repo" fetch -q origin next
  canary_runs "$B" 900
  tick
  assert_contains "$(calls)" "checker-deploy deploy $A" "a canary on a newer commit that contains it counts"
fi

if want canary; then t canary-unrelated; setup https://canary.test
  A=$(commit "$SB/work" a server.js 'console.log(2)'); push; tests_are "$A" success
  canary_runs 0123456789abcdef0123456789abcdef01234567 900
  tick
  assert_not_contains "$(calls)" "checker-deploy" "a commit this box does not know does not count"
fi

if want canary; then t canary-no-commit-field; setup https://canary.test
  A=$(commit "$SB/work" a server.js 'console.log(2)'); push; tests_are "$A" success
  printf '{"ok":true,"instance":"us","primary":false,"db_ms":1}' > "$SB/ctl/canary"
  tick
  assert_not_contains "$(calls)" "checker-deploy" "an instance without the commit field is waited for"
  assert_contains "$(cat "$SB/deploy.log")" "does not report a commit yet" "reason given"
fi

if want canary; then t canary-stuck-and-force; setup https://canary.test
  printf 'https://discord.test/api/webhooks/1/abc\n' > "$SB/hook"; chmod 600 "$SB/hook"
  echo "NOTIFY_WEBHOOK_FILE=$SB/hook" >> "$SB/checker-deploy.conf"
  A=$(commit "$SB/work" a server.js 'console.log(2)'); push; tests_are "$A" success
  tick
  assert_contains "$(cat "$SB/deploy.log")" "does not answer" "canary down: waits"
  assert_not_contains "$(calls)" "webhook" "no message before CANARY_WAIT_MAX_MIN"
  echo "$A $(( $(date +%s) - 31 * 60 ))" > "$SB/state/canary_since"
  tick; tick
  assert_eq "$(grep -c 'NOT deploying it here' "$SB/deploy.log")" 1 "after 30 min: said once"
  assert_eq "$(grep -c 'webhook' "$SB/calls.log")" 1 "one webhook message"
  assert_not_contains "$(calls)" "checker-deploy" "still not deployed"
  "$SB/auto" force >/dev/null 2>&1; tick
  assert_contains "$(calls)" "checker-deploy deploy $A" "force deploys without the canary"
  assert_contains "$(cat "$SB/deploy.log")" "canary skipped (force)" "the log says so"
  assert_no_file "$SB/state/force" "force is used up"
fi

if want canary; then t canary-force-never-skips-tests; setup https://canary.test
  A=$(commit "$SB/work" a server.js 'console.log(2)'); push; tests_are "$A" failure
  "$SB/auto" force >/dev/null 2>&1; tick
  assert_not_contains "$(calls)" "checker-deploy" "force does not skip Tests"
fi

if want pause; then t pause; setup
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" success
  "$SB/auto" pause >/dev/null 2>&1; tick; tick
  assert_not_contains "$(calls)" "checker-deploy" "paused: no deploy"
  assert_not_contains "$(calls)" "api" "paused: no API call"
  "$SB/auto" resume >/dev/null 2>&1; tick
  assert_contains "$(calls)" "checker-deploy deploy $NEW" "resume deploys"
fi

if want diverged; then t diverged; setup
  git -C "$SB/repo" "${GIT_ID[@]}" commit -q --allow-empty -m "local commit"
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" success
  tick
  assert_not_contains "$(calls)" "checker-deploy" "diverged history: no deploy"
  assert_contains "$(cat "$SB/deploy.log")" "history diverged" "reason given"
fi

if want ahead; then t ahead-of-main; setup
  git -C "$SB/repo" "${GIT_ID[@]}" commit -q --allow-empty -m "hand deploy of a newer commit"
  tick
  assert_not_contains "$(calls)" "api" "main older than the running commit: nothing to do"
fi

if want origin; then t origin-must-be-github; setup
  git -C "$SB/repo" remote set-url origin https://github.com/someone-else/3speakchecks.git
  git -C "$SB/repo" config "url.$SB/origin.git.insteadOf" https://github.com/someone-else/3speakchecks.git
  NEW=$(commit "$SB/work" feat server.js 'console.log(2)'); push; tests_are "$NEW" success
  tick
  assert_eq "$RC" 1 "another origin is refused"
  assert_not_contains "$(calls)" "checker-deploy" "no deploy"
fi

if want conf; then t conf-is-data; setup
  echo 'CANARY_URL=https://x.test/$(touch '"$SB"'/pwned)' >> "$SB/checker-deploy.conf"
  tick
  assert_no_file "$SB/pwned" "the conf is never executed"
  assert_eq "$RC" 2 "an invalid CANARY_URL is refused"
  sed -i '$d' "$SB/checker-deploy.conf"
  echo 'CANARY_SETTLE_SECONDS=3m' >> "$SB/checker-deploy.conf"
  tick
  assert_eq "$RC" 2 "a non-number is refused"
fi

if want args; then t args; setup
  tick rollback; assert_eq "$RC" 2 "unknown command refused"
fi

if want status; then t status; setup https://canary.test
  A=$(commit "$SB/work" "feat: shown" server.js 'console.log(2)'); push; tests_are "$A" success
  canary_runs "$BASE" 900
  tick
  tick status
  assert_eq "$RC" 0 "status ok"
  assert_contains "$OUT" "running:   ${BASE:0:8} base" "running commit"
  assert_contains "$OUT" "main:      ${A:0:8} feat: shown" "main tip"
  assert_contains "$OUT" "1 commit(s) behind main" "how far behind"
  assert_contains "$OUT" "waiting for the canary since" "what it waits for"
  assert_not_contains "$(calls)" "checker-deploy" "status deploys nothing"
fi

if want owner; then t git-owner; setup
  # As root only: root-owned files in .git are given back to the service user (the
  # runuser stub does not switch users, so git still runs as root here).
  if [ "$(id -u)" = 0 ] && id nobody >/dev/null 2>&1; then
    sed -i "s/^RUN_AS=.*/RUN_AS=nobody/" "$SB/checker-deploy.conf"
    touch "$SB/repo/.git/FETCH_HEAD"
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'
    tick
    unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
    assert_eq "$(stat -c %U "$SB/repo/.git/FETCH_HEAD")" nobody "root-owned file in .git handed back"
    assert_contains "$(cat "$SB/deploy.log")" "back to nobody" "logged"
  else
    ok "skipped (needs root)"
  fi
fi

finish
