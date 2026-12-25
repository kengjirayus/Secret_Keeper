#!/usr/bin/env bash
# Secret Keeper - macOS Local Heartbeat Uninstaller

set -euo pipefail

PLIST_LABEL="com.secretkeeper.heartbeat"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_LABEL}.plist"
STATE_DIR="$HOME/.secret-keeper"
USER_UID="$(id -u)"

if [[ -f "$PLIST_PATH" ]]; then
  launchctl bootout "gui/${USER_UID}" "$PLIST_PATH" 2>/dev/null || launchctl unload "$PLIST_PATH" 2>/dev/null || true
  rm -f "$PLIST_PATH"
  echo "✅ ลบ LaunchAgent ($PLIST_PATH) แล้ว"
else
  echo "ℹ️  ไม่พบ LaunchAgent ที่ $PLIST_PATH"
fi

if [[ -d "$STATE_DIR" ]]; then
  read -r -p "ต้องการลบโฟลเดอร์ตั้งค่าและ Log ($STATE_DIR) ด้วยไหม? [y/N]: " remove_dir
  if [[ "$remove_dir" =~ ^[Yy]$ ]]; then
    rm -rf "$STATE_DIR"
    echo "✅ ลบ $STATE_DIR เรียบร้อยแล้ว"
  else
    echo "ℹ️  เก็บ $STATE_DIR ไว้ตามเดิม"
  fi
fi
