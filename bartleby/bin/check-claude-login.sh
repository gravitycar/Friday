#!/bin/bash
# Runs as quickwin: checks the Claude login token file with one tiny run.
set -euo pipefail

file=${1:?token file}
IFS= read -r tok < "$file"
export CLAUDE_CODE_OAUTH_TOKEN=$tok
unset tok
out=$(/srv/quickwin/toolchains/claude/bin/claude -p 'Reply with OK.' --model haiku --setting-sources "" --strict-mcp-config --output-format json --max-budget-usd 0.05 < /dev/null)
printf '%s' "$out" | /srv/quickwin/toolchains/node-22.23.4/bin/node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let r = JSON.parse(s);
  if (Array.isArray(r)) r = r.filter((m) => m.type === "result").pop();
  if (!r || r.is_error !== false) { console.error("claude run failed: " + s.slice(0, 300)); process.exit(1); }
});
'
echo "claude login ok"
