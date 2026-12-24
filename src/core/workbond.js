'use strict';
// Workbond nodes: what to run on a server for each action, and what its answers mean.
// The server side is src/server/workbond-fleet.sh, which follows umbra-fleet.sh's contract:
// the same commands, and one "FLEETSTATUS {json}" line for status.
//
// This file, ui/workbond.js, test/workbond.test.js and server/workbond-fleet.sh come from the
// Workbond repository (deploy/fleet-page), which both Fleet apps share. Change them there and
// bring them in with "npm run sync-workbond"; test/workbond-sync.test.js fails if a copy differs.
const fs = require('fs'); const path = require('path'); const zlib = require('zlib'); const { createHash } = require('crypto');
const { q } = require('./args');
const DIR = path.join(__dirname, '..', 'server');
// The app this runs in, for messages: "Umbra Fleet" or "Workbond Fleet".
const APP = (() => { try { return require('../../package.json').productName || 'Fleet'; } catch { return 'Fleet'; } })();
// Whether this app installs wallet RPCs on servers (Workbond Fleet's Wallet RPCs column does). Only
// then does a deploy say whether the node should use them; otherwise a server keeps what it has.
const MODULES = fs.existsSync(path.join(__dirname, 'modules.js'));
const COMMON = { repo: 'dagreek12/Workbond', channel: 'auto', auto: false, network: '', chains: '', seeds: '', extra: '', watch: true, walletRpcs: MODULES };
const NODE = { mine: false, api: false, apiLocal: true, apiPort: '8787', bot: false, botPort: '7381', port: '7333', advertise: '', flags: '' };
// Flags the app sets on the node itself, and the setting that controls each instead.
const OWN_FLAGS = { '--data': 'the data folder', '--network': 'the network.json box', '--chains': 'the chains.json box', '--config': 'the settings on this page', '--port': 'the P2P port column', '--seeds': 'the Seeds box', '--advertise': 'the Address column', '--mine': 'the Mine column', '--api-port': 'the Website column', '--api-host': 'the Website column', '--bot-port': 'the Bot API column', '--bot-host': 'the Bot API column', '--console-port': APP, '--no-listen': 'the P2P port column' };
const ACTIONS = { deploy: 'Deploy Workbond', upgrade: 'Upgrade Workbond', restart: 'Restart Workbond', start: 'Start Workbond', stop: 'Stop Workbond', logs: 'Workbond log', doctor: 'Check Workbond', remove: 'Remove Workbond' };
// A GitHub access token for a private repository. It is a secret: it travels to a server on
// standard input only and is never part of a command line, a saved job or the page's state.
const token = (v) => { const t = String(v || '').trim(); if (t && !/^[A-Za-z0-9_-]{20,255}$/.test(t)) throw new Error('That does not look like a GitHub access token. Paste the token itself (it starts with github_pat_ or ghp_)'); return t; };
const port = (v, what, name) => { const p = String(v ?? '').trim(); if (!/^\d{2,5}$/.test(p) || +p < 1024 || +p > 65535) throw new Error(`The ${what} for ${name} must be a number from 1024 to 65535, not "${p}"`); if (p === '7380') throw new Error(`Port 7380 is the node's own console. Choose another ${what} for ${name}`); return p; };
// Extra node flags, as typed: plain words only (they go into a systemd service line).
function nodeFlags(text, where) {
  const t = String(text || '').trim().replace(/\s+/g, ' '); if (!t) return '';
  if (!/^[A-Za-z0-9 ./:,=_-]*$/.test(t)) throw new Error(`${where}: only letters, digits and . / : , = _ - can be used in node flags`);
  if (!t.startsWith('-')) throw new Error(`${where}: node flags start with --, like --work-bits 6`);
  for (const w of t.split(' ')) { const k = w.split('=')[0]; if (OWN_FLAGS[k]) throw new Error(`${where}: ${k} is set by ${APP}. Use ${OWN_FLAGS[k]} instead.`); }
  return t;
}
const addrs = (v, what) => { const t = String(v || '').split(/[\s,]+/).filter(Boolean); for (const a of t) if (!/^[A-Za-z0-9.-]+:\d{2,5}$/.test(a)) throw new Error(`${what}: "${a}" is not a host:port address`); return t.join(','); };
// A pasted JSON box: empty stays empty (the server keeps what it has), anything else must parse.
const json = (text, what, shape) => { const t = String(text || '').trim(); if (!t) return ''; let v; try { v = JSON.parse(t); } catch (e) { throw new Error(`${what} is not valid JSON: ${e.message}`); } if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what} must be a JSON object`); shape?.(v); return t; };
const network = (text) => json(text, 'network.json', (v) => { if (!v.name || !v.chains || typeof v.chains !== 'object') throw new Error('network.json needs a "name" and a "chains" object. Use the file the network\'s owner published'); });
const chains = (text) => json(text, 'chains.json', (v) => { for (const [id, c] of Object.entries(v)) if (!c || typeof c !== 'object' || !c.driver || !c.rpc_url) throw new Error(`chains.json: "${id}" needs a "driver" and an "rpc_url"`); });
let packed = null;
// The server tool travels inside the command, so a server needs nothing beforehand.
function tools() {
  if (packed) return packed; const sh = zlib.gzipSync(fs.readFileSync(path.join(DIR, 'workbond-fleet.sh')), { level: 9 }).toString('base64'); const id = createHash('sha256').update(sh).digest('hex').slice(0, 16);
  packed = `set -e
