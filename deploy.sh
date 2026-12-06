#!/usr/bin/env bash
# Pull latest code and roll the till forward. Run on the server in /opt/scran-epos.
# Also run by GitHub Actions on every merge (through a key that can only run this script),
# and by cron every 15 minutes as a backup. Exits non-zero if the till isn't serving the new code.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
exec 9>/tmp/scran-epos-deploy.lock; flock 9 # one deploy at a time

echo "→ Fetching latest..."
git fetch --quiet origin main
want="${SSH_ORIGINAL_COMMAND:-${1:-}}"
if [[ -n "$want" && ! "$want" =~ ^[0-9a-f]{40}$ ]]; then echo "✗ Not a commit: $want"; exit 2; fi
git merge --ff-only --quiet origin/main
head=$(git rev-parse HEAD)
if [[ -n "$want" ]] && ! git merge-base --is-ancestor "$want" "$head"; then echo "✗ $want is not on main here ($head)"; exit 1; fi

if [[ -f .deployed-commit && "$(cat .deployed-commit)" == "$head" ]] && docker ps --format '{{.Names}}' | grep -qx scranepos-app; then
  echo "✓ Already running $head"; exit 0
fi

echo "→ Rebuilding app image for $head..."
docker compose build app
echo "→ Restarting..."
docker compose up -d

echo "→ Checking the till is up and serving this code..."
for i in $(seq 1 30); do
  if docker exec scranepos-app wget -qO- http://localhost:3000/api/config >/dev/null 2>&1; then break; fi
  sleep 2
  [[ $i == 30 ]] && { echo "✗ Till didn't start"; docker compose logs --tail 50 app; exit 1; }
done
live=$(docker exec scranepos-app sha256sum /app/public/till.js | cut -d' ' -f1)
repo=$(sha256sum public/till.js | cut -d' ' -f1)
[[ "$live" == "$repo" ]] || { echo "✗ Till is serving old files"; exit 1; }
echo "$head" > .deployed-commit

echo "→ Pruning old images..."
docker image prune -f >/dev/null
echo "✓ Deployed $head. https://scran.cafe/till/"
