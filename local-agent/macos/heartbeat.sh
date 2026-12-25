#!/usr/bin/env bash
# Secret Keeper - macOS Local Human-Activity Heartbeat Agent
# Sends a check-in heartbeat to Google Apps Script ONLY when:
#   1. Screen is unlocked and a user is logged in on the console
#   2. Real mouse/keyboard activity occurred within MAX_IDLE_SECONDS (default: 600s / 10 min)
#   3. At least MIN_INTERVAL_SECONDS (default: 21600s / 6 hours) passed since last successful send
#
# Usage:
#   heartbeat.sh            # Normal scheduled run (enforces throttle + human activity check)
#   heartbeat.sh --status   # Show current state, lock status, idle time, and next send time
#   heartbeat.sh --dry-run  # Evaluate all checks without sending HTTP request
#   heartbeat.sh --force    # Send heartbeat immediately (bypasses throttle & idle check; for testing)

set -euo pipefail

STATE_DIR="${SECRET_KEEPER_DIR:-$HOME/.secret-keeper}"
CONFIG_FILE="${SECRET_KEEPER_CONFIG:-$STATE_DIR/config.env}"
STATE_FILE="$STATE_DIR/last_heartbeat_epoch"
LOG_FILE="$STATE_DIR/heartbeat.log"

MODE="normal"
case "${1:-}" in
  --force)   MODE="force" ;;
  --dry-run) MODE="dry-run" ;;
  --status)  MODE="status" ;;
  "")        MODE="normal" ;;
  *)
    echo "Usage: $0 [--status | --dry-run | --force]" >&2
    exit 2
    ;;
esac

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

log_msg() {
  local level="$1"
  local msg="$2"
  local ts
  ts="$(date '+%Y-%m-%d %H:%M:%S')"
  local line="[$ts] [$level] $msg"
  printf '%s\n' "$line" >> "$LOG_FILE"
  if [[ "$MODE" != "normal" ]]; then
    printf '%s\n' "$line"
  fi
}

trim_one_log() {
  local f="$1"
  if [[ -f "$f" ]]; then
    local lines
    lines=$(wc -l < "$f" 2>/dev/null || echo 0)
    if (( lines > 500 )); then
      tail -n 300 "$f" > "${f}.tmp" && mv "${f}.tmp" "$f"
    fi
  fi
}

trim_log() {
  trim_one_log "$LOG_FILE"
  trim_one_log "$STATE_DIR/launchd.stdout.log"
  trim_one_log "$STATE_DIR/launchd.stderr.log"
}
trap trim_log EXIT

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

# Load configuration
if [[ ! -f "$CONFIG_FILE" ]]; then
  log_msg "ERROR" "Config file not found: $CONFIG_FILE (run install.sh first)"
  exit 1
fi

# shellcheck disable=SC1090
source "$CONFIG_FILE"

GAS_WEBAPP_URL="${GAS_WEBAPP_URL:-}"
HEARTBEAT_SECRET="${HEARTBEAT_SECRET:-}"
DEVICE_NAME="${DEVICE_NAME:-$(scutil --get ComputerName 2>/dev/null || hostname -s)}"
OWNER_LINE_ID="${OWNER_LINE_ID:-}"
MIN_INTERVAL_SECONDS="${MIN_INTERVAL_SECONDS:-21600}"
MAX_IDLE_SECONDS="${MAX_IDLE_SECONDS:-600}"

if [[ -z "$GAS_WEBAPP_URL" || -z "$HEARTBEAT_SECRET" ]]; then
  log_msg "ERROR" "GAS_WEBAPP_URL or HEARTBEAT_SECRET is empty in $CONFIG_FILE"
  exit 1
fi

# --- Detection functions (fail-closed) ---

is_screen_unlocked() {
  # 1. Check IOConsoleLocked via ioreg + plutil (works on Intel & Apple Silicon)
  local console_locked
  console_locked="$(ioreg -n Root -d1 -k IOConsoleLocked -a 2>/dev/null | plutil -extract IOConsoleLocked raw - 2>/dev/null || echo "true")"
  if [[ "$console_locked" != "false" ]]; then
    return 1
  fi

  # 2. Double-check IOConsoleUsers for CGSSessionScreenIsLocked and LoginDone
  # (Use pure bash pattern matching to avoid SIGPIPE with pipefail + grep -q on large ioreg output)
  local console_users
  console_users="$(ioreg -n Root -d1 -k IOConsoleUsers 2>/dev/null || echo "")"
  if [[ "$console_users" == *'"CGSSessionScreenIsLocked"=Yes'* ]]; then
    return 1
  fi
  if [[ "$console_users" != *'"kCGSessionLoginDoneKey"=Yes'* ]]; then
    return 1
  fi

  return 0
}

get_hid_idle_seconds() {
  ioreg -c IOHIDSystem 2>/dev/null | awk '!found && /HIDIdleTime/ {val=int($NF/1000000000); found=1} END {if (found) print val}'
}

get_last_sent_epoch() {
  if [[ -f "$STATE_FILE" ]]; then
    local val
    val="$(cat "$STATE_FILE" 2>/dev/null || echo 0)"
    if [[ "$val" =~ ^[0-9]+$ ]]; then
      printf '%s' "$val"
      return
    fi
  fi
  printf '0'
}

now_epoch="$(date +%s)"
last_sent_epoch="$(get_last_sent_epoch)"
elapsed_seconds=$(( now_epoch - last_sent_epoch ))

unlocked="false"
if is_screen_unlocked; then
  unlocked="true"
fi
idle_seconds="$(get_hid_idle_seconds || echo "")"

