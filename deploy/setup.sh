#!/usr/bin/env bash
# Install or update the pull deploy of the checker on THIS box (see README.md).
# As root, from any checkout of this repo (it installs the files next to it):
#
#   sudo bash deploy/setup.sh                    a box that already has /etc/checker-deploy.conf
#   sudo bash deploy/setup.sh --canary-url https://<replica host>       the primary
#   sudo bash deploy/setup.sh --name <box> --repo <checkout> --unit <systemd unit> \
#        --user <service user> --port <port> --primary false             a new box
#
# More flags: --node-bin <dir with node + npm> (default: the node on PATH),
# --notify-webhook-file <root-only file> ('' clears it), --canary-url '' (clears it),
# --no-start (install everything, leave the timer off).
#
# It installs
#   /usr/local/sbin/checker-deploy         deploys one commit: checks, restart, smoke, rollback
#   /usr/local/sbin/checker-autodeploy     one pull tick: fetch, Tests gate, canary, deploy
#   checker-autodeploy.service + .timer    a tick every 2 minutes
#   /etc/checker-deploy.conf               flags change single keys, the rest is kept
# and removes what the earlier push deploy (a GitHub Action over SSH) left on the box:
# the deploy-checker user, its sudoers rule, its sshd drop-in and its forced command.
#
# Safe to re-run. Re-run it after a change to deploy/: the installed scripts never
# update themselves from main (main runs as the service user, never as root).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CONF=/etc/checker-deploy.conf
OLD_USER=deploy-checker
REPO_SLUG=Mantequilla-Soft/3speakchecks
KEYS=(NAME REPO UNIT RUN_AS NODE_BIN PORT EXPECT_PRIMARY ALLOWED_LOCAL CANARY_URL CANARY_WAIT_MAX_MIN CANARY_SETTLE_SECONDS NOTIFY_WEBHOOK_FILE)

[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }

declare -A flag=()
start=yes
while [ $# -gt 0 ]; do
  case "$1" in
    --name) flag[NAME]=${2?--name needs a value}; shift ;;
    --repo) flag[REPO]=${2?--repo needs a value}; shift ;;
    --unit) flag[UNIT]=${2?--unit needs a value}; shift ;;
    --user) flag[RUN_AS]=${2?--user needs a value}; shift ;;
    --port) flag[PORT]=${2?--port needs a value}; shift ;;
    --primary) flag[EXPECT_PRIMARY]=${2?--primary needs true or false}; shift ;;
    --node-bin) flag[NODE_BIN]=${2?--node-bin needs a value}; shift ;;
    --canary-url) flag[CANARY_URL]=${2?--canary-url needs a value (or '')}; shift ;;
    --notify-webhook-file) flag[NOTIFY_WEBHOOK_FILE]=${2?--notify-webhook-file needs a value (or '')}; shift ;;
    --no-start) start=no ;;
    *) echo "unknown argument: $1 (the flags are listed at the top of $0)"; exit 1 ;;
  esac
  shift
done

# ── settings: the existing conf (parsed, never sourced), then the flags on top ───────
declare -A c=([ALLOWED_LOCAL]="" [CANARY_URL]="" [CANARY_WAIT_MAX_MIN]=30 [CANARY_SETTLE_SECONDS]=180 [NOTIFY_WEBHOOK_FILE]="")
if [ -f "$CONF" ]; then
  while IFS='=' read -r k v; do
    [[ "$k" =~ ^[A-Z_]+$ ]] || continue
    v="${v%\"}"; v="${v#\"}"
    case " ${KEYS[*]} " in *" $k "*) c[$k]=$v ;; esac
  done < <(grep -E '^[A-Z_]+=' "$CONF")
fi
for k in "${!flag[@]}"; do c[$k]=${flag[$k]}; done
if [ -z "${c[NODE_BIN]:-}" ] && command -v node >/dev/null; then c[NODE_BIN]=$(dirname "$(command -v node)"); fi

