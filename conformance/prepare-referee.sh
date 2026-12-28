#!/usr/bin/env bash
set -euo pipefail

# Published conformance 0.1.16 source; the fixture correction changes no checks.
REVISION=21a9a2febd7100d7c17ac1021ee7f2ed9f66a1e0
EXPECTED_SHA256=1a7552831269080475f5018db618c1c85dd510be2db373d766f04232bfa127f1
PATCH="$(cd "$(dirname "$0")" && pwd)/idp-discovery.patch"
DESTINATION="$1"

tarball=""

cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM
  if [[ -n "$tarball" ]]; then
    rm -f "$tarball"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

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

curl --fail --silent --show-error --location \
  --retry 3 --retry-delay 2 --retry-all-errors \
  --output "$tarball" \
  "https://github.com/modelcontextprotocol/conformance/archive/$REVISION.tar.gz"
verify_sha256 "$tarball" "$EXPECTED_SHA256"
tar -xzf "$tarball" --strip-components=1 -C "$DESTINATION"
git -C "$DESTINATION" apply "$PATCH"
cd "$DESTINATION"
npm ci --ignore-scripts --no-audit --no-fund
npm run build
