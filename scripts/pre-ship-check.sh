#!/usr/bin/env bash
# Pre-ship check (AF-018): a customer zip must never contain a real .env file.
# .env.local holds the owner's real secrets (Mongo URI, JWT secret,
# encryption key, provider keys) — it must never ship with real values.
# Only placeholder env files are allowed in a distribution:
#   - .env.example (placeholders) is always allowed.
#   - .env.local is allowed ONLY when it is byte-identical to the tree's
#     own .env.example (placeholder-only, same <...> places to fill in).
#     Any other .env file, or a .env.local that differs from .env.example,
#     still fails the check.
#
# The reference is the tree's .env.example, resolved relative to this
# script's own location — so run the tree's copy against the staging dir.
# The reference file itself is never in the staging dir.
#
# Usage: bash scripts/pre-ship-check.sh <staging-dir>
#   exit 0 — only allowed env files found
#   exit 1 — a real or unexpected .env file was found; remove it before zipping
set -u

DIR="${1:-}"
if [ -z "$DIR" ]; then
  echo "pre-ship-check: FAIL — usage: bash scripts/pre-ship-check.sh <staging-dir>" >&2
  exit 1
fi
if [ ! -d "$DIR" ]; then
  echo "pre-ship-check: FAIL — staging dir not found: $DIR" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TREE_EXAMPLE="$SCRIPT_DIR/../.env.example"

STATUS=0
while IFS= read -r -d '' ENV_FILE; do
  BASE="$(basename "$ENV_FILE")"
  if [ "$BASE" = ".env.example" ]; then
    continue
  fi
  if [ "$BASE" = ".env.local" ]; then
    if [ -f "$TREE_EXAMPLE" ] && cmp -s "$ENV_FILE" "$TREE_EXAMPLE"; then
      echo "pre-ship-check: OK — $ENV_FILE is byte-identical to .env.example (placeholders only)"
      continue
    fi
    echo "pre-ship-check: FAIL — .env.local differs from .env.example (real values?); remove it before zipping: $ENV_FILE" >&2
    STATUS=1
    continue
  fi
  echo "pre-ship-check: FAIL — unexpected .env file in staging dir, remove before zipping: $ENV_FILE" >&2
  STATUS=1
done < <(find "$DIR" -name '.env*' -print0 2>/dev/null)

if [ "$STATUS" -ne 0 ]; then
  exit 1
fi

echo "pre-ship-check: PASS — only placeholder env files in $DIR"
exit 0
