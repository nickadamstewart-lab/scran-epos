#!/usr/bin/env bash
# Cron-driven auto-deploy (same pattern as scran-website). Deploys only when
# origin/main differs from the commit that is actually running.
set -euo pipefail
cd "$(dirname "$0")"

exec 9>/tmp/scran-epos-autodeploy.lock
flock -n 9 || { echo "$(date -Is) — run already in progress, skipping"; exit 0; }

git fetch --quiet origin main
REMOTE=$(git rev-parse origin/main)
MARKER=.deployed-commit
DEPLOYED=$(cat "$MARKER" 2>/dev/null || true)
[ "$DEPLOYED" = "$REMOTE" ] && exit 0

echo "$(date -Is) — update found ($REMOTE), deploying"
./deploy.sh
git rev-parse HEAD > "$MARKER"
echo "$(date -Is) — deploy finished"
