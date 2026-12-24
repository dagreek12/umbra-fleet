#!/bin/bash
# workbond-fleet: installs, upgrades and looks after one Workbond node on this server.
# It follows the same contract as umbra-fleet, so the Fleet desktop apps can drive it.
#
#   workbond-fleet deploy [flags]       install or change the node (run again any time; it keeps what you don't mention)
#       --repo OWNER/NAME               where the Workbond source lives on GitHub
#       --token-file F | --token-stdin  for a private repository: a read-only access token (kept in
#                                       /etc/workbond/repo-token, root only). --token-stdin reads it from
#                                       the first line of standard input. --no-token forgets it
#       --channel auto|release|main     auto = latest release, or main's VERSION while there are no releases
#       --network-file F                the network's network.json (every node must use the same one)
#       --chains-file F                 your chain nodes' RPC settings (JSON: chain id -> settings)
#       --wallet-rpcs | --no-wallet-rpcs    also use the wallet RPCs that Workbond Fleet runs on this
#                                       server (/etc/umbra/wallet-rpc.json); --chains-file entries win
#       --config-stdin                  read {"network": "...", "chains": "..."} from standard input instead
#       --network-id ID                 refuse a network.json whose id is not this one
#       --port N  --seeds A,B  --advertise HOST:PORT
#       --mine | --no-mine              produce ledger blocks and back stake with work
#       --api on|off  --api-port N  --api-public|--api-local     the public website, explorer and read-only API
#       --bot on|off  --bot-port N      the bot trading API (always on 127.0.0.1; reach it through SSH)
#       --auto-upgrade | --no-auto-upgrade    --slot N   (N spreads servers out: 15 minutes each)
#       --extra "node flags"            more workbondd flags, as typed
#       --admin-key "ssh-... key"       who may sign in as the workbond user
#       --fresh                         rebuild from scratch; the data folder and its keys stay
#   workbond-fleet upgrade [--check|--force]   build the newest version, switch to it, undo if it isn't healthy
#   workbond-fleet status | logs [N] | restart | stop | start
#   workbond-fleet doctor                      check the chain nodes, wallets and time limits this node depends on
#   workbond-fleet apikey NAME [trade|read]    create a bot API key (shown once)
#   workbond-fleet keys-export                 print the node's keys for a backup (handle with care)
#   workbond-fleet remove                      take the node off this server; the data folder and its keys stay
set -Eeuo pipefail
umask 022
R=${FLEET_ROOT:-} # a test prefix; empty on a real server
export PATH=${FLEET_PATH:+$FLEET_PATH:}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C

BASE=$R/opt/workbond-fleet; ETC=$R/etc/workbond; DATA=$R/var/lib/workbond; CONF=$ETC/fleet.conf; UNITDIR=$R/etc/systemd/system
CUR=$BASE/current; UNIT=workbond-node; SVC=${FLEET_SVC:-workbond-node}; ADMIN=workbond; CONSOLE=7380
TOKEN_FILE=$ETC/repo-token; RPC_LIST=$R/etc/umbra/wallet-rpc.json
GH_API=${GH_API:-https://api.github.com}; GH_RAW=${GH_RAW:-https://raw.githubusercontent.com}; GH_TAR=${GH_TAR:-https://codeload.github.com}; GO_DL=${GO_DL:-https://go.dev/dl}

say() { echo "==> $*" || true; }
note() { echo "    $*" || true; }
die() { echo "error: $*" >&2; exit 1; }
trap 'echo "error: workbond-fleet stopped at line $LINENO (${BASH_COMMAND:0:160})" >&2' ERR
need_root() { [ "$(id -u)" = 0 ] || die "run this as root (sudo workbond-fleet ...)"; }
lock() { mkdir -p "$BASE"; exec 9>"$BASE/.lock"; flock -w 1800 9 || die "another workbond-fleet command is still running on this server"; }
get() { curl -fsSL --retry 3 --connect-timeout 15 --max-time "${3:-600}" "$1" -o "$2"; }
# A private repository's access token, as a curl config line for "curl -K -". It travels on
# standard input only, so it never shows in a command line, and only root can read the file.
auth() { if [ -s "$TOKEN_FILE" ]; then printf 'header = "Authorization: Bearer %s"\n' "$(tr -d ' \r\n' < "$TOKEN_FILE")"; fi; }
private() { [ -s "$TOKEN_FILE" ]; }
no_access() { if private; then echo "Check that the access token is still valid and may read $REPO (Contents: read-only)."; else echo "Is the repository public? For a private one, give a read-only access token with --token-file (or in the Fleet app)."; fi; }
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }

