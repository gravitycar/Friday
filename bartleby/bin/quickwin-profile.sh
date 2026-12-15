#!/bin/bash
# Runs as quickwin: writes the v1 block of ~/.profile, replacing the old block. Safe to rerun.
set -euo pipefail
umask 077

PROFILE="$HOME/.profile"
src=$PROFILE
[ -f "$src" ] || src=/dev/null
tmp="$PROFILE.new.$$"
trap 'rm -f "$tmp"' EXIT

awk '
  skip == "old" { if ($0 ~ /^export NPM_READ_TOKEN=/) skip = ""; next }
  skip == "new" { if ($0 == "# --- end friday v1 ---") skip = ""; next }
  $0 == "# --- friday quickwin ---" { skip = "old"; next }
  $0 == "# --- friday v1 ---" { skip = "new"; next }
  { print }
  END { if (skip != "") exit 3 }
' "$src" > "$tmp" || { echo "quickwin-profile: an old block in $PROFILE has no end line; fix it by hand" >&2; exit 1; }

cat >> "$tmp" <<'BLOCK'
# --- friday v1 ---
export PATH="/srv/quickwin/bin:/srv/quickwin/toolchains/claude/bin:/srv/quickwin/toolchains/node-22.23.4/bin:/srv/quickwin/toolchains/go-1.26.10/bin:/usr/local/bin:/usr/bin:/bin"
if [ -r "$HOME/.claude-oauth-token" ]; then
  CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME/.claude-oauth-token")"
  export CLAUDE_CODE_OAUTH_TOKEN
fi
# --- end friday v1 ---
BLOCK
mv -f "$tmp" "$PROFILE"
