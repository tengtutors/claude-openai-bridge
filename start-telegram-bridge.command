#!/bin/zsh

SCRIPT_DIR="${0:A:h}"
PID_FILE="/tmp/claude-openai-bridge.pid"

cleanup() {
  rm -f "$PID_FILE"
}

trap cleanup EXIT INT TERM

cd "$SCRIPT_DIR" || exit 1

if [[ -f "$PID_FILE" ]]; then
  existing_pid="$(cat "$PID_FILE" 2>/dev/null)"
  if [[ -n "$existing_pid" ]] && kill -0 "$existing_pid" 2>/dev/null; then
    echo "Claude OpenAI Bridge is already running with PID $existing_pid."
    echo "Press Enter to close this window."
    read
    exit 0
  fi
  rm -f "$PID_FILE"
fi

npm start &
bridge_pid=$!
echo "$bridge_pid" > "$PID_FILE"
wait "$bridge_pid"

status=$?
echo
echo "Bridge exited with status $status."
echo "Press Enter to close this window."
read
exit "$status"
