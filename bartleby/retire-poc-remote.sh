#!/bin/bash
set -euo pipefail

list="${1:-}"
if [ -z "$list" ] || [ ! -f "$list" ]; then
  echo "usage: retire-poc-remote.sh <list file>" >&2
  exit 2
fi

if [ "$(id -un)" != "mike" ]; then
  echo "run this as mike" >&2
  exit 2
fi

if pgrep -u quickwin >/dev/null 2>&1; then
  echo "quickwin has running processes; pause Friday first" >&2
  exit 2
fi

bad() {
  echo "refused list line: $1" >&2
  exit 2
}

declare -a kinds=()
declare -a paths=()

while IFS= read -r line || [ -n "$line" ]; do
  [ -n "$line" ] || continue
  kind="${line%% *}"
  p="${line#* }"
  [ "$kind" != "$line" ] || bad "$line"
  case "$p" in
    *" "* | *..* | */) bad "$line" ;;
  esac
  case "$kind" in
    root)
      [[ "$p" =~ ^/srv/quickwin/[A-Za-z0-9._-]+$ ]] || bad "$line"
      case "${p##*/}" in
        bin | toolchains | etc | env | runs | work) bad "$line" ;;
      esac
      ;;
    worker)
      [[ "$p" =~ ^/srv/quickwin/work/[A-Za-z0-9._-]+$ || "$p" =~ ^/home/quickwin/\.local/(bin|share)/claude$ ]] || bad "$line"
      ;;
    owner)
      [[ "$p" =~ ^/srv/quickwin/bin/[A-Za-z0-9._-]+$ ]] || bad "$line"
      ;;
    *) bad "$line" ;;
  esac
  kinds+=("$kind")
  paths+=("$p")
done <"$list"

for i in "${!paths[@]}"; do
  kind="${kinds[$i]}"
  p="${paths[$i]}"
  case "$kind" in
    root) as=(sudo -n) ;;
    worker) as=(sudo -n -u quickwin) ;;
    owner) as=() ;;
  esac
  if "${as[@]+"${as[@]}"}" test -e "$p" || "${as[@]+"${as[@]}"}" test -L "$p"; then
    "${as[@]+"${as[@]}"}" rm -rf --one-file-system -- "$p"
    echo "removed $p"
  else
    echo "absent $p"
  fi
done
