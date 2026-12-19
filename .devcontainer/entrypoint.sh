#!/bin/bash
# Devcontainer entrypoint — runs on every container start via postStartCommand.
#
# Keep this script idempotent (safe to run multiple times).
# This script validates that tools are installed and prints a health summary.

set -euo pipefail

echo "=== Devcontainer Health Check ==="

# ---------------------------------------------------------------------------
# Tool version validation
# Verify tools installed by the Dockerfile are present and print versions.
# ---------------------------------------------------------------------------
check_tool() {
  local name="$1"
  local cmd="$2"
  if version=$($cmd 2>/dev/null); then
    printf "  %-18s %s\n" "$name" "$version"
  else
    printf "  %-18s %s\n" "$name" "NOT FOUND"
  fi
}

echo "Tools:"
check_tool "git" "git --version"
check_tool "jq" "jq --version"
check_tool "yq" "yq --version"
check_tool "node" "node --version"
check_tool "npm" "npm --version"

# ---------------------------------------------------------------------------
# Dependency installation (also installs the pinned `pi` CLI used by the smoke test)
# ---------------------------------------------------------------------------
npm ci --no-audit --no-fund

# ---------------------------------------------------------------------------
# Shell aliases
# Source project shell aliases if they exist
# ---------------------------------------------------------------------------
if [ -f "$(dirname "$0")/../scripts/shell-aliases.sh" ]; then
  # shellcheck disable=SC1090
  source "$(dirname "$0")/../scripts/shell-aliases.sh"
fi

echo "=== Health Check Complete ==="
