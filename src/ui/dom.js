'use strict';
// Small helpers. All text goes in as text nodes, so server output can never become markup.
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'open' || k === 'indeterminate') e[k] = v;
    else if (k === 'data') Object.assign(e.dataset, v);
    else e.setAttribute(k === 'cls' ? 'class' : k, v === true ? '' : v);
  }
  add(e, kids);
  if (tag === 'select' && props && 'value' in props) e.value = props.value;
  return e;
}
function add(e, kids) { for (const k of kids.flat(9)) if (k !== null && k !== undefined && k !== false) e.append(k); return e; }
const fill = (e, ...kids) => { e.replaceChildren(); return add(e, kids); };
const btn = (label, onclick, cls = '', props = {}) => h('button', { type: 'button', cls: 'btn ' + cls, onclick: (ev) => Promise.resolve(onclick(ev)).catch(fail), ...props }, label);
const field = (label, control, hint, wide) => h('label', { cls: 'field' + (wide ? ' wide' : '') }, h('span', null, label), control, hint && h('small', { cls: 'soft' }, hint));
const check = (label, checked, onchange, props) => h('label', { cls: 'check' }, h('input', { type: 'checkbox', checked: !!checked, onchange: (e) => onchange?.(e.target.checked), ...props }), label);
const select = (value, options, onchange, props) => h('select', { ...props, value, onchange: (e) => onchange?.(e.target.value) }, options.map((o) => { const [v, l] = Array.isArray(o) ? o : [o, o]; return h('option', { value: v }, l); }));
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
function toast(text, bad, extra) { const t = h('div', { cls: 'toast' + (bad ? ' bad' : '') }, text, extra && h('div', null, extra)); document.getElementById('toasts').append(t); setTimeout(() => t.remove(), extra ? 20000 : bad ? 9000 : 4000); }
function fail(e) { if (!e) return; const m = e.message || String(e); const a = adviceFor(m); toast(m, true, a && btn('What to do', () => { dialog({ title: 'What to do', narrow: true, ok: '', cancel: 'Close', body: adviceBox(a) }); }, 'quiet')); }
// ---- what to do about an error: the reason, steps, commands to copy and buttons that fix it
const hostCtx = (id) => { const x = S.db?.hosts.find((y) => y.id === id); return x ? { user: x.user, port: x.port, auth: x.auth } : {}; };
const adviceFor = (text, id) => (window.ADVICE ? window.ADVICE.advise(text, id ? hostCtx(id) : {}) : null);
const listNames = (n) => `${n.slice(0, 5).join(', ')}${n.length > 5 ? ` and ${n.length - 5} more` : ''}`;
// o: { ids, names, retry(ids), job }
function adviceBox(a, o = {}) {
  const ids = o.ids || []; const acts = a.actions.map((k) => adviceAction(k, ids, o)).filter(Boolean);
  return h('div', { cls: 'advice', role: 'note' }, h('div', null, h('b', null, a.title), o.names?.length > 0 && h('span', { cls: 'soft' }, ` on ${listNames(o.names)}`)), h('p', null, a.why),
    a.steps.length > 1 ? h('ol', null, a.steps.map((s) => h('li', null, s))) : a.steps.length > 0 && h('p', null, a.steps[0]),
    a.cmds.map((c) => h('div', { cls: 'cmd row' }, h('code', { cls: 'mono grow' }, c), btn('Copy', () => navigator.clipboard.writeText(c).then(() => toast('Copied')), 'quiet'))), acts.length > 0 && h('div', { cls: 'row' }, acts));
}
async function askSecretFor(ids, kind, retry) {
  const p = h('input', { type: 'password', autocomplete: 'off' }); const word = { password: 'Password', sudo: 'sudo password', passphrase: 'Key passphrase' }[kind]; const names = ids.map((i) => S.db.hosts.find((x) => x.id === i)?.name).filter(Boolean);
  if (!(await dialog({ title: `${word} for ${listNames(names)}`, narrow: true, ok: retry ? 'Save and try again' : 'Save', body: [field(word, p, ids.length > 1 ? 'Saved for each of these servers' : 'Saved for this server, encrypted'), kind === 'password' && h('p', { cls: 'soft small' }, 'Umbra Fleet tries a new password once. If the server refuses it too, it stops, so the server doesn’t block your computer.')], onok: async () => { if (!p.value) throw new Error('Type it first'); for (const id of ids) await call('setSecret', id, kind, p.value); } }))) return;
  toast('Saved'); if (retry) await retry(ids);
}
function adviceAction(k, ids, o) {
  const one = ids.length === 1 ? S.db.hosts.find((x) => x.id === ids[0]) : null;
  switch (k) {
    case 'password': return ids.length > 0 && btn('Enter the password again', () => askSecretFor(ids, 'password', o.retry), 'primary');
    case 'sudo': return ids.length > 0 && btn('Enter the sudo password', () => askSecretFor(ids, 'sudo', o.retry), 'primary');
    case 'passphrase': return ids.length > 0 && btn('Enter the key passphrase', () => askSecretFor(ids, 'passphrase', o.retry), 'primary');
    case 'hostkeys': return ids.length > 0 && btn('Check host keys', () => hostKeys(ids), 'primary');
    case 'edit': return one ? btn('Edit server', () => editServer(one)) : btn('Open Servers', () => go('servers'));
    case 'use-password': return ids.length > 0 && ids.some((i) => S.db.hosts.find((x) => x.id === i)?.auth !== 'password') && btn('Sign in with a password only', async () => { await call('updateHosts', ids, { auth: 'password' }); await askSecretFor(ids, 'password', o.retry); });
    case 'terminal': return one && btn('Open a terminal', () => call('openTerminal', one.id));
    case 'retry': return o.retry && ids.length > 0 && btn('Try again', () => o.retry(ids));
    case 'force': return o.job?.type === 'umbra' && ids.length > 0 && btn('Run with Force', () => umbraDo(o.job.action, ids, { force: true, amount: o.job.amount }, ['Run with Force?', 'This skips the check that keeps enough validators signing. The network can stall until others come back.', 'Run with Force']), 'danger');
    case 'log': return ids.length > 0 && typeof logs === 'function' && btn('Open the log', () => logs(ids));
    case 'deploy-page': return btn('Go to Deploy', () => go('deploy'));
    case 'staking-page': return btn('Go to Staking', () => go('staking'));
    case 'stop-old': return ids.length > 0 && btn('Turn it off anyway', () => umbraDo('deploy', ids, { stopOld: true }, ['Turn off the node that is already there?', 'Only if it has no coins staked: a validator that stops is jailed and loses part of its stake. Its wallet and data are left where they are, and a new node with a new wallet is set up.', 'Turn it off and deploy']), 'danger');
  }
  return null;
}
async function call(method, ...args) { const r = await window.fleet.call(method, ...args); if (r.error) throw new Error(r.error); return r.value; }
// Opens a dialog. `onok` may throw to keep it open with the message shown.
function dialog({ title, body, ok = 'Save', okClass = 'primary', onok, narrow, extra, cancel = 'Cancel' }) {
  return new Promise((resolve) => {
    const err = h('span', { cls: 'bad grow', role: 'alert' });
    const d = h('dialog', { cls: narrow ? 'narrow' : '', 'aria-label': title }, h('header', null, h('h1', null, title)), h('div', { cls: 'body' }, body),
      h('footer', null, err, extra, cancel && btn(cancel, () => close(false)), ok && btn(ok, async (ev) => { const b = ev.currentTarget; b.disabled = true; err.textContent = ''; try { const v = await onok?.(); close(v === undefined ? true : v); } catch (e) { err.textContent = e.message; } finally { b.disabled = false; } }, okClass)));
    let result = false; const close = (v) => { result = v; d.close(); };
    d.addEventListener('close', () => { d.remove(); resolve(result); });
    document.body.append(d); d.showModal();
  });
}
const confirmBox = (title, text, ok, danger = true) => dialog({ title, body: [].concat(text).map((t) => (t instanceof Node ? t : h('p', null, t))), ok, okClass: danger ? 'danger' : 'primary', narrow: true });
const when = (t) => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const took = (ms) => (ms === undefined || ms === null ? '' : ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);
const varsText = (v) => Object.entries(v || {}).map(([k, x]) => `${k}=${x}`).join('\n');
const parseVars = (t) => Object.fromEntries(t.split('\n').filter((l) => l.trim()).map((l) => { const i = l.indexOf('='); if (i < 1) throw new Error(`Write variables as name=value. Can't read "${l}".`); return [l.slice(0, i).trim(), l.slice(i + 1)]; }));
const empty = (text, ...actions) => h('div', { cls: 'empty' }, h('p', null, text), h('div', { cls: 'row' }, actions));
