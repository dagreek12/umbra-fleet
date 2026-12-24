#!/bin/bash
# umbra-fleet: installs, upgrades and looks after one Umbra node on this server.
#
#   umbra-fleet deploy [flags]        install or change the node (run again any time; it keeps what you don't mention)
#       --webhost | --no-webhost      offer tunnels to customers
#       --domain D --email E          hide the webhost behind a real website on D (Apache2 + Let's Encrypt)
#       --staking | --no-staking      stake automatically, once, when the wallet has been funded
#       --stake N|all                 how much to stake (default 2000); all = everything but 1 UMB kept for fees;
#                                     a webhost goes on until it holds enough to register
#       --stake-again                 with --stake all: do it now even if it was done before
#       --auto-upgrade | --no-auto-upgrade    --slot N   (N spreads servers out: 15 minutes each)
#       --channel auto|release|main   auto = latest release, or main's version number while there are no releases
#       --repo OWNER/NAME  --region CC  --cover LEVEL  --port N  --seeds A,B  --extra "node flags"
#       --genesis FILE --genesis-hash HASH     another network than Umbra's mainnet
#       --admin-key "ssh-... key"     who may sign in as the umbra user
#       --take-over                   adopt a node that already runs here (moves its data folder)
#       --stop-old-node               turn off a node already running here even if its stake can't be checked
#       --fresh                       reinstall from scratch: Node.js, Umbra and the chain data; the wallet stays
#   umbra-fleet upgrade [--check|--force]     build the newest version, switch to it, undo if it isn't healthy
#   umbra-fleet status | logs | restart | stop | start
#   umbra-fleet stake N|all | unstake N | unjail | register-webhost
#   umbra-fleet wallet-export | wallet-import [--replace] (JSON on standard input) | remove
set -Eeuo pipefail
umask 022
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C