if [[ "$MODE" == "status" ]]; then
  masked_token="***${HEARTBEAT_SECRET: -4}"
  last_sent_human="Never"
  next_eligible_human="Now"
  if (( last_sent_epoch > 0 )); then
    last_sent_human="$(date -r "$last_sent_epoch" '+%Y-%m-%d %H:%M:%S %Z' 2>/dev/null || echo "$last_sent_epoch")"
    next_epoch=$(( last_sent_epoch + MIN_INTERVAL_SECONDS ))
    if (( next_epoch > now_epoch )); then
      next_eligible_human="$(date -r "$next_epoch" '+%Y-%m-%d %H:%M:%S %Z' 2>/dev/null || echo "$next_epoch")"
    fi
  fi
  cat <<EOF
Secret Keeper macOS Heartbeat Status
------------------------------------
Config File    : $CONFIG_FILE
GAS URL        : $GAS_WEBAPP_URL
Device Name    : $DEVICE_NAME
Token          : $masked_token (len=${#HEARTBEAT_SECRET})
Interval       : ${MIN_INTERVAL_SECONDS}s ($(( MIN_INTERVAL_SECONDS / 3600 ))h)
Max Idle       : ${MAX_IDLE_SECONDS}s
Screen Unlocked: $unlocked
HID Idle Time  : ${idle_seconds:-unknown}s
Last Sent      : $last_sent_human
Next Eligible  : $next_eligible_human
Log File       : $LOG_FILE
EOF
  exit 0
fi

# --- Step 1: Client-side throttling (skip if sent recently) ---
if [[ "$MODE" != "force" ]] && (( last_sent_epoch > 0 && elapsed_seconds < MIN_INTERVAL_SECONDS )); then
  remaining=$(( MIN_INTERVAL_SECONDS - elapsed_seconds ))
  if [[ "$MODE" == "dry-run" ]]; then
    log_msg "DRY-RUN" "Throttled: last heartbeat was ${elapsed_seconds}s ago (${remaining}s remaining before next send)."
  fi
  exit 0
fi

# --- Step 2: Human activity verification (unlocked + recent HID input) ---
if [[ "$MODE" != "force" ]]; then
  if [[ "$unlocked" != "true" ]]; then
    if [[ "$MODE" == "dry-run" ]]; then
      log_msg "DRY-RUN" "Skipped: screen is locked or no active console login."
    fi
    exit 0
  fi

  if [[ -z "$idle_seconds" || ! "$idle_seconds" =~ ^[0-9]+$ ]]; then
    log_msg "WARN" "Skipped: could not read HIDIdleTime (fail-closed)."
    exit 0
  fi

  if (( idle_seconds > MAX_IDLE_SECONDS )); then
    if [[ "$MODE" == "dry-run" ]]; then
      log_msg "DRY-RUN" "Skipped: user idle for ${idle_seconds}s (threshold: ${MAX_IDLE_SECONDS}s)."
    fi
    exit 0
  fi
fi

if [[ "$MODE" == "dry-run" ]]; then
  log_msg "DRY-RUN" "Would send heartbeat NOW! (device=$DEVICE_NAME, unlocked=$unlocked, idle=${idle_seconds:-unknown}s)"
  exit 0
fi

# --- Step 3: Send heartbeat POST to GAS Web App ---
# IMPORTANT: Do NOT pass '-X POST' with '-L'. GAS returns 302 redirect on POST;
# curl must follow the 302 with GET to fetch the JSON response body.
esc_token="$(json_escape "$HEARTBEAT_SECRET")"
esc_device="$(json_escape "$DEVICE_NAME")"
if [[ -n "$OWNER_LINE_ID" ]]; then
  esc_owner="$(json_escape "$OWNER_LINE_ID")"
  payload="{\"action\":\"heartbeat\",\"token\":\"${esc_token}\",\"device\":\"${esc_device}\",\"ownerLineId\":\"${esc_owner}\"}"
else
  payload="{\"action\":\"heartbeat\",\"token\":\"${esc_token}\",\"device\":\"${esc_device}\"}"
fi

response="$(curl -sS -L --max-time 30 \
  -H "Content-Type: application/json" \
  --data-binary "$payload" \
  "$GAS_WEBAPP_URL" 2>&1)" || {
  log_msg "ERROR" "Network/curl error sending heartbeat: $response"
  trim_log
  exit 1
}

if [[ "$response" =~ \"ok\"[[:space:]]*:[[:space:]]*true ]]; then
  printf '%s\n' "$now_epoch" > "$STATE_FILE"
  chmod 600 "$STATE_FILE" 2>/dev/null || true
  log_msg "OK" "Heartbeat succeeded (idle=${idle_seconds:-n/a}s): $response"

  # Alert user immediately if any vault is in FINAL_WARNING (not renewed by local heartbeat)
  skipped_fw="$(printf '%s' "$response" | sed -nE 's/.*"skippedFinalWarningCount"[[:space:]]*:[[:space:]]*([0-9]+).*/\1/p')"
  if [[ -n "$skipped_fw" && "$skipped_fw" =~ ^[0-9]+$ ]] && (( skipped_fw > 0 )); then
    log_msg "ALERT" "$skipped_fw vault(s) in FINAL_WARNING were NOT renewed by local heartbeat! Manual LINE/Email check-in required!"
    osascript -e "display notification \"มี Vault ${skipped_fw} รายการอยู่ในสถานะ FINAL_WARNING ต้องกด Check-in เองผ่าน LINE หรือ Email ด่วน!\" with title \"Secret Keeper - เตือนด่วน\" sound name \"Sosumi\"" 2>/dev/null || true
  fi
else
  log_msg "ERROR" "Server rejected or returned unexpected response: $response"
  trim_log
  exit 1
fi

trim_log
exit 0
