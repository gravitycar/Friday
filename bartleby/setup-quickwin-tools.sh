#!/bin/bash
# Mike step: toolchains, corepack, the mike-owned Claude, etc/gitconfig and quickwin's profile block. Safe to rerun.
#   bash setup-quickwin-tools.sh --git-name <name> --git-email <email> < /dev/null
set -euo pipefail
umask 022

GIT_NAME=
GIT_EMAIL=
while [ "$#" -gt 0 ]; do
  case $1 in
    --git-name) GIT_NAME=${2:?--git-name needs a value}; shift 2 ;;
    --git-email) GIT_EMAIL=${2:?--git-email needs a value}; shift 2 ;;
    *) echo "setup-quickwin-tools: unknown argument $1" >&2; exit 2 ;;
  esac
done

valid() {
  case $1 in
    '' | *$'\n'* | *'"'* | *\\*) return 1 ;;
  esac
}
valid "$GIT_NAME" || { echo "setup-quickwin-tools: --git-name must be set and hold no newline, quote or backslash" >&2; exit 2; }
valid "$GIT_EMAIL" || { echo "setup-quickwin-tools: --git-email must be set and hold no newline, quote or backslash" >&2; exit 2; }

NODE_DIR=/srv/quickwin/toolchains/node-22.23.4
GO_DIR=/srv/quickwin/toolchains/go-1.26.10
CLAUDE_BIN=/srv/quickwin/toolchains/claude/bin/claude
GITCONFIG=/srv/quickwin/etc/gitconfig

copy_toolchain() {
  local src=$1 dest=$2 rel=$3
  [ -d "$src" ] || { echo "setup-quickwin-tools: missing $src (install it with asdf first)" >&2; exit 1; }
  if [ -x "$dest/$rel" ] && cmp -s "$src/$rel" "$dest/$rel"; then return 0; fi
  rm -rf "$dest.new"
  cp -a "$src" "$dest.new"
  chmod -R go-w "$dest.new"
  rm -rf "$dest"
  mv "$dest.new" "$dest"
}

copy_toolchain "$HOME/.asdf/installs/nodejs/22.23.4" "$NODE_DIR" bin/node
copy_toolchain "$HOME/.asdf/installs/golang/1.26.10/go" "$GO_DIR" bin/go
"$NODE_DIR/bin/node" --version
"$GO_DIR/bin/go" version

PATH="$NODE_DIR/bin:$PATH" "$NODE_DIR/bin/corepack" enable --install-directory "$NODE_DIR/bin"

if [ -x "$HOME/.local/bin/claude" ]; then
  claude_cmd="$HOME/.local/bin/claude"
elif claude_cmd=$(command -v claude 2>/dev/null) && [ -n "$claude_cmd" ]; then
  :
else
  echo "setup-quickwin-tools: claude is not installed for $(id -un): not at $HOME/.local/bin/claude and not on PATH ($PATH)" >&2
  exit 1
fi
for d in /srv/quickwin/toolchains/claude /srv/quickwin/toolchains/claude/bin; do
  [ ! -L "$d" ] || { echo "setup-quickwin-tools: $d is a symlink" >&2; exit 1; }
done
src=$(readlink -f "$claude_cmd")
install -D -m 0755 "$src" "$CLAUDE_BIN.new"
mv -f "$CLAUDE_BIN.new" "$CLAUDE_BIN"
mine=$("$claude_cmd" --version)
theirs=$("$CLAUDE_BIN" --version)
[ "$mine" = "$theirs" ] || { echo "setup-quickwin-tools: installed claude reports $theirs, expected $mine" >&2; exit 1; }

tmp=$(mktemp "$GITCONFIG.XXXXXX")
{
  printf '[user]\n'
  printf '\tname = "%s"\n' "$GIT_NAME"
  printf '\temail = "%s"\n' "$GIT_EMAIL"
  printf '[core]\n'
  printf '\teditor = true\n'
  printf '[credential]\n'
  printf '\thelper =\n'
  printf '[credential "https://gitlab.com"]\n'
  printf '\thelper = /srv/quickwin/bin/git-credential-gitlab-read /home/quickwin/.gitlab-read-token\n'
} > "$tmp"
chmod 0644 "$tmp"
mv -f "$tmp" "$GITCONFIG"

(cd / && sudo -n -u quickwin -H /srv/quickwin/bin/quickwin-profile.sh < /dev/null)

echo "quickwin tools:"
"$NODE_DIR/bin/node" --version
"$GO_DIR/bin/go" version
echo "claude $theirs"