# ---- settings, kept between runs
KEYS="REPO CHANNEL PORT SEEDS ADVERTISE MINE API_ON API_PORT API_LOCAL BOT_ON BOT_PORT AUTO SLOT EXTRA NETWORK_ID VERSION COMMIT BAD WALLET_RPCS"
REPO='' CHANNEL=auto PORT=7333 SEEDS='' ADVERTISE='' MINE=no API_ON=no API_PORT=8787 API_LOCAL=yes BOT_ON=no BOT_PORT=7381 AUTO=no SLOT=0 EXTRA='' NETWORK_ID='' VERSION='' COMMIT='' BAD='' WALLET_RPCS=no
load() { if [ -r "$CONF" ]; then . "$CONF"; fi; }
save() { mkdir -p "$ETC"; local k; { echo "# written by workbond-fleet"; for k in $KEYS; do printf '%s=%q\n' "$k" "${!k}"; done; } > "$CONF.new"; chmod 644 "$CONF.new"; mv -f "$CONF.new" "$CONF"; }
as_node() { if [ "$SVC" = root ]; then env HOME="$DATA" "$@"; else runuser -u "$SVC" -- env HOME="$DATA" "$@"; fi; }
ctl() { [ -x "$CUR/bin/workbond" ] || die "Workbond's own files are missing from $BASE. Deploy this server again to put them back."; "$CUR/bin/workbond" --data "$DATA" --console "127.0.0.1:$CONSOLE" "$@"; }
deployed() { [ -f "$CONF" ] && [ -f "$UNITDIR/$UNIT.service" ] || die "Workbond isn't deployed on this server, or it was removed. Deploy it first."; }

packages() {
  local want=(sudo curl ca-certificates tar gzip util-linux procps) miss=() p
  command -v apt-get >/dev/null || die "this needs Debian or Ubuntu (apt-get was not found)"
  for p in "${want[@]}"; do dpkg -s "$p" >/dev/null 2>&1 || miss+=("$p"); done
  if [ ${#miss[@]} -gt 0 ]; then say "Installing ${miss[*]}"; export DEBIAN_FRONTEND=noninteractive; apt-get -o DPkg::Lock::Timeout=300 update -q >/dev/null; apt-get -o DPkg::Lock::Timeout=300 install -y -q "${miss[@]}" >/dev/null; fi
}
service_user() { id "$SVC" >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin --user-group "$SVC"; }
admin_user() {
  [ -n "$ADMIN_KEY" ] || return 0
  say "Setting up the $ADMIN user"
  id "$ADMIN" >/dev/null 2>&1 || useradd --create-home --home-dir "/home/$ADMIN" --shell /bin/bash --user-group "$ADMIN"
  local home t; home=$(getent passwd "$ADMIN" | cut -d: -f6)
  t=$(mktemp); echo "$ADMIN ALL=(ALL:ALL) NOPASSWD: ALL" > "$t"
  visudo -cqf "$t" || die "the sudo rule was refused"
  install -m 440 -o root -g root "$t" "/etc/sudoers.d/90-$ADMIN"; rm -f "$t"
  # Written as that user, so a link planted in its home can't point root at another file.
  runuser -u "$ADMIN" -- bash -c 'umask 077; mkdir -p "$1/.ssh"; f=$1/.ssh/authorized_keys; touch "$f"; if ! grep -qF -- "$(echo "$2" | cut -d" " -f2)" "$f"; then if [ -s "$f" ] && [ -n "$(tail -c1 "$f")" ]; then echo >> "$f"; fi; echo "$2" >> "$f"; fi' _ "$home" "$ADMIN_KEY"
  note "$ADMIN has root through sudo and signs in with your SSH key only"
}

# The Go toolchain, Workbond Fleet's own copy, checked against go.dev's checksum.
go_runtime() {
  if [ -n "${FLEET_GO:-}" ]; then GO=$FLEET_GO; [ -x "$GO" ] || die "FLEET_GO=$GO is not a Go toolchain"; return 0; fi
  GO=$BASE/go/bin/go
  local arch list entry f sum have=''
  case "$(uname -m)" in x86_64) arch=amd64;; aarch64|arm64) arch=arm64;; *) die "no Go build for $(uname -m)";; esac
  if [ -x "$GO" ]; then have=$("$GO" env GOVERSION 2>/dev/null || true); fi
  list=$(mktemp); if ! get "$GO_DL/?mode=json" "$list" 60; then rm -f "$list"; if [ -n "$have" ]; then note "Keeping $have (go.dev did not answer)"; return 0; fi; die "the Go toolchain could not be downloaded from go.dev"; fi
  entry=$(tr -d '\n ' < "$list" | grep -oE "\{\"filename\":\"go[0-9.]+\.linux-$arch\.tar\.gz\"[^}]*\}" | head -1 || true); rm -f "$list"
  f=$(echo "$entry" | grep -oE '"filename":"[^"]+"' | cut -d'"' -f4); sum=$(echo "$entry" | grep -oE '"sha256":"[0-9a-f]{64}"' | cut -d'"' -f4)
  [ -n "$f" ] && [ -n "$sum" ] || die "go.dev's download list could not be read"
  if [ "$have" = "${f%.linux-*}" ]; then return 0; fi
  say "Installing ${f%.linux-*}"
  local w; w=$(mktemp -d); get "$GO_DL/$f" "$w/$f"
  echo "$sum  $w/$f" | sha256sum -c --quiet - || die "the Go download was damaged"
  rm -rf "${BASE:?}/go.new" "${BASE:?}/go.old"; mkdir -p "$BASE/go.new"; tar -xzf "$w/$f" -C "$BASE/go.new" --strip-components=1 --no-same-owner; rm -rf "$w"
  if [ -d "$BASE/go" ]; then mv "$BASE/go" "$BASE/go.old"; fi; mv "$BASE/go.new" "$BASE/go"; rm -rf "${BASE:?}/go.old"
}

