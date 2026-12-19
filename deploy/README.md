# Automatic deploys (pull)

Every production checker deploys `main` by itself. Nothing in GitHub can reach the boxes: there is no deploy key, no SSH user and no secret in the repo settings.

On each box, `checker-autodeploy.timer` runs one tick every 2 minutes (as root):

1. `git fetch origin main` over public HTTPS.
2. If `main` has nothing newer than the running commit, the tick stops there.
3. **Tests must have passed** for exactly that commit (the run for the push to `main`). The tick reads this from the public GitHub API, without a token. A run for a pull request does not count.
4. **Canary (primary only):** with `CANARY_URL` set, the box waits until that instance has been running the commit (or a newer one) for `CANARY_SETTLE_SECONDS` (default 180). It reads this from `/health/latency` (`commit`, `uptime_s`). So a replica deploys first, and the primary, which runs payouts and Hive broadcasts, follows only once the replica is up on the new code.
5. `/usr/local/sbin/checker-deploy deploy <commit>` does the deploy (see below).

Only the newest commit on `main` is deployed. Some commits are not tried again until a newer one lands:

- a commit whose Tests failed (a re-run that passes is picked up within 15 minutes);
- a commit whose deploy failed and was rolled back (`checker-autodeploy retry` tries it again).

## What `checker-deploy` does

- **Deploys exactly the given commit.** It must be on `origin/main`. It never goes backwards: an older commit is a no-op.
- **Keeps local patches.** Files listed in `ALLOWED_LOCAL` keep their patch. If upstream changed one of those files, it **refuses**, and a human merges it by hand. Any other local edit to a tracked file also refuses.
- **Checks before touching disk.** Every changed JS file gets `node --check`. `npm ci --omit=dev` runs only when a package file changed.
- **Restarts and smoke tests.** It checks `/health/latency` (`primary` must match the box), `/healthz`, `/feeds/new`, `/feeds/trending` and `/audio/creators`, then confirms the unit stays up for 20 s.
- **Rolls back** to the previous commit on any failure (`git reset --keep`, patches intact).
- 🚨 **A replica that reports `primary:true` is STOPPED** and left stopped, because it would be running payouts and broadcasts a second time.

## On the box

```bash
sudo checker-autodeploy status    # running commit, main, what the next tick waits for, last log lines
sudo checker-autodeploy retry     # try a commit whose deploy failed again
sudo checker-autodeploy force     # next tick deploys without waiting for the canary (never without Tests)
sudo checker-autodeploy pause     # no deploys until: sudo checker-autodeploy resume
tail -f /var/log/checker-deploy.log
```

A deploy by hand is still possible: `sudo checker-deploy check <sha>` changes nothing, and `sudo checker-deploy deploy <sha>` deploys that commit. Pause the timer first if the commit is not on `main` yet, so that a tick does not interfere.

Each box keeps its settings in `/etc/checker-deploy.conf`: checkout, unit, user, port, `EXPECT_PRIMARY`, and optionally `CANARY_URL` and `NOTIFY_WEBHOOK_FILE`. The webhook file is root-only, and its first line is a Discord webhook URL. When it is set, the box posts a message for each deploy, each failure, each failed Tests run, and when the canary keeps it waiting for more than `CANARY_WAIT_MAX_MIN` (default 30).

## Setup (once per box, as root)

```bash
# a box that already has /etc/checker-deploy.conf (replica)
sudo bash deploy/setup.sh
# the primary: also wait for a replica
sudo bash deploy/setup.sh --canary-url https://<replica host>
# a new box: give its settings once
sudo bash deploy/setup.sh --name <box> --repo <checkout> --unit <unit> --user <service user> --port <port> --primary false
```

`setup.sh` installs both scripts and the timer, writes the conf, and makes the service user own the checkout. It also removes what the earlier push deploy left on the box: the `deploy-checker` SSH user, its sudoers rule, its sshd drop-in and its forced command. It then runs a self-test (`status` plus a `check` of the main tip) and starts the timer.

Set up the replicas before the primary, or the primary waits for its canary. Run it from a fresh clone, so the checkout it deploys is not touched by hand.

The installed scripts never update themselves from `main`: code from `main` only ever runs as the service user, never as root. After a change to `deploy/`, re-run `setup.sh` on each box.

## Tests

`bash deploy/tests/run.sh` runs both scripts in a sandbox: a throwaway git origin standing in for GitHub, and stubs for the GitHub API, the canary, systemctl, curl and npm. It also runs in CI as part of Tests.
