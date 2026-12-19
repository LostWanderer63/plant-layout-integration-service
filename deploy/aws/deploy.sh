#!/usr/bin/env bash
# Runs on the EC2 instance, sent there by the Deploy workflow through SSM Run
# Command. Starts Redis if it isn't running, swaps the service's container for
# the new image, and waits until it answers /health. If the new one doesn't,
# the previous image is started again and the deploy fails. Safe to run again.
#
#   IMAGE=<registry>/<repo>:<tag> AWS_REGION=eu-central-1 LOG_GROUP=<group> bash deploy.sh
#
# Locally (Docker Desktop), to try it: IMAGE=integration-service:local NAME_PREFIX=try- HTTP_PORT=3398 ISSUER_PORT=4398 bash deploy.sh
set -euo pipefail

: "${IMAGE:?IMAGE is required}"
NAME_PREFIX="${NAME_PREFIX:-}"
SERVICE="${NAME_PREFIX}integration-service"
REDIS="${NAME_PREFIX}redis"
NETWORK="${NAME_PREFIX}integration"
HTTP_PORT="${HTTP_PORT:-80}"
ISSUER_PORT="${ISSUER_PORT:-4100}"
HEALTH_TRIES="${HEALTH_TRIES:-30}" # 2 s apart
REDIS_IMAGE="${REDIS_IMAGE:-public.ecr.aws/docker/library/redis:7-alpine}"

log() { echo "[deploy] $*"; }

docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create "$NETWORK" >/dev/null

# Redis keeps its data on a volume, so projects and caches survive a redeploy.
if [ "$(docker inspect -f '{{.State.Running}}' "$REDIS" 2>/dev/null || true)" != "true" ]; then
  log "starting Redis"
  docker rm -f "$REDIS" >/dev/null 2>&1 || true
  docker run -d --name "$REDIS" --network "$NETWORK" --restart unless-stopped \
    -v "${NAME_PREFIX}redis-data:/data" "$REDIS_IMAGE" redis-server --appendonly yes >/dev/null
fi

registry="${IMAGE%%/*}"
if [[ "$registry" == *.dkr.ecr.*.amazonaws.com ]]; then
  log "logging in to $registry"
  aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$registry" >/dev/null
fi
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  log "pulling $IMAGE"
  docker pull -q "$IMAGE" >/dev/null
fi

logging=(--log-driver json-file --log-opt max-size=10m --log-opt max-file=3)
if [ -n "${LOG_GROUP:-}" ]; then
  logging=(--log-driver awslogs --log-opt "awslogs-region=$AWS_REGION" --log-opt "awslogs-group=$LOG_GROUP")
fi

start() {
  docker run -d --name "$SERVICE" --network "$NETWORK" --restart unless-stopped \
    -p "$HTTP_PORT:3000" -p "$ISSUER_PORT:4100" \
    -e REDIS_URL="redis://$REDIS:6379" \
    -e REPLICAS=1 \
    -e PRINT_SECRETS=0 \
    "${logging[@]}" "$1" >/dev/null
}

healthy() {
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    if curl -fsS "http://127.0.0.1:$HTTP_PORT/health" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

previous="$(docker inspect -f '{{.Config.Image}}' "$SERVICE" 2>/dev/null || true)"
log "starting $IMAGE${previous:+ in place of $previous}"
docker rm -f "$SERVICE" >/dev/null 2>&1 || true
start "$IMAGE"

if healthy; then
  log "live: $IMAGE"
  docker image prune -af --filter "until=72h" >/dev/null || true
  exit 0
fi

log "the new container didn't answer /health; its last log lines:"
docker logs --tail 40 "$SERVICE" 2>&1 || true
if [ -n "$previous" ] && [ "$previous" != "$IMAGE" ]; then
  log "starting the previous image again: $previous"
  docker rm -f "$SERVICE" >/dev/null 2>&1 || true
  start "$previous"
  if healthy; then log "back on $previous"; else log "the previous image isn't healthy either"; fi
fi
exit 1
