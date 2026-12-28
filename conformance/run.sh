#!/usr/bin/env bash
# Run the official MCP client conformance scenarios against pi-mcp-adapter's
# real McpServerManager and OAuth stack.
#
# Usage:
#   npm run test:conformance
#   bash conformance/run.sh --scenario initialize
#   bash conformance/run.sh --scenario auth/metadata-default --verbose
set -euo pipefail
set -m

cd "$(dirname "$0")/.."

RESULTS_DIR="${CONFORMANCE_RESULTS_DIR:-conformance/results}"
DRIVER="bash conformance/driver.sh"
TIMEOUT="${CONFORMANCE_TIMEOUT_MS:-90000}"

referee_dir=""
log_file=""
stream_dir=""
stream_fd_open=0
tee_pid=""
child_pid=""
child_leader_reaped=0
drain_incomplete=0

# Returns 0 when a live non-zombie member exists, 1 when none exist, 2 on ps/awk failure.
group_has_live_process() {
  local pgid="$1"
  local ps_output=""
  if ! ps_output="$(ps -eo pgid=,stat=)"; then
    echo "Warning: unable to inspect process group $pgid (ps failed)" >&2
    return 2
  fi
  local state=""
  if ! state="$(awk -v g="$pgid" '$1 == g && $2 !~ /^Z/ { found=1 } END { print (found ? "LIVE" : "NONE") }' <<<"$ps_output")"; then
    echo "Warning: unable to inspect process group $pgid (awk failed)" >&2
    return 2
  fi
  if [[ "$state" == "LIVE" ]]; then
    return 0
  fi
  if [[ "$state" == "NONE" ]]; then
    return 1
  fi
  echo "Warning: unable to inspect process group $pgid (unexpected status: $state)" >&2
  return 2
}

drain_process_group() {
  local pgid="$1"
  local max_attempts="$2"
  local leader_reaped="$3"
  kill -TERM -- "-$pgid" 2>/dev/null || true
  if [[ "$leader_reaped" -eq 0 ]]; then
    kill -TERM "$pgid" 2>/dev/null || true
  fi
  local attempts=0
  local live_rc=0
  local saw_none=0
  while true; do
    live_rc=0
    group_has_live_process "$pgid" || live_rc=$?
    if [[ "$live_rc" -eq 1 ]]; then
      saw_none=1
      break
    fi
    if [[ "$live_rc" -ne 0 ]]; then
      kill -KILL -- "-$pgid" 2>/dev/null || true
      if [[ "$leader_reaped" -eq 0 ]]; then
        kill -KILL "$pgid" 2>/dev/null || true
      fi
      drain_incomplete=1
      echo "Warning: process group $pgid state is unknown; skipping cleanup of temporary state" >&2
      return 1
    fi
    attempts=$((attempts + 1))
    if [[ "$attempts" -ge "$max_attempts" ]]; then
      kill -KILL -- "-$pgid" 2>/dev/null || true
      if [[ "$leader_reaped" -eq 0 ]]; then
        kill -KILL "$pgid" 2>/dev/null || true
      fi
      break
    fi
    sleep 0.1
  done
  if [[ "$saw_none" -eq 0 && "$attempts" -ge "$max_attempts" ]]; then
    local kill_attempts=0
    while [[ "$kill_attempts" -lt 20 ]]; do
      live_rc=0
      group_has_live_process "$pgid" || live_rc=$?
      if [[ "$live_rc" -eq 1 ]]; then
        saw_none=1
        break
      fi
      if [[ "$live_rc" -ne 0 ]]; then
        break
      fi
      kill_attempts=$((kill_attempts + 1))
      sleep 0.1
    done
  fi
  if [[ "$saw_none" -eq 0 ]]; then
    live_rc=0
    group_has_live_process "$pgid" || live_rc=$?
    if [[ "$live_rc" -ne 1 ]]; then
      kill -KILL -- "-$pgid" 2>/dev/null || true
      if [[ "$leader_reaped" -eq 0 ]]; then
        kill -KILL "$pgid" 2>/dev/null || true
      fi
      drain_incomplete=1
      if [[ "$live_rc" -eq 0 ]]; then
        echo "Warning: process group $pgid still has live processes after SIGKILL; skipping cleanup of temporary state" >&2
      else
        echo "Warning: process group $pgid state is unknown after SIGKILL; skipping cleanup of temporary state" >&2
      fi
      return 1
    fi
  fi
  if [[ "$leader_reaped" -eq 0 ]]; then
    wait "$pgid" 2>/dev/null || true
  fi
}

cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM
  if [[ -n "$child_pid" ]]; then
    if ! drain_process_group "$child_pid" 100 "$child_leader_reaped"; then
      if [[ "$status" -eq 0 ]]; then
        status=1
      fi
    fi
    child_pid=""
    child_leader_reaped=0
  fi
  if [[ "$stream_fd_open" -eq 1 ]]; then
    exec 3>&-
    stream_fd_open=0
  elif [[ -n "$tee_pid" ]]; then
    kill -TERM "$tee_pid" 2>/dev/null || true
  fi
  if [[ "$drain_incomplete" -eq 1 ]]; then
    if [[ -n "$tee_pid" ]]; then
      kill -TERM "$tee_pid" 2>/dev/null || true
      tee_pid=""
    fi
    echo "Warning: retaining temporary directories/files because owned processes are still running" >&2
    exit "$status"
  fi
  if [[ -n "$tee_pid" ]]; then
    local tee_rc=0
    wait "$tee_pid" 2>/dev/null || tee_rc=$?
    tee_pid=""
    if [[ "$tee_rc" -ne 0 && "$status" -eq 0 ]]; then
      status="$tee_rc"
    fi
  fi
  if [[ -n "$stream_dir" ]]; then
    rm -rf "$stream_dir"
  fi
  if [[ -n "$referee_dir" ]]; then
    rm -rf "$referee_dir"
  fi
  if [[ -n "$log_file" ]]; then
    rm -f "$log_file"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_owned() {
  local redirect_fd3=0
  if [[ "${1:-}" == "--fd3" ]]; then
    redirect_fd3=1
    shift
  fi
  if [[ "$redirect_fd3" -eq 1 ]]; then
    "$@" >&3 2>&3 &
  else
    "$@" &
  fi
  child_pid=$!
  child_leader_reaped=0
  local pgid="$child_pid"
  local status=0
  wait "$pgid" || status=$?
  child_leader_reaped=1
  local live_rc=0
  group_has_live_process "$pgid" || live_rc=$?
  if [[ "$live_rc" -eq 0 ]]; then
    if ! drain_process_group "$pgid" 100 1; then
      return 1
    fi
  elif [[ "$live_rc" -ne 1 ]]; then
    drain_incomplete=1
    return 1
  fi
  child_pid=""
  child_leader_reaped=0
  return "$status"
}

allows_client_error() {
  [[ "$1" == "auth/scope-retry-limit" || "$1" == "auth/resource-mismatch" ]]
}

