#!/bin/bash
# The one interactive step: installs a token for quickwin, then checks it. Run as mike with a terminal:
#   ssh -t bartleby.local bash .friday-provision/install-quickwin-secrets.sh claude
#   ssh -t bartleby.local bash .friday-provision/install-quickwin-secrets.sh gitlab-read
set -euo pipefail

kind=${1:-}
case $kind in
  claude)
    file=/home/quickwin/.claude-oauth-token
    prefix=sk-ant-oat
    prompt='Claude login token for quickwin: '
    check=/srv/quickwin/bin/check-claude-login.sh
    ;;
  gitlab-read)
    file=/home/quickwin/.gitlab-read-token
    prefix=glpat-
    prompt='GitLab read token for quickwin (scopes read_api, read_repository): '
    check=/srv/quickwin/bin/check-read-token.sh
    ;;
  *) echo "usage: install-quickwin-secrets.sh claude|gitlab-read" >&2; exit 2 ;;
esac

read -rs -p "$prompt" tok < /dev/tty
echo >&2
[ -n "$tok" ] || { echo "install-quickwin-secrets: empty token" >&2; exit 1; }
case $tok in
  "$prefix"*) ;;
  *) echo "install-quickwin-secrets: the token does not start with $prefix" >&2; exit 1 ;;
esac

cd /
printf '%s\n' "$tok" | sudo -n -u quickwin -H sh -c 'umask 077; cat > "$1.new" && mv -f "$1.new" "$1"' sh "$file"
unset tok

if ! sudo -n -u quickwin -H "$check" "$file" < /dev/null; then
  sudo -n -u quickwin -H rm -f "$file" < /dev/null
  echo "install-quickwin-secrets: the token failed its check and was deleted" >&2
  exit 1
fi
echo "installed and checked: $file"
