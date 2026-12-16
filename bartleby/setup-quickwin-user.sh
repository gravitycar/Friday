#!/bin/bash
# Root step: the quickwin account, its groups, sudoers rule, folders, cron and linger settings. Safe to rerun.
# Run by provision-remote.sh as: sudo -n bash setup-quickwin-user.sh < /dev/null
set -euo pipefail

OWNER=mike
QW=quickwin
ROOT=/srv/quickwin
QW_ID=61001

[ "$(id -u)" -eq 0 ] || { echo "setup-quickwin-user: must run as root" >&2; exit 1; }

command -v getfacl >/dev/null 2>&1 || apt-get install -y acl

host_pid_ns=$(readlink /proc/1/ns/pid 2>/dev/null || true)

host_procs_of() {
  local uid=$1 d pid ns
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    awk -v u="$uid" '/^Uid:/ { exit !($2 == u || $3 == u) }' "$d/status" 2>/dev/null || continue
    ns=$(readlink "$d/ns/pid" 2>/dev/null || true)
    if [ -n "$ns" ] && [ -n "$host_pid_ns" ] && [ "$ns" != "$host_pid_ns" ]; then continue; fi
    echo "$pid"
  done
}

refuse_if_busy() {
  local uid=$1 pids pid
  pids=$(host_procs_of "$uid")
  for pid in $pids; do
    if tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -q '^FRIDAY_RESUME='; then
      echo "setup-quickwin-user: a Bartleby Resume session is open (pid $pid); close it and rerun" >&2
      exit 1
    fi
  done
  if [ -n "$pids" ]; then
    echo "setup-quickwin-user: $QW (uid $uid) still has host processes: $(tr '\n' ' ' <<< "$pids"); end them and rerun" >&2
    exit 1
  fi
}

reown() {
  local flag=$1 old=$2 cmd=$3 r
  for r in "/home/$QW" "$ROOT"; do
    [ -e "$r" ] || continue
    [ ! -L "$r" ] || { echo "setup-quickwin-user: $r is a symlink; remove it by hand" >&2; exit 1; }
    find "$r" -xdev "$flag" "$old" -exec "$cmd" -h "$QW_ID" {} +
  done
}

if ! id "$QW" >/dev/null 2>&1; then
  if getent group "$QW_ID" >/dev/null || getent passwd "$QW_ID" >/dev/null; then
    echo "setup-quickwin-user: uid or gid $QW_ID is already taken; pick another QW_ID" >&2
    exit 1
  fi
  getent group "$QW" >/dev/null || addgroup --gid "$QW_ID" "$QW"
  adduser --disabled-password --gecos "Friday quick-win worker" --shell /bin/bash --uid "$QW_ID" --ingroup "$QW" "$QW"
else
  old_uid=$(id -u "$QW")
  old_gid=$(getent group "$QW" | cut -d: -f3)
  if [ "$old_uid" != "$QW_ID" ] || [ "$old_gid" != "$QW_ID" ] || [ "$(id -g "$QW")" != "$QW_ID" ]; then
    owner_of_id=$(getent passwd "$QW_ID" | cut -d: -f1 || true)
    group_of_id=$(getent group "$QW_ID" | cut -d: -f1 || true)
    if { [ -n "$owner_of_id" ] && [ "$owner_of_id" != "$QW" ]; } || { [ -n "$group_of_id" ] && [ "$group_of_id" != "$QW" ]; }; then
      echo "setup-quickwin-user: uid or gid $QW_ID is already taken by someone else; pick another QW_ID" >&2
      exit 1
    fi
    refuse_if_busy "$old_uid"
    echo "setup-quickwin-user: moving $QW from uid $old_uid, gid $old_gid to $QW_ID" >&2
    if [ "$old_gid" != "$QW_ID" ]; then groupmod -g "$QW_ID" "$QW"; fi
    usermod -u "$QW_ID" -g "$QW_ID" "$QW"
    if [ "$old_uid" != "$QW_ID" ]; then reown -uid "$old_uid" chown; fi
    if [ "$old_gid" != "$QW_ID" ]; then reown -gid "$old_gid" chgrp; fi
  fi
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
