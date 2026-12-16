#!/bin/bash
# Runs as mike on Bartleby, from ~/.friday-provision. Every step is a file with stdin from /dev/null.
set -euo pipefail
umask 022

GIT_NAME=
GIT_EMAIL=
while [ "$#" -gt 0 ]; do
  case $1 in
    --git-name) GIT_NAME=${2:?--git-name needs a value}; shift 2 ;;
    --git-email) GIT_EMAIL=${2:?--git-email needs a value}; shift 2 ;;
    *) echo "provision-remote: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -n "$GIT_NAME" ] && [ -n "$GIT_EMAIL" ] || { echo "provision-remote: --git-name and --git-email are required" >&2; exit 2; }

STAGE=$HOME/.friday-provision

sudo -n bash "$STAGE/setup-quickwin-user.sh" < /dev/null

qw_gid=$(getent group quickwin | cut -d: -f3)
if ! id -G | tr ' ' '\n' | grep -qx "$qw_gid"; then
  echo "provision-remote: quickwin's group ID changed; run bartleby/provision.sh again (a new ssh login picks up the new group). Log out and back in on Bartleby too." >&2
  exit 1
fi

for f in "$STAGE"/bin/*; do
  install -m 0755 "$f" /srv/quickwin/bin/
done
if [ -L /srv/quickwin/bin/audit ] || { [ -e /srv/quickwin/bin/audit ] && [ ! -O /srv/quickwin/bin/audit ]; }; then
  echo "provision-remote: /srv/quickwin/bin/audit is a symlink or not owned by $(id -un)" >&2
  exit 1
fi
install -d -m 0755 /srv/quickwin/bin/audit
for f in "$STAGE"/audit/*; do
  install -m 0644 "$f" /srv/quickwin/bin/audit/
done

if [ -L /srv/quickwin/bin/runner ] || { [ -e /srv/quickwin/bin/runner ] && [ ! -O /srv/quickwin/bin/runner ]; }; then
  echo "provision-remote: /srv/quickwin/bin/runner is a symlink or not owned by $(id -un)" >&2
  exit 1
fi
install -d -m 0755 /srv/quickwin/bin/runner
for f in "$STAGE"/runner/*; do
  install -m 0644 "$f" /srv/quickwin/bin/runner/
done

bash "$STAGE/setup-quickwin-tools.sh" --git-name "$GIT_NAME" --git-email "$GIT_EMAIL" < /dev/null
bash "$STAGE/setup-quickwin-repos.sh" < /dev/null

status=0
bash /srv/quickwin/bin/ownership-audit.sh < /dev/null || status=$?
if [ "$status" -ne 0 ]; then
  echo "provision-remote: the ownership audit failed (exit $status); see its findings above. One possible cause on a fresh machine is that the tokens are not installed yet (install-quickwin-secrets.sh)." >&2
fi
exit "$status"
