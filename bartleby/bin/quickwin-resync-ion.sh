#!/bin/bash
# Resyncs Bartleby's Ion stack to the current quickwin checkout. Run as quickwin, as a file, from inside a clone:
#   /srv/quickwin/bin/quickwin-resync-ion.sh < /dev/null
set -euo pipefail
umask 077

fail() { echo "quickwin-resync-ion: $*" >&2; exit 2; }

[ "$(id -un)" = quickwin ] || fail "runs only as quickwin"
top=$(git rev-parse --show-toplevel 2>/dev/null) || fail "not inside a git checkout"
real=$(realpath "$top")
case $real in
  /srv/quickwin/work/*) ;;
  *) fail "$real is not a clone under /srv/quickwin/work/" ;;
esac
[ -f "$top/packages/hasura/Makefile" ] || fail "$top has no packages/hasura/Makefile"

cd "$top"
step() { echo; echo "=== $(date +%H:%M:%S) $*"; }

step "yarn install"
yarn install 2>&1 | tail -2
git checkout -- .yarn/cache

step "cypress binary"
npx cypress verify >/dev/null 2>&1 || npx cypress install 2>&1 | tail -2

step "hasura: migrate, reload, setup"
(cd packages/hasura && PW=$(sed -n 's/^ADMIN_PW := //p' Makefile) \
  && hasura migrate apply --admin-secret "$PW" 2>&1 | tail -1 \
  && hasura metadata reload --admin-secret "$PW" 2>&1 | tail -1 \
  && make setup 2>&1 | tail -3)

step "app dev server"
for pid in $(pgrep -u "$(id -u)" -f 'yarn start --client-web-socket-url-port' || true) $(pgrep -u "$(id -u)" -x webpack || true); do kill "$pid" || true; done
sleep 2
mkdir -p "$HOME/logs"
setsid nohup yarn app > "$HOME/logs/app.log" 2>&1 < /dev/null &
for i in $(seq 1 90); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/)" = 200 ] && break
  sleep 5
done
echo "app http 200 after ~$((i * 5))s"
sleep 15
echo "missing modules: $(curl -s http://localhost:3000/main.js | grep -c webpackMissingModule || true)"
