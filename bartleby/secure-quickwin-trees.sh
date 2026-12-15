#!/bin/bash
# Root step: makes /srv/quickwin root-owned, sets aside anything quickwin could have planted in the trees mike
# runs from, then creates and owns the trees. Called by setup-quickwin-user.sh. Safe to rerun.
set -euo pipefail

ROOT=/srv/quickwin
OWNER=mike
WORKER=quickwin
while [ "$#" -gt 0 ]; do
  case $1 in
    --root) ROOT=${2:?--root needs a value}; shift 2 ;;
    --owner) OWNER=${2:?--owner needs a value}; shift 2 ;;
    --worker) WORKER=${2:?--worker needs a value}; shift 2 ;;
    *) echo "secure-quickwin-trees: unknown argument $1" >&2; exit 2 ;;
  esac
done

fail() { echo "secure-quickwin-trees: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "must run as root"
[ ! -L "$ROOT" ] || fail "$ROOT is a symlink; remove it by hand"

pkill -u "$WORKER" || true
for _ in 1 2 3 4 5; do
  pgrep -u "$WORKER" > /dev/null 2>&1 || break
  sleep 1
done
pkill -KILL -u "$WORKER" || true

trusted=no
if [ -d "$ROOT" ] && [ -n "$(find "$ROOT" -maxdepth 0 -user root -gid 0 -print)" ]; then
  trusted=yes
fi

install -d -o root -g 0 -m 0755 "$ROOT"
chmod g-s "$ROOT"

for t in bin toolchains etc env runs work; do
  [ ! -L "$ROOT/$t" ] || fail "$ROOT/$t is a symlink; remove it by hand"
done
q=$(mktemp -d "$ROOT/quarantine.XXXXXX")
chmod 0700 "$q"
moved=0
set_aside() {
  moved=$((moved + 1))
  local dest="$q/$moved-$(basename "$1")"
  if [ -e "$dest" ] || [ -L "$dest" ]; then fail "$dest already exists"; fi
  mv -- "$1" "$dest"
  echo "secure-quickwin-trees: moved $1 to $dest" >&2
}
foreign() {
  [ -n "$(find "$1" ! -user "$OWNER" ! -user root -print)" ]
}

if [ "$trusted" = no ] && { [ -e "$ROOT/quarantine" ] || [ -L "$ROOT/quarantine" ]; }; then
  set_aside "$ROOT/quarantine"
fi

for t in toolchains etc; do
  p=$ROOT/$t
  if [ -e "$p" ] && { [ "$trusted" = no ] || foreign "$p"; }; then
    set_aside "$p"
  fi
done

if [ -e "$ROOT/bin" ]; then
  if [ -n "$(find "$ROOT/bin" -maxdepth 0 ! -user "$OWNER" ! -user root -print)" ]; then
    set_aside "$ROOT/bin"
  else
    while IFS= read -r -d '' entry; do
      if foreign "$entry"; then set_aside "$entry"; fi
    done < <(find "$ROOT/bin" -mindepth 1 -maxdepth 1 \( -type d -o -type l \) -print0)
  fi
fi

install -d -o "$OWNER" -g "$OWNER" -m 0755 "$ROOT/bin" "$ROOT/toolchains" "$ROOT/etc"
install -d -o "$OWNER" -g "$WORKER" -m 0750 "$ROOT/env" "$ROOT/runs"
install -d -o "$WORKER" -g "$WORKER" -m 2770 "$ROOT/work"

for t in bin toolchains etc; do
  chown -hR "$OWNER:$OWNER" "$ROOT/$t"
  chmod -R go-w "$ROOT/$t"
  find "$ROOT/$t" -type d -exec chmod g-s {} +
done
for t in env runs; do
  chown -hR "$OWNER:$WORKER" "$ROOT/$t"
  chmod -R go-w,o-rwx "$ROOT/$t"
  find "$ROOT/$t" -type d -exec chmod g-s {} +
done
