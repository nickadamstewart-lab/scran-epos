#!/usr/bin/env bash
# Pull latest code and roll the till forward. Run on the server in /opt/scran-epos.
set -euo pipefail
cd "$(dirname "$0")"

echo "→ Fetching latest..."
git pull --ff-only

echo "→ Rebuilding app image..."
docker compose build app

echo "→ Restarting..."
docker compose up -d

echo "→ Pruning old images..."
docker image prune -f

echo "✓ Deployed. https://scran.cafe/till/"
