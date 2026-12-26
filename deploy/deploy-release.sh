#!/usr/bin/env bash
# Deploy a wacrm release built by .github/workflows/deploy-aws.yml.
#
# Install once on the EC2 host (the workflow runs it from this path):
#   sudo cp deploy-release.sh /usr/local/bin/wacrm-deploy-release
#   sudo chmod 755 /usr/local/bin/wacrm-deploy-release
# Releases don't update it: after changing this file, copy it again.
#
# The workflow runs it through SSM, as root:
#
#   ENV_S3=s3://bucket/configs/wacrm.env.production \
#     bash /usr/local/bin/wacrm-deploy-release s3://bucket/wacrm/wacrm-v0.8.2.zip
#
# It downloads the zip (a Next.js standalone build: server.js + traced
# node_modules, no npm install needed), unpacks it into a new release folder,
# points `current` at it, restarts the systemd service and checks that it
# answers. If it doesn't, `current` goes back to the previous release.
#
#   $BASE_DIR/releases/<tag>-<time>/   one folder per deploy (last $KEEP_RELEASES kept)
#   $BASE_DIR/shared/.env.production    runtime env, linked into every release
#   $BASE_DIR/current -> releases/...   what the service runs
#
# Settings (env vars, all optional except as noted):
#   ENV_S3         S3 URI of the production env file. Without it, the copy
#                  already in shared/ is used (the first deploy needs it).
#   RELEASE_TAG    label for the release folder (default: RELEASE file in the zip)
#   APP_USER       user the service runs as (default: ubuntu)
#   BASE_DIR       default /opt/wacrm
#   SERVICE        systemd unit name (default: wacrm; replaces the unit that
#                  deploy/start-service.sh installs, so nginx needs no change)
#   PORT           default 3000
#   NODE_BIN       node to run (default: APP_USER's node, must be >= 22)
#   KEEP_RELEASES  default 5
set -euo pipefail

