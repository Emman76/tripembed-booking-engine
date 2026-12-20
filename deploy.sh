#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

if [[ ! -f .env ]]; then
  echo 'Create .env using .env.example before deploying.' >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo 'Commit workspace changes before deploying.' >&2
  exit 1
fi
branch="${DEPLOY_BRANCH:-main}"
git check-ref-format --branch "$branch" >/dev/null
if [[ "$(git branch --show-current)" != "$branch" ]]; then
  echo "Check out the configured deployment branch ($branch)." >&2
  exit 1
fi
common="$(git rev-parse --git-common-dir)"
exec 9>"$common/travel-booking-deploy.lock"
flock -n 9 || { echo 'Another deployment is in progress.' >&2; exit 1; }
compose=(docker compose -f docker-compose.yml -f compose.production.yml)
# Retain mounted Google credentials for installations using the original environment setup.
if "${compose[@]}" config --environment | awk '/^(GOOGLE_CREDENTIALS_FILE|GOOGLE_MASTER_SPREADSHEET_ID)=.+/ { found = 1 } END { exit !found }'; then
  compose+=(-f docker-compose.google.yml)
fi
services=()
if [[ "${DEPLOY_APP_ONLY:-0}" == 1 ]]; then services=(app); fi
release_file="$common/travel-booking-release"
if [[ "${1:-}" == --rollback ]]; then
  release="${2:-}"
  if [[ ! "$release" =~ ^[[:xdigit:]]{40}$ ]]; then
    echo 'Pass the full SHA of a previously built release.' >&2
    exit 1
  fi
  export APP_IMAGE="travelagent-app:$release"
  "${compose[@]}" config --quiet
  docker image inspect "$APP_IMAGE" >/dev/null
  "${compose[@]}" run --rm --no-deps -T app node -e 'const fs = require("node:fs"); const path = require("node:path"); if (fs.existsSync(path.join(process.env.BOOKING_DATA_DIR || "/app/data", "integration-settings.enc")) && !fs.existsSync("/app/src/integration-settings.ts")) throw new Error("This release cannot read the saved connection settings");'
  "${compose[@]}" run --rm --no-deps -T app node scripts/check-schema.ts
  "${compose[@]}" up -d --no-build --wait --wait-timeout 100 "${services[@]}"
  printf '%s\n' "$release" > "$release_file"
  echo "Rolled back application image to $release"
  exit 0
fi
"${compose[@]}" config --quiet
previous="$(cat "$release_file" 2>/dev/null || git rev-parse HEAD)"
git fetch origin "$branch"
git merge --ff-only "origin/$branch"
release="$(git rev-parse HEAD)"
export APP_IMAGE="travelagent-app:$release"
"${compose[@]}" config --quiet

if [[ -n "$("${compose[@]}" ps -q app)" ]]; then
  backups="${BOOKING_BACKUP_DIR:-../travelagent-backups}"
  umask 077
  mkdir -p -- "$backups"
  snapshot="$backups/booking-$(date -u +%Y%m%dT%H%M%SZ)-${previous:0:12}.db"
  "${compose[@]}" exec -T app node scripts/backup.ts
  "${compose[@]}" cp app:/app/data/.deploy-backup.db "$snapshot.pending"
  chmod 0600 -- "$snapshot.pending"
  mv -- "$snapshot.pending" "$snapshot"
  if [[ -n "${BOOKING_BACKUP_GPG_RECIPIENT:-}" && -n "${BOOKING_BACKUP_REMOTE:-}" ]]; then
    gpg --batch --yes --recipient "$BOOKING_BACKUP_GPG_RECIPIENT" --output "$snapshot.gpg" --encrypt "$snapshot"
    rclone copyto "$snapshot.gpg" "${BOOKING_BACKUP_REMOTE%/}/$(basename -- "$snapshot.gpg")"
  fi
fi

"${compose[@]}" build app
"${compose[@]}" run --rm --no-deps -T app node scripts/check-schema.ts --allow-migration
if "${compose[@]}" up -d --no-build --wait --wait-timeout 100 "${services[@]}"; then
  printf '%s\n' "$release" > "$release_file"
  echo "Deployed $release"
else
  echo "Release $release failed readiness. Prior release was $previous." >&2
  echo "Review service logs. To check compatibility and restore the prior application image, run bash deploy.sh --rollback $previous" >&2
  exit 1
fi
