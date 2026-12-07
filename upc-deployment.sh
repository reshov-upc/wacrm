#!/usr/bin/env bash
# Production deploy for wacrm: build the Docker image, push it to ECR, then
# pull and restart it on the production EC2 box.
#
#   ./upc-deployment.sh              build + push + deploy (the usual run)
#   ./upc-deployment.sh build        build the image only
#   ./upc-deployment.sh push         build + push to ECR, no deploy
#   ./upc-deployment.sh deploy TAG   deploy an image already in ECR
#   ./upc-deployment.sh rollback     redeploy the image that ran before the last deploy
#   ./upc-deployment.sh logs         follow the container logs on the server
#
# Settings: deploy/production.env (copy deploy/production.env.example).
set -euo pipefail

cd "$(dirname "$0")"
CONFIG=deploy/production.env
[[ -f $CONFIG ]] || { echo "Missing $CONFIG: copy deploy/production.env.example and fill it in." >&2; exit 1; }
set -a; source "$CONFIG"; set +a

for var in AWS_REGION AWS_ACCOUNT_ID ECR_REPO EC2_HOST SSH_KEY REMOTE_ENV_FILE CONTAINER_NAME HOST_PORT NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_ANON_KEY; do
  [[ -n ${!var:-} ]] || { echo "$var is empty in $CONFIG" >&2; exit 1; }
done

REGISTRY="$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com"
IMAGE="$REGISTRY/$ECR_REPO"
AWS=(aws --region "$AWS_REGION"); [[ -n ${AWS_PROFILE:-} ]] && AWS+=(--profile "$AWS_PROFILE")
SSH=(ssh -i "${SSH_KEY/#\~/$HOME}" -o StrictHostKeyChecking=accept-new "$EC2_HOST")

# Tag = git commit, with -dirty when there are uncommitted changes.
TAG=$(git rev-parse --short HEAD)
git diff --quiet HEAD -- . ':!deploy/production.env' || TAG="$TAG-dirty"

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

build() {
  log "Building $IMAGE:$TAG (linux/amd64)"
  docker buildx build --platform linux/amd64 --load \
    --build-arg NEXT_PUBLIC_SUPABASE_URL \
    --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY \
    --build-arg NEXT_PUBLIC_SITE_URL \
    --build-arg NEXT_PUBLIC_APP_LOCALE \
    -t "$IMAGE:$TAG" -t "$IMAGE:latest" .
}

push() {
  log "Pushing to ECR"
  "${AWS[@]}" ecr describe-repositories --repository-names "$ECR_REPO" >/dev/null 2>&1 \
    || "${AWS[@]}" ecr create-repository --repository-name "$ECR_REPO" --image-scanning-configuration scanOnPush=true >/dev/null
  "${AWS[@]}" ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY"
  docker push "$IMAGE:$TAG"
  docker push "$IMAGE:latest"
}

# Pull TAG on the server, swap the container, wait for it to answer, and keep the
# previous image tag in ~/.wacrm-previous for rollback.
deploy() {
  local tag=$1
  log "Deploying $IMAGE:$tag to $EC2_HOST"
  "${SSH[@]}" bash -s -- "$REGISTRY" "$IMAGE" "$tag" "$AWS_REGION" "$CONTAINER_NAME" "$HOST_PORT" "$REMOTE_ENV_FILE" <<'REMOTE'
set -euo pipefail
REGISTRY=$1 IMAGE=$2 TAG=$3 REGION=$4 NAME=$5 PORT=$6 ENV_FILE=$7
[[ -f $ENV_FILE ]] || { echo "Missing $ENV_FILE on the server" >&2; exit 1; }
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
docker pull "$IMAGE:$TAG"

PREVIOUS=$(docker inspect --format '{{.Config.Image}}' "$NAME" 2>/dev/null || true)
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped \
  --env-file "$ENV_FILE" -e PORT=3000 -p "$PORT:3000" \
  --log-opt max-size=20m --log-opt max-file=5 \
  "$IMAGE:$TAG" >/dev/null

for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT/" || true)
  if [[ $code =~ ^[1-4] ]]; then
    echo "Up (HTTP $code) after ${i}s"
    [[ -n $PREVIOUS && $PREVIOUS != "$IMAGE:$TAG" ]] && echo "$PREVIOUS" > ~/.wacrm-previous
    docker image prune -af --filter "until=168h" >/dev/null || true
    exit 0
  fi
  sleep 1
done

echo "New container did not come up; last logs:" >&2
docker logs --tail 50 "$NAME" >&2 || true
if [[ -n $PREVIOUS ]]; then
  echo "Restoring $PREVIOUS" >&2
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --restart unless-stopped \
    --env-file "$ENV_FILE" -e PORT=3000 -p "$PORT:3000" \
    --log-opt max-size=20m --log-opt max-file=5 "$PREVIOUS" >/dev/null
fi
exit 1
REMOTE
  log "Done: production runs $IMAGE:$tag"
}

case "${1:-all}" in
  all)      build; push; deploy "$TAG" ;;
  build)    build ;;
  push)     build; push ;;
  deploy)   deploy "${2:?usage: $0 deploy TAG}" ;;
  rollback) previous=$("${SSH[@]}" cat '~/.wacrm-previous' 2>/dev/null) || { echo "No previous deploy recorded" >&2; exit 1; }
            deploy "${previous##*:}" ;;
  logs)     "${SSH[@]}" docker logs -f --tail 200 "$CONTAINER_NAME" ;;
  *)        sed -n '2,12p' "$0"; exit 1 ;;
esac
