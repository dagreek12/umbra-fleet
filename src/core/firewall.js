'use strict';
// The firewall page: what each server has open, and closing the rest. Umbra Fleet and Workbond
// Fleet carry the same copy of this file (see CLAUDE.md). The server's side is server/firewall.sh.
// The app gives the orders and reads the answers over SSH; a server never asks for a change.
const fs = require('fs'); const path = require('path'); const zlib = require('zlib');
const { q } = require('./args');
const SUDO = { on: true, unlessRoot: true, useLogin: true };
let packed = '';
function command(args) {
  packed ||= zlib.gzipSync(fs.readFileSync(path.join(__dirname, '..', 'server', 'firewall.sh')), { level: 9 }).toString('base64');
  return `f=$(mktemp) || exit 1; trap 'rm -f -- "$f"' EXIT; echo ${packed} | base64 -d | gzip -d > "$f" || exit 1; bash "$f" ${args.map(q).join(' ')}`;
}
const port = (v) => { const m = /^([1-9]\d{0,4})\/(tcp|udp)$/.exec(String(v)); if (!m || +m[1] > 65535) throw new Error(`"${v}" is not a port`); return m[0]; };

// What a program that listens is for, when it is known. Only these are kept open unasked.
function purpose(p, prog, unit) {
  if (prog === 'wireguard') return 'VPN';
  if (/^umbra/.test(unit)) return 'Umbra node'; if (unit === 'workbond-node.service') return 'Workbond node'; if (/^workbond-rpc-/.test(unit)) return `${unit.slice(13).replace(/\.service$/, '')} wallet`; if (/^workbond/.test(unit)) return 'Workbond';
  if (/^(apache2|httpd|nginx|caddy)$/.test(prog) && /^(80|443)\//.test(p)) return 'Website';
  return '';
}
// The answer of `status`, as { fw, ports: [{ port, what, needed, listening, open }], rules, ... }; null when it isn't one.
function parse(text) {
  const kv = []; for (const l of String(text).split(/\r?\n/)) { const i = l.indexOf('='); if (i > 0) kv.push([l.slice(0, i), l.slice(i + 1).trim().slice(0, 300)]); }
  const all = (k) => kv.filter((x) => x[0] === k).map((x) => x[1]); const one = (k) => all(k)[0]; if (one('fleetfw') !== '1') return null;
  const s = { fw: one('ufw') || 'none', other: one('other') || '', apt: one('apt') === '1', deny: ['deny', 'reject'].includes(one('default')), ban: one('ban') || '', waiting: one('waiting') === '1', undo: +one('undo') * 1000 || 0, ports: [], rules: [], docker: [...new Set(all('docker'))] };
  const at = new Map(); const get = (p) => { if (!at.has(p)) at.set(p, { port: p, what: '', needed: false, listening: false, open: false }); return at.get(p); };
  for (const n of all('ssh')) if (/^\d+$/.test(n)) Object.assign(get(`${n}/tcp`), { what: 'SSH', needed: true, ssh: true });
  for (const l of all('listen')) {
    const [proto, n, prog = '-', unit = '-'] = l.split(' '); if (!/^(tcp|udp)$/.test(proto) || !/^\d+$/.test(n)) continue; const x = get(`${n}/${proto}`); x.listening = true; if (x.ssh) continue;
    const why = purpose(x.port, prog, unit); if (why) Object.assign(x, { what: why, needed: true }); else if (!x.what) x.what = prog === '-' ? (unit === '-' ? '' : unit) : prog;
  }
  const allowed = new Set(); let whole = false;
  for (const r of all('rule')) {
    const m = /^ufw (allow|limit) (\d+)(?:\/(tcp|udp))?(?: comment .*)?$/.exec(r);
    if (m) for (const proto of m[3] ? [m[3]] : ['tcp', 'udp']) allowed.add(`${m[2]}/${proto}`); else { s.rules.push(r.replace(/^ufw /, '')); if (/^ufw allow (OpenSSH|"OpenSSH")/.test(r)) allowed.add('22/tcp'); if (/^ufw allow from any$/.test(r)) whole = true; }
  }
  const shut = s.fw === 'on' && s.deny && !whole; s.shut = shut;
  for (const p of allowed) if (shut && !at.has(p) && !(p.endsWith('/udp') && allowed.has(p.replace('udp', 'tcp')) && all('rule').some((r) => r === `ufw allow ${p.split('/')[0]}`))) get(p);
  for (const x of at.values()) x.open = shut ? allowed.has(x.port) : true;
  s.ports = [...at.values()].sort((a, b) => !!b.ssh - !!a.ssh || b.needed - a.needed || parseInt(a.port, 10) - parseInt(b.port, 10)); return s;
}
// What needs a person, worst first: [level, text]. Level 2 is urgent.
function problems(s) {
  const out = []; if (!s) return out;
  if (s.other) return [[1, `It uses ${s.other}, which Fleet reads nothing from. Look after it on the server`]];
  if (s.waiting) out.push([1, 'A change waits to be confirmed. It undoes itself within a few minutes']);
  const extra = s.ports.filter((p) => p.listening && p.open && !p.needed);
  if (s.fw !== 'on') out.push([2, s.fw === 'none' ? 'No firewall is installed' : 'The firewall is off']); else if (!s.shut) out.push([2, 'The firewall is on but lets everything in']);
  if (extra.length) out.push([s.shut ? 1 : 2, `Reachable, and no node needs ${extra.length === 1 ? 'it' : 'them'}: ${extra.map((p) => `${p.port}${p.what ? ` (${p.what})` : ''}`).join(', ')}`]);
  const idle = s.shut ? s.ports.filter((p) => !p.listening && !p.ssh) : []; if (idle.length) out.push([1, `Allowed, but nothing uses ${idle.length === 1 ? 'it' : 'them'} right now: ${idle.map((p) => p.port).join(', ')}`]);
  const cut = s.shut ? s.ports.filter((p) => p.listening && p.needed && !p.ssh && !p.open) : []; if (cut.length && !s.rules.length) out.push([2, `Closed, though a node uses ${cut.length === 1 ? 'it' : 'them'}: ${cut.map((p) => `${p.port} (${p.what})`).join(', ')}`]);
  if (s.docker.length) out.push([1, `Docker opens ports past the firewall: ${s.docker.map((d) => d.split(' ').reverse().join('/')).join(', ')}`]);
  return out.sort((a, b) => b[0] - a[0]);
}
const lockArgs = (ports, ban) => ['lock', ...[...new Set((ports || []).map(port))].flatMap((p) => ['--allow', p]), ...(ban ? ['--ban'] : [])];
const said = (r) => (r.err || '').trim().split('\n').filter((l) => /^error: /.test(l)).at(-1)?.slice(7) || r.message || 'It gave no answer';

// Methods of the app's core. `this` is the Core.
const methods = {
  firewallState() { this.firewall ||= this.read('firewall-status.json', {}); return { busy: [...(this.firewallBusy || [])], status: Object.fromEntries(this.db.hosts.filter((h) => this.firewall[h.id]).map((h) => [h.id, { ...this.firewall[h.id], problems: this.firewall[h.id].failed ? [] : problems(this.firewall[h.id]) }])) }; },
  tellFirewall() { this.emit('event', 'firewall', this.firewallState()); },
  // One command on some servers. A connection of its own each time, never a shared one, so that an answer proves the server can still be reached.
  firewallAsk(ids, args, creds, timeout = 60) { return this.quietRun({ type: 'command', interpreter: 'bash', command: command(args), rendered: true, hostIds: ids, sudo: SUDO, timeout, okCodes: '0', options: { ControlMaster: 'no', ControlPath: 'none' } }, { creds: creds || {} }); },
  firewallKeep(rows) {
    this.firewallState(); for (const r of rows) { const s = r.state === 'ok' ? parse(r.out) : null; this.firewall[r.id] = s ? { ...s, at: Date.now() } : { failed: said(r), at: Date.now() }; }
    const known = new Set(this.db.hosts.map((h) => h.id)); for (const id of Object.keys(this.firewall)) if (!known.has(id)) delete this.firewall[id];
    this.write('firewall-status.json', this.firewall); this.tellFirewall();
  },
  async firewallHold(ids, work) {
    this.firewallBusy ||= new Set(); if (ids.some((id) => this.firewallBusy.has(id))) throw new Error('A firewall task is still running on that server'); ids.forEach((id) => this.firewallBusy.add(id)); this.tellFirewall();
    try { return await work(); } finally { ids.forEach((id) => this.firewallBusy.delete(id)); this.tellFirewall(); }
  },
  firewallCheck(ids, creds) { if (!ids?.length) throw new Error('Select at least one server'); return this.firewallHold(ids, async () => { this.firewallKeep(await this.firewallAsk(ids, ['status'], creds)); return this.firewallState(); }); },
  // Closes everything but `ports`, then confirms over a new connection. Without that, the server puts it back by itself.
  firewallLock(id, ports, ban, creds) {
    const args = lockArgs(ports, ban); const name = this.db.hosts.find((h) => h.id === id)?.name;
    return this.firewallHold([id], async () => {
      const [r] = await this.firewallAsk([id], args, creds, 600);
      // An answer that got lost on the way is not a refusal: the change may have been made, so it is still confirmed or left to undo itself.
      if (r.state !== 'ok' && /^error: /m.test(r.err)) throw new Error(`${name}: ${said(r)}`);
      const lost = r.state !== 'ok'; let last = r; let kept = false;
      for (let i = 0; i < 4 && !kept; i++) { if (i) await new Promise((ok) => setTimeout(ok, this.firewallPause ?? 5000)); [last] = await this.firewallAsk([id], ['confirm'], creds, 25); kept = last.state === 'ok' && /^FLEETFW kept$/m.test(last.out); if (/there is nothing to confirm/.test(last.err)) break; }
      if (!kept) { this.firewallState(); this.firewall[id] = { failed: 'The last change was not confirmed. Check again in 3 minutes', at: Date.now() }; this.write('firewall-status.json', this.firewall); throw new Error(lost && /there is nothing to confirm/.test(last.err) ? `${name}: nothing was changed. ${said(r)}` : `${name} could not be reached again after the change, so it was not kept. The server puts its firewall back by itself within 3 minutes`); }
      this.firewallKeep(await this.firewallAsk([id], ['status'], creds)); return { notes: r.out.split('\n').filter((l) => /^warning: |fail/.test(l)).map((l) => l.replace(/^warning: /, '')) };
    });
  },
  firewallUndo(id, creds) { return this.firewallHold([id], async () => { const [r] = await this.firewallAsk([id], ['undo'], creds); if (r.state !== 'ok') throw new Error(said(r)); this.firewallKeep(await this.firewallAsk([id], ['status'], creds)); return this.firewallState(); }); },
};
const API = ['firewallState', 'firewallCheck', 'firewallLock', 'firewallUndo'];
module.exports = { command, parse, problems, lockArgs, purpose, methods, API };