valid() {   # key regex
  [[ "${c[$1]:-}" =~ $2 ]] || { echo "$1='${c[$1]:-}' is missing or not valid (set it with its flag)"; exit 1; }
}
valid NAME '^[a-z0-9-]+$'
valid REPO '^/[A-Za-z0-9._/-]+$'
valid UNIT '^[A-Za-z0-9@._-]+$'
valid RUN_AS '^[a-z_][a-z0-9_-]*$'
valid NODE_BIN '^/[A-Za-z0-9._/-]+$'
valid PORT '^[0-9]+$'
valid EXPECT_PRIMARY '^(true|false)$'
valid ALLOWED_LOCAL '^[A-Za-z0-9._/ -]*$'
valid CANARY_URL '^(https?://[A-Za-z0-9.-]+(:[0-9]+)?)?$'
valid CANARY_WAIT_MAX_MIN '^[0-9]+$'
valid CANARY_SETTLE_SECONDS '^[0-9]+$'
valid NOTIFY_WEBHOOK_FILE '^(/[A-Za-z0-9._/-]+)?$'
if [ "${c[EXPECT_PRIMARY]}" = false ] && [ -n "${c[CANARY_URL]}" ]; then
  echo "note: a replica with CANARY_URL waits for another instance too; normally only the primary sets it"
fi

REPO=${c[REPO]}; RUN_AS=${c[RUN_AS]}; NODE_BIN=${c[NODE_BIN]}
id "$RUN_AS" >/dev/null 2>&1 || { echo "user $RUN_AS does not exist"; exit 1; }
[ -d "$REPO/.git" ] || { echo "$REPO is not a git checkout"; exit 1; }
systemctl cat "${c[UNIT]}" >/dev/null 2>&1 || { echo "unit ${c[UNIT]} not found"; exit 1; }
[ -x "$NODE_BIN/node" ] && [ -x "$NODE_BIN/npm" ] || { echo "node/npm not in $NODE_BIN (use --node-bin)"; exit 1; }
for tool in git curl flock runuser; do command -v "$tool" >/dev/null || { echo "$tool is missing"; exit 1; }; done
origin=$(git -c safe.directory="$REPO" -C "$REPO" config --get remote.origin.url 2>/dev/null || true)
[[ "$origin" =~ ^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)$REPO_SLUG(\.git)?$ ]] \
  || { echo "origin of $REPO is '$origin', not github.com/$REPO_SLUG"; exit 1; }
if [ -n "${c[NOTIFY_WEBHOOK_FILE]}" ]; then
  f=${c[NOTIFY_WEBHOOK_FILE]}
  [ -f "$f" ] && [[ "$(stat -c '%U %a' "$f")" =~ ^root\ [46]00$ ]] \
    || { echo "$f must exist, be owned by root and have mode 600 (it holds the webhook URL)"; exit 1; }
fi

echo "==> 1. $CONF"
[ -f "$CONF" ] && cp -p "$CONF" "$CONF.bak-$(date -u +%Y%m%d-%H%M%S)"
tmp=$(mktemp)
cat > "$tmp" <<EOF
# Read by /usr/local/sbin/checker-deploy and checker-autodeploy (KEY=VALUE, never sourced).
# Written by deploy/setup.sh; a re-run keeps every value unless a flag changes it.
NAME=${c[NAME]}
REPO=$REPO
UNIT=${c[UNIT]}
RUN_AS=$RUN_AS
NODE_BIN=$NODE_BIN
PORT=${c[PORT]}
# true = this box runs the background jobs (payouts, broadcasts). Exactly ONE box.
EXPECT_PRIMARY=${c[EXPECT_PRIMARY]}
# Tracked files that may carry a local patch (normally none).
ALLOWED_LOCAL="${c[ALLOWED_LOCAL]}"
# The primary waits until this instance has run a commit for CANARY_SETTLE_SECONDS
# before deploying it. Empty on replicas.
CANARY_URL=${c[CANARY_URL]}
CANARY_WAIT_MAX_MIN=${c[CANARY_WAIT_MAX_MIN]}
CANARY_SETTLE_SECONDS=${c[CANARY_SETTLE_SECONDS]}
# Root-only file (mode 600) whose first line is a Discord webhook URL. Optional.
NOTIFY_WEBHOOK_FILE=${c[NOTIFY_WEBHOOK_FILE]}
EOF
install -o root -g root -m 0644 "$tmp" "$CONF"
rm -f "$tmp"
sed -n '/^[A-Z]/p' "$CONF" | sed 's/^/   /'

