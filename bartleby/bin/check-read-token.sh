#!/bin/bash
# Runs as quickwin: checks the GitLab read token file. The token travels on stdin only.
set -euo pipefail

file=${1:?token file}
IFS= read -r tok < "$file"
resp=$(printf 'PRIVATE-TOKEN: %s\n' "$tok" | curl -fsS -H @- https://gitlab.com/api/v4/personal_access_tokens/self)
unset tok
printf '%s' "$resp" | /srv/quickwin/toolchains/node-22.23.4/bin/node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const t = JSON.parse(s);
  const scopes = [...t.scopes].sort().join(",");
  if (t.active !== true) { console.error("token is not active"); process.exit(1); }
  if (scopes !== "read_api,read_repository") {
    console.error("token has scope " + scopes + "; Bartleby takes only read_api and read_repository");
    process.exit(1);
  }
});
'
GIT_TERMINAL_PROMPT=0 git -c include.path=/srv/quickwin/etc/gitconfig ls-remote https://gitlab.com/metarouter/ion.git HEAD > /dev/null
echo "read token ok"
