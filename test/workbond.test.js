'use strict';
const test = require('node:test'); const assert = require('node:assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const zlib = require('zlib'); const { execFileSync } = require('child_process');
process.env.PATH = path.join(__dirname, 'fakebin') + ':' + process.env.PATH;
const { Core, API } = require('../src/core'); const W = require('../src/core/workbond'); const backup = require('../src/core/backup');
const SH = path.join(__dirname, '../src/server/workbond-fleet.sh');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wf-')); const enc = { canEncrypt: () => true, encrypt: (s) => Buffer.from(s).toString('base64'), decrypt: (s) => Buffer.from(s, 'base64').toString() };
const fresh = (t, p = enc) => { const c = new Core(tmp(), p); t.after(() => c.shutdown()); return c; }; const add = (c, host, x = {}) => c.save('hosts', { name: host, host, user: 'root', ...x });
const NET = JSON.stringify({ name: 'testnet', chains: { bitcoin: {}, usdt: {} } }); const CHAINS = JSON.stringify({ bitcoin: { driver: 'bitcoincore', rpc_url: 'http://127.0.0.1:18332', rpc_pass: 'secret' } });
const node = (x = {}, conf = {}) => ({ installed: true, now: Date.now(), conf: { VERSION: '0.4.0', ...conf }, service: { active: true }, answering: true, version: '0.4.0', chainId: 'net1', address: 'a'.repeat(64), height: 500, tipTime: Date.now(), peers: 3, mining: true, weight: 0, stake: 0, work: 0, slashed: '', unchecked: 0, pendingBlocks: 0, chains: [{ id: 'bitcoin', unit: 'BTC', run: true, synced: true, error: '' }], ...x });
const texts = (s, all = [s], o = { backedUp: s.address }) => W.problems(s, all, o).map((p) => p[1]).join('; ');

test('the server script is valid and documents itself', () => { execFileSync('bash', ['-n', SH]); const help = execFileSync('bash', [SH, 'help'], { encoding: 'utf8' }); for (const w of ['deploy', '--config-stdin', 'upgrade', 'keys-export', 'remove']) assert.ok(help.includes(w), w); });
test('status before anything is installed', () => { assert.deepEqual(W.parseStatus(execFileSync('bash', ['-c', W.command({ action: 'status' }, {})], { encoding: 'utf8' })), { installed: false }); assert.equal(W.parseStatus('noise\nFLEETSTATUS {bad'), null); assert.equal(W.parseStatus('nothing'), null); });
test('deploy flags for each server', () => {
  const job = { action: 'deploy', common: { repo: 'me/Workbond', seeds: 'a.example:7333, b.example:7333', auto: true, network: NET, chains: CHAINS, extra: '--work-bits 6' }, nodes: { a: { mine: true, api: true, apiLocal: false, apiPort: '8080', slot: 3 }, b: { bot: true, port: '7444', advertise: 'b.example:7444', flags: '--tick-secs 5' } } };
  const a = W.argv(job, { id: 'a', name: 'A' }).join(' '); const b = W.argv(job, { id: 'b', name: 'B' }).join(' ');
  assert.match(a, /^deploy --repo me\/Workbond --channel auto --port 7333 --seeds a\.example:7333,b\.example:7333 --advertise  --mine --auto-upgrade --slot 3 --api on --api-port 8080 --api-public --bot off --extra --work-bits 6 --config-stdin$/);
  assert.match(b, /--port 7444 .*--advertise b\.example:7444 --no-mine .*--api off --bot on --bot-port 7381 --extra --work-bits 6 --tick-secs 5 --config-stdin$/);
  assert.deepEqual(JSON.parse(W.stdin(job)), { network: NET, chains: CHAINS });
  assert.equal(W.stdin({ action: 'deploy', common: {} }), undefined, 'nothing pasted: the server keeps what it has'); assert.ok(!W.argv({ action: 'deploy', common: {}, nodes: {} }, { id: 'a' }).includes('--config-stdin'));
  assert.equal(W.stdin({ action: 'restart', common: { network: NET } }), undefined);
});
test('the settings never appear in the command line', () => { const job = { action: 'deploy', common: { network: NET, chains: CHAINS }, nodes: {} }; const cmd = W.command(job, { id: 'a' }); assert.ok(!cmd.includes('secret') && !cmd.includes('rpc_pass')); assert.match(cmd, /exec \/usr\/local\/sbin\/workbond-fleet deploy /); });
test('the packed tool unpacks to the script itself', () => { const m = /echo (\S+) \| base64 -d \| gzip -d > \/usr\/local\/sbin\/workbond-fleet\.new/.exec(W.tools()); assert.equal(zlib.gunzipSync(Buffer.from(m[1], 'base64')).toString(), fs.readFileSync(SH, 'utf8')); });
test('what is typed is checked before anything runs', () => {
  const d = (common, n = {}) => () => W.argv({ action: 'deploy', common, nodes: { a: n } }, { id: 'a', name: 'A' });
  assert.throws(d({ repo: 'nope' }), /owner\/name/); assert.throws(d({ seeds: 'not an address' }), /host:port/); assert.throws(d({ extra: '--port 1' }), /set by Umbra Fleet/); assert.throws(d({ extra: '--x $(id)' }), /only letters/); assert.throws(d({ extra: 'mine' }), /start with --/);
  assert.throws(d({}, { port: '80' }), /1024 to 65535/); assert.throws(d({}, { api: true, apiPort: '7380' }), /own console/); assert.throws(d({ network: '{oops' }), /not valid JSON/); assert.throws(d({ network: '{"x":1}' }), /needs a "name"/); assert.throws(d({ chains: '{"bitcoin":{}}' }), /"driver"/); assert.throws(d({ chains: '[1]' }), /JSON object/);
  assert.throws(() => W.argv({ action: 'format-disk' }, {}), /Unknown action/);
});
test('other actions', () => { assert.deepEqual(W.argv({ action: 'upgrade', force: true }, {}), ['upgrade', '--force']); assert.deepEqual(W.argv({ action: 'logs' }, {}), ['logs', '200']); assert.deepEqual(W.argv({ action: 'stop' }, {}), ['stop']); assert.deepEqual(W.argv({ action: 'keys-export' }, {}), ['keys-export']); });
test('versions and the upgrade rule on the server', () => {
  const sh = (s) => { try { return execFileSync('bash', ['-c', `set -- help; . "${SH}" >/dev/null; trap - ERR; ${s}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return 'ERR ' + (e.stderr || '').trim(); } };
  const due = (o) => sh(`${o}; if due; then echo yes; else echo no; fi`);
  assert.equal(due('VERSION=0.4.0 T_VER=0.10.0'), 'yes'); assert.equal(due('VERSION=0.10.0 T_VER=0.9.9'), 'no'); assert.equal(due('VERSION=0.4.0 T_VER=0.4.0'), 'no'); assert.equal(due('VERSION=0.4.0 T_VER=0.4.1 BAD=0.4.1'), 'no'); assert.equal(due('VERSION= T_VER=0.4.0'), 'yes');
  assert.equal(due('CHANNEL=main T_COMMIT=abc COMMIT=abc T_VER=0.4.0 VERSION=0.4.0'), 'no'); assert.equal(due('CHANNEL=main T_COMMIT=def COMMIT=abc'), 'yes'); assert.equal(due('CHANNEL=main T_COMMIT=def COMMIT=abc BAD=def'), 'no');
  assert.match(sh('REPO="bad repo"; newest'), /--repo OWNER\/NAME/);
});
test('what needs attention', () => {
  assert.equal(texts(node()), ''); assert.match(texts(node({ service: { active: false } })), /not running/); assert.match(texts(node({ answering: false })), /doesn’t answer/); assert.match(texts(node({ peers: 0 })), /no other node/);
  assert.match(texts(node({ tipTime: Date.now() - 9e5 })), /No new ledger block for 15 minutes/); assert.match(texts(node({ slashed: 'signed a fake trade' })), /slashed: signed a fake trade/);
  assert.match(texts(node({ chains: [{ id: 'bitcoin', unit: 'BTC', run: true, synced: false }] })), /BTC node is still syncing/); assert.match(texts(node({ chains: [{ id: 'ethereum', unit: 'ETH', run: true, error: 'no HTLC contract' }] })), /ETH node: no HTLC contract/);
  assert.match(texts(node({ chains: [{ id: 'usdt', unit: 'USDT', run: false }] })), /runs no USDT node/); assert.match(texts(node({ chains: [] })), /No chain nodes/);
  assert.match(texts(node({ stake: 10, weight: 4 })), /Only 4 of 10 stake points/); assert.match(texts(node({ stake: 10, weight: 0, mining: false })), /turn Mine on/); assert.match(texts(node({ unchecked: 3 })), /3 claims were accepted unchecked/);
  assert.match(texts(node(), [node(), node({ address: 'b'.repeat(64), height: 900 })]), /400 ledger blocks behind/); assert.match(texts(node(), [node(), node()]), /same identity key/); assert.match(texts(node(), [node(), node({ address: 'b'.repeat(64), chainId: 'other' })]), /different network/);
  assert.match(texts(node({}, { BAD: '0.4.1' })), /Upgrade to 0\.4\.1 failed/); assert.match(W.problems(node(), [], { latest: '0.5.0', backedUp: 'a'.repeat(64) })[0][1], /Workbond 0\.5\.0 is out/); assert.match(texts(node(), [node()], {}), /keys are not backed up/);
  assert.equal(W.problems(node({ unreachable: 'refused' }))[0][0], 2); assert.deepEqual(W.problems({ installed: false }), []);
  assert.ok(W.older('0.4.9', '0.4.10')); assert.ok(!W.older('0.5.0', '0.4.10')); assert.ok(!W.older('', '0.4.0'));
});
test('the engine: settings, slots, checks before a deploy, and status', async (t) => {
  for (const m of ['workbondState', 'workbondRefresh', 'workbondRun', 'workbondSave', 'workbondCheckDeploy', 'workbondLatest', 'workbondBackup']) assert.ok(API.includes(m), m);
  const c = fresh(t); const a = add(c, 'n1'); const b = add(c, 'n2');
  assert.deepEqual(c.workbondState().status, {}); assert.equal(c.workbondState().common.repo, 'dagreek12/Workbond');
  c.workbondSave({ seeds: 's.example:7333' }, { [a.id]: { mine: true }, [b.id]: {}, gone: { mine: true } }); const st = c.workbondState();
  assert.equal(st.nodes[a.id].slot, 0); assert.equal(st.nodes[b.id].slot, 1); assert.equal(st.nodes.gone, undefined); assert.equal(st.common.seeds, 's.example:7333');
  assert.throws(() => c.workbondCheckDeploy([a.id]), /network\.json first/); c.workbondSave({ network: NET, chains: '{"bitcoin":{}}' }, {}); assert.throws(() => c.workbondCheckDeploy([a.id]), /"driver"/);
  c.workbondSave({ chains: CHAINS }, {}); assert.equal(c.workbondCheckDeploy([a.id, b.id]), true);
  const p = c.preview({ type: 'workbond', action: 'deploy', hostIds: [a.id], common: c.workbondState().common, nodes: c.workbondState().nodes }); assert.match(p.lines[0].line, /^workbond-fleet deploy --repo dagreek12\/Workbond .*--mine .*--config-stdin$/); assert.ok(!p.lines[0].line.includes('secret'));
  await assert.rejects(c.workbondRun('format-disk', [a.id]), /Unknown action/);
  const s = await c.workbondRefresh([a.id, b.id]); assert.equal(s.status[a.id].installed, false); assert.deepEqual(s.status[a.id].problems, []);
  c.remove('hosts', b.id); assert.equal(c.workbondState().nodes[b.id], undefined);
});
test('a database from before Workbond support still opens', (t) => { const d = tmp(); const c1 = new Core(d, enc); add(c1, 'n1'); delete c1.db.workbond; c1.saveDb(); c1.shutdown(); const c2 = new Core(d, enc); t.after(() => c2.shutdown()); assert.deepEqual(c2.workbondState().nodes, {}); c2.workbondSave({ seeds: 'x.example:7333' }, {}); assert.equal(c2.workbondState().common.seeds, 'x.example:7333'); });
test('newest version: release first, main until there is one', async (t) => { const c = fresh(t); const r = (status, body) => ({ status, json: async () => body, text: async () => body }); c.platform.fetch = async (u) => (u.includes('releases') ? r(404) : r(200, '0.4.2\n')); assert.deepEqual(await c.workbondLatest(), { version: '0.4.2', from: 'main' }); c.platform.fetch = async () => r(200, { tag_name: 'v0.5.0' }); assert.deepEqual(await c.workbondLatest(), { version: '0.5.0', from: 'release' }); c.platform.fetch = async () => r(404); await assert.rejects(c.workbondLatest(), /VERSION file/); });
test('key backups are sealed', async () => { const sealed = await backup.seal({ workbondKeys: [{ host: 'n1', address: 'a'.repeat(64), files: 'AAAA' }] }, 'passphrase1'); assert.ok(!sealed.includes('AAAA')); assert.equal((await backup.open(sealed, 'passphrase1')).workbondKeys[0].host, 'n1'); await assert.rejects(backup.open(sealed, 'wrong-pass'), /passphrase is wrong/); });
