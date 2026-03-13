#!/bin/zsh

PID_FILE="/tmp/claude-openai-bridge.pid"

if [[ ! -f "$PID_FILE" ]]; then
  echo "Claude OpenAI Bridge is not running."
  echo "Press Enter to close this window."
  read
  exit 0
fi

bridge_pid="$(cat "$PID_FILE" 2>/dev/null)"

if [[ -z "$bridge_pid" ]]; then
  rm -f "$PID_FILE"
  echo "PID file was empty and has been cleared."
  echo "Press Enter to close this window."
  read
  exit 0
fi

if kill -0 "$bridge_pid" 2>/dev/null; then
  kill "$bridge_pid"
  rm -f "$PID_FILE"
  echo "Stopped Claude OpenAI Bridge (PID $bridge_pid)."
else
  rm -f "$PID_FILE"
  echo "Bridge was not running. Cleared stale PID file."
fi

echo "Press Enter to close this window."
read
