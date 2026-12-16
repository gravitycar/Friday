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

STATE_DIR=/var/lib/friday
STATE=$STATE_DIR/quickwin-uid-move
HOME_ROOT=/home/$QW
CONTAINER_CGROUP='kubepods|docker|containerd|libpod|crio'

host_pid_ns=$(readlink /proc/1/ns/pid 2>/dev/null || true)
host_user_ns=$(readlink /proc/1/ns/user 2>/dev/null || true)

is_container() {
  local d=$1 ns uns
  if grep -Eq "$CONTAINER_CGROUP" "$d/cgroup" 2>/dev/null; then return 0; fi
  ns=$(readlink "$d/ns/pid" 2>/dev/null || true)
  uns=$(readlink "$d/ns/user" 2>/dev/null || true)
  [ -n "$ns" ] && [ -n "$host_pid_ns" ] && [ -n "$uns" ] && [ -n "$host_user_ns" ] || return 1
  [ "$ns" != "$host_pid_ns" ] && [ "$uns" = "$host_user_ns" ]
}

host_procs_of() {
  local uid=$1 d pid
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    awk -v u="$uid" '/^Uid:/ { exit !($2 == u || $3 == u) }' "$d/status" 2>/dev/null || continue
    if is_container "$d"; then continue; fi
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

refuse_if_mounted() {
  local target source r bad=
  while read -r target source; do
    for r in "$HOME_ROOT" "$ROOT"; do
      case $target in
        "$r") case $source in *\[*) bad="$bad $target(bind)" ;; esac ;;
        "$r"/*) bad="$bad $target" ;;
      esac
    done
  done < <(findmnt -rn -o TARGET,SOURCE)
  if [ -n "$bad" ]; then
    echo "setup-quickwin-user: mounts inside quickwin's folders:$bad; unmount them and rerun" >&2
    exit 1
  fi
}

reown() {
  local flag=$1 old=$2 cmd=$3 r
  for r in "$HOME_ROOT" "$ROOT"; do
    [ -e "$r" ] || continue
    [ ! -L "$r" ] || { echo "setup-quickwin-user: $r is a symlink; remove it by hand" >&2; exit 1; }
    find "$r" -xdev "$flag" "$old" -exec "$cmd" -h "$QW_ID" {} +
  done
}

write_state() {
  [ ! -L "$STATE_DIR" ] || { echo "setup-quickwin-user: $STATE_DIR is a symlink; remove it by hand" >&2; exit 1; }
  install -d -o root -g root -m 0700 "$STATE_DIR"
  [ ! -L "$STATE" ] || { echo "setup-quickwin-user: $STATE is a symlink; remove it by hand" >&2; exit 1; }
  (umask 077; printf 'old_uid=%s\nold_gid=%s\n' "$1" "$2" > "$STATE.new")
  chown root:root "$STATE.new"
  mv -f "$STATE.new" "$STATE"
}

read_state() {
  [ ! -L "$STATE" ] || { echo "setup-quickwin-user: $STATE is a symlink; remove it by hand" >&2; exit 1; }
  [ "$(stat -c '%u %a' "$STATE")" = "0 600" ] || { echo "setup-quickwin-user: $STATE is not root-owned mode 600" >&2; exit 1; }
  state_uid=$(sed -n 's/^old_uid=\([0-9][0-9]*\)$/\1/p' "$STATE")
  state_gid=$(sed -n 's/^old_gid=\([0-9][0-9]*\)$/\1/p' "$STATE")
  [ -n "$state_uid" ] && [ -n "$state_gid" ] || { echo "setup-quickwin-user: $STATE is unreadable; fix or remove it by hand" >&2; exit 1; }
}

if ! id "$QW" >/dev/null 2>&1; then
  if [ -e "$STATE" ]; then
    echo "setup-quickwin-user: $STATE exists but $QW does not; remove the file by hand" >&2
    exit 1
  fi
  if getent group "$QW_ID" >/dev/null || getent passwd "$QW_ID" >/dev/null; then
    echo "setup-quickwin-user: uid or gid $QW_ID is already taken; pick another QW_ID" >&2
    exit 1
  fi
  getent group "$QW" >/dev/null || addgroup --gid "$QW_ID" "$QW"
  adduser --disabled-password --gecos "Friday quick-win worker" --shell /bin/bash --uid "$QW_ID" --ingroup "$QW" "$QW"
else
  cur_uid=$(id -u "$QW")
  cur_gid=$(getent group "$QW" | cut -d: -f3)
  cur_pgid=$(id -g "$QW")
  if [ -e "$STATE" ]; then
    read_state
    old_uid=$state_uid
    old_gid=$state_gid
  else
    old_uid=$cur_uid
    old_gid=$cur_gid
  fi
  if [ -e "$STATE" ] || [ "$cur_uid" != "$QW_ID" ] || [ "$cur_gid" != "$QW_ID" ] || [ "$cur_pgid" != "$QW_ID" ]; then
    owner_of_id=$(getent passwd "$QW_ID" | cut -d: -f1 || true)
    group_of_id=$(getent group "$QW_ID" | cut -d: -f1 || true)
    if { [ -n "$owner_of_id" ] && [ "$owner_of_id" != "$QW" ]; } || { [ -n "$group_of_id" ] && [ "$group_of_id" != "$QW" ]; }; then
      echo "setup-quickwin-user: uid or gid $QW_ID is already taken by someone else; pick another QW_ID" >&2
      exit 1
    fi
    refuse_if_mounted
    if [ "$cur_uid" != "$QW_ID" ] || [ "$cur_gid" != "$QW_ID" ] || [ "$cur_pgid" != "$QW_ID" ]; then
      refuse_if_busy "$cur_uid"
    fi
    [ -e "$STATE" ] || write_state "$old_uid" "$old_gid"
    echo "setup-quickwin-user: moving $QW from uid $old_uid, gid $old_gid to $QW_ID (a new ssh login is needed afterwards to carry the new group)" >&2
    if [ "$cur_gid" != "$QW_ID" ]; then groupmod -g "$QW_ID" "$QW"; fi
    if [ "$cur_uid" != "$QW_ID" ] || [ "$cur_pgid" != "$QW_ID" ]; then usermod -u "$QW_ID" -g "$QW_ID" "$QW"; fi
    if [ "$old_uid" != "$QW_ID" ]; then reown -uid "$old_uid" chown; fi
    if [ "$old_gid" != "$QW_ID" ]; then reown -gid "$old_gid" chgrp; fi
    rm -f "$STATE"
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

[ ! -e "$STATE" ] || { echo "setup-quickwin-user: $STATE still exists; the move is not finished" >&2; exit 1; }
echo "quickwin is ready:"
id "$QW"
echo "$OWNER groups: $(id -nG "$OWNER")"
