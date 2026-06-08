#!/usr/bin/env bash
# Install memo-mon-mcp as a systemd user service.
# - Builds the project (if needed)
# - Enables linger so the service runs even when not logged in
# - Passes PATH, DBUS, XDG_RUNTIME_DIR so notify-send and sudo work
# - Auto-restarts on failure

set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MONITOR_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SERVICE_NAME="memo-mon-mcp"
SERVICE_FILE="$HOME/.config/systemd/user/${SERVICE_NAME}.service"

if ! command -v systemctl >/dev/null; then
  echo "systemctl not found — this installer targets systemd (Linux with user services)"
  exit 1
fi

cd "$MONITOR_DIR"
if [ ! -d node_modules ]; then
  echo "→ installing dependencies"
  npm install --no-audit --no-fund --prefer-offline --ignore-scripts
fi
if [ ! -d dist ]; then
  echo "→ building"
  npm run build
fi

mkdir -p "$MONITOR_DIR/logs" "$MONITOR_DIR/run"
mkdir -p "$(dirname "$SERVICE_FILE")"

# Snapshot current env so notify-send (DBUS) and sudo (PATH) work
{
  echo "Environment=NODE_ENV=production"
  echo "Environment=PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
  echo "Environment=HOME=$HOME"
  echo "Environment=USER=$USER"
  if [ -n "$DBUS_SESSION_BUS_ADDRESS" ]; then
    echo "Environment=DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS"
  fi
  if [ -n "$XDG_RUNTIME_DIR" ]; then
    echo "Environment=XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"
  fi
} > /tmp/memo-mon-mcp.env

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Memory & storage watchdog MCP server
After=network.target docker.service
Wants=docker.service

[Service]
Type=simple
WorkingDirectory=${MONITOR_DIR}
ExecStart=${MONITOR_DIR}/bin/memo-mon-mcp start
Restart=always
RestartSec=10
StandardOutput=append:${MONITOR_DIR}/logs/systemd.log
StandardError=append:${MONITOR_DIR}/logs/systemd.log
$(cat /tmp/memo-mon-mcp.env)

[Install]
WantedBy=default.target
EOF

chmod 600 /tmp/memo-mon-mcp.env
rm -f /tmp/memo-mon-mcp.env

# Enable lingering so the user service runs even when no login session is active
echo "→ enabling lingering for $USER (so the monitor runs without an open session)"
loginctl enable-linger "$USER" 2>/dev/null || sudo loginctl enable-linger "$USER" 2>/dev/null || echo "  (could not enable linger; service will run only while logged in)"

# Stop any previous instance
systemctl --user stop "${SERVICE_NAME}.service" 2>/dev/null || true
systemctl --user daemon-reload
systemctl --user enable "${SERVICE_NAME}.service"
systemctl --user start "${SERVICE_NAME}.service"

sleep 2
echo ""
echo "================================================================"
echo "  Installed: ${SERVICE_NAME}.service"
echo "================================================================"
echo "Status:    systemctl --user status ${SERVICE_NAME}"
echo "Logs:      tail -f ${MONITOR_DIR}/logs/monitor.log"
echo "            tail -f ${MONITOR_DIR}/logs/systemd.log"
echo "Stop:      systemctl --user stop ${SERVICE_NAME}"
echo "Disable:   systemctl --user disable ${SERVICE_NAME}"
echo ""
echo "Current state:"
systemctl --user status "${SERVICE_NAME}.service" --no-pager 2>&1 | head -15
