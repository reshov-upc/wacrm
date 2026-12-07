#!/usr/bin/env bash
# Run wacrm in production on a plain server (no Docker), and optionally register it with systemd.
#
#   ./deploy/start-service.sh            run the app in the foreground (what systemd calls)
#   ./deploy/start-service.sh install   build, write /etc/systemd/system/wacrm.service, enable and start it
#   ./deploy/start-service.sh update     pull-free rebuild: clean build, then restart the service
#   ./deploy/start-service.sh status|logs|restart|stop
#
# Settings come from the usual Next.js env files in the repo root (.env.production, .env.local).
# PORT defaults to 3000: PORT=3003 ./deploy/start-service.sh install
set -euo pipefail

cd "$(dirname "$0")/.."
APP_DIR=$PWD
SERVICE=wacrm
PORT=${PORT:-3000}

build() {
  # A stale .next (for example from `next dev`) breaks the typecheck, so always start clean.
  rm -rf .next
  npm ci
  npm run build
}

case "${1:-run}" in
  run)
    [[ -f .next/BUILD_ID ]] || { echo "No production build found. Run: npm run build (or ./deploy/start-service.sh update)" >&2; exit 1; }
    export NODE_ENV=production
    exec npm run start -- -p "$PORT"
    ;;
  install)
    build
    NPM_DIR=$(dirname "$(command -v npm)")
    sudo tee /etc/systemd/system/$SERVICE.service >/dev/null <<UNIT
[Unit]
Description=wacrm (Next.js)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=PORT=$PORT
Environment=PATH=$NPM_DIR:/usr/local/bin:/usr/bin:/bin
ExecStart=$APP_DIR/deploy/start-service.sh run
Restart=always
RestartSec=3
# Give in-flight requests a moment on restart
TimeoutStopSec=20
SyslogIdentifier=$SERVICE

[Install]
WantedBy=multi-user.target
UNIT
    sudo systemctl daemon-reload
    sudo systemctl enable --now $SERVICE
    sudo systemctl status $SERVICE --no-pager
    ;;
  update)
    build
    sudo systemctl restart $SERVICE
    sudo systemctl status $SERVICE --no-pager
    ;;
  status)  sudo systemctl status $SERVICE --no-pager ;;
  logs)    sudo journalctl -u $SERVICE -f -o cat ;;
  restart) sudo systemctl restart $SERVICE ;;
  stop)    sudo systemctl stop $SERVICE ;;
  *) echo "Usage: $0 [run|install|update|status|logs|restart|stop]" >&2; exit 1 ;;
esac
