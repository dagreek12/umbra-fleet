'use strict';
// Workbond exchange nodes: settings, deploys and day-to-day care on one page.
// The server side is src/server/workbond-fleet.sh; the engine side is core/workbond.js.
// (Shared by both Fleet apps: this file comes from the Workbond repository, deploy/fleet-page.)
const WB = { sel: new Set(), run: null, draft: null, token: '' };
const wbTyping = () => { const a = document.activeElement; return !!a && S.page === 'workbond' && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName) && a.type !== 'checkbox'; };
async function workbondDo(action, ids, opt = {}, ask) {
  if (!ids.length) throw new Error('Tick at least one server');
  const notYet = ids.filter((id) => !S.workbond.status[id]?.installed); if (notYet.length && !['deploy', 'logs', 'remove'].includes(action)) throw new Error(`${listNames(notYet.map((id) => S.db.hosts.find((x) => x.id === id)?.name))} ${notYet.length === 1 ? 'has' : 'have'} no Workbond node yet. Deploy first.`);
  if (action === 'deploy') await call('workbondCheckDeploy', ids);
  if (ask && !(await confirmBox(ask[0], ask[1], ask[2], ask[3] !== false))) return;
  const job = { type: 'workbond', action, hostIds: ids, sudo: { on: true, unlessRoot: true, useLogin: true }, common: S.workbond.common, nodes: S.workbond.nodes }; const p = await call('preview', job); const bad = p.lines.filter((l) => l.error); if (bad.length) throw new Error(`${bad[0].name}: ${bad[0].error}`);
  const creds = await askSecrets(p.needs); if (!creds) return; S.starting = []; try { const r = await call('workbondRun', action, ids, opt, { creds }); S.views.set(r.runId, (S.view = resultsView(r, { onRerun: rerun }))); for (const [k, d] of S.starting) if (d.runId === r.runId) S.view[k](d); } finally { S.starting = null; }
  WB.run = S.view; render();
}
async function workbondBackup(ids) {
  if (!ids.length) throw new Error('Tick at least one server');
  const a = h('input', { type: 'password', autocomplete: 'new-password' }); const b = h('input', { type: 'password', autocomplete: 'new-password' });
  await dialog({ title: 'Back up Workbond keys', ok: 'Save backup', narrow: true, body: [h('p', { cls: 'soft' }, 'Each node’s identity, swap seed and Ethereum account go into one file, encrypted with this passphrase. They are the only way to refund a swap in flight or reclaim a bond.'), field('Passphrase', a, 'At least 8 characters'), field('Repeat it', b)], onok: async () => { if (a.value !== b.value) throw new Error('The two passphrases differ'); const p = await call('preview', { type: 'workbond', action: 'keys-export', hostIds: ids, sudo: { on: true, unlessRoot: true, useLogin: true } }); const creds = await askSecrets(p.needs); if (!creds) return false; const r = await call('workbondBackup', ids, a.value, creds); if (r) toast(`Saved the keys of ${plural(r.saved, 'node')}${r.bad.length ? `. Not saved: ${r.bad.join('; ')}` : ''}`, r.bad.length > 0); } });
}
function workbondPage() {
  const st = S.workbond; if (!st) return h('div', { cls: 'page' }, title('Workbond'), empty('Loading.'));
  const d = (WB.draft ||= { ...st.common }); const set = (k) => (e) => { d[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; };
  const ids = () => [...WB.sel].filter((id) => S.db.hosts.some((x) => x.id === id));
  // The access token is a secret: it is handed to the engine, which keeps it encrypted, and it never comes back to this page.
  const saveCommon = async () => { await call('workbondSave', { repo: d.repo, channel: d.channel, seeds: d.seeds, network: d.network, chains: d.chains, extra: d.extra, auto: !!d.auto, walletRpcs: !!d.walletRpcs }, {}); if (WB.token) { await call('workbondToken', WB.token); WB.token = ''; } WB.draft = null; toast('Saved'); };
  const node = (id) => ({ mine: false, api: false, apiLocal: true, apiPort: '8787', bot: false, botPort: '7381', port: '7333', advertise: '', flags: '', ...st.nodes[id] });
  const put = (id, patch) => call('workbondSave', {}, { [id]: patch }).catch(fail);
  const small = (value, onchange, w = '5.5em', props = {}) => h('input', { cls: 'mono', value, style: `width:${w}`, onchange: (e) => onchange(e.target.value.trim()), ...props });
  const deploy = async () => { await saveCommon(); const sel = ids(); const first = sel.filter((id) => !st.status[id]?.installed).length; await workbondDo('deploy', sel, {}, ['Deploy Workbond?', [`${plural(sel.length, 'server')}: ${first ? `${plural(first, 'new node')}, ` : ''}${sel.length - first ? `${plural(sel.length - first, 'node')} changed` : ''}.`.replace(', .', '.'), 'Each server gets its own Go toolchain, builds Workbond from the repository as a user without privileges, runs its tests, and starts it as the service workbond-node.', 'Your chain nodes’ RPC settings are stored on each server, readable only by the node’s user.'], 'Deploy', false]); };
  const rows = S.db.hosts.map((x) => {
    const s = st.status[x.id]; const n = node(x.id); const worst = s?.problems?.[0]?.[0];
    const state = !s ? ['', 'Not deployed'] : !s.installed ? ['', s.failed ? `No answer: ${s.failed}` : 'Not deployed'] : s.unreachable ? ['failed', 'Unreachable'] : !s.service?.active ? ['failed', 'Stopped'] : !s.answering ? ['failed', 'Not answering'] : worst === 2 ? ['failed', 'Needs attention'] : worst === 1 ? ['running', 'Running'] : ['ok', 'Healthy'];
    const chains = (s?.chains || []).filter((c) => c.run).map((c) => `${c.unit || c.id}${c.error ? ' !' : c.synced ? '' : ' …'}`).join(' ');
    return h('tr', null,
      h('td', null, h('input', { type: 'checkbox', 'aria-label': `Select ${x.name}`, checked: WB.sel.has(x.id), onchange: (e) => { if (e.target.checked) WB.sel.add(x.id); else WB.sel.delete(x.id); render(); } })),
      h('td', null, h('b', null, x.name), h('div', { cls: 'soft small' }, x.host)),
      h('td', null, lamp(state[0]), ' ', state[1], s?.installed && h('div', { cls: 'soft small' }, [s.version && `v${s.version}`, s.answering && `block ${Number(s.height || 0).toLocaleString()}`, s.answering && plural(s.peers || 0, 'peer'), s.answering && `weight ${s.weight || 0}`, chains].filter(Boolean).join(', '))),
      h('td', null, check('', n.mine, (v) => put(x.id, { mine: v }), { 'aria-label': `Mine on ${x.name}` })),
      h('td', null, h('span', { cls: 'row' }, check('', n.api, (v) => put(x.id, { api: v }), { 'aria-label': `Website on ${x.name}` }), n.api && small(n.apiPort, (v) => put(x.id, { apiPort: v })), n.api && check('open', n.apiLocal === false, (v) => put(x.id, { apiLocal: !v })))),
      h('td', null, h('span', { cls: 'row' }, check('', n.bot, (v) => put(x.id, { bot: v }), { 'aria-label': `Bot API on ${x.name}` }), n.bot && small(n.botPort, (v) => put(x.id, { botPort: v })))),
      h('td', null, small(n.port, (v) => put(x.id, { port: v }))),
      h('td', null, small(n.advertise, (v) => put(x.id, { advertise: v }), '13em', { placeholder: `${x.host}:${n.port}` })),
      h('td', null, (s?.problems || []).length ? h('ul', { cls: 'plain' }, s.problems.slice(0, 4).map((p) => h('li', { cls: p[0] === 2 ? 'bad' : 'soft' }, p[1]))) : s?.installed && s.answering ? h('span', { cls: 'soft' }, 'Nothing') : ''));
  });
  const sel = ids(); const act = (label, action, ask, cls = '') => btn(label, () => workbondDo(action, ids(), {}, ask), cls, { disabled: !sel.length });
  return h('div', { cls: 'page' },
    title('Workbond', btn('Refresh', async () => { await call('workbondRefresh', S.db.hosts.map((x) => x.id)); toast('Refreshed'); }, 'quiet'), btn('Look for a new version', async () => { const v = await call('workbondLatest'); toast(`Newest Workbond: ${v.version} (${v.from === 'release' ? 'latest release' : 'main'})`); }, 'quiet')),
    h('p', { cls: 'soft' }, 'Workbond exchange nodes on the same servers as your Umbra nodes, or on others. Each one needs your own Bitcoin, Litecoin and Ethereum nodes to check with; without them it only relays and validates the ledger.', st.modules ? ' The Wallet RPCs column of the Deploy page installs them.' : '', ' Check lists what a node is still missing, and the address to fund each wallet at.', st.latest ? ` Newest version: ${st.latest.version}.` : ''),
    h('details', { open: !Object.values(st.status).some((s) => s.installed) }, h('summary', null, h('b', null, 'Settings for every server')),
      h('div', { cls: 'grid' }, field('Repository', h('input', { cls: 'mono', value: d.repo, oninput: set('repo') }), 'owner/name on GitHub, with a VERSION file'),
        field('Access token', h('span', { cls: 'row' }, h('input', { type: 'password', cls: 'mono', autocomplete: 'off', spellcheck: 'false', placeholder: st.hasToken ? 'Saved. Type a new one to replace it' : 'Only for a private repository', oninput: (e) => { WB.token = e.target.value.trim(); } }), st.hasToken && btn('Forget', async () => { await call('workbondToken', ''); toast('The token was forgotten here. A server keeps its copy until you run “workbond-fleet deploy --no-token” on it'); }, 'quiet')), 'A GitHub token that may only read this repository (fine-grained, Contents: read-only). Each server keeps a copy that only root can read.'),
        field('Follow', select(d.channel, [['auto', 'Latest release, or main until there is one'], ['release', 'Releases only'], ['main', 'Every change on main']], (v) => { d.channel = v; })), field('Seeds', h('input', { cls: 'mono', value: d.seeds, oninput: set('seeds'), placeholder: 'seed1.example.org:7333, seed2.example.org:7333' }), 'Nodes to dial at start')),
      h('div', { cls: 'grid wide' }, field('network.json', h('textarea', { cls: 'mono', rows: 7, spellcheck: 'false', oninput: set('network') }, d.network || ''), 'The network’s rules, exactly as its owner published them. Empty keeps what each server has.', true), field('chains.json', h('textarea', { cls: 'mono', rows: 7, spellcheck: 'false', oninput: set('chains') }, d.chains || ''), 'Your chain nodes: {"bitcoin": {"driver": "bitcoincore", "rpc_url": "http://127.0.0.1:8332", ...}}. It holds RPC passwords and is saved on this computer and on each server.', true)),
      h('div', { cls: 'grid' }, field('Node flags for every server', h('input', { cls: 'mono', value: d.extra, oninput: set('extra'), placeholder: '--work-bits 6' })), check('Upgrade automatically (each server looks every six hours)', d.auto, (v) => { d.auto = v; }),
        st.modules && check('Use the wallet RPCs on each server (Deploy page, Wallet RPCs column). What you write in chains.json wins for the same coin', d.walletRpcs, (v) => { d.walletRpcs = v; })),
      h('div', { cls: 'row' }, btn('Save settings', saveCommon, 'primary'))),
    S.db.hosts.length ? table(['', 'Server', 'Node', 'Mine', 'Website and explorer', 'Bot API', 'P2P port', 'Address for peers', 'Needs attention'], rows) : empty('Add a server first.', btn('Go to Servers', () => go('servers'), 'primary')),
    h('div', { cls: 'row' }, btn('Deploy', deploy, 'primary', { disabled: !sel.length }),
      act('Upgrade', 'upgrade', ['Upgrade Workbond?', ['The newest version is built and tested beside the running one, then switched in. If the node isn’t healthy within three minutes, the old version is put back.'], 'Upgrade', false]),
      act('Restart', 'restart'), act('Start', 'start'),
      act('Stop', 'stop', ['Stop these nodes?', ['Swaps in flight need the node to finish or refund them. Start it again before their timeouts.'], 'Stop']),
      act('Check', 'doctor', null, 'quiet'), act('Log', 'logs', null, 'quiet'), btn('Back up keys', () => workbondBackup(ids()), 'quiet', { disabled: !sel.length }),
      act('Remove', 'remove', ['Remove Workbond from these servers?', ['The node, its builds and its service are removed. The data folder with its keys and ledger stays on the server.'], 'Remove'], 'quiet bad')),
    wbRunBox());
}
const wbRunBox = () => WB.run && h('div', null, h('div', { cls: 'row' }, btn('Hide this run', () => { WB.run = null; render(); }, 'quiet')), WB.run.el);