BASE=/opt/umbra-fleet; ETC=/etc/umbra; DATA=/var/lib/umbra; STATE=/var/lib/umbra-fleet; CONF=$ETC/fleet.conf
NODE=$BASE/node/bin/node; CUR=$BASE/current; UNIT=umbra-node; ADMIN=umbra; SVC=umbra-node; API=8787; METRICS=9464; WSPORT=7443; VPNPORT=51820
GH_API=${GH_API:-https://api.github.com}; GH_RAW=${GH_RAW:-https://raw.githubusercontent.com}; GH_TAR=${GH_TAR:-https://codeload.github.com}; NODE_DIST=${NODE_DIST:-https://nodejs.org/dist/latest-v24.x}
MAINNET_HASH=0fd613338f5c18a4820e83bee0f14cfd64911b5270c25c6d40ac710866b568d0
MAINNET_SEEDS=seed1.umbraproject.net:7447,seed2.umbraproject.net:7447,seed3.umbraproject.net:7447

say() { echo "==> $*" || true; }
note() { echo "    $*" || true; }
die() { echo "error: $*" >&2; exit 1; }
trap 'echo "error: \"${BASH_COMMAND%%$'"'"'\n'"'"'*}\" failed (line $LINENO)" >&2' ERR
need_root() { [ "$(id -u)" = 0 ] || die "run this as root (sudo umbra-fleet ...)"; }
# The process holding the lock, from /proc/locks.
# The process holding the lock: from /proc/locks, or (in a container, where its numbers can differ)
# the oldest other process that has the lock file open.
lock_holder() {
  local i p f; i=$(stat -c %i /run/umbra-fleet.lock 2>/dev/null) || return 0
  p=$(awk -v i=":$i\$" '$2 == "FLOCK" && $6 ~ i { print $5; exit }' /proc/locks)
  if [ -n "$p" ] && [ -d "/proc/$p" ]; then echo "$p"; return 0; fi
  for f in /proc/[0-9]*/fd/*; do
    [ "$(readlink "$f" 2>/dev/null)" = /run/umbra-fleet.lock ] || continue
    p=${f#/proc/}; p=${p%%/*}; [ "$p" != $$ ] && [ "$p" != "$BASHPID" ] || continue
    echo "$p $(ps -o etimes= -p "$p" | tr -d ' ')"
  done | sort -k2 -nr | head -1 | cut -d' ' -f1
}
# A task left behind when Umbra Fleet's connection went away (Stop, a closed laptop): nothing
# started it on this server (no SSH session above it, not a systemd job, no terminal), and it isn't in
# a step that must not be interrupted (those ignore hangups).
orphan() {
  local p=$1 q ign; [ -r "/proc/$p/status" ] || return 1
  ign=$(awk '/^SigIgn/ { print $2 }' "/proc/$p/status"); (( (16#${ign:-0} & 1) == 0 )) || return 1
  ! tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -q '^INVOCATION_ID=' || return 1
  [ "$(ps -o tty= -p "$p" | tr -d ' ')" = '?' ] || return 1
  q=$p; while [ "${q:-1}" -gt 1 ]; do case "$(ps -o comm= -p "$q" 2>/dev/null || true)" in sshd|sshd-session|sshd-auth) return 1;; esac; q=$(ps -o ppid= -p "$q" 2>/dev/null | tr -d ' ' || true); done
  return 0
}
lock() {
  mkdir -p /run; exec 9>/run/umbra-fleet.lock; flock -n 9 && return 0
  local p s what; p=$(lock_holder)
  if [ -n "$p" ] && orphan "$p"; then
    s=$(ps -o sid= -p "$p" 2>/dev/null | tr -d ' ' || true)
    say "Stopping an earlier Umbra Fleet task on this server whose connection was lost (process $p)"
    if [ -n "$s" ] && [ "$s" -gt 1 ]; then pkill -TERM -s "$s" || true; flock -w 30 9 && return 0; pkill -KILL -s "$s" || true; fi
    flock -w 15 9 && return 0
  fi
  what=''; if [ -n "$p" ]; then local q=$p c=''; while [ "${q:-1}" -gt 1 ] && [ -z "$c" ]; do c=$( { ps -o args= -p "$q" | grep -oE 'umbra-fleet [a-z-]+' | head -1 | cut -d' ' -f2; } 2>/dev/null || true); q=$( { ps -o ppid= -p "$q" | tr -d ' '; } 2>/dev/null || true); done; what="${c:-a task}, running for $(ps -o etime= -p "$p" 2>/dev/null | tr -d ' ' || true)"; fi
  say "Waiting for another Umbra Fleet task on this server to finish${what:+ ($what)}"
  flock -w "${1:-900}" 9 || die "another umbra-fleet task is still running on this server${what:+ ($what)}"
}
get() { curl -fsSL --retry 3 --connect-timeout 15 --max-time "${3:-600}" "$1" -o "$2"; }
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }

# ---- settings, kept between runs
KEYS="REPO CHANNEL WEBHOST DOMAIN EMAIL STAKING STAKE STAKE_DONE REGISTERED AUTO SLOT REGION COVER PORT SEEDS EXTRA GENESIS_HASH VERSION COMMIT BAD TEST_CRYPTO API_ON API_PORT API_LOCAL"
REPO=dagreek12/Umbra CHANNEL=auto WEBHOST=no DOMAIN='' EMAIL='' STAKING=no STAKE=2000 STAKE_DONE='' REGISTERED='' AUTO=no SLOT=0 REGION='' COVER=off PORT=7447 SEEDS=$MAINNET_SEEDS EXTRA='' GENESIS_HASH=$MAINNET_HASH VERSION='' COMMIT='' BAD='' TEST_CRYPTO=${TEST_CRYPTO:-} API_ON=no API_PORT=8787 API_LOCAL=yes
load() { if [ -r "$CONF" ]; then . "$CONF"; fi; }
save() { mkdir -p "$ETC"; local k; { echo "# written by umbra-fleet"; for k in $KEYS; do printf '%s=%q\n' "$k" "${!k}"; done; } > "$CONF.new"; chmod 644 "$CONF.new"; mv -f "$CONF.new" "$CONF"; }
run_user() { if [ "$WEBHOST" = yes ]; then echo root; else echo "$SVC"; fi; }
# Runs a command as the user the node runs as.
as_node() { local u; u=$(run_user); if [ "$u" = root ]; then env HOME="$DATA" "$@"; else runuser -u "$u" -- env HOME="$DATA" "$@"; fi; }
agent() { [ -x "$NODE" ] && [ -f "$BASE/agent.js" ] || die "Umbra Fleet's own files are missing from $BASE. Deploy this server again to put them back."; "$NODE" "$BASE/agent.js" "$@"; }
wallet() {
  # The other seeds stay in the list: Umbra's node takes 24 peers at most and turns away any more,
  # its own server's wallet included, so on a busy network the wallet often has to go elsewhere.
  # Umbra's wallet tool gives up after two minutes without a block for the transaction: say why.
  # The wallet first verifies the chain itself, within 90 seconds. It starts from a checkpoint this
  # server's own node gives (that node has verified every block) and talks to that node first, so it
  # only checks the newest blocks and doesn't depend on reaching the seeds.
  local rc=0 t cp net=$ETC/network.json; t=$(mktemp)
  cp=$(agent checkpoint 2>/dev/null || true)
  if "$NODE" -e 'const f=require("fs"),[,a,b,p]=process.argv;const n=JSON.parse(f.readFileSync(a,"utf8"));n.seeds=["127.0.0.1:"+p,...(n.seeds||[]).filter((s)=>!String(s).startsWith("127.0.0.1:"))];f.writeFileSync(b,JSON.stringify(n),{mode:0o644})' "$ETC/network.json" "$ETC/wallet-network.json" "$PORT" 2>/dev/null; then chmod 644 "$ETC/wallet-network.json"; net=$ETC/wallet-network.json; fi
  (cd "$CUR" && as_node env ${TEST_CRYPTO:+UMBRA_TEST_CRYPTO=1} "$NODE" scripts/wallet.js "$@" --data "$DATA" --network "$net" --passphrase-file "$ETC/passphrase" ${cp:+--checkpoint "$cp"} --json) 2> "$t" || rc=$?
  cat "$t" >&2
  if [ "$rc" -ne 0 ] && grep -q 'verifying the chain' "$t"; then
    local from="the last block it had checked, as the node here gave no starting point (is its API answering on port $API_PORT?)"
    if [ -n "$cp" ]; then from="block ${cp%%:*}, given by the node here"; fi
    echo "note: the wallet started from $from; the node here is at block $(agent height 2>/dev/null || echo '?')" >&2
  fi
  if [ "$rc" -ne 0 ] && grep -q 'transaction to be included' "$t"; then { printf 'note: '; agent stuck 2>/dev/null || true; } >&2; fi
  rm -f "$t"; return "$rc"
}

# ---- pieces of a deployment
packages() {
  local want=(sudo curl ca-certificates tar xz-utils openssl util-linux procps) miss=() p
  if [ "$WEBHOST" = yes ]; then want+=(wireguard-tools iptables iproute2); fi
  command -v apt-get >/dev/null || die "this needs Debian or Ubuntu (apt-get was not found)"
  for p in "${want[@]}"; do dpkg -s "$p" >/dev/null 2>&1 || miss+=("$p"); done
  if [ ${#miss[@]} -gt 0 ]; then say "Installing ${miss[*]}"; export DEBIAN_FRONTEND=noninteractive; apt-get -o DPkg::Lock::Timeout=300 update -q >/dev/null; apt-get -o DPkg::Lock::Timeout=300 install -y -q "${miss[@]}" >/dev/null; fi
}
clock() {
  command -v timedatectl >/dev/null || return 0
  timedatectl set-ntp true 2>/dev/null || true
  [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null || echo yes)" = yes ] || note "The clock isn't synchronised yet. Validators need it within 15 seconds."
}
service_user() { id "$SVC" >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin --user-group "$SVC"; }
admin_user() {
  say "Setting up the $ADMIN user"
  if ! id "$ADMIN" >/dev/null 2>&1; then
    if getent group "$ADMIN" >/dev/null; then useradd --create-home --home-dir "/home/$ADMIN" --shell /bin/bash -g "$ADMIN" "$ADMIN"; else useradd --create-home --home-dir "/home/$ADMIN" --shell /bin/bash --user-group "$ADMIN"; fi
  elif [ "$(getent passwd "$ADMIN" | cut -d: -f7)" != /bin/bash ]; then usermod --shell /bin/bash "$ADMIN"; fi
  local home t; home=$(getent passwd "$ADMIN" | cut -d: -f6)
  # An older hand-made install may have used the node's data folder as this user's home.
  if [ "$home" = "$DATA" ]; then home=/home/$ADMIN; mkdir -p "$home"; usermod --home "$home" "$ADMIN"; chown "$ADMIN:" "$home"; fi
  t=$(mktemp); echo "$ADMIN ALL=(ALL:ALL) NOPASSWD: ALL" > "$t"
  visudo -cqf "$t" || die "the sudo rule was refused"
  install -m 440 -o root -g root "$t" "/etc/sudoers.d/90-$ADMIN"
  if [ -n "$ADMIN_KEY" ]; then
    # Written as that user, so a link planted in its home can't point root at another file.
    runuser -u "$ADMIN" -- bash -c 'umask 077; mkdir -p "$1/.ssh"; f=$1/.ssh/authorized_keys; touch "$f"; if ! grep -qF -- "$(echo "$2" | cut -d" " -f2)" "$f"; then if [ -s "$f" ] && [ -n "$(tail -c1 "$f")" ]; then echo >> "$f"; fi; echo "$2" >> "$f"; fi' _ "$home" "$ADMIN_KEY"
    note "$ADMIN has root through sudo and signs in with your SSH key only"
  fi
  if command -v sshd >/dev/null && sshd -T 2>/dev/null | grep -qi '^allow\(users\|groups\) '; then note "This server's sshd limits who may sign in (AllowUsers or AllowGroups). Add $ADMIN there."; fi
}
node_runtime() {
  local arch sums line f have=''
  case "$(uname -m)" in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) die "no Node.js build for $(uname -m)";; esac
  if [ -x "$NODE" ]; then have=$("$NODE" -v); fi
  sums=$(mktemp); if ! get "$NODE_DIST/SHASUMS256.txt" "$sums" 60; then if [ -n "$have" ]; then note "Keeping Node.js $have (nodejs.org did not answer)"; return 0; fi; die "Node.js could not be downloaded"; fi
  line=$(grep -E "node-v[0-9.]+-linux-$arch\.tar\.xz$" "$sums" | head -1 || true); f=${line##* }; [ -n "$f" ] || die "no Node.js for linux-$arch was found"
  case "$f" in "node-$have-"*) return 0;; esac
  say "Installing ${f%-linux*}"
  local w; w=$(mktemp -d); get "$NODE_DIST/$f" "$w/$f"
  (cd "$w" && echo "$line" | sha256sum -c --quiet -) || die "the Node.js download was damaged"
  mkdir -p "$BASE"; rm -rf "${BASE:?}/node.new" "${BASE:?}/node.old"; mkdir "$BASE/node.new"; tar -xJf "$w/$f" -C "$BASE/node.new" --strip-components=1 --no-same-owner
  if [ -d "$BASE/node" ]; then mv "$BASE/node" "$BASE/node.old"; fi; mv "$BASE/node.new" "$BASE/node"
}

# Decides what the newest version is: sets T_REF (git ref), T_VER, T_WHAT
newest() {
  local t code tag; t=$(mktemp); T_REF=''; T_COMMIT=''
  if [ "$CHANNEL" != main ]; then
    code=$(curl -sSL --retry 3 --max-time 60 -o "$t" -w '%{http_code}' "$GH_API/repos/$REPO/releases/latest") || code=000
    if [ "$code" = 200 ]; then
      tag=$("$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).tag_name' "$t")
      [[ "$tag" =~ ^[A-Za-z0-9._-]+$ ]] || die "the release has an unusable tag name"
      T_REF=refs/tags/$tag T_VER=${tag#v} T_WHAT="release $tag"; return 0
    fi
    [ "$code" = 404 ] || die "GitHub did not answer when asked for the latest release (HTTP $code)"
    [ "$CHANNEL" = auto ] || die "$REPO has no published release yet. Use --channel auto to follow main until it does."
  fi
  get "$GH_RAW/$REPO/main/app/package.json" "$t" 60 || die "could not read $REPO on GitHub"
  T_VER=$("$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).version' "$t"); T_REF=refs/heads/main; T_WHAT="version $T_VER from main"
  if [ "$CHANNEL" = main ]; then T_COMMIT=$(curl -fsSL --max-time 60 -H 'Accept: application/vnd.github.sha' "$GH_API/repos/$REPO/commits/main" || true); fi
  [[ "$T_VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || die "the version on GitHub is not readable"
}
due() { # is the newest version one this server should install?
  if [ "$CHANNEL" = main ]; then [ -n "$T_COMMIT" ] && [ "$T_COMMIT" != "$COMMIT" ] && [ "$T_COMMIT" != "$BAD" ]; else newer "$T_VER" "${VERSION:-0}" && [ "$T_VER" != "$BAD" ]; fi
}
# Downloads and builds T_REF into its own folder: sets N_DIR, N_VER, N_COMMIT
build() {
  rm -rf "${BASE:?}"/build.* # left by a failed attempt; the lock is ours
  local w out; w=$(mktemp -d "$BASE/build.XXXXXX"); chmod 755 "$w"; chown "$SVC:$SVC" "$w"
  # The download is fetched, unpacked, built and tested as $SVC, which has no sudo and
  # can't change the system. Only the finished, tested folder is handed to root.
  local quiet=(runuser -u "$SVC" -- env HOME="$w" npm_config_cache="$w/.npm" PATH="$BASE/node/bin:$PATH" ${TEST_CRYPTO:+UMBRA_TEST_CRYPTO=1})
  say "Downloading $T_WHAT of $REPO"
  "${quiet[@]}" curl -fsSL --retry 3 --connect-timeout 15 --max-time 600 "$GH_TAR/$REPO/tar.gz/$T_REF" -o "$w/src.tgz" || die "the download from GitHub failed"
  N_COMMIT=$("${quiet[@]}" sh -c 'gzip -dc "$1" 2>/dev/null | head -c 2048 | tr -d "\0" | grep -aoE "comment=[0-9a-f]{40,64}" | head -1 | cut -d= -f2' _ "$w/src.tgz" || true)
  "${quiet[@]}" mkdir "$w/src"; "${quiet[@]}" tar -xzf "$w/src.tgz" -C "$w/src" --strip-components=1 --no-same-owner
  [ -f "$w/src/app/scripts/node.js" ] || die "that download is not the Umbra source"
  say "Building"
  (cd "$w/src" && "${quiet[@]}" bash scripts/build.sh --no-zip >/dev/null)
  out=$w/src/dist/umbra-node; [ -f "$out/scripts/node.js" ] || out=$w/src/app
  # Umbra's two libraries from npm. npm can wait a very long time on a server whose IPv6 route is
  # broken, so: IPv4 first, short network timeouts, and a limit on the whole step.
  say "Installing Umbra's libraries from npm"
  if ! (cd "$out" && timeout -k 10 600 "${quiet[@]}" NODE_OPTIONS=--dns-result-order=ipv4first npm_config_update_notifier=false npm_config_fetch_timeout=60000 npm_config_fetch_retries=4 npm_config_fetch_retry_maxtimeout=30000 \
      npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error > "$w/npm.log" 2>&1); then
    tail -5 "$w/npm.log" >&2; die "Umbra's libraries could not be downloaded from npm (registry.npmjs.org) within 10 minutes"
  fi
  # Umbra 1.4.3's self-test step 15 checks its test wallet against the real clock, so on a slower
  # server (real post-quantum signing) the test chain is over 80 seconds old by then and the step
  # fails though nothing is wrong. Until Umbra fixes that, the test wallet's clock follows the test
  # chain; only that test line changes, and only while the download still has it.
  if [ -f "$out/scripts/selftest.js" ] && grep -q '^  const lc = new LightClient(e2.chain.genesis);$' "$out/scripts/selftest.js"; then
    "${quiet[@]}" "$NODE" -e '
      const f = process.argv[1], fs = require("fs"); let s = fs.readFileSync(f, "utf8");
      const a = "  const lc = new LightClient(e2.chain.genesis);\n  for (let h = 1; h <= e2.chain.height; h++) {\n    const b = all[h];\n";
      const b = "  const lc2 = new LightClient(e2.chain.genesis);";
      if (s.split(a).length !== 2 || s.split(b).length !== 2) process.exit(0);
      s = s.replace(a, "  let clock = e2.chain.genesis.timestamp;\n  const lc = new LightClient(e2.chain.genesis, null, { now: () => clock });\n  for (let h = 1; h <= e2.chain.height; h++) {\n    const b = all[h];\n    clock = b.timestamp;\n").replace(b, "  const lc2 = new LightClient(e2.chain.genesis, null, { now: () => all[1].timestamp });");
      fs.writeFileSync(f, s); console.log("    Umbra\u2019s self-test step 15 runs with the test chain\u2019s clock (its real-clock check fails on slower servers; a fix to the test, not to Umbra)");' "$out/scripts/selftest.js"
  fi
  say "Testing the build (Umbra's own self-test: a few minutes on a small server)"
  local t0=$SECONDS rc=0 mem
  (cd "$out" && "${quiet[@]}" timeout -k 10 900 "$NODE" scripts/selftest.js > "$w/test.log" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ]; then
    tail -15 "$w/test.log" >&2
    mem="$(free -m | awk '/^Mem:/ { m = $2 } /^Swap:/ { s = $2 } END { print m " MB of memory and " s " MB of swap" }')"
    # A killed program writes no error of its own, so say what stopped it.
    if [ "$rc" -eq 124 ]; then die "the self-test didn't finish within 15 minutes, so this version was not installed. The server is too slow or too busy ($(nproc) CPU, $mem)."; fi
    if [ "$rc" -ge 128 ] && { journalctl -k --since "-30 min" --no-pager 2>/dev/null; dmesg 2>/dev/null | tail -200; } | grep -qiE 'out of memory|oom-kill|Killed process'; then die "the server ran out of memory during the self-test ($mem), so this version was not installed. Add swap or memory, then deploy again."; fi
    if [ "$rc" -ge 128 ]; then die "the self-test was stopped by signal $((rc - 128)) after $((SECONDS - t0)) seconds, without an error of its own, so this version was not installed ($mem)."; fi
    die "the self-test failed after $((SECONDS - t0)) seconds, so this version was not installed"
  fi
  N_VER=$("$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).version' "$out/package.json"); [[ "$N_VER" =~ ^[0-9A-Za-z.-]+$ ]] || die "unreadable version"
  mkdir -p "$BASE/releases"; N_DIR=$BASE/releases/$N_VER-${N_COMMIT:0:12}
  if [ -e "$N_DIR" ]; then N_DIR=$N_DIR.$(date +%s); fi
  cp "$w/src/mainnet/genesis.json" "$out/mainnet-genesis.json" 2>/dev/null || true
  mv "$out" "$N_DIR"; chown -hR root:root "$N_DIR"; chmod -R go-w "$N_DIR"
}
genesis() {
  local src=$1 seeds log
  if [ -n "$GENESIS_FILE" ]; then src=$GENESIS_FILE; elif [ -f "$ETC/genesis.json" ]; then src=$ETC/genesis.json; fi
  [ -f "$src" ] || die "no genesis file was found"
  # Checked with Umbra's own tool: a different genesis is a different network.
  log=$(mktemp); (cd "$N_DIR" && env ${TEST_CRYPTO:+UMBRA_TEST_CRYPTO=1} "$NODE" scripts/verify-genesis.js "$src" --expect "$GENESIS_HASH" >"$log" 2>&1) || { tail -5 "$log" >&2; die "the genesis file is not the expected network"; }
  [ "$src" = "$ETC/genesis.json" ] || install -m 644 "$src" "$ETC/genesis.json"
  seeds=$("$NODE" -p 'JSON.stringify(["127.0.0.1:"+process.argv[1],...process.argv[2].split(",").filter(Boolean)])' "$PORT" "$SEEDS")
  printf '{"mode":"network","light":true,"genesis":"genesis.json","seeds":%s,"listen":false}\n' "$seeds" > "$ETC/network.json"
}
# Node processes on this server that our service didn't start.
foreign() {
  local p main=0
  if [ -f "$CONF" ]; then main=$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null || echo 0); fi
  for p in $(pgrep -f 'scripts/node\.js .*--genesis' || true); do
    if [ "$p" = "$main" ] || [ "$p" = $$ ]; then continue; fi
    case "$(readlink "/proc/$p/exe" 2>/dev/null || true)" in *node*) echo "$p";; esac
  done
}
# The passphrase a running node was started with: from --passphrase-file, or UMBRA_PASSPHRASE in
# its environment (written to a private file). Prints the file's path, or nothing.
old_pass() { # PID
  local p=$1 a=() i cwd f=''; cwd=$(readlink "/proc/$p/cwd"); mapfile -d '' -t a < "/proc/$p/cmdline"
  for ((i = 0; i < ${#a[@]}; i++)); do [ "${a[i]}" != --passphrase-file ] || f=${a[i+1]}; done
  if [ -n "$f" ]; then (cd "$cwd" && realpath "$f"); return 0; fi
  if tr '\0' '\n' < "/proc/$p/environ" 2>/dev/null | grep -q '^UMBRA_PASSPHRASE='; then
    f=$ETC/old-node-$p.pass; mkdir -p "$ETC"; (umask 077; tr '\0' '\n' < "/proc/$p/environ" | sed -n 's/^UMBRA_PASSPHRASE=//p' | head -1 > "$f"); echo "$f"
  fi
}
# Its stake, asked of the network with Umbra's own wallet tool, run as the user that runs the node
# (no API needed). Prints a number, or nothing if that can't be done.
old_stake() { # PID DATA_DIR
  local p=$1 d=$2 pf cwd who a=() i net='' t out
  pf=$(old_pass "$p"); [ -n "$pf" ] && [ -r "$pf" ] && [ -f "$d/founder.keystore.json" ] || return 0
  cwd=$(readlink "/proc/$p/cwd"); [ -f "$cwd/scripts/wallet.js" ] || return 0
  who=$(ps -o user= -p "$p" 2>/dev/null | tr -d ' ' || true); mapfile -d '' -t a < "/proc/$p/cmdline"
  local gen='' seeds=''
  for ((i = 0; i < ${#a[@]}; i++)); do case "${a[i]}" in --network) net=$(cd "$cwd" && realpath "${a[i+1]}");; --genesis) gen=$(cd "$cwd" && realpath "${a[i+1]}");; --seeds) seeds=${a[i+1]};; esac; done
  t=$(mktemp -d); cp "$d/founder.keystore.json" "$t/"; cp "$pf" "$t/pass"
  # The same network the node uses: its genesis and seeds.
  if [ -z "$net" ] && [ -n "$gen" ] && [ -n "$seeds" ]; then GEN=$gen SEEDS_=$seeds "$NODE" -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({mode:"network",light:true,genesis:process.env.GEN,seeds:process.env.SEEDS_.split(",").filter(Boolean),listen:false}))' "$t/network.json"; net=$t/network.json; fi
  chown -R "$who" "$t"; chmod 700 "$t"
  out=$(cd "$cwd" && timeout 120 runuser -u "$who" -- env HOME="$t" "$NODE" scripts/wallet.js balance --data "$t" --passphrase-file "$t/pass" ${net:+--network "$net"} --json < /dev/null 2>/dev/null | tail -1 || true)
  rm -rf "${t:?}"; case "$pf" in "$ETC"/old-node-*) rm -f "$pf";; esac
  printf '%s' "$out" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s).staked;if(Number.isFinite(+v))console.log(+v)}catch{}})' 2>/dev/null || true
}
# Nodes this script didn't start, when a new one is deployed instead of taking them over.
# Their data and wallets are left where they are.
old_nodes() { # check|stop PIDS
  local p a=() i d api addr staked unit j list=$ETC/stopped-nodes.txt
  for p in $2; do
    [ -r "/proc/$p/cmdline" ] || continue
    mapfile -d '' -t a < "/proc/$p/cmdline"; d='' api=''
    for ((i = 0; i < ${#a[@]}; i++)); do case "${a[i]}" in --data) d=${a[i+1]};; --api-port) api=${a[i+1]};; esac; done
    d=$(cd "$(readlink "/proc/$p/cwd")" 2>/dev/null && realpath "${d:-.}" 2>/dev/null || echo "$d")
    addr=$("$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).address' "$d/founder.keystore.json" 2>/dev/null || true)
    if [ "$1" = check ]; then
      [ -n "$addr" ] || continue
      # Umbra's API is off unless the node was started with --api-port.
      j=''; if [[ "$api" =~ ^[0-9]+$ ]]; then j=$(curl -fsS --max-time 10 "http://127.0.0.1:$api/api/address/$addr" 2>/dev/null || true); fi
      staked=$(printf '%s' "$j" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let v;try{v=JSON.parse(s).staked}catch{}console.log(v!==undefined&&v!==null&&Number.isFinite(+v)?+v:"?")})' 2>/dev/null || echo '?')
      [[ "$staked" =~ ^[0-9.e+-]+$ ]] || staked=$(old_stake "$p" "$d")
      [[ "$staked" =~ ^[0-9.e+-]+$ ]] || staked='?'
      if [ "$staked" = '?' ] && [ "$STOP_OLD" = yes ]; then note "Whether the old node has coins staked couldn't be checked; it is turned off because you asked for that"; continue; fi
      # Not knowing is treated as staked: turning off a validator by mistake gets it jailed.
      if [ "$staked" = '?' ]; then die "an Umbra node already runs here (wallet $addr, data in $d), and whether it has coins staked can't be checked: it has no API and no passphrase file to ask with. Choose \"Take over\" to keep it and its wallet, or \"Turn it off anyway\" if it has nothing staked. Nothing was changed."; fi
      if [ "$staked" != 0 ]; then die "the Umbra node already running here (wallet $addr, data in $d) has $staked UMB staked. Choose \"Take over\" to keep it, or unstake it first. Nothing was changed."; fi
      continue
    fi
    unit=$(ps -o unit= -p "$p" 2>/dev/null | tr -d ' ' || true)
    say "Turning off the Umbra node that was already running (process $p${addr:+, wallet $addr})"
    case "$unit" in *.service) if [ "$unit" != "$UNIT.service" ]; then systemctl disable -q --now "$unit" 2>/dev/null || true; note "Its service $unit is stopped and won't start at boot"; fi;; esac
    if kill -0 "$p" 2>/dev/null; then kill -TERM "$p" 2>/dev/null || true; for i in $(seq 30); do kill -0 "$p" 2>/dev/null || break; sleep 1; done; kill -KILL "$p" 2>/dev/null || true; fi
    echo "$(date -u +%FT%TZ) process $p unit ${unit:-none} wallet ${addr:-unknown} data ${d:-unknown}" >> "$list"
    [ -z "$d" ] || note "Its data and wallet are kept in $d"
  done
  if [ "$1" = stop ]; then sleep 5; [ -z "$(foreign)" ] || die "the old Umbra node started again by itself (from cron, pm2, screen or similar). Stop whatever starts it, then deploy again."; fi
}
# Building Umbra needs more memory than the smallest servers have.
swap() {
  # Memory and swap together should reach about 3 GB; small servers often have none or too little.
  local mem sw free f=/swapfile g
  mem=$(awk '/^MemTotal/ { print int($2 / 1024) }' /proc/meminfo); sw=$(awk '/^SwapTotal/ { print int($2 / 1024) }' /proc/meminfo)
  [ $((mem + sw)) -lt 2900 ] || return 0
  g=$(( (3072 - mem - sw + 1023) / 1024 )); [ "$g" -ge 1 ] || g=1; [ "$g" -le 3 ] || g=3
  free=$(df -Pm / | awk 'NR == 2 { print $4 }'); [ "$free" -gt $((g * 1024 + 3500)) ] || { note "This server has little memory ($mem MB) and too little free disk to add swap"; return 0; }
  [ ! -e "$f" ] || f=/swapfile-umbra; [ ! -e "$f" ] || return 0
  say "Adding $g GB of swap, because this server has $mem MB of memory and $sw MB of swap"
  if ! { fallocate -l "${g}G" "$f" 2>/dev/null || dd if=/dev/zero of="$f" bs=1M count=$((g * 1024)) status=none; }; then rm -f "$f"; note "Swap could not be added"; return 0; fi
  chmod 600 "$f"; mkswap "$f" >/dev/null && swapon "$f" || { swapoff "$f" 2>/dev/null; rm -f "$f"; note "Swap could not be added"; return 0; }
  grep -q "^$f " /etc/fstab || echo "$f none swap sw 0 0" >> /etc/fstab
}
# A reinstall: the node's folder starts empty except for what belongs to the wallet. The old
# folder is kept beside it until the new node runs.
fresh_data() {
  local f; FRESH_OLD=$DATA.before-reinstall-$(date +%s)
  mv "$DATA" "$FRESH_OLD"; mkdir -p "$DATA"; chmod 700 "$DATA"
  # consensus/: what this validator has signed (Umbra 1.7.1). Without it the validator could sign a second,
  # different vote after the reinstall, which costs 5% of its stake.
  for f in founder.keystore.json public.json wallet-meta.json notes.json service-receipts.log service-receipts.json node-key.json wallets consensus; do
    if [ -e "$FRESH_OLD/$f" ]; then cp -a "$FRESH_OLD/$f" "$DATA/"; fi
  done
  [ -f "$DATA/founder.keystore.json" ] || note "There was no wallet here; a new one is made"
  say "The chain data starts over; the wallet $(address 2>/dev/null || echo '') is kept"
}
take_over() {
  local pid=$1 cwd a=() i d='' pf='' unit
  [[ "$pid" =~ ^[0-9]+$ ]] || die "several Umbra nodes run on this server (processes: $(echo $1)). Umbra Fleet looks after one node per server, so none were touched."
  cwd=$(readlink "/proc/$pid/cwd"); mapfile -d '' -t a < "/proc/$pid/cmdline"
  for ((i = 0; i < ${#a[@]}; i++)); do case "${a[i]}" in
    --data) d=${a[i+1]};; --port) PORT=${a[i+1]};; --seeds) SEEDS=${a[i+1]};; --region) REGION=${a[i+1]};; --cover) COVER=${a[i+1]};; esac; done
  pf=$(old_pass "$pid")
  [ -n "$d" ] || die "the running node gives no --data, so where its wallet is can't be told, and it can't be taken over"
  [ -n "$pf" ] || die "the running node was started without --passphrase-file or UMBRA_PASSPHRASE (its passphrase was typed in), so Umbra Fleet can't run it. Restart it with --passphrase-file, then take it over."
  d=$(cd "$cwd" && realpath "$d"); [ -f "$d/founder.keystore.json" ] || die "no wallet was found in $d"
  # A wallet left in $DATA by a deploy that never finished is set aside; one that ran here is not touched.
  if [ "$d" != "$DATA" ] && [ -e "$DATA/founder.keystore.json" ] && [ -f "$CONF" ]; then die "$DATA already holds another wallet"; fi
  say "Taking over the running node (data in $d)"
  if [ "$pf" != "$ETC/passphrase" ]; then install -m 600 "$pf" "$ETC/passphrase"; fi; case "$pf" in "$ETC"/old-node-*) rm -f "$pf";; esac
  unit=$(ps -o unit= -p "$pid" 2>/dev/null | tr -d ' ' || true)
  case "$unit" in *.service) if [ "$unit" != "$UNIT.service" ]; then systemctl disable --now "$unit" >/dev/null 2>&1 || true; note "Stopped and disabled $unit"; fi;; esac
  kill "$pid" 2>/dev/null || true
  for i in $(seq 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  if kill -0 "$pid" 2>/dev/null; then kill -9 "$pid"; sleep 1; fi
  sleep 6; [ -z "$(foreign)" ] || die "something started the old node again. Turn that off first; two copies of one validator key lose 5% of the stake."
  if [ "$d" != "$DATA" ]; then
    mkdir -p "$(dirname "$DATA")"; if [ -d "$DATA" ]; then mv "$DATA" "$DATA.before-$(date +%s)"; fi
    # Moved, not copied: the old start script must not find this key again.
    mv "$d" "$DATA"; note "Moved its data folder to $DATA"
  fi
}
make_wallet() {
  mkdir -p "$DATA"; chmod 700 "$DATA"
  if [ -f "$DATA/founder.keystore.json" ]; then [ -s "$ETC/passphrase" ] || die "there is a wallet in $DATA but no passphrase in $ETC/passphrase"; return 0; fi
  say "Creating this node's wallet"
  [ -s "$ETC/passphrase" ] || (umask 077; openssl rand -base64 33 > "$ETC/passphrase")
  (cd "$CUR" && env HOME="$DATA" ${TEST_CRYPTO:+UMBRA_TEST_CRYPTO=1} "$NODE" scripts/keygen.js --out "$DATA" --passphrase-file "$ETC/passphrase" >/dev/null)
  note "Back it up from Umbra Fleet before you send coins to it"
}
# The Apache file that serves $DOMAIN over HTTPS, whatever it is called.
ssl_conf() { apache2ctl -S 2>/dev/null | grep -E "(:443 +|port 443 namevhost )${DOMAIN//./\\.} " | head -1 | sed -nE 's/.*\(([^:()]+):[0-9]+\).*/\1/p'; }
# certbot puts the certificate into an HTTPS site that already exists for the domain, and that
# site lacks Umbra's hidden entrance: add it there, keeping a copy, and undo if Apache objects.
entrance() {
  local f=$1 s; s=$(cat "$ETC/apache-$DOMAIN.secret"); cp -p "$f" "$f.before-umbra-fleet"
  awk -v d="$DOMAIN" -v s="$s" -v p="$WSPORT" '
    /^[[:space:]]*<VirtualHost/ { inv = 0 }
    tolower($1) ~ /^server(name|alias)$/ { for (i = 2; i <= NF; i++) if (tolower($i) == d) inv = 1 }
    /^[[:space:]]*<\/VirtualHost>/ && inv && !done {
      print "    # Umbra Fleet: the hidden entrance for Umbra wallets. Only WebSocket upgrades on this path reach the node."
      print "    RewriteEngine On"; print "    RewriteCond %{HTTP:Upgrade} =websocket [NC]"
      print "    RewriteRule ^/" s "(/.*)?$ ws://127.0.0.1:" p "/" s "$1 [P,L]"; print "    ProxyPreserveHost On"; print "    ProxyTimeout 3600"
      done = 1 }
    { print }' "$f.before-umbra-fleet" > "$f"
  a2enmod -q rewrite proxy proxy_http proxy_wstunnel headers >/dev/null 2>&1 || true
  if grep -qF "$s" "$f" && apache2ctl configtest >/dev/null 2>&1; then systemctl reload apache2; note "Added Umbra's hidden entrance to $f, the HTTPS site that already served $DOMAIN. The old file is kept as $f.before-umbra-fleet"; return 0; fi
  cp -p "$f.before-umbra-fleet" "$f"; return 1
}
website() { # Umbra's own Apache2 script, then a check that the domain really leads to the node
  WSFLAGS=''
  [ "$WEBHOST" = yes ] && [ -n "$DOMAIN" ] || return 0
  local secret=$ETC/apache-$DOMAIN.secret conf keep
  conf=$(ssl_conf)
  if [ ! -s "$secret" ] || [ -z "$conf" ] || ! grep -qF "$(cat "$secret" 2>/dev/null || echo none)" "$conf"; then
    # Umbra's script rewrites this domain's site file and turns off the default site: keep a copy first.
    if [ -d /etc/apache2 ] && [ ! -s "$secret" ]; then keep=$ETC/apache-before-$(date +%Y%m%d-%H%M%S); mkdir -p "$keep"; cp -a /etc/apache2/sites-available /etc/apache2/sites-enabled "$keep/" 2>/dev/null || true; note "A copy of this server's Apache sites is kept in $keep"; fi
    say "Setting up the website $DOMAIN"
    # (its closing instructions are for people setting up by hand: Umbra Fleet does those steps itself)
    (cd "$N_DIR" && bash deploy/apache/setup-apache-webhost.sh "$DOMAIN" "$EMAIL" "$WSPORT" 2>&1 | grep -v 'assets/' | sed '/^1) Add these flags/,$d') || true
    conf=$(ssl_conf)
  fi
  [ -s "$secret" ] || die "the website $DOMAIN could not be set up"
  [ -n "$conf" ] || die "there is no certificate for $DOMAIN. Point its DNS A record at this server, open ports 80 and 443, then deploy again."
  grep -qF "$(cat "$secret")" "$conf" || entrance "$conf" || die "$DOMAIN has a certificate, but its HTTPS site ($conf) couldn't be given Umbra's entrance. Use a name of its own for the webhost, such as node1.$DOMAIN."
  WSFLAGS="--ws-listen 127.0.0.1:$WSPORT --ws-path /$(cat "$secret") --public-url wss://$DOMAIN/$(cat "$secret")"
}
endpoint() { if [ -n "$DOMAIN" ]; then echo "wss://$DOMAIN/$(cat "$ETC/apache-$DOMAIN.secret")"; else echo "$(curl -fsS4 --max-time 15 https://api.ipify.org || hostname -I | awk '{print $1}'):$PORT"; fi; }
units() {
  local u flags hard='' m; u=$(run_user); flags="--data $DATA --genesis $ETC/genesis.json --port $PORT --passphrase-file $ETC/passphrase --api-port $API_PORT$([ "$API_ON" = yes ] || echo " --no-open-peers") --api-host $([ "$API_ON" = yes ] && [ "$API_LOCAL" = no ] && echo 0.0.0.0 || echo 127.0.0.1) --metrics-port $METRICS --cover $COVER"
  if [ -n "$SEEDS" ]; then flags="$flags --seeds $SEEDS"; fi
  if [ -n "$REGION" ]; then flags="$flags --region $REGION"; fi
  # (website() sets WSFLAGS during a deploy; an upgrade rebuilds them from the entrance it saved)
  if [ -z "${WSFLAGS+x}" ]; then WSFLAGS=''; if [ -n "$DOMAIN" ] && [ -s "$ETC/apache-$DOMAIN.secret" ]; then WSFLAGS="--ws-listen 127.0.0.1:$WSPORT --ws-path /$(cat "$ETC/apache-$DOMAIN.secret") --public-url wss://$DOMAIN/$(cat "$ETC/apache-$DOMAIN.secret")"; fi; fi
  if [ "$WEBHOST" = yes ]; then flags="$flags --vpn-server $VPNPORT $WSFLAGS"; fi
  if [ -n "$EXTRA" ]; then flags="$flags $EXTRA"; fi
  # A webhost needs root for WireGuard and NAT; a plain validator gets no privileges at all.
  if [ "$u" != root ]; then hard=$'NoNewPrivileges=true\nProtectSystem=strict\nProtectHome=true\nPrivateTmp=true\nReadWritePaths='"$DATA"; fi
  chown -hR "$u:" "$DATA"; chown "$u:" "$ETC/passphrase"; chmod 600 "$ETC/passphrase"
  if [ -f "/etc/systemd/system/$UNIT.service" ] && ! grep -q 'umbra-fleet' "/etc/systemd/system/$UNIT.service"; then cp "/etc/systemd/system/$UNIT.service" "$ETC/$UNIT.service.before-fleet"; fi
  cat > "/etc/systemd/system/$UNIT.service" <<U
# written by umbra-fleet; change it with: umbra-fleet deploy
[Unit]
Description=Umbra node
After=network-online.target
Wants=network-online.target

[Service]
User=$u
WorkingDirectory=$CUR
Environment=HOME=$DATA${TEST_CRYPTO:+ UMBRA_TEST_CRYPTO=1}
ExecStart=$NODE scripts/node.js $flags
Restart=always
RestartSec=5
TimeoutStopSec=60
LimitNOFILE=65536
$hard

[Install]
WantedBy=multi-user.target
U
  cat > /etc/systemd/system/umbra-fleet-tend.service <<U
[Unit]
Description=Umbra Fleet: collect statistics, finish staking and registration

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/umbra-fleet tend
U
  cat > /etc/systemd/system/umbra-fleet-tend.timer <<U
[Unit]
Description=Umbra Fleet statistics, every minute

[Timer]
OnBootSec=60
OnUnitActiveSec=60
AccuracySec=5

[Install]
WantedBy=timers.target
U
  cat > /etc/systemd/system/umbra-fleet-upgrade.service <<U
[Unit]
Description=Umbra Fleet: automatic upgrade

[Service]
Type=oneshot
TimeoutStartSec=3600
ExecStart=/usr/local/sbin/umbra-fleet auto
U
  m=$(( (10#$SLOT % 24) * 15 ))
  cat > /etc/systemd/system/umbra-fleet-upgrade.timer <<U
[Unit]
Description=Umbra Fleet: look for a new version every six hours, each server at its own time

[Timer]
OnCalendar=*-*-* $(printf '%02d/6:%02d:00' $((m / 60)) $((m % 60)))

[Install]
WantedBy=timers.target
U
  systemctl daemon-reload
  systemctl enable -q "$UNIT"
}
timers() {
  systemctl enable -q --now umbra-fleet-tend.timer
  if [ "$AUTO" = yes ]; then systemctl enable -q umbra-fleet-upgrade.timer; systemctl restart umbra-fleet-upgrade.timer; else systemctl disable -q --now umbra-fleet-upgrade.timer 2>/dev/null || true; fi
}
firewall() {
  command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active' || return 0
  ufw allow "$PORT/tcp" >/dev/null; note "Opened TCP $PORT in the firewall"
  if [ "$WEBHOST" = yes ] && [ -z "$DOMAIN" ]; then ufw allow "$VPNPORT/udp" >/dev/null; note "Opened UDP $VPNPORT in the firewall"; fi
  # The API: open only when it is meant for the internet; a port it no longer uses is closed again.
  if [ -n "${OLD_API_PORT:-}" ] && { [ "$OLD_API_PORT" != "$API_PORT" ] || [ "$API_ON" != yes ] || [ "$API_LOCAL" = yes ]; }; then ufw delete allow "$OLD_API_PORT/tcp" >/dev/null 2>&1 || true; fi
  if [ "$API_ON" = yes ] && [ "$API_LOCAL" = no ]; then ufw allow "$API_PORT/tcp" >/dev/null; note "Opened TCP $API_PORT in the firewall for the API"; fi
}
point_at() { ln -sfn "$1" "$CUR.new"; mv -Tf "$CUR.new" "$CUR"; }
tidy() { # keep this version and the newest three
  local d keep; keep=$(readlink -f "$CUR")
  for d in $(ls -1dt "$BASE"/releases/*/ 2>/dev/null | tail -n +4); do d=$(basename "$d"); if [ "$BASE/releases/$d" != "$keep" ]; then rm -rf "${BASE:?}/releases/${d:?}"; fi; done
  rm -rf "${BASE:?}"/build.*
}

# ---- commands
deploy() {
  need_root; lock; load; ADMIN_KEY='' GENESIS_FILE='' TAKE=no STOP_OLD=no FRESH=no FRESH_OLD=''; OLD_API_PORT=''; if [ "$API_ON" = yes ] && [ "$API_LOCAL" = no ]; then OLD_API_PORT=$API_PORT; fi; local again=no was_running=no pids previous old_domain=$DOMAIN old_stake=$STAKE old_web=$WEBHOST has
  while [ $# -gt 0 ]; do
    case "$1" in
      --webhost) WEBHOST=yes;; --no-webhost) WEBHOST=no;; --staking) STAKING=yes;; --no-staking) STAKING=no;; --auto-upgrade) AUTO=yes;; --no-auto-upgrade) AUTO=no;; --take-over) TAKE=yes;; --fresh) FRESH=yes;; --api-local) API_LOCAL=yes;; --api-public) API_LOCAL=no;; --stop-old-node) STOP_OLD=yes;; --stake-again) again=yes;;
      --domain|--email|--stake|--slot|--channel|--repo|--region|--cover|--port|--seeds|--extra|--genesis|--genesis-hash|--admin-key|--api|--api-port)
        [ $# -ge 2 ] || die "$1 needs a value"
        case "$1" in --domain) DOMAIN=$2;; --api) API_ON=$2;; --api-port) API_PORT=$2;; --email) EMAIL=$2;; --stake) STAKE=$2;; --slot) SLOT=$2;; --channel) CHANNEL=$2;; --repo) REPO=$2;; --region) REGION=$2;; --cover) COVER=$2;; --port) PORT=$2;; --seeds) SEEDS=$2;; --extra) EXTRA=$2;; --genesis) GENESIS_FILE=$2;; --genesis-hash) GENESIS_HASH=$2;; --admin-key) ADMIN_KEY=$2;; esac; shift;;
      *) die "unknown flag $1";;
    esac; shift
  done
  # These values end up in a systemd unit, so each must be exactly what it claims to be.
  [[ "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "--repo takes OWNER/NAME"
  [[ "$CHANNEL" =~ ^(auto|release|main)$ ]] || die "--channel takes auto, release or main"
  [[ -z "$DOMAIN" || "$DOMAIN" =~ ^([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$ ]] || die "\"$DOMAIN\" is not a domain name"
  [[ -z "$DOMAIN" || "$EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || die "a webhost with a domain needs --email, for its certificate"
  [[ "$STAKE" =~ ^(all|[0-9]+(\.[0-9]{1,6})?)$ ]] || die "--stake takes a number of UMB, or all"
  [[ "$SLOT" =~ ^[0-9]{1,4}$ ]] || die "--slot takes a number"; [[ "$PORT" =~ ^[0-9]{2,5}$ ]] || die "--port takes a port number"
  [[ "$REGION" =~ ^([A-Za-z]{2})?$ ]] || die "--region takes a two-letter country code"; [[ "$COVER" =~ ^(off|low|medium|high|spam)$ ]] || die "--cover takes off, low, medium, high or spam"
  local ok_seeds='^[A-Za-z0-9.:,/_-]*$' ok_extra='^[A-Za-z0-9 ./:,=_-]*$' ok_key='^(ssh-|ecdsa-|sk-)[A-Za-z0-9@.-]+ [A-Za-z0-9+/=]+( [^[:cntrl:]]*)?$'
  [[ "$SEEDS" =~ $ok_seeds ]] || die "--seeds takes host:port,host:port"; [[ "$GENESIS_HASH" =~ ^[0-9a-f]{64}$ ]] || die "--genesis-hash takes 64 hex digits"
  [[ "$EXTRA" =~ $ok_extra ]] || die "--extra has characters that aren't allowed"
  [[ -z "$ADMIN_KEY" || "$ADMIN_KEY" =~ $ok_key ]] || die "--admin-key is not a public key"
  [[ "$API_ON" =~ ^(yes|no|on|off)$ ]] || die "--api takes on or off"; case "$API_ON" in on) API_ON=yes;; off) API_ON=no;; esac
  [[ "$API_PORT" =~ ^[0-9]{4,5}$ ]] && [ "$API_PORT" -ge 1024 ] && [ "$API_PORT" -le 65535 ] || die "--api-port takes a port from 1024 to 65535"
  if [ "$API_ON" = no ]; then API_PORT=8787 API_LOCAL=yes; fi # Umbra Fleet still reads the node there, on this server only
  case "$API_PORT" in "$PORT"|"$METRICS"|"$WSPORT"|"$VPNPORT") die "API port $API_PORT is already used by the node itself. Choose another, such as 8080";; esac
  if [ "$STAKE" != "$old_stake" ] || { [ "$STAKE" = all ] && [ $again = yes ]; }; then STAKE_DONE=''; fi
  if [ "$DOMAIN" != "$old_domain" ]; then REGISTERED=''; fi
  [ "$(df -Pk /opt | awk 'NR==2{print $4}')" -gt 3000000 ] || die "less than 3 GB is free on this server"
  [ "$(awk '/^MemTotal/{print $2}' /proc/meminfo)" -gt 900000 ] || note "This server has under 1 GB of memory. Umbra asks for 1 to 2 GB."
  pids=$(foreign)
  # From scratch: Node.js and Umbra are installed again (the chain data follows further down).
  if [ "$FRESH" = yes ]; then say "Reinstalling from scratch; the wallet is kept"; rm -rf "${BASE:?}/node"; F_VER=$VERSION F_COM=$COMMIT VERSION='' COMMIT='' BAD=''; fi
  packages; clock; mkdir -p "$BASE" "$ETC" "$STATE"; service_user; node_runtime; swap
  # A node that is already here is turned off and a new one set up, unless it is taken over.
  # One with coins staked is left alone: stopping it would get it jailed.
  if [ -n "$pids" ] && [ $TAKE = no ]; then old_nodes check "$pids"; fi
  newest
  if [ -z "$VERSION" ] || [ ! -e "$CUR/scripts/node.js" ] || due; then build; else N_DIR=$(readlink -f "$CUR") N_VER=$VERSION N_COMMIT=$COMMIT; note "Umbra $VERSION is already the newest"; fi
  if [ -f "$CONF" ] && systemctl is-active -q "$UNIT" 2>/dev/null; then was_running=yes; fi
  # A running validator must not leave the network short of signatures.
  if [ $was_running = yes ]; then agent safe || die "restarting this validator now could stop the network. Nothing was changed."; fi
  if [ -n "$pids" ]; then if [ $TAKE = yes ]; then take_over "$pids"; else old_nodes stop "$pids"; fi; fi
  admin_user
  genesis "$N_DIR/mainnet-genesis.json"
  previous=$(readlink -f "$CUR" 2>/dev/null || true); local pver=$VERSION pcom=$COMMIT; if [ "$FRESH" = yes ]; then pver=$F_VER pcom=$F_COM; fi
  website
  if [ $was_running = yes ]; then systemctl stop "$UNIT"; fi
  if [ "$FRESH" = yes ] && [ -d "$DATA" ]; then fresh_data; fi
  point_at "$N_DIR"; VERSION=$N_VER COMMIT=$N_COMMIT; make_wallet; units; save
  say "Starting the node"; systemctl restart "$UNIT"; firewall
  if ! agent health 180; then
    journalctl -u "$UNIT" -n 15 --no-pager -o cat >&2 || true
    # A reinstall that doesn't come up gets its old chain data back.
    if [ -n "$FRESH_OLD" ]; then systemctl stop "$UNIT" 2>/dev/null || true; rm -rf "${DATA:?}"; mv "$FRESH_OLD" "$DATA"; note "The old chain data was put back"; fi
    if [ $was_running = yes ] && [ -n "$previous" ] && [ "$previous" != "$N_DIR" ]; then point_at "$previous"; VERSION=$pver COMMIT=$pcom BAD=$N_VER; save; systemctl restart "$UNIT"; die "the node did not come up on $N_VER, so $pver was put back"; fi
    die "the node did not come up. Its last messages are above."
  fi
  timers; tidy; systemctl reset-failed umbra-fleet-upgrade.service 2>/dev/null || true; agent collect || true
  if [ -n "$FRESH_OLD" ]; then rm -rf "${FRESH_OLD:?}"; note "The old chain data was deleted; the node downloads the chain again from the network, which can take a while"; fi
  say "Done: Umbra $VERSION is running"; note "Wallet address: $(address)"
  has=$(agent staked 2>/dev/null || echo 0)
  if [ "$STAKING" = yes ] && awk "BEGIN{exit !($has > 0)}" && [ "$STAKE" != all ]; then note "It has $has UMB staked already."
  elif [ "$STAKING" = yes ] && [ -z "$STAKE_DONE" ]; then if [ "$STAKE" = all ]; then note "Whatever is in that wallet is staked by itself, except 1 UMB for fees."; else note "Send $STAKE UMB plus a little for fees to that address. It is then staked by itself."; fi; fi
  if [ "$WEBHOST" = yes ] && [ -z "$REGISTERED" ]; then note "The webhost registers itself once enough is staked."; fi
  if [ "$old_web" = yes ] && [ "$WEBHOST" = no ]; then note "It no longer serves traffic, but stays listed as a webhost on the chain until its stake is below the webhost minimum: Umbra has no way to unregister."; fi
  if [ "$AUTO" = yes ]; then note "Automatic upgrades are on"; else note "Automatic upgrades are off"; fi
}
address() { "$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).address' "$DATA/founder.keystore.json"; }
upgrade() {
  need_root; lock; load; [ -n "$VERSION" ] || die "Umbra isn't deployed on this server yet, or its last deploy didn't finish. Deploy it from the Deploy page."
  local mode=${1:-} run; newest
  if [ "$mode" = --check ]; then if due; then echo "Available: $T_WHAT (installed: $VERSION)"; else echo "Up to date: $VERSION"; fi; return 0; fi
  if ! due && [ "$mode" != --force ]; then
    run=$(readlink -f "/proc/$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null || echo 0)/cwd" 2>/dev/null || true)
    if systemctl is-active -q "$UNIT" && [ -d "$run" ] && [[ "$run" == "$BASE/releases/"* ]] && [ "$run" != "$(readlink -f "$CUR")" ]; then
      say "The last switch to $VERSION didn't finish: the node still runs $(basename "$run")"
      agent safe || die "restarting this validator now could stop the network. The upgrade will be tried again later."
      N_DIR=$(readlink -f "$CUR") N_VER=$VERSION N_COMMIT=$COMMIT; local b; b=$(basename "$run"); if [[ "$b" =~ ^(.*)\.[0-9]+$ ]]; then b=${BASH_REMATCH[1]}; fi
      switch_to "$run" "${b%%-*}" "${b#*-}"; return 0
    fi
    if [ "$T_VER" = "$BAD" ]; then say "$T_VER failed on this server before, so it is skipped until there is a newer one. Use --force to try again."; else say "Umbra $VERSION is already the newest"; fi; systemctl reset-failed umbra-fleet-upgrade.service 2>/dev/null || true; agent collect >/dev/null 2>&1 || true; return 0
  fi
  node_runtime; swap; build
  # A node that was stopped on purpose stays stopped: the new version is used when it is started.
  if ! systemctl is-active -q "$UNIT"; then point_at "$N_DIR"; VERSION=$N_VER COMMIT=$N_COMMIT BAD=''; save; tidy; say "Umbra $N_VER is installed. The node is stopped and stays stopped; it runs $N_VER when you start it."; return 0; fi
  agent safe || die "restarting this validator now could stop the network. The upgrade will be tried again later."
  switch_to "$(readlink -f "$CUR")" "$VERSION" "$COMMIT"
}
# The running node goes over to N_DIR (N_VER, N_COMMIT); it goes back to $1 ($2, $3) if it isn't healthy.
switch_to() {
  local prev=$1 pver=$2 pcom=$3 before; before=$(agent height || echo 0)
  units
  # From here on a lost connection must not leave things half done.
  trap '' HUP PIPE
  say "Switching from $pver to $N_VER"; point_at "$N_DIR"; VERSION=$N_VER COMMIT=$N_COMMIT; save; systemctl restart "$UNIT" || true
  if agent health 180 "$before"; then BAD=''; save; tidy; systemctl reset-failed umbra-fleet-upgrade.service 2>/dev/null || true; agent collect || true; say "Done: Umbra $N_VER is running"; return 0; fi
  say "Umbra $N_VER is not healthy here. Going back to $pver"; journalctl -u "$UNIT" -n 15 --no-pager -o cat >&2 || true
  point_at "$prev"; if [ "$CHANNEL" = main ]; then BAD=$N_COMMIT; else BAD=$N_VER; fi; VERSION=$pver COMMIT=$pcom; save; systemctl restart "$UNIT"
  agent health 180 "$before" || die "the previous version isn't healthy either. Look at this server now."
  die "the upgrade to $N_VER was undone; $pver is running again"
}
# Every minute: statistics, then the one-time jobs that wait for coins to arrive.
tend() {
  need_root; load; [ -n "$VERSION" ] || return 0
  exec 9>/run/umbra-fleet.lock; flock -n 9 || return 0
  # Put back a missing Node.js; restart the node only if it is meant to run (not after Stop).
  if [ ! -x "$NODE" ]; then ready; if systemctl is-enabled -q "$UNIT" 2>/dev/null; then systemctl restart "$UNIT"; fi; fi
  agent collect || return 0
  local todo; todo=$(agent todo "$STAKING" "$STAKE" "$STAKE_DONE" "$WEBHOST" "$REGISTERED" || true)
  case "$todo" in
    "stake "*|"stake-more "*) if stake_tx stake "${todo#* }" > "$STATE/last-stake" 2>&1; then if [ "${todo%% *}" = stake ]; then STAKE_DONE=$(date -u +%FT%TZ); save; fi; echo "Staked ${todo#* } UMB"; else echo "Staking failed: $(tail -1 "$STATE/last-stake")"; fi;;
    staked) STAKE_DONE=before; save;;
    registered) REGISTERED=before; save;;
    unjail) if wallet unjail > "$STATE/last-unjail" 2>&1; then echo "Rejoined the validators after a jail"; else echo "Rejoining failed: $(tail -1 "$STATE/last-unjail")"; fi;;
    register) if register > "$STATE/last-register" 2>&1; then echo "Registered as a webhost"; else echo "Registration failed: $(tail -1 "$STATE/last-register")"; fi;;
  esac
  # What changed shows in Umbra Fleet now, not a minute later.
  case "$todo" in stake*|register|unjail) sleep 5; agent collect || true;; esac
}
register() { local at; at=$(endpoint) || return 1; wallet register-webhost "$at" --vpn-port "$VPNPORT" || return 1; REGISTERED=$(date -u +%FT%TZ); save; }
money() { [[ "${1:-}" =~ ^[0-9]+(\.[0-9]{1,6})?$ ]] || die "give an amount in UMB"; }
# Umbra's tool says "included" as soon as any transaction of this wallet is, such as the
# node's own receipt claims, which can take its place. So look at the stake itself.
stake_tx() { # stake|unstake AMOUNT
  local was now t i
  for t in 1 2 3; do
    was=$(agent staked) || { echo "error: the node is not answering" >&2; return 1; }
    if [ "$1" = unstake ] && awk "BEGIN{exit !($2 > $was)}"; then echo "error: only $was UMB is staked" >&2; return 1; fi
    wallet "$1" "$2" || return 1
    for i in 1 2 3 4 5 6 7 8 9 10; do now=$(agent staked || echo "$was"); if [ "$now" != "$was" ]; then return 0; fi; sleep 2; done
    note "Another transaction of this node took its place"
  done
  echo "error: the stake did not change. Try again in a minute." >&2; return 1
}
# Puts back what Umbra Fleet needs on this server if something removed it.
deployed() { [ -f "$CONF" ] && [ -f "/etc/systemd/system/$UNIT.service" ] || die "Umbra isn't deployed on this server, or it was removed. Deploy it first."; }
ready() { if [ ! -x "$NODE" ]; then say "Installing what Umbra Fleet needs on this server"; packages; node_runtime; fi; }
halt_ok() {
  [ "${1:-}" != --force ] || return 0
  if [ ! -x "$NODE" ]; then
    # Without Node.js the node can't have been started; a copy started before it went missing can't be checked.
    if systemctl is-active -q "$UNIT" 2>/dev/null; then die "Node.js is missing from $BASE/node, so Umbra Fleet can't check whether stopping this validator is safe. Deploy this server again to put Node.js back."; fi
    return 0
  fi
  agent safe || die "stopping this validator now could stop the network"
}

# Sourced by the tests; otherwise run the command.
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0
cmd=${1:-help}; [ $# -eq 0 ] || shift
case "$cmd" in
  deploy) deploy "$@";;
  upgrade) upgrade "$@";;
  auto) load; if [ "$AUTO" = yes ]; then upgrade; fi;;
  tend) tend;;
  status) agent status;;
  logs) need_root; journalctl -u "$UNIT" -n "${1:-100}" --no-pager -o short-iso;;
  restart) need_root; lock; load; deployed; ready; halt_ok "${1:-}"; systemctl enable -q "$UNIT"; systemctl restart "$UNIT"; timers; agent health 180 || die "the node did not come back. Look at its log."; say "Restarted";;
  stop)
    # --all-services: also turn off any other Umbra node on this server (started by hand, by Umbra's
    # own scripts or another service), so nothing here can sign with the wallet again.
    f='' all=no; for a in "$@"; do case "$a" in --force) f=--force;; --all-services) all=yes;; *) die "unknown flag $a";; esac; done
    need_root; lock; load; deployed; ready; halt_ok "$f"; agent collect >/dev/null 2>&1 || true; systemctl disable -q --now "$UNIT"; systemctl disable -q --now umbra-fleet-upgrade.timer 2>/dev/null || true
    if [ "$all" = yes ]; then o=$(foreign); if [ -n "$o" ]; then STOP_OLD=yes; old_nodes stop "$o"; else note "No other Umbra service runs here"; fi; fi
    say "Stopped. A validator that stays stopped is jailed after a few minutes and loses 0.1% of its stake.";;
  start) need_root; lock; load; deployed; ready; systemctl enable -q --now "$UNIT"; timers; agent health 180 || die "the node did not start. Look at its log."; say "Started";;
  stake) need_root; lock; load; deployed; ready; amt=${1:-}; if [ "$amt" = all ]; then amt=$(agent spare) || die "there is nothing to stake beyond the 1 UMB kept for fees"; say "Staking $amt UMB"; fi; money "$amt"; stake_tx stake "$amt" || exit 1; STAKING=yes STAKE_DONE=$(date -u +%FT%TZ); save; agent collect || true;;
  unstake)
    need_root; lock; load; deployed; ready
    # all: everything staked now (to six decimals, rounded down, as the wallet tool takes them)
    if [ "${1:-}" = all ]; then a=$(agent staked) || exit 1; a=$(printf '%s' "$a" | sed -E 's/^([0-9]+)(\.[0-9]{1,6})?.*/\1\2/'); awk "BEGIN{exit !($a > 0)}" || die "nothing is staked with this wallet"; set -- "$a"; fi
    money "${1:-}"; stake_tx unstake "$1" || exit 1; STAKE_DONE=unstaked; save; agent collect || true;;
  unjail)
    need_root; lock; load; deployed; ready; j=$(agent jail) || exit 1
    if [ "$j" = free ]; then say "This validator isn't jailed"; exit 0; fi
    set -- $j; if [ "$2" -lt "$1" ]; then die "it is jailed until block $1, about $(( ($1 - $2) * 4 / 60 + 1 )) minutes from now. It can rejoin after that, and does so by itself."; fi
    wallet unjail >/dev/null || exit 1
    # The wallet tool can count another of this wallet's transactions as this one, so check.
    for i in 1 2 3 4 5 6 7 8 9 10; do sleep 2; if [ "$(agent jail)" = free ]; then agent collect || true; say "Rejoined the validators"; exit 0; fi; done
    die "the rejoin isn't on the chain yet. Try again in a minute.";;
  register-webhost) need_root; lock; load; deployed; ready; [ "$WEBHOST" = yes ] || die "this server isn't deployed as a webhost"; register || die "the webhost could not be registered"; agent collect || true;;
  wallet-export) need_root; load; ready; "$NODE" -e 'const f=require("fs"),[k,p]=process.argv.slice(1);const ks=JSON.parse(f.readFileSync(k));console.log("FLEETKEY "+JSON.stringify({address:ks.address,keystore:ks,passphrase:f.readFileSync(p,"utf8").replace(/\r?\n$/,"")}))' "$DATA/founder.keystore.json" "$ETC/passphrase";;
  wallet-import)
    need_root; lock; load; IFS= read -r line; live=no; old=''
    [ -f "$CONF" ] || [ -z "$(foreign)" ] || die "an Umbra node already runs here"
    packages; node_runtime; mkdir -p "$DATA" "$ETC"; chmod 700 "$DATA"; tmp=$(mktemp -d "$ETC/import.XXXXXX"); trap 'rm -rf "${tmp:?}"' EXIT
    # Checked in full before anything here is touched.
    new=$(printf '%s' "$line" | "$NODE" -e 'const f=require("fs"),c=require("crypto");const d=JSON.parse(f.readFileSync(0,"utf8")),k=d.keystore;if(!k||!/^umb1[0-9a-f]{40}$/.test(k.address)||!k.crypto||!d.passphrase)throw new Error("not a wallet");if("umb1"+c.createHash("sha3-256").update(Buffer.from(k.publicKey,"hex")).digest("hex").slice(0,40)!==k.address)throw new Error("damaged wallet");f.writeFileSync(process.argv[1]+"/pass",d.passphrase+"\n",{mode:0o600});f.writeFileSync(process.argv[1]+"/key",JSON.stringify(k,null,2),{mode:0o600});console.log(k.address)' "$tmp" 2>/dev/null) || die "that is not a working Umbra wallet. Nothing was changed."
    if [ -e "$DATA/founder.keystore.json" ]; then
      old=$(address)
      if [ "$old" = "$new" ]; then
        # The same wallet again: fine. Use the uploaded copy and passphrase if they differ (a wallet
        # can be saved with another passphrase), keeping the old pair, and restart a running node.
        if cmp -s "$tmp/key" "$DATA/founder.keystore.json" && cmp -s "$tmp/pass" "$ETC/passphrase"; then say "Wallet $new is already in place"; exit 0; fi
        keep=$DATA/wallets/$old-$(date +%s); mkdir -p "$keep"; chmod 700 "$DATA/wallets" "$keep"; cp -p "$DATA/founder.keystore.json" "$keep/"; [ ! -f "$ETC/passphrase" ] || cp -p "$ETC/passphrase" "$keep/"
        install -m 600 "$tmp/pass" "$ETC/passphrase"; install -m 600 "$tmp/key" "$DATA/founder.keystore.json"
        if [ -f "$CONF" ]; then u=$(run_user); chown -hR "$u:" "$DATA"; chown "$u:" "$ETC/passphrase"; fi
        note "The previous copy of this wallet and its passphrase are kept in $keep"
        if systemctl is-active -q "$UNIT"; then systemctl restart "$UNIT"; agent health 180 || die "the node did not come back after the update. Look at its log."; fi
        say "Wallet $new is in place, with the passphrase you gave"; exit 0
      fi
      [ "${1:-}" = --replace ] || die "this server already has a wallet"
      # A server whose deploy never finished has never run a node with that wallet.
      if [ -f "$CONF" ] || systemctl is-active -q "$UNIT" 2>/dev/null; then agent unstaked || exit 1; else note "The wallet left here by an earlier deploy that didn't finish is set aside"; fi
      if systemctl is-active -q "$UNIT" 2>/dev/null; then live=yes; halt_ok; systemctl stop "$UNIT"; fi
      keep=$DATA/wallets/$old; [ ! -e "$keep" ] || mv "$keep" "$keep-$(date +%s)"; mkdir -p "$keep"; chmod 700 "$DATA/wallets" "$keep"
      [ ! -f "$ETC/passphrase" ] || install -m 600 "$ETC/passphrase" "$keep/passphrase"
      for f in founder.keystore.json public.json wallet-meta.json notes.json service-receipts.log service-receipts.json; do [ ! -e "$DATA/$f" ] || mv "$DATA/$f" "$keep/$f"; done
      note "The old wallet $old is kept in $keep"
      # The new wallet's coins are not staked until somebody asks for it again.
      if [ -f "$CONF" ]; then STAKING=no STAKE_DONE='' REGISTERED=''; save; fi
    fi
    install -m 600 "$tmp/pass" "$ETC/passphrase"; install -m 600 "$tmp/key" "$DATA/founder.keystore.json"
    if [ -f "$CONF" ]; then u=$(run_user); chown -hR "$u:" "$DATA"; chown "$u:" "$ETC/passphrase"; fi
    if [ "$live" = yes ]; then systemctl start "$UNIT"; agent health 180 || die "the wallet $new is in place but the node did not come back. Look at its log."; agent collect || true; say "Wallet $new is in use"; else say "Wallet $new is in place. Deploy this server next."; fi;;
  signing) agent signing "${1:-}";;
  remove)
    need_root; lock; load; [ -f "$CONF" ] || [ -f "/etc/systemd/system/$UNIT.service" ] || die "Umbra Fleet isn't installed on this server, so there is nothing to remove."; ready; halt_ok "${1:-}"; systemctl disable -q --now "$UNIT" 2>/dev/null || true; systemctl disable -q --now umbra-fleet-tend.timer umbra-fleet-upgrade.timer 2>/dev/null || true
    rm -f /etc/systemd/system/umbra-fleet-tend.service /etc/systemd/system/umbra-fleet-tend.timer /etc/systemd/system/umbra-fleet-upgrade.service /etc/systemd/system/umbra-fleet-upgrade.timer /etc/systemd/system/umbra-node.service /etc/umbra/fleet.conf
    systemctl daemon-reload; rm -rf /opt/umbra-fleet; say "Removed. The wallet and chain are still in $DATA, its passphrase in $ETC/passphrase.";;
  *) sed -n '2,23s/^# \{0,1\}//p' "$0";;
esac