ZIP_S3=${1:?usage: wacrm-deploy-release s3://bucket/wacrm/wacrm-<tag>.zip}
APP_USER=${APP_USER:-ubuntu}
BASE_DIR=${BASE_DIR:-/opt/wacrm}
SERVICE=${SERVICE:-wacrm}
PORT=${PORT:-3000}
KEEP_RELEASES=${KEEP_RELEASES:-5}

RELEASES=$BASE_DIR/releases
SHARED=$BASE_DIR/shared
CURRENT=$BASE_DIR/current
UNIT=/etc/systemd/system/$SERVICE.service

log() { echo "[$(date -u +%H:%M:%S)] $*"; }
die() { echo "❌ $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root (SSM does)"
id "$APP_USER" >/dev/null 2>&1 || die "user $APP_USER does not exist"

# Two deploys at once would fight over `current`.
exec 9>"/var/lock/$SERVICE-deploy.lock"
flock -n 9 || die "another $SERVICE deploy is running"

command -v unzip >/dev/null || { log "installing unzip"; apt-get install -y -qq unzip >/dev/null; }
command -v aws >/dev/null || die "aws cli not found"

# --- node -------------------------------------------------------------------
# Same node the app user gets in a login shell (system install or nvm).
if [[ -z ${NODE_BIN:-} ]]; then
  NODE_BIN=$(sudo -u "$APP_USER" -i bash -c 'command -v node' 2>/dev/null || true)
  if [[ -z $NODE_BIN ]]; then
    NODE_BIN=$(ls -d /home/"$APP_USER"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -V | tail -1 || true)
  fi
fi
[[ -n ${NODE_BIN:-} && -x $NODE_BIN ]] || die "node not found for $APP_USER (set NODE_BIN)"
NODE_MAJOR=$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')
(( NODE_MAJOR >= 22 )) || die "node $("$NODE_BIN" -v) at $NODE_BIN is too old, need >= 22"
log "node $("$NODE_BIN" -v) at $NODE_BIN"

# --- download and unpack ------------------------------------------------------
mkdir -p "$RELEASES" "$SHARED"
chown "$APP_USER": "$BASE_DIR" "$RELEASES" "$SHARED"

# Unpack next to the releases so the final mv is a rename on the same disk.
TMP=$(mktemp -d "$BASE_DIR/.incoming.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

log "downloading $ZIP_S3"
aws s3 cp "$ZIP_S3" "$TMP/wacrm.zip" --only-show-errors
unzip -q "$TMP/wacrm.zip" -d "$TMP/app"
[[ -f $TMP/app/server.js ]] || die "zip has no server.js, not a standalone build"

TAG=${RELEASE_TAG:-$(cat "$TMP/app/RELEASE" 2>/dev/null || echo release)}
TAG=${TAG//[^A-Za-z0-9._-]/_}
RELEASE=$RELEASES/$TAG-$(date -u +%Y%m%d%H%M%S)
mv "$TMP/app" "$RELEASE"
log "unpacked into $RELEASE"

# --- env ----------------------------------------------------------------------
if [[ -n ${ENV_S3:-} ]]; then
  log "fetching env from $ENV_S3"
  aws s3 cp "$ENV_S3" "$SHARED/.env.production.new" --only-show-errors
  mv "$SHARED/.env.production.new" "$SHARED/.env.production"
fi
[[ -f $SHARED/.env.production ]] || die "no $SHARED/.env.production (pass ENV_S3)"
chmod 600 "$SHARED/.env.production"
chown "$APP_USER": "$SHARED/.env.production"
# server.js loads .env.production from its own folder, like `next start` does.
ln -sfn "$SHARED/.env.production" "$RELEASE/.env.production"
chown -R "$APP_USER": "$RELEASE"

# --- systemd unit -------------------------------------------------------------
# PORT and HOSTNAME are read by server.js before it loads .env.production,
# so they go in the unit.
NEW_UNIT=$(cat <<UNIT
[Unit]
Description=wacrm (Next.js standalone)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$CURRENT
Environment=NODE_ENV=production
Environment=NEXT_TELEMETRY_DISABLED=1
Environment=PORT=$PORT
Environment=HOSTNAME=0.0.0.0
ExecStart=$NODE_BIN $CURRENT/server.js
Restart=always
RestartSec=3
TimeoutStopSec=20
SyslogIdentifier=$SERVICE

[Install]
WantedBy=multi-user.target
UNIT
)
if [[ ! -f $UNIT ]] || [[ "$(cat "$UNIT")" != "$NEW_UNIT" ]]; then
  log "writing $UNIT"
  printf '%s\n' "$NEW_UNIT" > "$UNIT"
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
fi

# --- switch, restart, check -----------------------------------------------------
PREVIOUS=$(readlink -f "$CURRENT" 2>/dev/null || true)

switch_to() {
  ln -sfn "$1" "$CURRENT.tmp"
  mv -Tf "$CURRENT.tmp" "$CURRENT"
}

# Healthy = the service answers on $PORT without a 5xx, and the process
# listening there belongs to this service (not a leftover `next start`).
healthy() {
  local code pid
  for _ in $(seq 1 45); do
    sleep 2
    systemctl is-active --quiet "$SERVICE" || continue
    code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$PORT/login" || true)
    [[ $code =~ ^[1-4][0-9][0-9]$ ]] || continue
    pid=$(ss -Hltnp "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
    if [[ -n $pid ]] && ! grep -q "/$SERVICE.service" "/proc/$pid/cgroup" 2>/dev/null; then
      echo "port $PORT is held by pid $pid, which is not $SERVICE.service; stop it first" >&2
      return 1
    fi
    log "answering on :$PORT (HTTP $code)"
    return 0
  done
  return 1
}

switch_to "$RELEASE"
log "restarting $SERVICE"
systemctl restart "$SERVICE"

if ! healthy; then
  echo "---- last log lines ----" >&2
  journalctl -u "$SERVICE" -n 60 --no-pager -o cat >&2 || true
  if [[ -n $PREVIOUS && -d $PREVIOUS && $PREVIOUS != "$RELEASE" ]]; then
    echo "rolling back to $PREVIOUS" >&2
    switch_to "$PREVIOUS"
    systemctl restart "$SERVICE"
  fi
  die "$(basename "$RELEASE") did not come up"
fi

# --- prune old releases ---------------------------------------------------------
ls -1dt "$RELEASES"/*/ 2>/dev/null | tail -n +$((KEEP_RELEASES + 1)) | while read -r old; do
  old=${old%/}
  [[ $old == "$RELEASE" || $old == "$PREVIOUS" ]] && continue
  rm -rf "$old"
done

log "✅ $SERVICE now runs $(basename "$RELEASE")"