if [ "$(cat /opt/workbond-fleet/.tools 2>/dev/null)" != ${id} ] || [ ! -x /usr/local/sbin/workbond-fleet ]; then
mkdir -p /opt/workbond-fleet /usr/local/sbin
echo ${sh} | base64 -d | gzip -d > /usr/local/sbin/workbond-fleet.new
chmod 755 /usr/local/sbin/workbond-fleet.new
mv -f /usr/local/sbin/workbond-fleet.new /usr/local/sbin/workbond-fleet
echo ${id} > /opt/workbond-fleet/.tools
fi
`; return packed;
}
const STATUS = `if [ -x /usr/local/sbin/workbond-fleet ]; then /usr/local/sbin/workbond-fleet status; else echo 'FLEETSTATUS {"installed":false}'; fi`;
// What a deploy sends on standard input: the repository's access token on a line of its own
// (when there is one), then the network's rules and this fleet's chain nodes.
function stdin(job, secret) {
  if (job.action !== 'deploy') return undefined; const c = { ...COMMON, ...job.common }; const n = network(c.network); const ch = chains(c.chains);
  const body = n || ch ? JSON.stringify({ network: n, chains: ch }) : ''; const t = job.hasToken ? token(secret) : '';
  if (job.hasToken && !t) throw new Error('The access token for the Workbond repository could not be read. Enter it again on the Workbond page');
  return t || body ? (t ? `${t}\n` : '') + body : undefined;
}
// The exact workbond-fleet arguments for one server.
function argv(job, host) {
  const a = job.action; const name = host.name || 'this server';
  if (a === 'deploy') {
    const c = { ...COMMON, ...job.common }; const n = { ...NODE, ...job.nodes?.[host.id] };
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(c.repo).trim())) throw new Error('Write the Workbond repository as owner/name');
    const out = ['deploy', '--repo', c.repo.trim(), ...(job.hasToken ? ['--token-stdin'] : []), '--channel', c.channel, ...(MODULES ? [c.walletRpcs ? '--wallet-rpcs' : '--no-wallet-rpcs'] : []), '--port', port(n.port, 'P2P port', name), '--seeds', addrs(c.seeds, 'Seeds'), '--advertise', addrs(n.advertise, `Address of ${name}`), n.mine ? '--mine' : '--no-mine', c.auto ? '--auto-upgrade' : '--no-auto-upgrade', '--slot', String(n.slot || 0)];
    if (n.api) out.push('--api', 'on', '--api-port', port(n.apiPort, 'website port', name), n.apiLocal === false ? '--api-public' : '--api-local'); else out.push('--api', 'off');
    if (n.bot) out.push('--bot', 'on', '--bot-port', port(n.botPort, 'bot API port', name)); else out.push('--bot', 'off');
    out.push('--extra', [nodeFlags(c.extra, 'Node flags for every server'), nodeFlags(n.flags, `Node flags for ${name}`)].filter(Boolean).join(' ')); // empty clears flags from an earlier deploy
    if (network(c.network) || chains(c.chains)) out.push('--config-stdin'); if (job.fresh) out.push('--fresh'); // (--token-stdin, above, comes first: the token is the first line)
    return out;
  }
  if (a === 'status') return ['status'];
  if (a === 'logs') return ['logs', '200'];
  if (a === 'doctor') return ['doctor'];
  if (a === 'upgrade') return ['upgrade', ...(job.force ? ['--force'] : [])];
  if (a === 'keys-export') return ['keys-export'];
  if (!ACTIONS[a]) throw new Error('Unknown action');
  return [a];
}
const command = (job, host) => (job.action === 'status' ? STATUS : `${tools()}exec /usr/local/sbin/workbond-fleet ${argv(job, host).map(q).join(' ')}`);
function parseStatus(text) { const l = String(text).split('\n').find((x) => x.startsWith('FLEETSTATUS ')); if (!l) return null; try { return JSON.parse(l.slice(12)); } catch { return null; } }
const older = (a, b) => { const x = String(a || '').split('.').map(Number), y = String(b || '').split('.').map(Number); if (x.length < 3 || y.length < 3 || ![...x, ...y].every(Number.isFinite)) return false; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };
// Everything that needs a person, worst first: [level, text, action]. Level 2 is urgent.
function problems(s, all = [], opt = {}) {
  const out = []; if (!s || !s.installed) return out; const c = s.conf || {};
  if (s.unreachable) out.push([2, `Can't be reached: ${s.unreachable}`]);
  if (s.address && all.filter((x) => x.address === s.address && x.service?.active && !x.unreachable).length > 1) out.push([2, 'Another server runs with the same identity key. Stop one: two nodes with one key fight over the same swaps', 'stop']);
  if (!s.service?.active) out.push([2, 'The node is not running. Swaps in flight need it to finish or refund them', 'start']); else if (!s.answering) out.push([2, 'The node runs but doesn’t answer', 'restart']); else {
    if (s.slashed) out.push([2, `This identity was slashed: ${s.slashed}`]);
    if (!s.peers) out.push([2, 'Connected to no other node', 'restart']); else if ((s.now || Date.now()) - s.tipTime > 600000) out.push([1, `No new ledger block for ${Math.round(((s.now || Date.now()) - s.tipTime) / 60000)} minutes`]);
    const top = Math.max(0, ...all.filter((x) => x.answering && x.chainId === s.chainId && !x.unreachable).map((x) => x.height || 0)); if (top - s.height > 20) out.push([1, `${top - s.height} ledger blocks behind`]);
    const other = all.find((x) => x.answering && x.chainId && x.chainId !== s.chainId && !x.unreachable); if (other) out.push([1, 'It is on a different network than another of your nodes', 'deploy']);
    for (const ch of s.chains || []) {
      if (!ch.run) out.push([1, `It runs no ${ch.unit || ch.id} node, so claims on that coin go unchecked here`, 'deploy']);
      else if (ch.error) out.push([2, `Its ${ch.unit || ch.id} node: ${ch.error}`]);
      else if (!ch.synced) out.push([1, `Its ${ch.unit || ch.id} node is still syncing`]);
      else if (ch.pruned) out.push([1, `Its ${ch.unit || ch.id} node prunes: claims that rest on blocks ${ch.keepsSince ? `before ${new Date(ch.keepsSince).toISOString().slice(0, 10)}` : 'it has thrown away'} can’t be checked here${s.mining ? `. A node that mines should keep every block${MODULES ? ' (Deploy page, Wallet RPCs column: Keep every block)' : ''}` : ''}`]);
    }
    if (!(s.chains || []).length) out.push([1, 'No chain nodes are set up, so it can check and trade no coin', 'deploy']);
    if (s.stake > 0 && s.weight < s.stake) out.push([1, s.mining ? `Only ${s.weight} of ${s.stake} stake points are backed by work yet` : 'Its stake is not backed by work: turn Mine on', s.mining ? undefined : 'deploy']);
    if (s.unchecked > 0) out.push([1, `${s.unchecked} claims were accepted unchecked: on coins it runs no node for, or older than a pruned chain node keeps`]);
    if (s.pendingBlocks > 5) out.push([1, `${s.pendingBlocks} ledger blocks are held: its chain nodes can’t confirm their claims yet`]);
  }
  if (c.BAD) out.push([1, `Upgrade to ${c.BAD.length > 20 ? c.BAD.slice(0, 12) : c.BAD} failed and was undone`, 'upgrade']);
  else if (opt.latest && older(s.version || c.VERSION, opt.latest)) out.push([1, `Workbond ${opt.latest} is out; this server runs ${s.version || c.VERSION}`, 'upgrade']);
  if (s.address && opt.backedUp !== s.address) out.push([1, 'Its keys are not backed up. They are the only way to refund a swap or reclaim a bond', 'backup']);
  return out.sort((a, b) => b[0] - a[0]);
}
module.exports = { APP, MODULES, COMMON, NODE, ACTIONS, nodeFlags, network, chains, token, stdin, argv, command, parseStatus, problems, tools, older };
