'use strict';
// Umbra nodes: what to run on a server for each action, and what its answers mean.
const fs = require('fs'); const path = require('path'); const zlib = require('zlib'); const { createHash } = require('crypto');
const { q } = require('./args');
const DIR = path.join(__dirname, '..', 'server');
const COMMON = { repo: 'dagreek12/Umbra', channel: 'auto', auto: false, region: '', cover: 'off', email: '', extra: '', switchUser: true, adminKey: '', watch: true };
const NODE = { webhost: false, domain: '', staking: false, stake: '2000', region: '', api: false, apiLocal: true, apiPort: '8787', flags: '' };
// Flags Umbra Fleet sets on the node itself, and the setting that controls each instead.
const OWN_FLAGS = { '--data': 'the wallet folder', '--genesis': 'the network', '--genesis-hash': 'the network', '--port': 'the P2P port setting', '--passphrase-file': 'the wallet', '--api-port': 'the API column', '--api-host': 'the API column', '--no-open-peers': 'the API column', '--metrics-port': 'Umbra Fleet', '--cover': 'Cover traffic', '--seeds': 'the network', '--region': 'Region', '--vpn-server': 'the Webhost column', '--ws-listen': 'the Webhost column', '--ws-path': 'the Webhost column', '--public-url': 'the Webhost column' };
function apiPort(v, name = 'this server') { const p = String(v ?? '').trim() || '8787'; if (!/^\d{4,5}$/.test(p) || +p < 1024 || +p > 65535) throw new Error(`The API port for ${name} must be a number from 1024 to 65535, not "${p}"`); if (['7447', '7443', '9464', '51820'].includes(p)) throw new Error(`Port ${p} is used by the node itself. Choose another API port for ${name}, such as 8080`); return p; }
// Extra node flags, as typed: plain words only (they go into a systemd service line).
function nodeFlags(text, where) {
  const t = String(text || '').trim().replace(/\s+/g, ' '); if (!t) return '';
  if (!/^[A-Za-z0-9 ./:,=_-]*$/.test(t)) throw new Error(`${where}: only letters, digits and . / : , = _ - can be used in node flags`);
  if (!t.startsWith('-')) throw new Error(`${where}: node flags start with --, like --verify-threads 2`);
  for (const w of t.split(' ')) { const k = w.split('=')[0]; if (OWN_FLAGS[k]) throw new Error(`${where}: ${k} is set by Umbra Fleet. Use ${OWN_FLAGS[k]} instead.`); }
  return t;
}
const ACTIONS = { deploy: 'Deploy', upgrade: 'Upgrade', restart: 'Restart', start: 'Start', stop: 'Stop', stake: 'Stake', unstake: 'Unstake', unjail: 'Rejoin after jail', 'register-webhost': 'Register webhost', logs: 'Log', remove: 'Remove' };
let packed = null;
// The server tools travel inside the command, so a server needs nothing beforehand.
function tools() {
  if (packed) return packed; const b = (f) => zlib.gzipSync(fs.readFileSync(path.join(DIR, f)), { level: 9 }).toString('base64'); const sh = b('umbra-fleet.sh'); const js = b('agent.js'); const id = createHash('sha256').update(sh + js).digest('hex').slice(0, 16);
  packed = `set -e
if [ "$(cat /opt/umbra-fleet/.tools 2>/dev/null)" != ${id} ] || [ ! -x /usr/local/sbin/umbra-fleet ] || [ ! -f /opt/umbra-fleet/agent.js ]; then
mkdir -p /opt/umbra-fleet /usr/local/sbin
echo ${js} | base64 -d | gzip -d > /opt/umbra-fleet/agent.js.new
echo ${sh} | base64 -d | gzip -d > /usr/local/sbin/umbra-fleet.new
chmod 755 /usr/local/sbin/umbra-fleet.new
mv -f /opt/umbra-fleet/agent.js.new /opt/umbra-fleet/agent.js
mv -f /usr/local/sbin/umbra-fleet.new /usr/local/sbin/umbra-fleet
echo ${id} > /opt/umbra-fleet/.tools
fi
`; return packed;
}
const STATUS = `if [ -x /usr/local/sbin/umbra-fleet ] && [ -x /opt/umbra-fleet/node/bin/node ]; then /usr/local/sbin/umbra-fleet status; else echo "FLEETSTATUS {\\"installed\\":false,\\"other\\":$(pgrep -fc 'scripts/node\\.js .*--genesis' || true)}"; fi`;
const amount = (v) => { if (!/^\d+(\.\d{1,6})?$/.test(String(v ?? '').trim()) || !(+v > 0)) throw new Error('Enter an amount in UMB'); return String(v).trim(); };
// What people paste is often a web address: https://www.example.com/ is the domain www.example.com.
const cleanDomain = (v) => String(v || '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^[^@/]*@/, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
// The exact umbra-fleet arguments for one server.
function argv(job, host) {
  const a = job.action;
  if (a === 'deploy') {
    const c = { ...COMMON, ...job.common }; const n = { ...NODE, ...job.nodes?.[host.id] }; const out = ['deploy', n.webhost ? '--webhost' : '--no-webhost', n.staking ? '--staking' : '--no-staking', c.auto ? '--auto-upgrade' : '--no-auto-upgrade', '--channel', c.channel, '--repo', c.repo.trim(), '--slot', String(n.slot || 0), '--cover', c.cover];
    if (n.staking) { out.push('--stake', n.stake === 'all' ? 'all' : amount(n.stake)); if (n.stake === 'all' && job.stakeAgain) out.push('--stake-again'); }
    const domain = n.webhost ? cleanDomain(n.domain) : ''; if (domain && !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) throw new Error(`"${String(n.domain).trim()}" isn’t a domain name. Write it like node1.example.com`); out.push('--domain', domain); if (domain) { if (!c.email.trim()) throw new Error('A webhost with a domain needs your email address, for its certificate'); out.push('--email', c.email.trim()); }
    // The node's API: Umbra Fleet always reads it on this server; this decides the port and whether the internet can reach it.
    if (n.api) { const p = apiPort(n.apiPort, host.name); out.push('--api', 'on', '--api-port', p, n.apiLocal === false ? '--api-public' : '--api-local'); } else out.push('--api', 'off');
    const region = (n.region || c.region || '').trim().toUpperCase(); out.push('--region', region); const extra = [nodeFlags(c.extra, 'Node flags for every server'), nodeFlags(n.flags, `Node flags for ${host.name || 'this server'}`)].filter(Boolean).join(' '); out.push('--extra', extra); // empty clears flags from an earlier deploy
    if (c.adminKey) out.push('--admin-key', c.adminKey); if (job.takeOver) out.push('--take-over'); if (job.fresh) out.push('--fresh'); if (job.stopOld) out.push('--stop-old-node'); if (job.lab) out.push(...job.lab);
    return out;
  }
  if (a === 'stake' || a === 'unstake') return [a, job.amount === 'all' ? 'all' : amount(job.amount)];
  if (a === 'status') return ['status'];
  if (a === 'logs') return ['logs', '200'];
  if (!ACTIONS[a] && a !== 'wallet-export' && a !== 'wallet-import' && a !== 'signing') throw new Error('Unknown action');
  return [a, ...(a === 'signing' ? [job.address] : []), ...(job.force ? ['--force'] : []), ...(a === 'stop' && job.allServices ? ['--all-services'] : []), ...(a === 'wallet-import' && job.replace ? ['--replace'] : [])];
}
const command = (job, host) => (job.action === 'status' ? STATUS : `${tools()}exec /usr/local/sbin/umbra-fleet ${argv(job, host).map(q).join(' ')}`);
function parseStatus(text) { const l = text.split('\n').find((x) => x.startsWith('FLEETSTATUS ')); if (!l) return null; try { return JSON.parse(l.slice(12)); } catch { return null; } }

// Everything that needs a person, worst first: [level, text]. Level 2 is urgent.
// Whether version a (like 1.4.3) comes before b; false when a isn't a version.
const older = (a, b) => { const x = String(a || '').split('.').map(Number), y = b.split('.').map(Number); if (x.length < 3 || !x.every(Number.isFinite)) return false; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };
function problems(s, all = [], opt = {}) {
  const out = []; const now = Date.now(); if (!s || !s.installed) return s?.other ? [[1, 'A node runs here that Umbra Fleet didn’t install']] : out; const c = s.conf || {};
  if (s.unreachable) out.push([2, `Can't be reached: ${s.unreachable}`]);
  if (s.address && all.filter((x) => x.address === s.address && x.service?.active && !x.unreachable).length > 1) out.push([2, 'Another server runs the same validator key. Stop one now: signing twice costs 5% of the stake', 'stop-dup']);
  if (!s.service?.active) out.push([2, `The node is not running${s.stopWhy ? `. It stopped with: ${s.stopWhy}` : ''}`, 'start']); else if (!s.answering) out.push([2, `The node runs but doesn’t answer${s.quietWhy ? `. Its log says: ${s.quietWhy}` : ''}`, 'restart']); else {
    if (!s.genesisOk) out.push([2, 'It is on a different network', 'deploy']);
    if (!s.peers) out.push([2, 'Connected to no other node', 'restart']); else if (s.now - s.tipTime > 120000) out.push([2, 'No new block for over 2 minutes', 'stalled']);
    const top = Math.max(0, ...all.filter((x) => x.answering && x.chainId === s.chainId && !x.unreachable).map((x) => x.height - Math.max(0, ((x.now || now) - (s.now || now)) / 4000))); if (top - s.height > 30) out.push([1, `${Math.round(top - s.height)} blocks behind`]);
  }
  const ch = s.chain || {};
  if (ch.jailedUntil != null) out.push([2, s.height >= ch.jailedUntil ? 'Jailed. It can rejoin now' : `Jailed until block ${ch.jailedUntil.toLocaleString()}`]); else if (ch.validator?.missedThisWindow > 25) out.push([1, `Missed ${ch.validator.missedThisWindow} blocks in this window of 100`]);
  const need = c.STAKE === 'all' ? (+s.minStake || 2000) + 1 : +c.STAKE + 0.01;
  const w = s.stakeWait || {}; const at = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const funded = () => (!s.answering ? 'Funded. It stakes once the node runs again' : w.stalled ? `Funded, but the network hasn’t made a block for ${w.stalled} min, so nothing can be staked until it does` : w.peers === 0 ? 'Funded, but the node has no peers, so it can’t stake yet' : w.triedAt && w.next > Date.now() && w.error ? `Staking failed at ${at(w.triedAt)}: ${w.error}${w.detail ? ` (${w.detail})` : ''}. It tries again by itself at ${at(w.next)}, or use Stake to try now` : 'Funded. Staking starts within a minute or two');
  if (c.STAKING === 'yes' && !c.STAKE_DONE && !ch.staked) out.push(ch.spendable >= need ? [1, funded(), !s.answering ? 'start' : w.stalled ? 'stalled' : w.peers === 0 ? 'restart' : w.triedAt && w.next > Date.now() && w.error ? 'stake' : undefined] : [1, `Waiting for ${c.STAKE === 'all' ? 'at least ' : ''}${(need - (ch.spendable || 0)).toLocaleString(undefined, { maximumFractionDigits: 2 })} UMB to stake`, 'copy-address']);
  if (c.WEBHOST === 'yes' && !ch.webhost && s.webhostMin) out.push((ch.staked || 0) < s.webhostMin ? [1, `Not registered: webhosts need ${s.webhostMin.toLocaleString()} UMB staked on this network now`, 'stake'] : [1, 'Not registered as a webhost yet', 'register']);
  if (c.WEBHOST === 'yes' && s.site) { if (!s.site.up) out.push([2, 'Its website does not answer', 'deploy']); else if (!s.site.valid) out.push([1, s.site.problem, 'deploy']); else if (s.site.days < 14) out.push([1, `Its certificate ends in ${s.site.days} days`, 'deploy']); }
  // umbra-5 stopped after block 59587; only 1.4.4 and later know the recovery that follows it.
  if (s.chainId === 'umbra-5' && older(c.VERSION, '1.4.4')) out.push([2, `Umbra ${c.VERSION} can’t follow umbra-5 past block 59,587. Every node needs 1.4.4 or later for the network’s recovery`, 'upgrade']);
  if (s.updateNeeded) out.push([2, 'The network switches to rules this version doesn’t know. Upgrade soon', 'upgrade']);
  if (c.BAD) out.push([1, `Upgrade to ${c.BAD.length > 20 ? c.BAD.slice(0, 12) : c.BAD} failed and was undone`, 'upgrade']); else if (s.upgradeFailed) out.push([1, s.upgradeError ? `The last automatic upgrade failed: ${s.upgradeError}` : 'The last automatic upgrade did not finish. Run Upgrade to see why', 'upgrade']);
  if (s.address && opt.backedUp !== s.address) out.push([1, 'Its key is not backed up', 'backup']);
  return out.sort((a, b) => b[0] - a[0]);
}
module.exports = { cleanDomain, nodeFlags, apiPort, COMMON, NODE, ACTIONS, argv, command, parseStatus, problems, tools };
