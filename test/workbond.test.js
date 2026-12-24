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

test('the server script is valid and documents itself', () => { execFileSync('bash', ['-n', SH]); const help = execFileSync('bash', [SH, 'help'], { encoding: 'utf8' }); for (const w of ['deploy', '--config-stdin', '--token-stdin', '--wallet-rpcs', 'upgrade', 'doctor', 'keys-export', 'remove']) assert.ok(help.includes(w), w); });
test('status before anything is installed', () => { assert.deepEqual(W.parseStatus(execFileSync('bash', ['-c', W.command({ action: 'status' }, {})], { encoding: 'utf8' })), { installed: false }); assert.equal(W.parseStatus('noise\nFLEETSTATUS {bad'), null); assert.equal(W.parseStatus('nothing'), null); });
test('deploy flags for each server', () => {
  const job = { action: 'deploy', common: { repo: 'me/Workbond', seeds: 'a.example:7333, b.example:7333', auto: true, network: NET, chains: CHAINS, extra: '--work-bits 6' }, nodes: { a: { mine: true, api: true, apiLocal: false, apiPort: '8080', slot: 3 }, b: { bot: true, port: '7444', advertise: 'b.example:7444', flags: '--tick-secs 5' } } };
  const a = W.argv(job, { id: 'a', name: 'A' }).join(' '); const b = W.argv(job, { id: 'b', name: 'B' }).join(' ');
  const rpcs = W.MODULES ? ' --wallet-rpcs' : ''; // only the app that installs wallet RPCs says whether a node uses them
  assert.equal(a, `deploy --repo me/Workbond --channel auto${rpcs} --port 7333 --seeds a.example:7333,b.example:7333 --advertise  --mine --auto-upgrade --slot 3 --api on --api-port 8080 --api-public --bot off --extra --work-bits 6 --config-stdin`);
  const picked = (v) => W.argv({ ...job, common: { ...job.common, walletRpcs: v } }, { id: 'a' }).filter((x) => /wallet-rpcs/.test(x)); assert.deepEqual(picked(true), W.MODULES ? ['--wallet-rpcs'] : []); assert.deepEqual(picked(false), W.MODULES ? ['--no-wallet-rpcs'] : [], 'without the choice, a server keeps what it has');
  assert.match(b, /--port 7444 .*--advertise b\.example:7444 --no-mine .*--api off --bot on --bot-port 7381 --extra --work-bits 6 --tick-secs 5 --config-stdin$/);
  assert.deepEqual(JSON.parse(W.stdin(job)), { network: NET, chains: CHAINS });
  assert.equal(W.stdin({ action: 'deploy', common: {} }), undefined, 'nothing pasted: the server keeps what it has'); assert.ok(!W.argv({ action: 'deploy', common: {}, nodes: {} }, { id: 'a' }).includes('--config-stdin'));
  assert.equal(W.stdin({ action: 'restart', common: { network: NET } }), undefined);
});
test('a private repository: the token goes first on standard input and nowhere else', () => {
  const TOKEN = 'github_pat_' + 'A1b2'.repeat(10); const job = { action: 'deploy', hasToken: true, common: { repo: 'me/Workbond', network: NET, chains: CHAINS }, nodes: {} };
  const args = W.argv(job, { id: 'a' }); assert.ok(args.indexOf('--token-stdin') > 0 && args.indexOf('--token-stdin') < args.indexOf('--config-stdin'), 'the token is read before the settings');
  const sent = W.stdin(job, TOKEN); assert.equal(sent.split('\n')[0], TOKEN); assert.deepEqual(JSON.parse(sent.slice(TOKEN.length + 1)), { network: NET, chains: CHAINS });
  assert.equal(W.stdin({ action: 'deploy', hasToken: true, common: {} }, TOKEN), TOKEN + '\n', 'a token alone is still sent'); assert.ok(!W.argv({ action: 'deploy', hasToken: true, common: {}, nodes: {} }, { id: 'a' }).includes('--config-stdin'));
  assert.ok(!W.command(job, { id: 'a' }).includes(TOKEN)); assert.ok(!W.argv({ ...job, hasToken: false }, { id: 'a' }).includes('--token-stdin')); assert.ok(!W.stdin({ ...job, hasToken: false }, TOKEN).includes(TOKEN), 'no token is sent unless the job says so');
  assert.throws(() => W.stdin(job, ''), /could not be read/); assert.throws(() => W.token('has spaces in it and more'), /access token/); assert.throws(() => W.token('short'), /access token/); assert.equal(W.token('  ' + TOKEN + '\n'), TOKEN); assert.equal(W.token(''), '');
  // the server tool takes the first line as the token and the rest as the settings
  const sh = (s) => execFileSync('bash', ['-c', `set -- help; . "${SH}" >/dev/null; trap - ERR; ${s}`], { encoding: 'utf8', input: `${TOKEN}\n{"network":""}` }).trim();
  assert.equal(sh('IFS= read -r T; echo "$T"; cat'), `${TOKEN}\n{"network":""}`);
  const d = tmp(); fs.writeFileSync(path.join(d, 'tok'), TOKEN + '\n'); assert.equal(sh(`TOKEN_FILE=${d}/tok; auth`), `header = "Authorization: Bearer ${TOKEN}"`); assert.equal(sh(`TOKEN_FILE=${d}/none; auth; private && echo yes || echo no`), 'no');
});
test('the settings never appear in the command line', () => { const job = { action: 'deploy', common: { network: NET, chains: CHAINS }, nodes: {} }; const cmd = W.command(job, { id: 'a' }); assert.ok(!cmd.includes('secret') && !cmd.includes('rpc_pass')); assert.match(cmd, /exec \/usr\/local\/sbin\/workbond-fleet deploy /); });
test('the packed tool unpacks to the script itself', () => { const m = /echo (\S+) \| base64 -d \| gzip -d > \/usr\/local\/sbin\/workbond-fleet\.new/.exec(W.tools()); assert.equal(zlib.gunzipSync(Buffer.from(m[1], 'base64')).toString(), fs.readFileSync(SH, 'utf8')); });
test('what is typed is checked before anything runs', () => {
  const d = (common, n = {}) => () => W.argv({ action: 'deploy', common, nodes: { a: n } }, { id: 'a', name: 'A' });
  assert.throws(d({ repo: 'nope' }), /owner\/name/); assert.throws(d({ seeds: 'not an address' }), /host:port/); assert.throws(d({ extra: '--port 1' }), new RegExp(`set by ${W.APP}`)); assert.throws(d({ extra: '--x $(id)' }), /only letters/); assert.throws(d({ extra: 'mine' }), /start with --/);
  assert.throws(d({}, { port: '80' }), /1024 to 65535/); assert.throws(d({}, { api: true, apiPort: '7380' }), /own console/); assert.throws(d({ network: '{oops' }), /not valid JSON/); assert.throws(d({ network: '{"x":1}' }), /needs a "name"/); assert.throws(d({ chains: '{"bitcoin":{}}' }), /"driver"/); assert.throws(d({ chains: '[1]' }), /JSON object/);
  assert.throws(() => W.argv({ action: 'format-disk' }, {}), /Unknown action/);
});
test('other actions', () => { assert.deepEqual(W.argv({ action: 'upgrade', force: true }, {}), ['upgrade', '--force']); assert.deepEqual(W.argv({ action: 'logs' }, {}), ['logs', '200']); assert.deepEqual(W.argv({ action: 'doctor' }, {}), ['doctor']); assert.deepEqual(W.argv({ action: 'stop' }, {}), ['stop']); assert.deepEqual(W.argv({ action: 'keys-export' }, {}), ['keys-export']); });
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
  assert.match(texts(node({ chains: [{ id: 'bitcoin', unit: 'BTC', run: true, synced: true, pruned: true, keepsSince: Date.UTC(2026, 10, 3) }] })), /BTC node prunes: claims that rest on blocks before 2026-11-03 can’t be checked here\. A node that mines should keep every block/); assert.equal(/Wallet RPCs column: Keep every block/.test(texts(node({ chains: [{ id: 'bitcoin', unit: 'BTC', run: true, synced: true, pruned: true }] }))), W.MODULES, 'only the app that installs wallet RPCs points at its own setting');
  assert.match(texts(node({ mining: false, chains: [{ id: 'bitcoin', unit: 'BTC', run: true, synced: true, pruned: true }] })), /BTC node prunes: claims that rest on blocks it has thrown away can’t be checked here$/);
  assert.match(texts(node(), [node(), node({ address: 'b'.repeat(64), height: 900 })]), /400 ledger blocks behind/); assert.match(texts(node(), [node(), node()]), /same identity key/); assert.match(texts(node(), [node(), node({ address: 'b'.repeat(64), chainId: 'other' })]), /different network/);
  assert.match(texts(node({}, { BAD: '0.4.1' })), /Upgrade to 0\.4\.1 failed/); assert.match(W.problems(node(), [], { latest: '0.5.0', backedUp: 'a'.repeat(64) })[0][1], /Workbond 0\.5\.0 is out/); assert.match(texts(node(), [node()], {}), /keys are not backed up/);
  assert.equal(W.problems(node({ unreachable: 'refused' }))[0][0], 2); assert.deepEqual(W.problems({ installed: false }), []);
  assert.ok(W.older('0.4.9', '0.4.10')); assert.ok(!W.older('0.5.0', '0.4.10')); assert.ok(!W.older('', '0.4.0'));
});
test('the engine: settings, slots, checks before a deploy, and status', async (t) => {
  for (const m of ['workbondState', 'workbondRefresh', 'workbondRun', 'workbondSave', 'workbondCheckDeploy', 'workbondLatest', 'workbondBackup', 'workbondToken']) assert.ok(API.includes(m), m);
  const c = fresh(t); const a = add(c, 'n1'); const b = add(c, 'n2');
  assert.deepEqual(c.workbondState().status, {}); assert.equal(c.workbondState().common.repo, 'dagreek12/Workbond');
  c.workbondSave({ seeds: 's.example:7333' }, { [a.id]: { mine: true }, [b.id]: {}, gone: { mine: true } }); const st = c.workbondState();
  assert.equal(st.nodes[a.id].slot, 0); assert.equal(st.nodes[b.id].slot, 1); assert.equal(st.nodes.gone, undefined); assert.equal(st.common.seeds, 's.example:7333');
  assert.throws(() => c.workbondCheckDeploy([a.id]), /network\.json first/); c.workbondSave({ network: NET, chains: '{"bitcoin":{}}' }, {}); assert.throws(() => c.workbondCheckDeploy([a.id]), /"driver"/);
  c.workbondSave({ chains: CHAINS }, {}); assert.equal(c.workbondCheckDeploy([a.id, b.id]), true);
  const p = c.preview({ type: 'workbond', action: 'deploy', hostIds: [a.id], common: c.workbondState().common, nodes: c.workbondState().nodes }); assert.match(p.lines[0].line, /^workbond-fleet deploy --repo dagreek12\/Workbond .*--mine .*--config-stdin$/); assert.ok(!p.lines[0].line.includes('secret'));
  assert.equal(c.workbondState().modules, W.MODULES); assert.equal(c.workbondState().common.walletRpcs, W.MODULES);
  // the repository's access token: kept sealed, never in the page's state or in a command line
  const TOKEN = 'github_pat_' + 'Zz9'.repeat(12); assert.equal(c.workbondState().hasToken, false); assert.throws(() => c.workbondToken('nope'), /access token/);
  assert.deepEqual(c.workbondToken(TOKEN), { stored: true }); const withToken = c.workbondState(); assert.equal(withToken.hasToken, true); assert.ok(!JSON.stringify(withToken).includes(TOKEN) && !JSON.stringify(c.getState()).includes(TOKEN) && !JSON.stringify(c.db).includes(TOKEN));
  const p2 = c.preview({ type: 'workbond', action: 'deploy', hostIds: [a.id], common: withToken.common, nodes: withToken.nodes }); assert.match(p2.lines[0].line, / --token-stdin .*--config-stdin$/); assert.ok(!p2.lines[0].line.includes(TOKEN));
  c.workbondToken(''); assert.equal(c.workbondState().hasToken, false); assert.ok(!c.preview({ type: 'workbond', action: 'deploy', hostIds: [a.id], common: withToken.common, nodes: withToken.nodes }).lines[0].line.includes('--token-stdin'));
  await assert.rejects(c.workbondRun('format-disk', [a.id]), /Unknown action/);
  const s = await c.workbondRefresh([a.id, b.id]); assert.equal(s.status[a.id].installed, false); assert.deepEqual(s.status[a.id].problems, []);
  c.remove('hosts', b.id); assert.equal(c.workbondState().nodes[b.id], undefined);
});
// The page itself, drawn into a small stand-in for a browser window: every helper it calls exists,
// and a secret never comes back to it.
function draw(st, hosts = [{ id: 'h1', name: 'n1', host: 'n1.example' }]) {
  const vm = require('vm');
  class El { constructor(tag) { this.tag = tag; this.kids = []; this.attrs = {}; this.on = {}; this.dataset = {}; } append(...k) { this.kids.push(...k); } replaceChildren() { this.kids = []; } setAttribute(k, v) { this.attrs[k] = v; } addEventListener(k, f) { this.on[k] = f; } remove() {} get text() { return this.kids.map((k) => (k instanceof El ? k.text : String(k))).join(' '); } find(f, out = []) { if (f(this)) out.push(this); for (const k of this.kids) if (k instanceof El) k.find(f, out); return out; } }
  const calls = []; const ctx = vm.createContext({ document: { createElement: (t) => new El(t), getElementById: () => new El('div'), activeElement: null, body: new El('body') }, window: {}, setTimeout: () => 0, console, calls, S: { page: 'workbond', workbond: st, db: { hosts } } });
  const ui = (f) => fs.readFileSync(path.join(__dirname, '../src/ui', f), 'utf8');
  vm.runInContext(`${ui('dom.js')}\n;const title = (t, ...acts) => h('div', null, h('h1', null, t), acts); const table = (head, rows) => h('table', null, head.map((t) => h('th', null, t)), rows); const lamp = () => h('span'); const go = () => {}; const render = () => {}; call = async (...a) => { calls.push(a); return {}; };\n${ui('workbond.js')}\n;globalThis.page = workbondPage; globalThis.WB = WB;`, ctx);
  return { page: ctx.page(), WB: ctx.WB, calls };
}
test('the page: the token field, the wallet RPC choice and the Check button', async () => {
  const st = (x = {}) => ({ common: { ...W.COMMON }, nodes: {}, status: {}, latest: null, hasToken: false, modules: false, ...x }); const TOKEN = 'github_pat_' + 'Qq7'.repeat(12);
  let d = draw(st()); assert.match(d.page.text, /Access token/); assert.match(d.page.text, /Only for a private repository|Contents: read-only/); assert.ok(!d.page.text.includes('Forget')); assert.ok(!d.page.text.includes('Use the wallet RPCs'));
  for (const b of ['Deploy', 'Upgrade', 'Restart', 'Start', 'Stop', 'Check', 'Log', 'Back up keys', 'Remove', 'Save settings']) assert.equal(d.page.find((e) => e.tag === 'button' && e.text === b).length, 1, b);
  d = draw(st({ hasToken: true, modules: true, common: { ...W.COMMON, walletRpcs: true } })); assert.ok(d.page.text.includes('Forget')); assert.ok(d.page.text.includes('Use the wallet RPCs on each server')); assert.ok(d.page.text.includes('The Wallet RPCs column of the Deploy page installs them'));
  const input = d.page.find((e) => e.tag === 'input' && e.attrs.type === 'password')[0]; assert.equal(input.attrs.placeholder, 'Saved. Type a new one to replace it'); assert.equal(input.value, undefined, 'a saved token is never shown');
  // typing a token and saving hands it to the engine once; the page keeps nothing
  input.on.input({ target: { value: ` ${TOKEN} ` } }); assert.equal(d.WB.token, TOKEN); await d.page.find((e) => e.tag === 'button' && e.text === 'Save settings')[0].on.click({});
  assert.deepEqual(d.calls.map((c) => c[0]), ['workbondSave', 'workbondToken']); assert.equal(d.calls[0][1].walletRpcs, true); assert.ok(!JSON.stringify(d.calls[0]).includes(TOKEN)); assert.deepEqual(d.calls[1], ['workbondToken', TOKEN]); assert.equal(d.WB.token, '');
  d.calls.length = 0; await d.page.find((e) => e.tag === 'button' && e.text === 'Forget')[0].on.click({}); assert.deepEqual(d.calls, [['workbondToken', '']]);
  // a node's row: its state, and what needs attention
  const s = node({ chains: [{ id: 'bitcoin', unit: 'BTC', run: true, synced: true, pruned: true }] }); d = draw(st({ nodes: { h1: { slot: 0, mine: true } }, status: { h1: { ...s, problems: W.problems(s, [s], { backedUp: s.address }) } } })); assert.match(d.page.text, /BTC node prunes/); assert.match(d.page.text, /block /);
  assert.equal(draw(null).page.text.includes('Loading'), true);
});
test('a database from before Workbond support still opens', (t) => { const d = tmp(); const c1 = new Core(d, enc); add(c1, 'n1'); delete c1.db.workbond; c1.saveDb(); c1.shutdown(); const c2 = new Core(d, enc); t.after(() => c2.shutdown()); assert.deepEqual(c2.workbondState().nodes, {}); c2.workbondSave({ seeds: 'x.example:7333' }, {}); assert.equal(c2.workbondState().common.seeds, 'x.example:7333'); });
test('newest version: release first, main until there is one', async (t) => { const c = fresh(t); const r = (status, body) => ({ status, json: async () => body, text: async () => body }); c.platform.fetch = async (u) => (u.includes('releases') ? r(404) : r(200, '0.4.2\n')); assert.deepEqual(await c.workbondLatest(), { version: '0.4.2', from: 'main' }); c.platform.fetch = async () => r(200, { tag_name: 'v0.5.0' }); assert.deepEqual(await c.workbondLatest(), { version: '0.5.0', from: 'release' }); c.platform.fetch = async () => r(404); await assert.rejects(c.workbondLatest(), /VERSION file/);
  // a private repository is asked through the API, with the token
  const TOKEN = 'ghp_' + 'k'.repeat(36); c.workbondToken(TOKEN); const seen = []; c.platform.fetch = async (u, o) => { seen.push([u, o.headers.authorization]); return u.includes('releases') ? r(404) : r(200, '0.6.1\n'); };
  assert.deepEqual(await c.workbondLatest(), { version: '0.6.1', from: 'main' }); assert.ok(seen.every(([u, auth]) => u.startsWith('https://api.github.com/') && auth === `Bearer ${TOKEN}`), JSON.stringify(seen));
  c.platform.fetch = async () => r(401); await assert.rejects(c.workbondLatest(), /access token/); });
test('key backups are sealed', async () => { const sealed = await backup.seal({ workbondKeys: [{ host: 'n1', address: 'a'.repeat(64), files: 'AAAA' }] }, 'passphrase1'); assert.ok(!sealed.includes('AAAA')); assert.equal((await backup.open(sealed, 'passphrase1')).workbondKeys[0].host, 'n1'); await assert.rejects(backup.open(sealed, 'wrong-pass'), /passphrase is wrong/); });
