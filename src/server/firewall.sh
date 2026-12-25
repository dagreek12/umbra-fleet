#!/usr/bin/env bash
# The firewall tool that Umbra Fleet and Workbond Fleet share. It travels inside each command,
# so a server needs nothing beforehand. Runs as root. Read CLAUDE.md before changing it.
#
#   status                                    what is open, one KEY=VALUE a line
#   lock --allow 22/tcp ... [--ban]           close everything else, and undo it unless confirmed
#   confirm                                   keep it: sent over a new connection, so that one works
#   undo                                      put back what was there before the last lock
set -Eeuo pipefail
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
DIR=${FLEETFW_DIR:-/var/lib/fleet-firewall}; UNITS=${FLEETFW_UNITS:-/etc/systemd/system}; WAIT=${FLEETFW_WAIT:-180}
JAIL=${FLEETFW_JAIL:-/etc/fail2ban/jail.d/fleet-firewall.local}; NAME=fleet-firewall-undo
die() { echo "error: $*" >&2; exit 1; }
say() { echo "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
is_on() { have ufw && ufw status 2>/dev/null | grep '^Status: active' >/dev/null; }

# How Fleet is signed in right now: "address port" as the server sees them. sudo drops the
# variable, so the programs that started this one are asked for it.
session() {
  local p=$$ v; for _ in 1 2 3 4 5 6 7 8 9 10; do
    v=$({ tr '\0' '\n' < "/proc/$p/environ" | sed -n 's/^SSH_CONNECTION=//p' | tail -1; } 2>/dev/null) || true
    if [ -n "$v" ]; then echo "$v" | awk '{print $1, $4}'; return 0; fi
    p=$(awk '{sub(/^.*\) /, ""); print $2}' "/proc/$p/stat" 2>/dev/null) || return 0; [ "${p:-0}" -gt 1 ] || return 0
  done
}
ssh_ports() { { session | awk '{print $2}'; if have sshd; then sshd -T 2>/dev/null | awk '$1=="port"{print $2}' || true; fi; } | grep -xE '[0-9]{1,5}' | sort -nu || true; }
unit_of() { sed -nE 's#^.*/([^/]+\.(service|scope))$#\1#p' "/proc/$1/cgroup" 2>/dev/null | head -1 || true; }

# Every port something listens on beyond this server itself: PROTO PORT PROGRAM UNIT
sockets() {
  local wg low proto local_ prog pid port unit
  wg=" $( { if have wg; then wg show all listen-port 2>/dev/null | awk '{print $NF}'; fi; } | tr '\n' ' ' || true) "
  low=$(awk '{print $1}' /proc/sys/net/ipv4/ip_local_port_range 2>/dev/null || echo 32768)
  ss -Hlntup 2>/dev/null | awk '{print $1, $5, $7}' | while read -r proto local_ prog; do
    port=${local_##*:}; case "$local_" in 127.*|'[::1]'*|'[::ffff:127.'*|*%lo:*) continue;; esac
    case "$proto" in tcp|udp) ;; *) continue;; esac
    [[ $port =~ ^[0-9]+$ ]] || continue
    pid=$(sed -nE 's/^[^=]*pid=([0-9]+).*/\1/p' <<< "$prog"); unit=''; [ -z "$pid" ] || unit=$(unit_of "$pid")
    prog=$(sed -nE 's/^users:\(\("([^"]+)".*/\1/p' <<< "$prog"); prog=${prog//[^A-Za-z0-9._-]/_}
    if [ "$proto" = udp ]; then
      if [[ $wg == *" $port "* ]]; then prog=wireguard; unit=wireguard
      # a program waiting for answers to its own questions, not a service
      elif [ "$port" -ge "$low" ] && [[ $unit != workbond-rpc-* ]]; then continue
      elif [ "$port" = 68 ] || [ "$port" = 546 ]; then continue; fi # the server asking for its own address
    fi
    echo "$proto $port ${prog:--} ${unit:--}"
  done | sort -u -k1,1 -k2,2n
}
status() {
  [ "$(id -u)" = 0 ] || die "this needs root"; have ss || die "this server has no ss command (package iproute2), so its open ports can't be read"
  echo "fleetfw=1"; if have ufw; then echo "ufw=$(is_on && echo on || echo off)"; else echo "ufw=none"; fi
  if have firewall-cmd && firewall-cmd --state >/dev/null 2>&1; then echo "other=firewalld"; fi
  if have apt-get; then echo "apt=1"; fi
  ssh_ports | sed 's/^/ssh=/'; sockets | sed 's/^/listen=/'
  if have ufw; then ufw show added 2>/dev/null | grep '^ufw ' | sed 's/^/rule=/' || true; fi
  if is_on; then ufw status verbose 2>/dev/null | sed -nE 's/^Default: ([a-z]+) \(incoming\).*/default=\1/p'; fi
  # Ports that Docker publishes go around ufw.
  if have docker; then docker ps --format '{{.Ports}}' 2>/dev/null | tr ',' '\n' | sed -nE 's/^ *(0\.0\.0\.0|\[::\]|::):([0-9-]+)->.*\/(tcp|udp).*/docker=\3 \2/p' | sort -u || true; fi
  if have systemctl && systemctl is-active -q fail2ban 2>/dev/null; then echo "ban=$([ -f "$JAIL" ] && echo fleet || echo other)"; fi
  if [ -f "$DIR/waiting" ]; then echo "waiting=1"; elif [ -f "$DIR/undo.sh" ]; then echo "undo=$(stat -c %Y "$DIR/undo.sh")"; fi
}

forget_timer() { systemctl disable -q --now "$NAME.timer" 2>/dev/null || true; rm -f "${UNITS:?}/${NAME:?}.timer" "${UNITS:?}/${NAME:?}.service"; systemctl daemon-reload || true; }
save() { # what is there now, and a way back to it that needs nothing from this script
  mkdir -p "$DIR/before"; chmod 700 "$DIR"
  cp -a /etc/ufw/user.rules /etc/ufw/user6.rules /etc/ufw/ufw.conf "$DIR/before/"; cp -a /etc/default/ufw "$DIR/before/default"
  { printf '#!/usr/bin/env bash\n# Written by the Fleet app. Puts the firewall back as it was on %s UTC.\n' "$(date -u '+%F %T')"
    printf 'DIR=%q UNITS=%q NAME=%q WAS=%q\n' "$DIR" "$UNITS" "$NAME" "$1"
    cat <<'UNDO'
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
exec 8> "$DIR/lock"; flock 8
if [ "${1:-}" = timer ] && [ ! -f "$DIR/waiting" ]; then exit 0; fi
ufw --force disable
cp -a "$DIR/before/user.rules" "$DIR/before/user6.rules" "$DIR/before/ufw.conf" /etc/ufw/; cp -a "$DIR/before/default" /etc/default/ufw
if [ "$WAS" = on ]; then ufw --force enable; else ufw --force disable; fi
rm -f "${DIR:?}/waiting" "${DIR:?}/undo.sh"
systemctl disable -q "$NAME.timer" 2>/dev/null
rm -f "${UNITS:?}/${NAME:?}.timer" "${UNITS:?}/${NAME:?}.service"
systemctl daemon-reload
exit 0
UNDO
  } > "$DIR/undo.sh"; chmod 700 "$DIR/undo.sh"
}
start_timer() { # files, not a passing timer, so that it still runs when the server restarts meanwhile
  printf '[Unit]\nDescription=Put the firewall back: the Fleet app did not confirm the change\n[Service]\nType=oneshot\nExecStart=%s/undo.sh timer\n' "$DIR" > "$UNITS/$NAME.service"
  printf '[Unit]\nDescription=Waits for the Fleet app to confirm a firewall change\n[Timer]\nOnActiveSec=%s\nAccuracySec=1\n[Install]\nWantedBy=timers.target\n' "$WAIT" > "$UNITS/$NAME.timer"
  : > "$DIR/waiting"; if systemctl daemon-reload && systemctl enable -q --now "$NAME.timer" && systemctl is-active -q "$NAME.timer"; then return 0; fi
  forget_timer; rm -f "${DIR:?}/waiting" "${DIR:?}/undo.sh"; die "the timer that undoes this could not be started, so nothing was changed"
}
ban() {
  local me; if [ "$1" = no ]; then if [ -f "$JAIL" ]; then rm -f "${JAIL:?}"; systemctl restart fail2ban 2>/dev/null || true; say "Addresses that fail to sign in are no longer blocked"; fi; return 0; fi
  if [ ! -f "$JAIL" ] && systemctl is-active -q fail2ban 2>/dev/null; then say "fail2ban already runs here with its own settings, which were left alone"; return 0; fi
  if ! have fail2ban-server; then apt_get install fail2ban python3-systemd || { say "warning: fail2ban could not be installed, so failed sign-ins are not blocked"; return 0; }; fi
  me=$(session | awk '{print $1}'); [[ $me =~ ^[0-9a-fA-F:.]+$ ]] || me=''
  mkdir -p "$(dirname "$JAIL")"; printf '# Written by the Fleet app\n[sshd]\nenabled = true\nbackend = systemd\nport = %s\nmaxretry = 6\nfindtime = 10m\nbantime = 15m\nignoreip = 127.0.0.1/8 ::1 %s\n' "$(ssh_ports | paste -sd,)" "$me" > "$JAIL"
  if systemctl enable -q fail2ban && systemctl restart fail2ban; then say "An address that fails to sign in 6 times in 10 minutes is blocked for 15"; else rm -f "${JAIL:?}"; say "warning: fail2ban did not start, so failed sign-ins are not blocked"; fi
}
apt_get() { DEBIAN_FRONTEND=noninteractive apt-get -y -q -o DPkg::Lock::Timeout=120 "$@" >&2; }

lock_down() {
  local allow=() ban=no was p rule r ports
  while [ $# -gt 0 ]; do case "$1" in
    --allow) { [[ ${2:-} =~ ^[1-9][0-9]{0,4}/(tcp|udp)$ ]] && [ "${2%/*}" -le 65535 ]; } || die "\"${2:-}\" is not a port"; allow+=("$2"); shift 2;;
    --ban) ban=yes; shift;; *) die "unknown option $1";; esac; done
  [ "$(id -u)" = 0 ] || die "this needs root"; have systemctl || die "this server has no systemd, so the change could not undo itself. Nothing was changed"
  if have firewall-cmd && firewall-cmd --state >/dev/null 2>&1; then die "this server uses firewalld. Two firewalls would work against each other, so nothing was changed"; fi
  mkdir -p "$DIR"; chmod 700 "$DIR"; exec 9> "$DIR/lock"; flock -n 9 || die "another firewall change is running on this server"
  [ ! -f "$DIR/waiting" ] || die "an earlier change is still waiting to be confirmed or undone. Try again in a few minutes"
  # The port Fleet is signed in on is always kept, whatever was asked for.
  ports=$(ssh_ports); [ -n "$ports" ] || die "the SSH port of this server could not be found, so nothing was changed"
  for p in $ports; do allow+=("$p/tcp"); done
  if ! have ufw; then have apt-get || die "ufw is not installed, and this server has no apt to install it with"; say "Installing ufw"; apt_get install ufw || { apt_get update && apt_get install ufw; } || die "ufw could not be installed. Nothing was changed"; fi
  was=$(is_on && echo on || echo off); save "$was"; start_timer
  trap 'trap - ERR; echo "error: it did not work, so the firewall is being put back" >&2; flock -u 9; "$DIR/undo.sh" >&2 || true; exit 1' ERR
  # Allowed ports that were not chosen are closed. Rules with an address or anything else in them are the owner's own and stay.
  while read -r rule; do
    if [[ $rule =~ ^ufw\ (allow|limit)\ ([0-9]+(/(tcp|udp))?)(\ comment\ .*)?$ ]]; then
      r=${BASH_REMATCH[1]}; p=${BASH_REMATCH[2]}
      if [[ " ${allow[*]} " == *" $p "* ]]; then continue; fi
      ufw --force delete "$r" "$p" >/dev/null
    fi
  done < <(ufw show added 2>/dev/null | grep '^ufw ' || true)
  for p in $(printf '%s\n' "${allow[@]}" | sort -u); do
    if ufw show added | grep -E "^ufw limit $p( |\$)" >/dev/null; then continue; fi # stricter, and the owner's choice
    ufw allow "$p" >/dev/null; say "Open: $p"
  done
  ufw default deny incoming >/dev/null; ufw default allow outgoing >/dev/null
  # A server that passes traffic on (a webhost's VPN, Docker) goes on doing so.
  if [ "$(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null || echo 0)" = 1 ] && [ "$was" = off ]; then ufw default allow routed >/dev/null; fi
  ufw --force enable >/dev/null; is_on
  trap - ERR
  say "Everything else is closed. This undoes itself in $((WAIT / 60)) minutes unless it is confirmed"
  ban "$ban"; echo "FLEETFW waiting"
}
confirm() {
  [ "$(id -u)" = 0 ] || die "this needs root"; mkdir -p "$DIR"; exec 9> "$DIR/lock"; flock -w 60 9 || die "another firewall change is running on this server"
  [ -f "$DIR/waiting" ] || die "there is nothing to confirm: the firewall was already put back as it was"
  is_on || die "the firewall is not on"; rm -f "${DIR:?}/waiting"; forget_timer; echo "FLEETFW kept"
}
undo() {
  [ "$(id -u)" = 0 ] || die "this needs root"; [ -x "$DIR/undo.sh" ] || die "there is nothing to put back"
  systemctl stop "$NAME.timer" 2>/dev/null || true; "$DIR/undo.sh" >&2; echo "FLEETFW undone"
}
main() { local c=${1:-}; [ $# -eq 0 ] || shift; case "$c" in status) status;; lock) lock_down "$@";; confirm) confirm;; undo) undo;; *) die "use status, lock, confirm or undo";; esac; }
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
