'use strict';
// The same file in Umbra Fleet and Workbond Fleet (see CLAUDE.md).
const test = require('node:test'); const assert = require('node:assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const { execFileSync, spawnSync } = require('child_process'); const { createHash } = require('crypto');
process.env.PATH = path.join(__dirname, 'fakebin') + ':' + process.env.PATH;
const { Core, API } = require('../src/core'); const F = require('../src/core/firewall'); const ROOT = path.join(__dirname, '..'); const SH = path.join(ROOT, 'src/server/firewall.sh');
const fresh = (t) => { const c = new Core(fs.mkdtempSync(path.join(os.tmpdir(), 'fw-')), {}); c.firewallPause = 0; t.after(() => c.shutdown()); return c; };
const add = (c, host) => c.save('hosts', { name: host, host, user: 'root' });
const OPEN = 'fleetfw=1\nufw=off\napt=1\nssh=2222\nlisten=tcp 2222 sshd ssh.service\nlisten=tcp 7447 node umbra-node.service\nlisten=tcp 7333 workbondd workbond-node.service\nlisten=tcp 5432 postgres postgresql.service\nlisten=udp 51820 wireguard wireguard\nlisten=tcp 443 apache2 apache2.service\n';
const SHUT = 'fleetfw=1\nufw=on\ndefault=deny\nssh=2222\nlisten=tcp 2222 sshd ssh.service\nlisten=tcp 7447 node umbra-node.service\nlisten=tcp 5432 postgres postgresql.service\nrule=ufw allow 2222/tcp\nrule=ufw allow 7447/tcp\nrule=ufw allow 8080/tcp\nrule=ufw allow from 10.0.0.1 to any port 5432 proto tcp\nundo=1700000000\n';
const texts = (s) => F.problems(F.parse(s)).map((p) => p[1]).join('; ');

test('both apps carry the same firewall files', () => {
  // A change here has to be made in the other app too: copy the files and test/firewall.lock.json.
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, 'firewall.lock.json'), 'utf8'));
  for (const [f, sum] of Object.entries(lock)) assert.equal(createHash('sha256').update(fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n')).digest('hex'), sum, `${f} was changed. Make the same change in the other Fleet app, then update test/firewall.lock.json in both (see CLAUDE.md)`);
});
test('what is needed and what is not', () => {
  const s = F.parse(OPEN); const p = Object.fromEntries(s.ports.map((x) => [x.port, x])); assert.equal(s.shut, false); assert.equal(s.ports[0].port, '2222/tcp');
  for (const x of ['2222/tcp', '7447/tcp', '7333/tcp', '51820/udp', '443/tcp']) assert.ok(p[x].needed, x); assert.equal(p['5432/tcp'].needed, false); assert.ok(p['5432/tcp'].open);
  assert.match(texts(OPEN), /firewall is off.*5432\/tcp \(postgres\)/); assert.equal(F.parse('hello'), null); assert.equal(F.parse(''), null);
});
test('a firewall that is on', () => {
  const s = F.parse(SHUT); const p = Object.fromEntries(s.ports.map((x) => [x.port, x])); assert.ok(s.shut); assert.ok(p['7447/tcp'].open); assert.equal(p['5432/tcp'].open, false); assert.deepEqual(s.rules, ['allow from 10.0.0.1 to any port 5432 proto tcp']); assert.equal(s.undo, 1700000000000);
  assert.match(texts(SHUT), /nothing uses it right now: 8080\/tcp/); assert.doesNotMatch(texts(SHUT), /5432/);
  assert.match(texts(SHUT.replace('default=deny', 'default=allow')), /lets everything in/); assert.match(texts(SHUT + 'docker=tcp 9000\n'), /Docker opens ports past the firewall: 9000\/tcp/); assert.match(texts(SHUT + 'other=firewalld\n'), /firewalld/);
  assert.match(texts('fleetfw=1\nufw=on\ndefault=deny\nssh=22\nrule=ufw allow OpenSSH\nlisten=tcp 7333 workbondd workbond-node.service\n').replace(/^$/, 'none'), /none/); // rules of the owner's own may cover it
  assert.match(texts('fleetfw=1\nufw=on\ndefault=deny\nssh=22\nrule=ufw allow 22/tcp\nlisten=tcp 7333 workbondd workbond-node.service\n'), /Closed, though a node uses it: 7333\/tcp/);
});
test('only ports can be asked for', () => {
  assert.deepEqual(F.lockArgs(['22/tcp', '22/tcp', '51820/udp'], true), ['lock', '--allow', '22/tcp', '--allow', '51820/udp', '--ban']);
  for (const x of ['22', '0/tcp', '65536/tcp', '22/tcp; id', '$(id)/tcp', '', null]) assert.throws(() => F.lockArgs([x]), /not a port/); for (const m of F.API) assert.ok(API.includes(m)); assert.ok(!API.includes('firewallAsk'));
});
test('the script travels whole, and refuses what it does not know', () => {
  execFileSync('bash', ['-n', SH]); const r = spawnSync('bash', ['-c', F.command(['nonsense'])], { encoding: 'utf8' }); assert.equal(r.status, 1); assert.match(r.stderr, /error: use status, lock/);
  for (const a of [['lock', '--allow', 'x;id'], ['lock', '--allow', '70000/tcp'], ['lock', '--allow'], ['lock', '--open']]) assert.match(spawnSync('bash', [SH, ...a], { encoding: 'utf8' }).stderr, /^error: /);
  assert.ok(F.command(['status']).length < 60000);
});
test('a lock down is kept only once a new connection worked', async (t) => {
  const c = fresh(t); const a = add(c, 'n1'); const asked = []; let answer = {}; c.quietRun = async (job, meta) => { const what = / (status|lock|confirm|undo)( |$)/.exec(job.command)[1]; asked.push(what); assert.equal(job.options.ControlPath, 'none'); assert.equal(meta.creds.sudo, 'pw'); const r = { state: 'ok', out: '', err: '', id: a.id, ...(answer[what]?.() || {}) }; return [r]; };
  const creds = { sudo: 'pw' }; const lock = () => c.firewallLock(a.id, ['7447/tcp'], false, creds); const ok = { lock: () => ({ out: 'FLEETFW waiting' }), confirm: () => ({ out: 'FLEETFW kept\n' }), status: () => ({ out: SHUT }) };
  answer = ok; await lock(); assert.deepEqual(asked, ['lock', 'confirm', 'status']); assert.ok(c.firewallState().status[a.id].shut); assert.ok(!JSON.stringify(c.firewallState()).includes('pw'));
  asked.length = 0; let n = 0; answer = { ...ok, confirm: () => (n++ < 2 ? { state: 'unreachable', message: 'timed out' } : ok.confirm()) }; await lock(); assert.deepEqual(asked, ['lock', 'confirm', 'confirm', 'confirm', 'status']);
  answer = { ...ok, confirm: () => ({ state: 'unreachable', message: 'timed out' }) }; await assert.rejects(lock(), /puts its firewall back by itself/); assert.match(c.firewallState().status[a.id].failed, /not confirmed/);
  asked.length = 0; answer = { ...ok, lock: () => ({ state: 'failed', err: 'error: this server uses firewalld' }) }; await assert.rejects(lock(), /n1: this server uses firewalld/); assert.deepEqual(asked, ['lock']);
  asked.length = 0; answer = { ...ok, lock: () => ({ state: 'unreachable', message: 'connection lost' }) }; await lock(); assert.deepEqual(asked, ['lock', 'confirm', 'status'], 'a lost answer is still settled'); assert.deepEqual(c.firewallState().busy, []);
});
test('one task at a time on a server', async (t) => {
  const c = fresh(t); const a = add(c, 'n1'); let go; c.quietRun = () => new Promise((r) => { go = () => r([{ id: a.id, state: 'ok', out: OPEN, err: '' }]); }); const p = c.firewallCheck([a.id], {}); await assert.rejects(c.firewallCheck([a.id], {}), /still running/); go(); await p; assert.equal(c.firewallState().status[a.id].fw, 'off');
  c.remove('hosts', [a.id]); assert.deepEqual(c.firewallState().status, {});
});
