#!/bin/bash
# Root step: the quickwin account, its groups, sudoers rule, folders, cron and linger settings. Safe to rerun.
# Run by provision-remote.sh as: sudo -n bash setup-quickwin-user.sh < /dev/null
set -euo pipefail

OWNER=mike
QW=quickwin
ROOT=/srv/quickwin

[ "$(id -u)" -eq 0 ] || { echo "setup-quickwin-user: must run as root" >&2; exit 1; }

command -v getfacl >/dev/null 2>&1 || apt-get install -y acl

if ! id "$QW" >/dev/null 2>&1; then
  adduser --disabled-password --gecos "Friday quick-win worker" --shell /bin/bash "$QW"
fi

OWNER_GROUPS=$(id -nG "$OWNER")
for g in sudo admin wheel adm docker lxd libvirt disk shadow users "$OWNER" $OWNER_GROUPS; do
  [ "$g" = "$QW" ] && continue
  gpasswd -d "$QW" "$g" >/dev/null 2>&1 || true
done
usermod -aG "$QW" "$OWNER"

SUDOERS=/etc/sudoers.d/friday-quickwin
echo "$OWNER ALL=($QW) NOPASSWD: ALL" > "$SUDOERS.new"
chmod 0440 "$SUDOERS.new"
visudo -cf "$SUDOERS.new"
mv -f "$SUDOERS.new" "$SUDOERS"

bash "$(dirname "$0")/secure-quickwin-trees.sh" --root "$ROOT" --owner "$OWNER" --worker "$QW"
chmod 0750 "/home/$QW"

touch /etc/cron.deny
grep -qx "$QW" /etc/cron.deny || echo "$QW" >> /etc/cron.deny
if [ -x /usr/bin/at ]; then
  touch /etc/at.deny
  grep -qx "$QW" /etc/at.deny || echo "$QW" >> /etc/at.deny
fi
loginctl disable-linger "$QW" || true

if [ -x "/home/$OWNER/.local/bin/hasura" ]; then
  install -o root -g root -m 0755 "/home/$OWNER/.local/bin/hasura" /usr/local/bin/hasura
fi

echo "quickwin is ready:"
id "$QW"
echo "$OWNER groups: $(id -nG "$OWNER")"
