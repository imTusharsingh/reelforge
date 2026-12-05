#!/usr/bin/env bash
# Deploy one commit's GHCR image to node404. Run by .github/workflows/deploy.yml on the node404
# runner (user ghrunner, docker group) from a checkout of that commit.
#   deploy/node404/deploy.sh <full-git-sha>
# Steps: env check -> env backup -> pull -> pg_dump -> migrate -> up -> smoke.
# Any failure after the pull restores the previous release (image + compose file) and exits 1.
# Never prints .env values.
set -Eeuo pipefail
umask 027

SHA=${1:?usage: deploy.sh <full-git-sha>}
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || { echo "deploy: need a full 40-char sha" >&2; exit 2; }
REPO_DIR=$(cd "$(dirname "$0")/../.." && pwd)
D=${REELFORGE_DEPLOY_DIR:-/opt/reelforge-deploy}
IMAGE=ghcr.io/imtusharsingh/reelforge-app
HOST=${REELFORGE_PUBLIC_HOST:-130-210-25-53.sslip.io}
STATE=$D/state
RELEASES=$D/releases
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

say() { echo "[deploy $(date -u +%H:%M:%S)] $*"; }
compose() { docker compose -p reelforge --project-directory "$D" -f "$1" "${@:2}"; }

exec 9>"$STATE/deploy.lock"
flock -n 9 || { echo "deploy: another deploy holds $STATE/deploy.lock" >&2; exit 1; }

PREV=$(cat "$STATE/current-sha" 2>/dev/null || true)
say "deploying ${SHA:0:12} (previous: ${PREV:0:12})"

# 1. Env: single source of truth is $D/.env. Check keys (names only), then keep a dated copy.
"$REPO_DIR/scripts/check-prod-env.sh" "$D/.env" "$REPO_DIR/.env.production.example"
install -m 600 "$D/.env" "$D/backups/env/env-$STAMP-${SHA:0:12}"
ls -1t "$D"/backups/env/env-* 2>/dev/null | tail -n +31 | xargs -r rm -f

# 2. Pull the image (all app services share it) before touching anything that is running.
say "pulling $IMAGE:$SHA"
docker pull -q "$IMAGE:$SHA"
install -m 640 "$REPO_DIR/deploy/node404/compose.yml" "$RELEASES/$SHA.compose.yml"
NEW_COMPOSE=$RELEASES/$SHA.compose.yml
export REELFORGE_IMAGE_TAG=$SHA
compose "$NEW_COMPOSE" config -q

smoke() {
  local i api web proxy caddy
  for i in $(seq 1 30); do
    api=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3001/api/v1/health || true)
    # The web root exists in every release (a rollback target may predate /sign-in); 2xx/3xx is fine.
    web=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1:3000/ || true)
    proxy=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/v1/health || true)
    # Through Caddy on the VM itself. Without the site login Caddy answers 401, which proves TLS,
    # routing and basic auth. If $D/.smoke-netrc exists (netrc format, mode 600), expect 200 instead.
    if [ -r "$D/.smoke-netrc" ]; then
      caddy=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$HOST:443:127.0.0.1" \
        --netrc-file "$D/.smoke-netrc" "https://$HOST/" || true)
      want_caddy=200
    else
      caddy=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$HOST:443:127.0.0.1" \
        "https://$HOST/" || true)
      want_caddy=401
    fi
    if [ "$api" = 200 ] && [[ $web =~ ^[23][0-9][0-9]$ ]] && [ "$proxy" = 200 ] && [ "$caddy" = "$want_caddy" ]; then
      say "smoke ok: api=$api web=$web web-proxy=$proxy caddy=$caddy"
      return 0
    fi
    say "smoke waiting ($i/30): api=$api web=$web web-proxy=$proxy caddy=$caddy (want $want_caddy)"
    sleep 10
  done
  return 1
}

rollback() {
  trap - ERR
  set +e
  say "FAILED; rolling back"
  compose "$NEW_COMPOSE" ps
  compose "$NEW_COMPOSE" logs --tail=80 api worker web
  if [ -z "$PREV" ] || [ ! -f "$RELEASES/$PREV.compose.yml" ]; then
    say "no previous release recorded; leaving the stack as is"
    exit 1
  fi
  export REELFORGE_IMAGE_TAG=$PREV
  compose "$RELEASES/$PREV.compose.yml" up -d --no-build --wait --wait-timeout 420
  install -m 640 "$RELEASES/$PREV.compose.yml" "$D/compose.yml"
  if smoke; then say "rolled back to ${PREV:0:12}"; else say "rollback to ${PREV:0:12} is NOT healthy"; fi
  say "database backup from this attempt: $DUMP"
  exit 1
}

# 3. Database backup before migrations (custom format; keep the newest 7).
DUMP=$D/backups/db/reelforge-$STAMP-${SHA:0:12}.dump
say "pg_dump -> $DUMP"
compose "$NEW_COMPOSE" up -d --wait postgres redis
compose "$NEW_COMPOSE" exec -T postgres pg_dump -U reelforge -d reelforge -Fc >"$DUMP.part"
mv "$DUMP.part" "$DUMP"
[ -s "$DUMP" ] || { echo "deploy: empty database dump" >&2; exit 1; }
ls -1t "$D"/backups/db/reelforge-*.dump | tail -n +8 | xargs -r rm -f

trap rollback ERR

# 4. Migrations, once.
say "migrate"
compose "$NEW_COMPOSE" run --rm migrate

# 5. Start the new release and wait for health checks.
say "up"
install -m 640 "$NEW_COMPOSE" "$D/compose.yml"
compose "$NEW_COMPOSE" up -d --no-build --remove-orphans --wait --wait-timeout 420

# 6. Smoke through localhost and through Caddy.
smoke || false

trap - ERR
echo "$SHA" >"$STATE/current-sha.tmp" && mv "$STATE/current-sha.tmp" "$STATE/current-sha"
[ -n "$PREV" ] && [ "$PREV" != "$SHA" ] && echo "$PREV" >"$STATE/previous-sha"
docker tag "$IMAGE:$SHA" "$IMAGE:current"

# Keep the current and previous images; drop older app images and their release files.
for tag in $(docker image ls "$IMAGE" --format '{{.Tag}}' | grep -E '^[0-9a-f]{40}$' || true); do
  if [ "$tag" != "$SHA" ] && [ "$tag" != "$PREV" ]; then
    docker image rm "$IMAGE:$tag" >/dev/null 2>&1 || true
    rm -f "$RELEASES/$tag.compose.yml"
  fi
done
docker image prune -f >/dev/null || true
say "deployed ${SHA:0:12}"
