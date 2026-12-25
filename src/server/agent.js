'use strict';
// Runs on the server beside an Umbra node. Reads the node's own local API, adds up what
// resets when it restarts, and answers the questions umbra-fleet.sh asks before it acts.
const fs = require('fs'); const http = require('http'); const tls = require('tls'); const path = require('path'); const { execFileSync } = require('child_process');
const CONF = process.env.FLEET_CONF || '/etc/umbra/fleet.conf'; const DIR = process.env.FLEET_STATE || '/var/lib/umbra-fleet'; const DATA = process.env.FLEET_DATA || '/var/lib/umbra'; const STATE = path.join(DIR, 'state.json');
const API = +process.env.FLEET_API || +(conf() || {}).API_PORT || 8787; const METRICS = +process.env.FLEET_METRICS || 9464; const UNIT = 'umbra-node';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (f, a) => { try { return execFileSync(f, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, maxBuffer: 64e6 }).trim(); } catch { return ''; } };
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const get = (port, url) => new Promise((ok, no) => { const r = http.get({ host: '127.0.0.1', port, path: url, timeout: 8000 }, (s) => { let b = ''; s.setEncoding('utf8'); s.on('data', (d) => { b += d; if (b.length > 2e7) r.destroy(new Error('too long')); }); s.on('end', () => (s.statusCode === 200 ? ok(b) : no(new Error(`HTTP ${s.statusCode}`)))); }); r.on('timeout', () => r.destroy(new Error('no answer'))); r.on('error', no); });
const api = async (p) => JSON.parse(await get(API, p));
function conf() { // printf %q output; only plain values are ever written
  const out = {}; let t = ''; try { t = fs.readFileSync(CONF, 'utf8'); } catch { return null; }
  for (const l of t.split('\n')) { const m = /^([A-Z_]+)=(.*)$/.exec(l); if (m) out[m[1]] = m[2] === "''" ? '' : m[2].replace(/\\(.)/g, '$1'); } return out;
}
function service() { const o = Object.fromEntries(sh('systemctl', ['show', UNIT, '-p', 'ActiveState,SubState,MainPID,NRestarts,ActiveEnterTimestamp']).split('\n').map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; })); const since = Date.parse((o.ActiveEnterTimestamp || '').replace(/^\w+ /, '')); return { active: o.ActiveState === 'active', state: `${o.ActiveState || 'unknown'}${o.SubState ? ` (${o.SubState})` : ''}`, pid: +o.MainPID || 0, restarts: +o.NRestarts || 0, since: Number.isFinite(since) ? since : null }; }
const iface = (k) => +(() => { try { return fs.readFileSync(`/sys/class/net/umbra-srv/statistics/${k}_bytes`, 'utf8'); } catch { return 0; } })();
const metric = (text, name, label = '') => { const m = new RegExp(`^${name}${label ? `\\{[^}]*${label}[^}]*\\}` : ''} (\\S+)$`, 'm').exec(text); return m ? +m[1] : null; };

// Looks at the website the way a visitor would, but from inside.
const site = (domain) => new Promise((ok) => { const s = tls.connect({ host: '127.0.0.1', port: 443, servername: domain, timeout: 8000, rejectUnauthorized: false }, () => { const c = s.getPeerCertificate(); s.end(); const left = Math.floor((Date.parse(c.valid_to) - Date.now()) / 864e5); const named = String(c.subjectaltname || '').toLowerCase().includes(`dns:${domain.toLowerCase()}`); ok({ up: true, days: left, valid: s.authorized && named, problem: s.authorized ? (named ? '' : 'The certificate is for another name') : `The certificate is not trusted (${s.authorizationError})` }); }); const bad = (e) => { s.destroy(); ok({ up: false, problem: e?.message || 'No answer on port 443' }); }; s.on('error', bad); s.on('timeout', () => bad()); });

