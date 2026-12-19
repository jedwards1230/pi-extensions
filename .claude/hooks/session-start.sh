#!/bin/bash
# Hook: SessionStart
# Fires once when a fresh Claude Code session begins (not on resume).
#
# Primary use: detect the runtime environment and install any tools that
# are not present in the container image. In Claude Code Web, each session
# starts from a clean ephemeral container, so tools must be installed here.
#
# IMPORTANT: All informational messages go to stderr (>&2).
# Only structured JSON should go to stdout (consumed by Claude as context).
# Always exit 0 — never block the session from starting.

set +e  # Never exit on error in session-start

# Detect Claude Code Web vs local devcontainer
if [ "${CLAUDE_CODE_REMOTE:-}" = "true" ]; then
  echo "[session-start] Running in Claude Code Web (ephemeral container)" >&2

  # Web containers start from a fresh clone: install dependencies (and the pinned pi CLI).
  if command -v npm >/dev/null 2>&1 && [ ! -d "$CLAUDE_PROJECT_DIR/node_modules" ]; then
    (cd "$CLAUDE_PROJECT_DIR" && npm ci --no-audit --no-fund >&2) \
      || echo "[session-start] npm ci failed; run it manually" >&2
  fi
else
  echo "[session-start] Running in local devcontainer — tools pre-installed" >&2
fi

echo "[session-start] Done" >&2

# Always exit 0 — never block the session from starting
exit 0