# Decides what the newest version is: sets T_REF (git ref), T_VER, T_WHAT, T_COMMIT
newest() {
  local t code tag; t=$(mktemp); T_REF=''; T_COMMIT=''
  [[ "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "give the repository as --repo OWNER/NAME"
  if [ "$CHANNEL" != main ]; then
    code=$(auth | curl -K - -sSL --retry 3 --max-time 60 -o "$t" -w '%{http_code}' "$GH_API/repos/$REPO/releases/latest") || code=000
    if [ "$code" = 200 ]; then
      tag=$(tr -d '\n' < "$t" | grep -oE '"tag_name": *"[^"]+"' | head -1 | cut -d'"' -f4); rm -f "$t"
      [[ "$tag" =~ ^[A-Za-z0-9._-]+$ ]] || die "the release has an unusable tag name"
      T_REF=refs/tags/$tag T_VER=${tag#v} T_WHAT="release $tag"; return 0
    fi
    [ "$code" != 401 ] && [ "$code" != 403 ] || die "GitHub refused the access token for $REPO (HTTP $code). $(no_access)"
    [ "$code" = 404 ] || [ "$code" = 000 ] || die "GitHub did not answer when asked for the latest release (HTTP $code)"
    [ "$CHANNEL" = auto ] || die "$REPO has no published release yet. Use --channel auto to follow main until it does."
  fi
  # (a private repository is read through the API, which takes the token; a public one from the raw host, which has no hourly limit)
  if private; then auth | curl -K - -fsSL --retry 3 --connect-timeout 15 --max-time 60 -H 'Accept: application/vnd.github.raw' "$GH_API/repos/$REPO/contents/VERSION?ref=main" -o "$t" || die "could not read $REPO on GitHub. $(no_access)"
  else get "$GH_RAW/$REPO/main/VERSION" "$t" 60 || die "could not read $REPO on GitHub. $(no_access)"; fi
  T_VER=$(tr -d ' \r\n' < "$t"); rm -f "$t"; T_REF=refs/heads/main; T_WHAT="version $T_VER from main"
  if [ "$CHANNEL" = main ]; then T_COMMIT=$(auth | curl -K - -fsSL --max-time 60 -H 'Accept: application/vnd.github.sha' "$GH_API/repos/$REPO/commits/main" 2>/dev/null || true); fi
  [[ "$T_VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || die "the version on GitHub is not readable"
}
due() { # is the newest version one this server should install?
  if [ "$CHANNEL" = main ] && [ -n "$T_COMMIT" ]; then [ "$T_COMMIT" != "$COMMIT" ] && [ "$T_COMMIT" != "$BAD" ]; else newer "$T_VER" "${VERSION:-0}" && [ "$T_VER" != "$BAD" ]; fi
}

# Downloads, builds and tests T_REF in its own folder: sets N_DIR, N_VER, N_COMMIT
build() {
  chmod -R u+w "${BASE:?}"/build.* 2>/dev/null || true; rm -rf "${BASE:?}"/build.* # left by a failed attempt; the lock is ours
  local w; w=$(mktemp -d "$BASE/build.XXXXXX"); chmod 755 "$w"; chown "$SVC:" "$w"
  # Fetched, unpacked, built and tested as $SVC, which has no sudo and can't change the
  # system. Only the finished, tested folder is handed to root.
  local e=(env HOME="$w" GOCACHE="${FLEET_GOCACHE:-$w/.gocache}" GOMODCACHE="${FLEET_GOMODCACHE:-$w/.gomod}" GOFLAGS=-mod=mod GOTOOLCHAIN=local PATH="$(dirname "$GO"):$PATH" ${GOPROXY:+GOPROXY=$GOPROXY} ${GOSUMDB:+GOSUMDB=$GOSUMDB}) quiet
  if [ "$SVC" = "$(id -un)" ]; then quiet=("${e[@]}"); else quiet=(runuser -u "$SVC" -- "${e[@]}"); fi
  say "Downloading $T_WHAT of $REPO"
  # A private repository's source comes through the API: GitHub answers with a short-lived address of
  # its own, and curl does not pass the token on to that other host.
  if private; then auth | "${quiet[@]}" curl -K - -fsSL --retry 3 --connect-timeout 15 --max-time 600 "$GH_API/repos/$REPO/tarball/$T_REF" -o "$w/src.tgz" || die "the download from GitHub failed. $(no_access)"
  else "${quiet[@]}" curl -fsSL --retry 3 --connect-timeout 15 --max-time 600 "$GH_TAR/$REPO/tar.gz/$T_REF" -o "$w/src.tgz" || die "the download from GitHub failed. $(no_access)"; fi
  N_COMMIT=$("${quiet[@]}" sh -c 'gzip -dc "$1" 2>/dev/null | head -c 2048 | tr -d "\0" | grep -aoE "comment=[0-9a-f]{40,64}" | head -1 | cut -d= -f2' _ "$w/src.tgz" || true)
  "${quiet[@]}" mkdir "$w/src" "$w/out"; "${quiet[@]}" tar -xzf "$w/src.tgz" -C "$w/src" --strip-components=1 --no-same-owner
  [ -f "$w/src/cmd/workbondd/main.go" ] || die "that download is not the Workbond source"
  say "Building"
  if ! (cd "$w/src" && timeout -k 10 1200 "${quiet[@]}" "$GO" build -trimpath -o "$w/out/bin/" ./cmd/workbondd ./cmd/workbond ./cmd/workbond-arb > "$w/build.log" 2>&1); then tail -15 "$w/build.log" >&2; die "the build failed, so this version was not installed"; fi
  say "Testing the build (Workbond's own tests and self-test)"
  if ! (cd "$w/src" && timeout -k 10 900 "${quiet[@]}" "$GO" test ./... > "$w/test.log" 2>&1); then tail -15 "$w/test.log" >&2; die "Workbond's tests failed, so this version was not installed"; fi
  if ! "${quiet[@]}" timeout -k 10 300 "$w/out/bin/workbondd" selftest > "$w/selftest.log" 2>&1; then tail -15 "$w/selftest.log" >&2; die "the self-test failed, so this version was not installed"; fi
  N_VER=$("$w/out/bin/workbondd" version); [[ "$N_VER" =~ ^[0-9A-Za-z.-]+$ ]] || die "unreadable version"
  cp -r "$w/src/examples" "$w/src/deploy" "$w/src/README.md" "$w/out/" 2>/dev/null || true
  mkdir -p "$BASE/releases"; N_DIR=$BASE/releases/$N_VER-${N_COMMIT:0:12}; N_DIR=${N_DIR%-}
  if [ -e "$N_DIR" ]; then N_DIR=$N_DIR.$(date +%s); fi
  mv "$w/out" "$N_DIR"; chown -hR root:root "$N_DIR"; chmod -R go-w "$N_DIR"; chmod -R u+w "$w" 2>/dev/null || true; rm -rf "$w"
}
# Puts network.json and chains.json in place, checked by the new build before anything runs on them.
settings() { # RELEASE_DIR
  local bin=$1/bin/workbondd args=() id
  mkdir -p "$ETC" "$DATA"; chown "$SVC:" "$DATA"; chmod 700 "$DATA"
  if [ -n "$STDIN_FILE" ]; then args=(--in "$STDIN_FILE"); else
    if [ -n "$NETWORK_FILE" ]; then [ -r "$NETWORK_FILE" ] || die "network file $NETWORK_FILE can't be read"; args+=(--network-in "$NETWORK_FILE"); fi
    if [ -n "$CHAINS_FILE" ]; then [ -r "$CHAINS_FILE" ] || die "chains file $CHAINS_FILE can't be read"; args+=(--chains-in "$CHAINS_FILE"); fi
  fi
  # chains.json is put together from two places: the settings you gave (kept as chains.user.json)
  # and, with --wallet-rpcs, the wallet RPCs Workbond Fleet runs on this server. Yours win.
  # (Turning --wallet-rpcs off has to rebuild it too, hence HAD_RPCS.)
  if [ "$WALLET_RPCS" = yes ] || [ "$HAD_RPCS" = yes ]; then
    if [ -f "$ETC/chains.user.json" ]; then args+=(--chains-prev "$ETC/chains.user.json")
    elif [ "$HAD_RPCS" != yes ] && [ -f "$ETC/chains.json" ]; then args+=(--chains-prev "$ETC/chains.json"); fi # settings from before wallet RPCs were used
    if [ -f "$ETC/network.json" ]; then args+=(--network-prev "$ETC/network.json"); fi
    if [ "$WALLET_RPCS" = yes ] && [ -f "$RPC_LIST" ]; then args+=(--wallet-rpcs "$RPC_LIST"); else
      if [ "$WALLET_RPCS" = yes ]; then note "This server runs no wallet RPCs yet (in Workbond Fleet: Deploy, then the Wallet RPCs column)"; fi
      args+=(--wallet-rpcs /dev/null)
    fi
    args+=(--chains-user-out "$ETC/chains.user.json.new")
  fi
  if [ ${#args[@]} -gt 0 ]; then
    id=$("$bin" fleet-config "${args[@]}" --network-out "$ETC/network.json.new" --chains-out "$ETC/chains.json.new" ${WANT_ID:+--network-id "$WANT_ID"}) || die "the network or chains settings were refused"
    if [ -f "$ETC/chains.user.json.new" ]; then chown "$SVC:" "$ETC/chains.user.json.new"; chmod 600 "$ETC/chains.user.json.new"; mv -f "$ETC/chains.user.json.new" "$ETC/chains.user.json"; fi
    if [ -f "$ETC/network.json.new" ]; then
      if [ -f "$ETC/network.json" ] && [ -n "$NETWORK_ID" ] && [ "$id" != "$NETWORK_ID" ] && [ -s "$DATA/ledger.jsonl" ]; then note "This is a different network from before: the old ledger is set aside"; mv -f "$DATA/ledger.jsonl" "$DATA/ledger.$(date +%s).old"; fi
      chmod 644 "$ETC/network.json.new"; mv -f "$ETC/network.json.new" "$ETC/network.json"; NETWORK_ID=$id
    fi
    # chains.json holds your chain nodes' RPC passwords: only the node's user may read it.
    if [ -f "$ETC/chains.json.new" ]; then
      if [ "$(tr -d ' \n' < "$ETC/chains.json.new")" = "{}" ]; then rm -f "$ETC/chains.json.new" "$ETC/chains.json" # no chain left to run
      else chown "$SVC:" "$ETC/chains.json.new"; chmod 600 "$ETC/chains.json.new"; mv -f "$ETC/chains.json.new" "$ETC/chains.json"; fi
    fi
  fi
  [ -f "$ETC/network.json" ] || die "this server has no network.json yet. Give one with --network-file (or from the Fleet app's Workbond page)."
  if [ -z "$NETWORK_ID" ]; then NETWORK_ID=$("$bin" fleet-config --network-in "$ETC/network.json") || die "the saved network.json is not valid"; fi
  [ -f "$ETC/chains.json" ] || note "No chains.json: the node will relay and validate the ledger but check no coin until you add one"
}

units() {
  local flags="--data $DATA --network $ETC/network.json --port $PORT --console-port $CONSOLE"
  if [ -f "$ETC/chains.json" ]; then flags+=" --chains $ETC/chains.json"; fi
  if [ -n "$SEEDS" ]; then flags+=" --seeds $SEEDS"; fi
  if [ -n "$ADVERTISE" ]; then flags+=" --advertise $ADVERTISE"; fi
  if [ "$MINE" = yes ]; then flags+=" --mine"; fi
  if [ "$API_ON" = yes ]; then flags+=" --api-port $API_PORT --api-host $([ "$API_LOCAL" = yes ] && echo 127.0.0.1 || echo 0.0.0.0)"; fi
  if [ "$BOT_ON" = yes ]; then flags+=" --bot-port $BOT_PORT --bot-host 127.0.0.1"; fi
  if [ -n "$EXTRA" ]; then flags+=" $EXTRA"; fi
  mkdir -p "$UNITDIR"
  cat > "$UNITDIR/$UNIT.service.new" <<EOF
# written by workbond-fleet
[Unit]
Description=Workbond node
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC
Group=$SVC
ExecStart=$CUR/bin/workbondd $flags
Restart=always
RestartSec=5
LimitNOFILE=65536
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
EOF
  mv -f "$UNITDIR/$UNIT.service.new" "$UNITDIR/$UNIT.service"
  cat > "$UNITDIR/workbond-fleet-upgrade.service" <<EOF
# written by workbond-fleet
[Unit]
Description=Workbond Fleet: automatic upgrade
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/workbond-fleet auto
EOF
  cat > "$UNITDIR/workbond-fleet-upgrade.timer" <<EOF
# written by workbond-fleet
[Unit]
Description=Workbond Fleet: look for a new version every six hours
[Timer]
OnCalendar=*-*-* 00/6:$(printf '%02d' $(( (SLOT * 15) % 60 ))):00
RandomizedDelaySec=300
Persistent=true
[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
}
timers() { if [ "$AUTO" = yes ]; then systemctl enable -q --now workbond-fleet-upgrade.timer; else systemctl disable -q --now workbond-fleet-upgrade.timer 2>/dev/null || true; fi; }
firewall() {
  command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active' || return 0
  ufw allow "$PORT/tcp" >/dev/null && note "Firewall: opened port $PORT for peers"
  if [ "$API_ON" = yes ] && [ "$API_LOCAL" != yes ]; then ufw allow "$API_PORT/tcp" >/dev/null && note "Firewall: opened port $API_PORT for the website and explorer"; fi
}
point_at() { ln -sfn "$1" "$CUR.new"; mv -Tf "$CUR.new" "$CUR"; }
tidy() { local d n=0; for d in $(ls -1dt "$BASE"/releases/* 2>/dev/null); do n=$((n + 1)); if [ "$n" -gt 3 ] && [ "$d" != "$(readlink -f "$CUR")" ]; then rm -rf "$d"; fi; done; }
healthy() { # SECONDS: does the node answer on its console?
  local end=$((SECONDS + $1))
  while [ "$SECONDS" -lt "$end" ]; do if "$CUR/bin/workbond" --data "$DATA" --console "127.0.0.1:$CONSOLE" fleet-status --conf "$CONF" --unit "$UNIT" 2>/dev/null | grep -q '"answering":true'; then return 0; fi; sleep 3; done
  return 1
}
# Switches to N_DIR and restarts; puts the old version back if the node isn't healthy.
swap() {
  local old=''; if [ -L "$CUR" ]; then old=$(readlink -f "$CUR"); fi
  point_at "$N_DIR"; units; systemctl enable -q "$UNIT"; systemctl restart "$UNIT"
  if healthy "${FLEET_HEALTH:-180}"; then VERSION=$N_VER COMMIT=$N_COMMIT BAD=''; save; tidy; return 0; fi
  journalctl -u "$UNIT" -n 15 --no-pager -o cat 2>/dev/null >&2 || true
  if [ -n "$old" ] && [ -d "$old" ] && [ "$old" != "$N_DIR" ]; then
    point_at "$old"; units; systemctl restart "$UNIT"; BAD=${T_COMMIT:-$N_VER}; save
    # (say whether the old version really is back up, not only that it was started)
    if healthy "${FLEET_HEALTH_BACK:-90}"; then die "version $N_VER did not come up healthy in time. The old version was put back and is running."; fi
    die "version $N_VER did not come up healthy in time. The old version was put back, but it does not answer yet either. Look at its log: workbond-fleet logs"
  fi
  die "the node did not come up within 3 minutes. Its last log lines are above."
}

deploy() {
  need_root; lock; load
  ADMIN_KEY='' NETWORK_FILE='' CHAINS_FILE='' STDIN_FILE='' WANT_ID='' FRESH=no TOKEN='' TOKEN_SET=no HAD_RPCS=$WALLET_RPCS
  while [ $# -gt 0 ]; do
    case "$1" in
      --repo) REPO=$2; shift;; --channel) CHANNEL=$2; shift;; --port) PORT=$2; shift;; --seeds) SEEDS=$2; shift;; --advertise) ADVERTISE=$2; shift;;
      --network-file) NETWORK_FILE=$2; shift;; --chains-file) CHAINS_FILE=$2; shift;; --network-id) WANT_ID=$2; shift;;
      --wallet-rpcs) WALLET_RPCS=yes;; --no-wallet-rpcs) WALLET_RPCS=no;;
      # (the token comes before the settings on standard input, so --token-stdin must come before --config-stdin)
      --token-stdin) [ -z "$STDIN_FILE" ] || die "--token-stdin must come before --config-stdin"; IFS= read -r TOKEN || true; TOKEN_SET=yes;;
      --token-file) [ -r "$2" ] || die "token file $2 can't be read"; TOKEN=$(head -n 1 "$2"); TOKEN_SET=yes; shift;;
      --no-token) TOKEN=''; TOKEN_SET=yes;;
      --config-stdin) STDIN_FILE=$(umask 077; mktemp); cat > "$STDIN_FILE";;
      --mine) MINE=yes;; --no-mine) MINE=no;;
      --api) [ "$2" = on ] && API_ON=yes || API_ON=no; shift;; --api-port) API_PORT=$2; shift;; --api-public) API_LOCAL=no;; --api-local) API_LOCAL=yes;;
      --bot) [ "$2" = on ] && BOT_ON=yes || BOT_ON=no; shift;; --bot-port) BOT_PORT=$2; shift;;
      --auto-upgrade) AUTO=yes;; --no-auto-upgrade) AUTO=no;; --slot) SLOT=$2; shift;;
      --extra) EXTRA=$2; shift;; --admin-key) ADMIN_KEY=$2; shift;; --fresh) FRESH=yes;;
      *) die "unknown flag for deploy: $1";;
    esac; shift
  done
  case "$CHANNEL" in auto|release|main) ;; *) die "--channel takes auto, release or main";; esac
  for p in "$PORT" "$API_PORT" "$BOT_PORT"; do [[ "$p" =~ ^[0-9]{2,5}$ ]] && [ "$p" -ge 1 ] && [ "$p" -le 65535 ] || die "\"$p\" is not a port number"; done
  [[ "$SLOT" =~ ^[0-9]+$ ]] || die "--slot takes a whole number"
  [[ "$EXTRA" =~ ^[A-Za-z0-9\ ./:,=_-]*$ ]] || die "--extra: only letters, digits and . / : , = _ - can be used in node flags"
  [[ "$SEEDS" =~ ^[A-Za-z0-9.:,_-]*$ ]] && [[ "$ADVERTISE" =~ ^[A-Za-z0-9.:_-]*$ ]] || die "--seeds and --advertise take host:port addresses"
  kept=$TOKEN_FILE # (not local: the exit trap below still needs it)
  trap 'rm -f "${STDIN_FILE:-}" "$kept.new"' EXIT
  # A new token (or none) is tried first and kept only if GitHub then answers: a mistyped one
  # must not take the place of one that works.
  if [ "$TOKEN_SET" = yes ]; then
    TOKEN=$(printf %s "$TOKEN" | tr -d ' \r\n'); TOKEN_FILE=$kept.new
    if [ -n "$TOKEN" ]; then
      [[ "$TOKEN" =~ ^[A-Za-z0-9_-]{20,255}$ ]] || die "that does not look like a GitHub access token (letters, digits, _ and - only)"
      mkdir -p "$ETC"; (umask 077; printf '%s\n' "$TOKEN" > "$TOKEN_FILE"); chmod 600 "$TOKEN_FILE"
    else rm -f "$TOKEN_FILE"; fi
    TOKEN=''
  fi
  say "Preparing this server"; packages; service_user; admin_user; go_runtime
  if [ "$FRESH" = yes ]; then say "Starting from scratch (the data folder and its keys stay)"; systemctl stop "$UNIT" 2>/dev/null || true; rm -rf "${BASE:?}/releases" "$CUR"; VERSION='' COMMIT='' BAD=''; fi
  newest
  if [ "$TOKEN_SET" = yes ]; then if [ -s "$kept.new" ]; then mv -f "$kept.new" "$kept"; else rm -f "$kept"; fi; TOKEN_FILE=$kept; fi
  if [ -L "$CUR" ] && [ -x "$CUR/bin/workbondd" ] && ! due; then say "Workbond ${VERSION:-} is already the newest ($T_WHAT)"; N_DIR=$(readlink -f "$CUR"); N_VER=${VERSION:-$("$CUR/bin/workbondd" version)}; N_COMMIT=$COMMIT; else build; fi
  settings "$N_DIR"; save
  say "Starting Workbond $N_VER"; swap; timers; firewall
  mkdir -p "$R/usr/local/sbin"; install -m 755 "$N_DIR/deploy/workbond-fleet.sh" "$R/usr/local/sbin/workbond-fleet.new" 2>/dev/null && mv -f "$R/usr/local/sbin/workbond-fleet.new" "$R/usr/local/sbin/workbond-fleet" || true
  say "Done. Workbond $N_VER runs as the service $UNIT"
  note "Network $NETWORK_ID"
  note "Back up the keys in $DATA now (workbond-fleet keys-export, or Back up keys in the Fleet app)"
  say "Checking what the node depends on"; doctor 2>&1 | sed 's/^/    /' || true
  status || true
}
upgrade() {
  need_root; lock; load; deployed; go_runtime; newest
  if [ "${1:-}" = --check ]; then if due; then say "A newer version is available: $T_WHAT (this server runs ${VERSION:-unknown})"; else say "Up to date (${VERSION:-unknown})"; fi; return 0; fi
  if [ "${1:-}" != --force ] && ! due; then say "Up to date (${VERSION:-unknown})"; return 0; fi
  build; say "Switching to Workbond $N_VER"; swap; timers; say "Upgraded to $N_VER"
}
# What the node depends on, checked from this server: every chain node, wallet and time limit.
doctor() {
  local args=(--data "$DATA" --network "$ETC/network.json"); if [ -f "$ETC/chains.json" ]; then args+=(--chains "$ETC/chains.json"); fi
  as_node "$CUR/bin/workbondd" doctor "${args[@]}"
}
status() {
  if [ -f "$CONF" ] && [ -x "$CUR/bin/workbond" ]; then "$CUR/bin/workbond" --data "$DATA" --console "127.0.0.1:$CONSOLE" fleet-status --conf "$CONF" --unit "$UNIT"; else echo 'FLEETSTATUS {"installed":false}'; fi
}

cmd=${1:-help}; shift || true
case "$cmd" in
  deploy) deploy "$@";;
  upgrade) upgrade "$@";;
  auto) load; if [ "$AUTO" = yes ]; then upgrade; fi;;
  status) status;;
  logs) need_root; journalctl -u "$UNIT" -n "${1:-100}" --no-pager -o short-iso;;
  restart) need_root; lock; load; deployed; units; systemctl enable -q "$UNIT"; systemctl restart "$UNIT"; healthy 180 || die "the node did not come back. Look at its log."; say "Restarted";;
  start) need_root; lock; load; deployed; systemctl enable -q --now "$UNIT"; timers; healthy 180 || die "the node did not start. Look at its log."; say "Started";;
  stop) need_root; lock; load; deployed; systemctl disable -q --now "$UNIT"; systemctl disable -q --now workbond-fleet-upgrade.timer 2>/dev/null || true; say "Stopped. Swaps in flight still need this node to finish or refund them: start it again soon.";;
  doctor) need_root; load; deployed; doctor;;
  apikey) need_root; load; deployed; [[ "${1:-}" =~ ^[A-Za-z0-9._-]{1,40}$ ]] || die "give the key a name: workbond-fleet apikey NAME [trade|read]"; as_node "$CUR/bin/workbondd" apikey --data "$DATA" --network "$ETC/network.json" --name "$1" --scope "${2:-trade}";;
  keys-export) need_root; load; deployed; cd "$DATA"; fs=(); for f in identity.key swap-seed.key evm.key; do [ -f "$f" ] && fs+=("$f"); done; [ ${#fs[@]} -gt 0 ] || die "no keys in $DATA yet"; echo "FLEETKEYS {\"address\":\"$(ctl status --json 2>/dev/null | grep -oE '"self": *"[0-9a-f]{64}"' | cut -d'"' -f4)\",\"files\":\"$(tar -czf - "${fs[@]}" | base64 -w0)\"}";;
  remove)
    need_root; lock; load
    systemctl disable -q --now "$UNIT" workbond-fleet-upgrade.timer 2>/dev/null || true
    rm -f "$UNITDIR/$UNIT.service" "$UNITDIR/workbond-fleet-upgrade.service" "$UNITDIR/workbond-fleet-upgrade.timer" "$CONF" "$TOKEN_FILE"; systemctl daemon-reload
    rm -rf "${BASE:?}/releases" "$CUR" "${BASE:?}/go" "${BASE:?}"/build.*
    say "Removed. The data folder $DATA, with the node's keys, and the settings in $ETC were left in place.";;
  help|--help|-h) sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//';;
  *) die "unknown command: $cmd (try: workbond-fleet help)";;
esac