async function collect() {
  fs.mkdirSync(DIR, { recursive: true }); const c = conf() || {}; const s = readJson(STATE, {}); const now = Date.now();
  s.total ||= { linkIn: 0, linkOut: 0, vpnIn: 0, vpnOut: 0 }; s.total.tunnel ||= 0; s.last ||= {}; s.days ||= {}; s.payouts ||= {}; s.firstSeen ||= now;
  const ks = readJson(path.join(DATA, 'founder.keystore.json'), null); if (ks?.address) { if (s.address && s.address !== ks.address) { s.days = {}; s.payouts = {}; s.proposed = undefined; } s.address = ks.address; }
  const today = new Date(now).toISOString().slice(0, 10); const day = (d) => (s.days[d] ||= { blocks: 0, linkIn: 0, linkOut: 0, vpnIn: 0, vpnOut: 0, tunnel: 0, earned: 0, customers: 0 }); const t = day(today); t.tunnel ||= 0; const sv = service();
  const count = (k, v) => { const was = s.last.pid === sv.pid && v >= (s.last[k] ?? 0) ? s.last[k] ?? 0 : 0; const d = Math.max(0, v - was); s.total[k] += d; t[k] += d; s.last[k] = v; };
  try {
    const st = await api('/api/status'); s.network = st; if (st.node) { count('linkIn', st.node.bytesIn); count('linkOut', st.node.bytesOut); }
    count('vpnIn', iface('rx')); count('vpnOut', iface('tx'));
    if (s.address) { const a = await api(`/api/address/${s.address}`); delete a.txs; s.chain = a; if (a.validator) { if (s.proposed !== undefined && a.validator.proposed > s.proposed) t.blocks += a.validator.proposed - s.proposed; s.proposed = a.validator.proposed; } }
    s.seen = now;
  } catch (e) { s.apiError = e.message; s.apiErrorAt = now; }
  try { const m = await get(METRICS, '/metrics'); const on = (f) => metric(m, 'umbra_upgrade_state', `feature="${f}"`) === 2; s.webhostMin = on('webhost-stake-2k') ? 2000 : on('webhost-stake-10k') ? 10000 : 100000; s.updateNeeded = metric(m, 'umbra_upgrade_unknown_locked_in') > 0; s.store = metric(m, 'umbra_store_bytes'); s.memory = metric(m, 'umbra_process_rss_bytes');
    // a webhost's chance tunnels (Umbra 1.4.8 and later): webhost pay comes from these as well as the VPN
    const tb = metric(m, 'umbra_tunnel_hosted_bytes_total'); if (tb != null && Number.isFinite(tb)) count('tunnel', tb); const th = metric(m, 'umbra_tunnels_hosting'); s.tunnelClients = th != null && Number.isFinite(th) ? th : null; } catch { /* the API part above says it */ }
  s.last.pid = sv.pid; // (after every count: a new process starts its counters at 0)
  // The node writes a line for each webhost payout. Counted by pay period, so reading one twice is harmless.
  for (const l of sh('journalctl', ['-u', UNIT, '-o', 'short-unix', '--no-pager', `--cursor-file=${path.join(DIR, 'cursor')}`]).split('\n')) {
    const m = /^(\d+)\.\d+ .*Webhost payout: you earned ([\d.]+(?:e-\d+)?) UMB for serving (\d+) customer\(s\) in period (\d+)/.exec(l); if (!m || s.payouts[m[4]]) continue;
    s.payouts[m[4]] = [+m[2], +m[3], +m[1] * 1000]; const d = day(new Date(+m[1] * 1000).toISOString().slice(0, 10)); d.earned += +m[2]; d.customers += +m[3]; s.earned = (s.earned || 0) + +m[2];
  }
  s.vpnClients = sh('wg', ['show', 'umbra-srv', 'peers']).split('\n').filter(Boolean).length;
  if (c.WEBHOST === 'yes' && c.DOMAIN && now - (s.siteAt || 0) > 600000) { s.site = await site(c.DOMAIN); s.siteAt = now; }
  for (const k of Object.keys(s.days).sort().slice(0, -90)) delete s.days[k];
  for (const k of Object.keys(s.payouts).sort((a, b) => a - b).slice(0, -2500)) delete s.payouts[k];
  // Why the last automatic upgrade failed (the journal needs root, which collect has).
  const up = Object.fromEntries(sh('systemctl', ['show', 'umbra-fleet-upgrade.service', '-p', 'Result']).split('\n').map((l) => l.split(/=(.*)/s)));
  s.upgradeError = up.Result && up.Result !== 'success' ? (sh('journalctl', ['-u', 'umbra-fleet-upgrade.service', '-n', '80', '--no-pager', '-o', 'cat']).split('\n').filter((l) => /^error: /.test(l)).pop() || '').replace(/^error: /, '').slice(0, 300) : '';
  fs.writeFileSync(STATE + '.tmp', JSON.stringify(s), { mode: 0o644 }); fs.renameSync(STATE + '.tmp', STATE); return s;
}
// While staking is due but hasn't happened: what is holding it up (the same tests tend uses).
function stakeWait(c, live) {
  if (c.STAKING !== 'yes' || c.STAKE_DONE) return null; let at = 0, out = '';
  try { at = fs.statSync(path.join(DIR, 'last-stake')).mtimeMs; out = fs.readFileSync(path.join(DIR, 'last-stake'), 'utf8'); } catch { /* never tried */ }
  const age = live?.tipTime ? Date.now() - live.tipTime : 0; const peers = live ? (Array.isArray(live.peers) ? live.peers.length : +live.peers || 0) : null;
  const err = out.trim().split('\n').filter((l) => /error|fail|timed out/i.test(l)).pop() || '';
  return { stalled: age > 120000 ? Math.round(age / 60000) : 0, peers, triedAt: at, next: at ? at + 1800000 : 0, error: err.replace(/^(error|note): /, '').slice(0, 240), detail: (out.split('\n').filter((l) => /^note: the wallet /.test(l)).pop() || '').replace(/^note: /, '').slice(0, 300) };
}
async function status() {
  const c = conf(); if (!c) return { installed: false }; const s = readJson(STATE, {}); let live = null; let error = '';
  try { live = await api('/api/status'); if (s.address) { const a = await api(`/api/address/${s.address}`); delete a.txs; s.chain = a; if (a.validator) s.proposed = a.validator.proposed; } } catch (e) { error = e.message; }
  const n = live || s.network || {}; const reward = n.params ? (+n.params.blockReward * (n.service?.stakingPercent ?? 60)) / 100 : 1.2; const pays = Object.entries(s.payouts || {}).sort((a, b) => b[0] - a[0]);
  const up = Object.fromEntries(sh('systemctl', ['show', 'umbra-fleet-upgrade.service', '-p', 'Result,ExecMainExitTimestamp']).split('\n').map((l) => l.split(/=(.*)/s)));
  const sv = service();
  // Why a node that isn't running stopped: the last error line in its own log (Umbra prints "error: ..." and exits).
  // A node that runs but doesn't answer: its last error (such as "Public API: listen EADDRINUSE"), or else
  // the last thing it logged (it may still be starting up or catching up).
  let stopWhy = '', quietWhy = '';
  if (!sv.active || !live) {
    const log = sh('journalctl', ['-u', UNIT, '-n', '80', '--no-pager', '-o', 'cat']).split('\n').map((l) => l.trim()).filter(Boolean);
    const err = (log.filter((l) => /^error: |Error: |^\w*Error\b|\berror\s{2,}/.test(l)).pop() || '').replace(/^error: /, '').replace(/^\S+ \S+\s+error\s+/, '').slice(0, 300);
    if (!sv.active) stopWhy = err; else quietWhy = err || (log.pop() || '').replace(/^\S+ \S+\s+\w+\s+/, '').slice(0, 300);
  }
  return { installed: true, now: Date.now(), conf: c, service: sv, stopWhy, quietWhy, answering: !!live, error, address: s.address, height: n.height, tipTime: n.tipTime, peers: live ? n.peers : 0, chainId: n.chainId, genesisOk: !live || live.genesisHash === c.GENESIS_HASH, validators: n.validators, totalStaked: n.totalStaked, pool: n.service, minStake: n.params?.minStake, unbondingBlocks: n.params?.unbondingBlocks, chain: s.chain || null, blocks: s.proposed || 0, rewardPerBlock: reward,
    total: s.total, days: Object.fromEntries(Object.entries(s.days || {}).sort().slice(-30)), earned: s.earned || 0, lastPayout: pays[0] ? { period: +pays[0][0], umb: pays[0][1][0], customers: pays[0][1][1], at: pays[0][1][2] } : null, vpnClients: s.vpnClients || 0, tunnelClients: s.tunnelClients ?? null, site: s.site || null, webhostMin: s.webhostMin, updateNeeded: !!s.updateNeeded, store: s.store, memory: s.memory, collected: s.seen || null, firstSeen: s.firstSeen, upgradeFailed: c.AUTO === 'yes' && !!up.ExecMainExitTimestamp && up.Result !== 'success', upgradeError: s.upgradeError || '', stakeWait: stakeWait(c, live) };
}
// Addresses that signed any of the last few blocks. One block alone can miss slower signers.
async function signers(height, blocks) { const out = new Set(); for (let h = height; h > Math.max(0, height - blocks); h--) try { for (const a of (await api(`/api/block/${h}`)).signers) out.add(a); } catch { /* pruned */ } return out; }
// More than two thirds of the stake must go on signing without this node.
async function safe() {
  const me = readJson(STATE, {}).address; let st; try { st = await api('/api/status'); } catch { return true; } // not answering: nothing to lose
  const { validators } = await api('/api/validators'); const mine = validators.find((v) => v.address === me); if (!mine || validators.length === 1) return true;
  if (Date.now() - st.tipTime > 120000) return true; // the chain is already standing still
  const on = await signers(st.height, 6); const rest = validators.filter((v) => v.address !== me && on.has(v.address)).reduce((a, v) => a + v.share, 0);
  if (rest > 0.67) return true;
  console.error(`Without this validator only ${(rest * 100).toFixed(1)}% of the stake would be signing, and the network needs more than 66.7%. ${validators.filter((v) => !on.has(v.address)).length} other validator(s) are not signing right now.`); return false;
}
// Healthy: the process stays up, the API answers for the right chain, and, when it was following the network before, it does again.
async function health(limit, before) {
  const end = Date.now() + limit * 1000; const c = conf(); let first = null; let start = null; let why = 'the node did not start'; let down = 0; const restarts = service().restarts;
  while (Date.now() < end) {
    await sleep(3000); const sv = service();
    // Give up early on a crash loop: a validator that is away too long is jailed.
    down = sv.active ? 0 : down + 1; if (down >= 5 || sv.restarts - restarts >= 2) { console.error('it keeps stopping right after it starts'); return false; }
    if (!sv.active) { first = null; why = `the service is ${sv.state}`; continue; }
    let st; try { st = await api('/api/status'); } catch (e) { first = null; why = `the node's API: ${e.message}`; continue; }
    if (st.genesisHash !== c.GENESIS_HASH) { console.error(`it is on another network (genesis ${st.genesisHash})`); return false; }
    if (!first || first.pid !== sv.pid) { first = { pid: sv.pid, at: Date.now() }; start = st.height; }
    const steady = Date.now() - first.at > 12000; const moving = st.height > start || Date.now() - st.tipTime < 60000;
    if (before > 0) { why = `it is at block ${st.height} with ${st.peers} peer(s), and was at ${before} before`; if (steady && st.height >= before && moving) return true; continue; }
    if (steady && (st.peers > 0 || moving)) return true;
    if (Date.now() - first.at > 60000) { console.log('    Running, but no other node has connected yet. Check that TCP port 7447 is open.'); return true; }
  }
  console.error(why); return false;
}
// Everything that can be staked, keeping 1 UMB so that later transactions can pay their fees.
const spare = (a) => Math.floor(((a.spendable || 0) - 1) * 100 + 1e-6) / 100;
async function todo([staking, stake, stakeDone, webhost, registered]) {
  const s = readJson(STATE, {}); const a = s.chain; const n = s.network; if (!a || !n || Date.now() - s.seen > 120000 || Date.now() - n.tipTime > 120000 || !n.peers) return '';
  const tried = (f) => { try { return Date.now() - fs.statSync(path.join(DIR, f)).mtimeMs < 1800000; } catch { return false; } };
  // A jailed validator rejoins once its jail is over, while the node is healthy.
  if (a.jailedUntil != null && n.height >= a.jailedUntil && a.staked > 0 && !tried('last-unjail')) return 'unjail';
  if (staking === 'yes' && !stakeDone && stake === 'all') {
    // A webhost can't register below its own minimum, so it goes on adding coins until it is there.
    const amt = spare(a); const goal = webhost === 'yes' ? s.webhostMin || 100000 : 0;
    if (a.staked > 0 && amt < 1 && a.staked >= goal) return 'staked';
    if (amt >= 1 && a.staked + amt >= (+n.params?.minStake || 2000) && !tried('last-stake')) return `${a.staked + amt >= goal ? 'stake' : 'stake-more'} ${amt}`;
  }
  else if (staking === 'yes' && !stakeDone) { if (a.staked > 0) return 'staked'; if (a.spendable >= +stake + 0.01 && !tried('last-stake')) return `stake ${stake}`; }
  if (webhost === 'yes' && !registered) { const d = conf().DOMAIN; if (a.webhost?.vpn && (!d || String(a.webhost.endpoint).includes(d))) return 'registered'; if (a.staked >= (s.webhostMin || 100000) && a.spendable >= 0.01 && !tried('last-register')) return 'register'; }
  return '';
}
(async () => {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === 'collect') await collect();
  else if (cmd === 'status') console.log('FLEETSTATUS ' + JSON.stringify(await status()));
  else if (cmd === 'safe') process.exitCode = (await safe()) ? 0 : 1;
  else if (cmd === 'health') process.exitCode = (await health(+a[0] || 180, +a[1] || 0)) ? 0 : 1;
  else if (cmd === 'height') { const s = await api('/api/status'); console.log(Date.now() - s.tipTime < 120000 ? s.height : 0); }
  else if (cmd === 'stuck') { // why a transaction of this wallet wasn't put in a block
    let st, me; try { st = await api('/api/status'); me = await api(`/api/address/${readJson(path.join(DATA, 'founder.keystore.json'), {}).address}`); } catch { console.log('This server’s node isn’t answering, so the reason can’t be checked. Start it, then try again.'); return; }
    const age = Math.round((Date.now() - st.tipTime) / 1000); const peers = Array.isArray(st.peers) ? st.peers.length : +st.peers || 0;
    if (age > 90) console.log(`The network hasn’t made a block for ${age >= 120 ? Math.round(age / 60) + ' minutes' : age + ' seconds'} (the last was #${st.height}). Nothing can be put in a block until enough validators are back online; jailed validators can only rejoin once blocks are made again.`);
    else if (!peers) console.log(`This node has no peers right now (it is at block #${st.height}), so the transaction may not have reached the network. Check its firewall and log.`);
    else if (+me.balance < 0.001) console.log(`The wallet holds ${me.balance} UMB, less than the 0.001 UMB fee.`);
    else console.log(`The network is making blocks (#${st.height}, the last ${age} s ago) and this node has ${peers} peer${peers === 1 ? '' : 's'}. The transaction may still go in: look at the node again in a few minutes before repeating it, so it isn't done twice.`);
  }
  else if (cmd === 'checkpoint') {
    // A block just behind this node's newest, so the wallet starts where the node is and has almost nothing
    // to check. (The node's own checkpoints come only every 1,000 blocks, and a node that has just started
    // from scratch has none.) Its saved checkpoint is the fallback.
    const ok = (x) => /^\d+:[0-9a-f]{64}$/.test(x || ''); let out = '';
    try { const st = await api('/api/status'); const h = Number(st.height) - 2; if (h > 0) { const b = await api('/api/block/' + h); if (b && b.height === h) out = h + ':' + b.hash; } } catch {}
    if (!ok(out)) { try { out = (await api('/api/checkpoint')).checkpoint; } catch {} }
    if (ok(out)) console.log(out); else process.exitCode = 1;
  }
  else if (cmd === 'jail') { const x = await api(`/api/address/${readJson(path.join(DATA, 'founder.keystore.json'), {}).address}`); console.log(x.jailedUntil == null ? 'free' : `${x.jailedUntil} ${x.height}`); }
  else if (cmd === 'staked') console.log((await api(`/api/address/${readJson(path.join(DATA, 'founder.keystore.json'), {}).address}`)).staked);
  else if (cmd === 'unstaked') { // is it safe to take this node's wallet away? A stopped node goes by what was last seen.
    let st; try { st = (await api(`/api/address/${readJson(path.join(DATA, 'founder.keystore.json'), {}).address}`)).staked; } catch { const last = readJson(STATE, {}); if (last.chain && last.address === readJson(path.join(DATA, 'founder.keystore.json'), {}).address) st = last.chain.staked; }
    if (st === undefined) { console.error('error: the stake of the wallet on this server can’t be checked: the node is not answering and was never seen running. Start it first.'); process.exitCode = 1; }
    else if (+st > 0) { console.error(`error: the wallet on this server has ${st} UMB staked. Unstake it first with Unstake on the Staking page (turning Staking off doesn't unstake), or this validator goes offline and is penalised.`); process.exitCode = 1; }
  }
  else if (cmd === 'spare') { const amt = spare(await api(`/api/address/${readJson(path.join(DATA, 'founder.keystore.json'), {}).address}`)); if (!(amt > 0)) process.exitCode = 1; else console.log(amt); }
  else if (cmd === 'todo') console.log(await todo(a));
  else if (cmd === 'signing') { const s = await api('/api/status'); console.log((await signers(s.height, 20)).has(a[0]) ? 'FLEETSIGNING yes' : 'FLEETSIGNING no'); }
  else process.exitCode = 2;
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