# Preserve the official CLI's focused-scenario workflow. Full-suite execution
# below is deliberately sequential: pre-registered clients bind an exact local
# callback port, so the CLI's parallel --suite mode creates false port-contention
# failures between otherwise independent scenarios.
focused_scenario=""
suite_requested=0
arguments=("$@")
for ((index = 0; index < ${#arguments[@]}; index += 1)); do
  argument="${arguments[index]}"
  case "$argument" in
    --scenario)
      if ((index + 1 < ${#arguments[@]})); then
        focused_scenario="${arguments[index + 1]}"
        index=$((index + 1))
      fi
      ;;
    --scenario=*)
      focused_scenario="${argument#--scenario=}"
      ;;
    --suite)
      suite_requested=1
      if ((index + 1 < ${#arguments[@]})); then
        index=$((index + 1))
      fi
      ;;
    --suite=*)
      suite_requested=1
      ;;
  esac
done

if [[ "$suite_requested" -eq 1 ]]; then
  echo "conformance/run.sh runs the complete client matrix sequentially; use --scenario for a focused run" >&2
  exit 2
fi

referee_dir="$(mktemp -d "${TMPDIR:-/tmp}/pi-mcp-referee.XXXXXX")"
log_file="$(mktemp "${TMPDIR:-/tmp}/pi-mcp-conformance-log.XXXXXX")"
run_owned bash conformance/prepare-referee.sh "$referee_dir"
CONFORMANCE=(node "$referee_dir/dist/index.js")

if [[ -n "$focused_scenario" ]]; then
  stream_dir="$(mktemp -d "${TMPDIR:-/tmp}/pi-mcp-conformance-stream.XXXXXX")"
  stream_fifo="$stream_dir/out"
  mkfifo "$stream_fifo"
  tee "$log_file" <"$stream_fifo" &
  tee_pid=$!
  exec 3>"$stream_fifo"
  stream_fd_open=1
  set +e
  run_owned --fd3 "${CONFORMANCE[@]}" client \
    --command "$DRIVER" \
    --timeout "$TIMEOUT" \
    --output-dir "$RESULTS_DIR" \
    "$@"
  focused_status=$?
  set -e
  exec 3>&-
  stream_fd_open=0
  tee_status=0
  if [[ "$drain_incomplete" -eq 0 ]]; then
    wait "$tee_pid" || tee_status=$?
    tee_pid=""
    rm -rf "$stream_dir"
    stream_dir=""
  else
    kill -TERM "$tee_pid" 2>/dev/null || true
    tee_pid=""
  fi
  if [[ "$focused_status" -ne 0 ]]; then
    exit "$focused_status"
  fi
  if [[ "$tee_status" -ne 0 ]]; then
    echo "Failed to capture MCP client conformance output (tee exit $tee_status)" >&2
    exit "$tee_status"
  fi
  if grep -q "Client timed out after" "$log_file"; then
    echo "MCP client conformance timed out" >&2
    exit 1
  fi
  if grep -q "Client exited with code" "$log_file" \
    && ! allows_client_error "$focused_scenario"; then
    echo "MCP client exited unexpectedly despite passing wire checks" >&2
    exit 1
  fi
  exit 0
fi

rm -rf "$RESULTS_DIR"
mkdir -p "$RESULTS_DIR"

run_owned "${CONFORMANCE[@]}" list --client >"$log_file"
scenarios="$(awk '/^Client scenarios/{found=1; next} found && /^  - /{print $2}' "$log_file")"
if [[ -z "$scenarios" ]]; then
  echo "Unable to list MCP client conformance scenarios" >&2
  exit 1
fi

failed=0

while IFS= read -r scenario; do
  [[ -z "$scenario" ]] && continue
  printf '%-52s' "$scenario"
  if run_owned "${CONFORMANCE[@]}" client \
    --command "$DRIVER" \
    --scenario "$scenario" \
    --timeout "$TIMEOUT" \
    --output-dir "$RESULTS_DIR" \
    "$@" >"$log_file" 2>&1; then
    # The referee evaluates wire checks separately from client-process failures.
    if grep -q "Client timed out after" "$log_file"; then
      echo "FAIL"
      tail -40 "$log_file"
      failed=1
    elif grep -q "Client exited with code" "$log_file" \
      && ! allows_client_error "$scenario"; then
      echo "FAIL"
      tail -40 "$log_file"
      failed=1
    else
      echo "PASS"
    fi
  else
    echo "FAIL"
    tail -40 "$log_file"
    failed=1
    if [[ "$drain_incomplete" -ne 0 ]]; then
      echo "Stopping conformance suite because a previous scenario failed to drain" >&2
      break
    fi
  fi
done <<< "$scenarios"

if [[ "$failed" -ne 0 ]]; then
  echo "MCP client conformance failed; inspect $RESULTS_DIR" >&2
  exit 1
fi

echo "All MCP client conformance scenarios passed."