echo "==> 2. checkout owned by $RUN_AS"
# git and npm run as the service user, so it must own the checkout (.env files keep
# their owner). -h: never follow a link out of the checkout.
n=$(find "$REPO" ! -user "$RUN_AS" ! -path "$REPO/.env*" | wc -l)
if [ "$n" -gt 0 ]; then
  find "$REPO" ! -user "$RUN_AS" ! -path "$REPO/.env*" -exec chown -h "$RUN_AS:" {} +
  echo "   gave $n file(s) back to $RUN_AS"
else
  echo "   ok"
fi

echo "==> 3. scripts + timer"
install -o root -g root -m 0755 "$HERE/checker-deploy" /usr/local/sbin/checker-deploy
install -o root -g root -m 0755 "$HERE/checker-autodeploy" /usr/local/sbin/checker-autodeploy
install -o root -g root -m 0644 "$HERE/checker-autodeploy.service" /etc/systemd/system/checker-autodeploy.service
install -o root -g root -m 0644 "$HERE/checker-autodeploy.timer" /etc/systemd/system/checker-autodeploy.timer
systemctl daemon-reload

echo "==> 4. old push deploy (GitHub Action over SSH)"
removed=no
if [ -e /etc/ssh/sshd_config.d/61-deploy-checker.conf ]; then
  rm -f /etc/ssh/sshd_config.d/61-deploy-checker.conf
  sshd -t
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
  echo "   removed its sshd drop-in (sshd reloaded, open sessions stay)"; removed=yes
fi
for f in /etc/sudoers.d/deploy-checker /usr/local/sbin/checker-deploy-entry; do
  if [ -e "$f" ]; then rm -f "$f"; echo "   removed $f"; removed=yes; fi
done
visudo -c >/dev/null
if id "$OLD_USER" >/dev/null 2>&1; then
  # A deploy started over SSH may still be running: let it finish first.
  flock -w 900 /run/lock/checker-deploy.lock true || true
  if userdel -r "$OLD_USER" 2>/dev/null || userdel "$OLD_USER"; then
    echo "   removed user $OLD_USER and its authorized key"; removed=yes
  else
    echo "   !! could not remove user $OLD_USER (still logged in?): re-run setup.sh later"
  fi
fi
[ "$removed" = yes ] || echo "   nothing left"

echo "==> 5. self-test"
/usr/local/sbin/checker-autodeploy status
tip=$(runuser -u "$RUN_AS" -- git -C "$REPO" rev-parse origin/main)
/usr/local/sbin/checker-deploy check "$tip"
if [ -n "${c[CANARY_URL]}" ]; then
  rep=$(curl -fsS --max-time 15 "${c[CANARY_URL]}/health/latency" || true)
  if grep -qE '"commit":"[0-9a-f]{40}"' <<<"$rep"; then
    echo "   canary answers with its commit: ok"
  else
    echo "   !! ${c[CANARY_URL]}/health/latency gives no commit yet (it does once that box runs"
    echo "      code with the commit field). Until then this box waits; 'checker-autodeploy force'"
    echo "      deploys without it."
  fi
fi

if [ "$start" = yes ]; then
  systemctl enable --now checker-autodeploy.timer
  echo
  echo "Done. The first tick runs within 2 minutes."
else
  echo
  echo "Installed; the timer is OFF (--no-start). Start it: systemctl enable --now checker-autodeploy.timer"
fi
echo "Watch: tail -f /var/log/checker-deploy.log   State: checker-autodeploy status"
