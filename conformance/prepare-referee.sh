#!/usr/bin/env bash
set -euo pipefail

# Published conformance 0.1.16 source; the fixture correction changes no checks.
REVISION=21a9a2febd7100d7c17ac1021ee7f2ed9f66a1e0
EXPECTED_SHA256=1a7552831269080475f5018db618c1c85dd510be2db373d766f04232bfa127f1
PATCH="$(cd "$(dirname "$0")" && pwd)/idp-discovery.patch"
DESTINATION="$1"

tarball=""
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
      echo "Warning: process group $pgid state is unknown; skipping cleanup of $tarball" >&2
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
        echo "Warning: process group $pgid still has live processes after SIGKILL; skipping cleanup of $tarball" >&2
      else
        echo "Warning: process group $pgid state is unknown after SIGKILL; skipping cleanup of $tarball" >&2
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
    if ! drain_process_group "$child_pid" 50 "$child_leader_reaped"; then
      drain_incomplete=1
      if [[ "$status" -eq 0 ]]; then
        status=1
      fi
    fi
    child_pid=""
    child_leader_reaped=0
  fi
  if [[ "$drain_incomplete" -eq 0 && -n "$tarball" ]]; then
    rm -f "$tarball"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

launch_isolated() {
  if command -v setsid >/dev/null 2>&1; then
    setsid "$@" &
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' "$@" &
  elif command -v perl >/dev/null 2>&1; then
    perl -MPOSIX=setsid -e 'setsid() >= 0 or die "setsid: $!"; exec @ARGV or die "exec: $!"' -- "$@" &
  else
    echo "Missing setsid, python3, or perl to isolate process groups" >&2
    exit 1
  fi
  child_pid=$!
  child_leader_reaped=0
}

run_owned() {
  launch_isolated "$@"
  local pgid="$child_pid"
  local status=0
  wait "$pgid" || status=$?
  child_leader_reaped=1
  local live_rc=0
  group_has_live_process "$pgid" || live_rc=$?
  if [[ "$live_rc" -eq 0 ]]; then
    if ! drain_process_group "$pgid" 50 1; then
      drain_incomplete=1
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

verify_sha256() {
  local file="$1"
  local expected="$2"
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    echo "Missing sha256sum or shasum to verify conformance referee archive" >&2
    exit 1
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "Conformance referee checksum mismatch: expected $expected, got $actual" >&2
    exit 1
  fi
}

tarball="$(mktemp "${TMPDIR:-/tmp}/pi-mcp-conformance-referee.XXXXXX")"

run_owned curl --fail --silent --show-error --location \
  --retry 3 --retry-delay 2 --retry-all-errors \
  --output "$tarball" \
  "https://github.com/modelcontextprotocol/conformance/archive/$REVISION.tar.gz"
verify_sha256 "$tarball" "$EXPECTED_SHA256"
run_owned tar -xzf "$tarball" --strip-components=1 -C "$DESTINATION"
run_owned git -C "$DESTINATION" apply "$PATCH"
cd "$DESTINATION"
run_owned npm ci --ignore-scripts --no-audit --no-fund
run_owned npm run build
