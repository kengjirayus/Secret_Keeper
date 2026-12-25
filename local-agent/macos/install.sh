#!/usr/bin/env bash
# Secret Keeper - macOS Local Heartbeat Installer
# Installs heartbeat.sh into ~/.secret-keeper/ and registers a launchd LaunchAgent
# that checks every 15 minutes and sends at most 1 heartbeat every 6 hours when active.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_SCRIPT="$SCRIPT_DIR/heartbeat.sh"
STATE_DIR="$HOME/.secret-keeper"
INSTALLED_SCRIPT="$STATE_DIR/heartbeat.sh"
CONFIG_FILE="$STATE_DIR/config.env"
PLIST_LABEL="com.secretkeeper.heartbeat"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_LABEL}.plist"

if [[ ! -f "$SOURCE_SCRIPT" ]]; then
  echo "Error: heartbeat.sh not found at $SOURCE_SCRIPT" >&2
  exit 1
fi

echo "=================================================="
echo "  Secret Keeper - macOS Heartbeat Setup"
echo "=================================================="
echo ""

# 1. GAS Web App URL
read -r -p "1) GAS Web App URL (https://script.google.com/macros/s/.../exec): " GAS_WEBAPP_URL
GAS_WEBAPP_URL="${GAS_WEBAPP_URL// /}"
if [[ -z "$GAS_WEBAPP_URL" ]]; then
  echo "Error: GAS_WEBAPP_URL cannot be empty." >&2
  exit 1
fi
if [[ "$GAS_WEBAPP_URL" != https://script.google.com/macros/s/*/exec ]]; then
  echo "Warning: URL does not match standard GAS Web App format (https://script.google.com/macros/s/.../exec)."
  read -r -p "Continue anyway? [y/N]: " confirm_url
  [[ "$confirm_url" =~ ^[Yy]$ ]] || exit 1
fi

# 2. Heartbeat Secret
echo ""
echo "2) HEARTBEAT_SECRET (ต้องตรงกับ Script Property 'HEARTBEAT_SECRET' บน GAS, อย่างน้อย 16 ตัวอักษร)"
read -r -p "   กด Enter เพื่อสุ่มสร้างใหม่อัตโนมัติ หรือวางค่าที่ตั้งไว้แล้ว: " HEARTBEAT_SECRET
if [[ -z "$HEARTBEAT_SECRET" ]]; then
  HEARTBEAT_SECRET="$(openssl rand -hex 24)"
  echo ""
  echo "   >>> สุ่มสร้าง HEARTBEAT_SECRET ให้แล้ว:"
  echo "   $HEARTBEAT_SECRET"
  echo "   >>> กรุณาคัดลอกค่านี้ไปใส่ใน GAS > Project Settings > Script Properties (Key: HEARTBEAT_SECRET)"
  echo ""
fi

if (( ${#HEARTBEAT_SECRET} < 16 )); then
  echo "Error: HEARTBEAT_SECRET must be at least 16 characters long." >&2
  exit 1
fi

# 3. Device Name
DEFAULT_DEVICE="$(scutil --get ComputerName 2>/dev/null || hostname -s)"
DEFAULT_DEVICE="$(printf '%s' "$DEFAULT_DEVICE" | tr -cd '[:alnum:]._ -' | cut -c1-40)"
read -r -p "3) Device Name [${DEFAULT_DEVICE}]: " DEVICE_NAME
DEVICE_NAME="${DEVICE_NAME:-$DEFAULT_DEVICE}"

# 4. Intervals
read -r -p "4) ส่ง Heartbeat ห่างกันอย่างน้อยกี่ชั่วโมง [6]: " INTERVAL_HOURS
INTERVAL_HOURS="${INTERVAL_HOURS:-6}"
if ! [[ "$INTERVAL_HOURS" =~ ^[0-9]+$ ]] || (( INTERVAL_HOURS < 1 )); then
  echo "Error: Interval hours must be a positive integer." >&2
  exit 1
fi
MIN_INTERVAL_SECONDS=$(( INTERVAL_HOURS * 3600 ))

read -r -p "5) ถือว่ากำลังใช้งานอยู่ถ้า Idle ไม่เกินกี่นาที [10]: " MAX_IDLE_MINS
MAX_IDLE_MINS="${MAX_IDLE_MINS:-10}"
if ! [[ "$MAX_IDLE_MINS" =~ ^[0-9]+$ ]] || (( MAX_IDLE_MINS < 1 )); then
  echo "Error: Max idle minutes must be a positive integer." >&2
  exit 1
fi
MAX_IDLE_SECONDS=$(( MAX_IDLE_MINS * 60 ))

# Copy script & write config safely with chmod 600
mkdir -p "$STATE_DIR" "$HOME/Library/LaunchAgents"
chmod 700 "$STATE_DIR"

cp "$SOURCE_SCRIPT" "$INSTALLED_SCRIPT"
chmod 700 "$INSTALLED_SCRIPT"

umask 077
cat > "$CONFIG_FILE" <<EOF
# Secret Keeper macOS Heartbeat Configuration
# Keep this file private (chmod 600)
GAS_WEBAPP_URL='${GAS_WEBAPP_URL}'
HEARTBEAT_SECRET='${HEARTBEAT_SECRET}'
DEVICE_NAME='${DEVICE_NAME}'
MIN_INTERVAL_SECONDS=${MIN_INTERVAL_SECONDS}
MAX_IDLE_SECONDS=${MAX_IDLE_SECONDS}
EOF
chmod 600 "$CONFIG_FILE"

# Write LaunchAgent plist (runs every 15 minutes = 900s)
cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${PLIST_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${INSTALLED_SCRIPT}</string>
    </array>
    <key>StartInterval</key>
    <integer>900</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${STATE_DIR}/launchd.stdout.log</string>
    <key>StandardErrorPath</key>
    <string>${STATE_DIR}/launchd.stderr.log</string>
</dict>
</plist>
EOF

# Reload LaunchAgent cleanly
USER_UID="$(id -u)"
launchctl bootout "gui/${USER_UID}" "$PLIST_PATH" 2>/dev/null || launchctl unload "$PLIST_PATH" 2>/dev/null || true
if ! launchctl bootstrap "gui/${USER_UID}" "$PLIST_PATH" 2>/dev/null; then
  launchctl load "$PLIST_PATH"
fi

echo ""
echo "✅ ติดตั้งเรียบร้อยแล้ว!"
echo "   Script : $INSTALLED_SCRIPT"
echo "   Config : $CONFIG_FILE (chmod 600)"
echo "   Agent  : $PLIST_PATH (เช็คทุก 15 นาที, ส่งเมื่อ active ทุก ${INTERVAL_HOURS} ชม.)"
echo ""
echo "คำสั่งที่มีประโยชน์:"
echo "   ดูสถานะ       : $INSTALLED_SCRIPT --status"
echo "   ทดสอบไม่ยิงจริง : $INSTALLED_SCRIPT --dry-run"
echo "   ทดสอบยิงทันที  : $INSTALLED_SCRIPT --force"
echo ""

read -r -p "ต้องการทดสอบยิง Heartbeat ทันทีเลยไหม? (ต้องตั้ง HEARTBEAT_SECRET และ Deploy GAS แล้ว) [y/N]: " run_test
if [[ "$run_test" =~ ^[Yy]$ ]]; then
  echo ""
  "$INSTALLED_SCRIPT" --force || true
fi
