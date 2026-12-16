#!/bin/bash
# Runs on the Mac. Builds the engine, stages the Bartleby files and runs the remote steps.
#   bartleby/provision.sh [--host bartleby.local]
set -euo pipefail

HOST=bartleby.local
while [ "$#" -gt 0 ]; do
  case $1 in
    --host) HOST=${2:?--host needs a value}; shift 2 ;;
    *) echo "provision: unknown argument $1" >&2; exit 2 ;;
  esac
done

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)

name=$(git config user.name || true)
email=$(git config user.email || true)
[ -n "$name" ] && [ -n "$email" ] || { echo "provision: set git user.name and user.email on this Mac first" >&2; exit 2; }

npm --prefix "$repo/engine" run build

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

for f in "$here"/*.sh; do
  [ "$(basename "$f")" = provision.sh ] || cp "$f" "$stage/"
done
cp -R "$here/bin" "$stage/bin"
mkdir "$stage/audit"
cp "$repo/engine/dist/src/bartleby/ownership-audit.js" "$repo/engine/dist/src/bartleby/layout.js" "$repo/engine/dist/src/bartleby/proc-table.js" "$stage/audit/"
printf '{"type":"module"}\n' > "$stage/audit/package.json"
mkdir "$stage/runner"
cp "$repo/engine/dist/src/bartleby/runner.js" "$repo/engine/dist/src/bartleby/layout.js" "$repo/engine/dist/src/bartleby/protocol.js" "$repo/engine/dist/src/bartleby/proc-table.js" "$stage/runner/"
printf '{"type":"module"}\n' > "$stage/runner/package.json"

rsync -a --delete --chmod=Du=rwx,Dgo=,Fu=rwx,Fgo= "$stage"/ "$HOST:.friday-provision/"

status=0
ssh -n "$HOST" "$(printf '%q ' bash .friday-provision/provision-remote.sh --git-name "$name" --git-email "$email")" || status=$?
exit "$status"
