#!/usr/bin/env bash
set -euo pipefail
repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
temporary="$(mktemp -d)"
temporary="$(cd -- "$temporary" && pwd -P)"
cleanup() {
  if [[ -f "$temporary/owned-by-deploy-flow-test" && -n "$temporary" && "$temporary" != / ]]; then
    rm -rf -- "$temporary"
  fi
}
trap cleanup EXIT
touch "$temporary/owned-by-deploy-flow-test"
mkdir "$temporary/bin" "$temporary/checkout" "$temporary/checkout/metadata" "$temporary/backups"
cp "$repo/deploy.sh" "$temporary/checkout/"
touch "$temporary/checkout/.env"

cat > "$temporary/bin/flock" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$temporary/bin/git" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  'branch --show-current') echo main ;;
  'rev-parse --git-common-dir') echo metadata ;;
  'rev-parse HEAD') printf '%s\n' "$FAKE_RELEASE" ;;
esac
EOF
cat > "$temporary/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -eu
printf '%s %s\n' "${APP_IMAGE:-unversioned}" "$*" >> "$DOCKER_TEST_LOG"
case "$*" in
  *'ps -q app') [[ "${FAKE_APP_EXISTS:-0}" == 0 ]] || printf 'app-id\n' ;;
  *'cp app:'*) printf 'database backup' > "${@: -1}" ;;
  *'run --rm --no-deps -T app node scripts/check-schema.ts')
    [[ "${FAKE_INCOMPATIBLE:-0}" == 0 ]] ;;
  *'up -d --no-build --wait --wait-timeout 100') [[ "${FAKE_UNHEALTHY:-0}" == 0 ]] ;;
esac
EOF
chmod +x "$temporary/bin/"*
export PATH="$temporary/bin:$PATH"
export DOCKER_TEST_LOG="$temporary/docker.log"
export BOOKING_BACKUP_DIR="../backups"
first=1111111111111111111111111111111111111111
second=2222222222222222222222222222222222222222
marker="$temporary/checkout/metadata/travel-booking-release"
deploy() { bash "$temporary/checkout/deploy.sh" "$@"; }

FAKE_RELEASE="$first" deploy
[[ "$(cat "$marker")" == "$first" ]]
printf 'existing reservation' > "$temporary/current.db"
if FAKE_RELEASE="$second" FAKE_APP_EXISTS=1 FAKE_UNHEALTHY=1 deploy; then
  echo 'Expected readiness failure' >&2
  exit 1
fi
[[ "$(cat "$marker")" == "$first" ]]
compgen -G "$temporary/backups/booking-*.db" >/dev/null
if FAKE_INCOMPATIBLE=1 deploy --rollback "$first"; then
  echo 'Expected incompatible rollback rejection' >&2
  exit 1
fi
deploy --rollback "$first"
[[ "$(cat "$marker")" == "$first" ]]
[[ "$(cat "$temporary/current.db")" == 'existing reservation' ]]
grep -F "travelagent-app:$second compose -f docker-compose.yml -f compose.production.yml build app" "$DOCKER_TEST_LOG" >/dev/null
grep -F "travelagent-app:$first image inspect travelagent-app:$first" "$DOCKER_TEST_LOG" >/dev/null
echo 'Verified release tagging, backup, readiness failure, schema rejection and rollback using simulated Docker.'
