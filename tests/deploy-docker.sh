#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
echo "Drill directory: $work"
export COMPOSE_PROJECT_NAME="drill$(date +%s)$RANDOM" DEPLOY_APP_ONLY=1 DEPLOY_BRANCH=main
unset BOOKING_ENV_FILE GOOGLE_CREDENTIALS_FILE GOOGLE_MASTER_SPREADSHEET_ID BOOKING_BACKUP_REMOTE BOOKING_BACKUP_GPG_RECIPIENT
export BOOKING_BACKUP_DIR=../backups
export BOOKING_PRODUCTION_HOST_PORT="${DRILL_PORT:-39157}"
mkdir "$work/source"
git ls-files -z | tar --null -T - -cf - | tar -C "$work/source" -xf -
cd "$work/source"
git init -q -b main
git config core.autocrlf false
git config user.name Drill
git config user.email drill@example.invalid
git add .
git commit -qm baseline
first=$(git rev-parse HEAD)
git clone -q . ../site
cd ../site
printf '/.env\n' >> .git/info/exclude
printf 'BOOKING_DOMAIN=localhost\n' > .env
compose=(docker compose -f docker-compose.yml -f compose.production.yml)
trap '"${compose[@]}" down -v' EXIT
marker=.git/travel-booking-release
check() {
  test "$(cat "$marker")" = "$1"
  test "$(docker inspect -f '{{.Config.Image}}' "$("${compose[@]}" ps -q app)")" = "travelagent-app:$1"
  for path in health ready; do curl -fsS "http://127.0.0.1:$BOOKING_PRODUCTION_HOST_PORT/$path"; done
}
sql() {
  "${compose[@]}" exec -T app node -e 'const db=new (require("node:sqlite").DatabaseSync)("data/booking.db");db.exec(process.argv[1])' "$1"
}
bash deploy.sh
check "$first"
sql 'CREATE TABLE drill(value INTEGER); INSERT INTO drill VALUES(1)'
echo 'ENV DRILL_VERSION=2' >> ../source/Dockerfile
git -C ../source commit -qam upgrade
second=$(git -C ../source rev-parse HEAD)
bash deploy.sh
check "$second"
compgen -G '../backups/booking-*.db' >/dev/null
sql 'INSERT INTO drill VALUES(2)'
echo 'ENV APP_PORT=3001' >> ../source/Dockerfile
git -C ../source commit -qam unhealthy
if bash deploy.sh > ../failure.log 2>&1; then exit 1; fi
grep 'failed readiness' ../failure.log
test "$(cat "$marker")" = "$second"
bash deploy.sh --rollback "$first"
check "$first"
sql 'CREATE TEMP TABLE verify(n INTEGER CHECK(n=2)); INSERT INTO verify SELECT count(*) FROM drill'
echo 'Verified install, upgrade, failed readiness, rollback and retained data.'
