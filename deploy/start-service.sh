#!/usr/bin/env bash
# Run wacrm in production on a plain server (no Docker), and optionally register it with systemd.
#
#   ./deploy/start-service.sh            start in the background and return (systemd service if installed, else nohup)
#   ./deploy/start-service.sh run        run in the foreground (what systemd calls; Ctrl+C stops it)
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

STATE=${XDG_STATE_HOME:-$HOME/.local/state}/wacrm
mkdir -p "$STATE"
LOG=$STATE/wacrm.log
PIDFILE=$STATE/wacrm.pid
installed() { [[ -f /etc/systemd/system/$SERVICE.service ]]; }

case "${1:-start}" in
  start)
    if installed; then
      sudo systemctl start $SERVICE
      echo "started via systemd: ./deploy/start-service.sh logs"
    else
      if [[ -f $PIDFILE ]] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then echo "already running (pid $(cat "$PIDFILE"))"; exit 0; fi
      # setsid + nohup: survives closing the terminal / ssh session
      if command -v setsid >/dev/null; then setsid nohup "$0" run >>"$LOG" 2>&1 < /dev/null &
      else nohup "$0" run >>"$LOG" 2>&1 < /dev/null & fi
      echo $! > "$PIDFILE"
      echo "started in the background (pid $!), log: $LOG"
    fi
    ;;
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
  logs)    if installed; then sudo journalctl -u $SERVICE -f -o cat; else tail -f "$LOG"; fi ;;
  restart) if installed; then sudo systemctl restart $SERVICE; else "$0" stop; sleep 1; "$0" start; fi ;;
  stop)
    if installed; then sudo systemctl stop $SERVICE
    elif [[ -f $PIDFILE ]]; then kill -- -"$(cat "$PIDFILE")" 2>/dev/null || kill "$(cat "$PIDFILE")"; rm -f "$PIDFILE"; echo stopped
    else echo "not running"; fi ;;
  *) echo "Usage: $0 [start|run|install|update|status|logs|restart|stop]" >&2; exit 1 ;;
esac
