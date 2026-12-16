#!/bin/bash
# Mike step: stage Ion's local environment files for quickwin. No clones, mirrors or git commands. Safe to rerun.
set -euo pipefail
umask 022

for f in .env packages/app/.env; do
  src="$HOME/metarouter/ion/$f"
  [ -f "$src" ] || { echo "setup-quickwin-repos: missing $src" >&2; exit 1; }
  dest="/srv/quickwin/env/ion/$f"
  install -D -m 0640 -g quickwin "$src" "$dest.new"
  mv -f "$dest.new" "$dest"
done
echo "staged Ion env files in /srv/quickwin/env/ion"
