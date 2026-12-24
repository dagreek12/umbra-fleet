# Umbra Fleet

A desktop app that deploys, upgrades and watches [Umbra](https://github.com/dagreek12/Umbra) nodes on your servers over SSH. It is a fork of [Fleet SSH](https://github.com/dagreek12/fleet-ssh), so everything that does is here too: batch commands, uploads, tunnels, keys, schedules and runbooks.

## Install

Download the file for your system from the repository's **Releases** page.

- **Ubuntu or Debian**: `sudo apt install ./umbra-fleet-*-linux-*.deb`, then open Umbra Fleet from your apps.
- **Windows**: run the `.exe`. SmartScreen warns because it isn't signed with a paid certificate.
- **Mac**: open the `.dmg` (`arm64` for Apple chips, `x64` for Intel). The first time, allow it under System Settings, Privacy & Security.

To publish a new version, raise `version` in `package.json`, push, then create a release on GitHub with a new tag of the same name, such as `v2.1.1` (or push that tag). GitHub builds the installers, starts each finished app to check it, and publishes the release.

## Run from source

Needs Node.js 22 or later and OpenSSH 8.4 or later on your computer.

```
npm install
npm start
```

If Electron's download fails, run `npx install-electron --no`, then `npm start`. If Ubuntu complains about the SUID sandbox helper: `sudo chown root:root node_modules/electron/dist/chrome-sandbox && sudo chmod 4755 node_modules/electron/dist/chrome-sandbox`.

Servers need Debian or Ubuntu with systemd, 3 GB of free disk, and a sign-in as root or a user with sudo.

## First deployment

1. **Keys**: create an SSH key if you have none. The `umbra` user signs in with it.
2. **Servers**: add your servers, or copy them from Fleet SSH.
3. **Deploy**: tick the servers, and for each one turn **Staking** and **Webhost** on or off. A webhost should have its own domain already pointing at the server.
4. **Nodes**: select the new nodes and choose **Back up keys**. Do this before sending coins.
5. Send each staking node its coins at the address shown. It stakes once by itself: a fixed amount, or with **All available** everything except 1 UMB for fees (a webhost keeps adding coins until it holds enough to register), and webhosts then register by themselves.

## What a deployment does

- Creates the user `umbra` with full, passwordless sudo. It has no password and signs in with your SSH key only.
- Installs Node.js 24 of its own in `/opt/umbra-fleet`, checked against nodejs.org's checksums.
- Downloads Umbra from GitHub, builds it with the repository's `scripts/build.sh`, and runs its self-test as a user without privileges.
- Checks the genesis against mainnet's published hash, and creates a wallet if there is none.
- For a webhost with a domain, runs Umbra's own Apache and certificate script.
- Starts the node as a systemd service. A plain validator runs as `umbra-node`, which has no rights outside its data folder. A webhost runs as root, because WireGuard and NAT need it.

## The same thing without the app

Copy `src/server/agent.js` to `/opt/umbra-fleet/` and `src/server/umbra-fleet.sh` to `/usr/local/sbin/umbra-fleet`, then:

```
sudo umbra-fleet deploy --staking --stake 2000 --webhost --domain www.example.com --email you@example.com --auto-upgrade
```

`umbra-fleet help` lists every flag and command.

## Workbond nodes

The **Workbond** menu deploys and looks after nodes of the [Workbond](https://github.com/dagreek12/Workbond) exchange, on the same servers as your Umbra nodes or on others. It works the way the Umbra pages do: a server tool travels inside each command (`src/server/workbond-fleet.sh`), and the app reads one status line back.

1. Under **Settings for every server**, set the repository, paste the network's `network.json`, and paste a `chains.json` with your chain nodes' RPC settings.
2. For each server, tick **Mine**, **Website and explorer** and **Bot API** as you want them, and set its ports.
3. Tick the servers and choose **Deploy**. Then **Back up keys**.
4. Choose **Check**. It lists, for each chain, whether the node is synced, whether it prunes, the wallet's balance and the address to fund it at, and whether the network's time limits suit that chain.

**A private repository** needs an access token: on GitHub, make a fine-grained token that can only read that one repository (Contents: read-only), and paste it into **Access token**. The app keeps it sealed with your other passwords, sends it to a server on the command's standard input, and never puts it in a command line or a saved job. Each server keeps a copy that only root can read, for its automatic upgrades.

A deploy installs a Go toolchain of its own in `/opt/workbond-fleet` (checked against go.dev's checksum), downloads Workbond from GitHub, builds and tests it as `workbond-node`, a user without privileges, and starts it as the systemd service `workbond-node`. An upgrade that isn't healthy within three minutes is undone.

`chains.json` holds RPC passwords. It is kept in Umbra Fleet's settings on your computer and, on each server, in `/etc/workbond/chains.json`, readable only by the node's user. It is sent on the command's standard input, never on its command line.

The same thing without the app: `sudo workbond-fleet deploy --repo OWNER/Workbond --network-file network.json --chains-file chains.json --mine`. `workbond-fleet help` lists every flag.

The Workbond page is shared with Workbond Fleet and lives in the Workbond repository (`deploy/fleet-page`). To change it, change it there, then run `npm run sync-workbond -- /path/to/Workbond` here. `workbond.lock.json` records what was brought in, and `npm test` fails if one of those files was edited in this app instead.

## Finding your way

The main pages are tabs across the top, and everything else is in three menus. **Ctrl+K** jumps to any page or node, and can open a terminal or run a command on any server. **Alt+1** to **Alt+4** open the four main pages.

On **Nodes**, the eclipse is your fleet: validators on the inner orbit, webhosts on the outer. The bright ring is the healthy share. Click a node for its details and history.

## Upgrades

**Upgrade** does one node at a time. With automatic upgrades on, each server looks every six hours, at its own time.

1. The newest version is the latest GitHub release. While the repository has no release, it is the version number in `app/package.json` on `main`. Versions never go backwards.
2. It is built and self-tested beside the running one.
3. A validator restarts only if more than two thirds of the stake is signing without it.
4. If the node isn't healthy within three minutes, the old version is put back and the bad one is skipped.

Automatic upgrades run code from the repository as root on every node that has them on. Protect that GitHub account with two-factor sign-in.

## Where the numbers come from

| Number | Source |
|---|---|
| Blocks mined, stake, balance, jail | The chain, through the node's own local API |
| Block rewards | Blocks mined times the proposer's share of the reward. Fees are extra and not counted |
| Traffic served | Bytes through the webhost's WireGuard interface, added up every minute |
| Earned from traffic | The payout lines the node writes |
| Figures per day | Counted from the day Umbra Fleet was installed on the node |

## Safety

- One validator key must never run in two places: signing twice costs 5% of the stake. Taking over a node moves its data folder instead of copying it, and **Move a key to a new server** refuses while the key is still signing.
- Stopping, restarting and upgrading are refused when they could halt the network.
- **Upload a wallet** on the Deploy page puts your own `founder.keystore.json` on a server. The passphrase is checked on your computer first. On a server that already has a node it replaces that node's wallet, only if nothing is staked with it; the old wallet is kept in `/var/lib/umbra/wallets`, and staking stays off until you turn it on. The passphrase is stored on the server, because the node signs with it, so don't use a wallet that holds your savings.
- Umbra Fleet brings its own tools along with every command, and puts back Node.js and the packages it needs if something removed them, so a server needs nothing beforehand.
- The Umbra download is fetched, unpacked, built and tested as `umbra-node`, which has no sudo. Only the finished, tested version is handed to root.
- When something fails, a box says what went wrong and what to do, with buttons that fix it where they can. A refused password or changed host key is never retried by itself, so servers don't block your computer for repeated failed sign-ins.
- Deploying where an Umbra node already runs turns that node off and leaves its wallet where it is, unless you take it over. A node with coins staked is left alone.
- **API** on the Deploy page sets the node's API port and whether it is open to the internet (port opened in the firewall) or only on the server, for a proxy. Umbra Fleet always reads the node through it on the server; with the option off it stays at 127.0.0.1:8787.
- **Node flags** on the Deploy page: extra Umbra node flags for every server, and a column for each server's own. They're checked before anything starts; flags Umbra Fleet sets itself, like `--port` or `--data`, are refused with the setting to use instead.
- Key backups are encrypted with your passphrase (scrypt and AES-256-GCM) and never written to history.
- Amounts are always confirmed before staking or unstaking. Automatic staking happens once per deployment setting, so coins you unstake are not staked again.

## Limits

- One node per server.
- Payouts and traffic from before Umbra Fleet was installed are not counted, unless the node's log still has the payouts.
- Alerts need the app open or in the tray.

## Development

`src/server` runs on the nodes, `src/core` is the engine, `src/ui` the window. `npm test` runs the tests (macOS or Linux).
