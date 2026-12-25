#!/usr/bin/env bash
# Tries server/firewall.sh for real: real ufw, real systemd. It changes the firewall of the machine
# it runs on, so it is for throwaway ones (GitHub's test runners). Needs root.
set -euo pipefail
[ "${FLEETFW_LIVE:-}" = yes ] || { echo "set FLEETFW_LIVE=yes on a machine you can throw away"; exit 1; }
export SSH_CONNECTION='203.0.113.9 5555 10.0.0.1 2222' FLEETFW_WAIT=${1:-8}; sh="$(cd "$(dirname "$0")/.." && pwd)/src/server/firewall.sh"; fw() { bash "$sh" "$@"; }
want() { fw status > /tmp/fw.out; grep -qx "$1" /tmp/fw.out || { echo "FAILED: no \"$1\" in:"; cat /tmp/fw.out; exit 1; }; echo "ok: $1"; }
ufw --force disable >/dev/null; python3 -m http.server 7447 >/dev/null 2>&1 & trap 'kill %1' EXIT; sleep 1
want ufw=off; want ssh=2222; fw status | grep -q '^listen=tcp 7447 python3'
echo "== not confirmed: it undoes itself"; fw lock --allow 7447/tcp; want ufw=on; want waiting=1; sleep $((FLEETFW_WAIT + 6)); want ufw=off; ! systemctl is-enabled -q fleet-firewall-undo.timer 2>/dev/null
echo "== confirmed: it stays"; FLEETFW_WAIT=20 fw lock --allow 7447/tcp --ban; fw confirm; sleep 24; want ufw=on; want default=deny; want 'rule=ufw allow 2222/tcp'; want 'rule=ufw allow 7447/tcp'; want ban=fleet; curl -fsS -o /dev/null https://github.com; echo "ok: the way out is open"
echo "== put back"; fw undo; want ufw=off; echo "ALL PASSED"
