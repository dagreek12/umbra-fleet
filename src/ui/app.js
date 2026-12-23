'use strict';
const S = { page: 'nodes', umbra: null, workbond: null, umbraRun: null, sel: new Set(), find: '', job: newJob(), jobName: '', views: new Map(), view: null, scope: '*', past: null, status: {}, busy: false, starting: null };
const PAGES = [['nodes', 'Nodes', nodesPage], ['staking', 'Staking', stakingPage], ['webhosts', 'Webhosts', webhostsPage], ['deploy', 'Deploy', deployPage], ['workbond', 'Workbond', workbondPage], ['run', 'Run', runPage], ['servers', 'Servers', serversPage], ['status', 'Server health', statusPage], ['jobs', 'Saved jobs', jobsPage], ['runbooks', 'Runbooks', runbooksPage], ['schedules', 'Schedules', schedulesPage], ['history', 'History', historyPage], ['tunnels', 'Tunnels', tunnelsPage], ['keys', 'Keys', keysPage], ['options', 'SSH options', optionsPage], ['settings', 'Settings', settingsPage]];
// Tabs for what you watch daily, menus for the rest.
const MENUS = [['Servers', [['servers', 'Addresses, sign-ins and groups'], ['status', 'Load, memory, disks and updates'], ['keys', 'SSH keys, agent and host keys'], ['tunnels', 'Reach private ports']]], ['Commands', [['run', 'Commands, uploads and live sessions'], ['jobs', 'Kept to run again'], ['runbooks', 'Several jobs in order'], ['schedules', 'Run jobs at set times'], ['history', 'Every run and its output']]], ['Workbond', [['workbond', 'Deploy and look after Workbond exchange nodes']]], ['Settings', [['options', 'Every OpenSSH setting'], ['settings', 'Appearance, safety and backup']]]];
const MAIN = ['nodes', 'staking', 'webhosts', 'deploy']; const labelOf = (id) => PAGES.find((p) => p[0] === id)[1]; let menuOpen = null;
const badge = (id) => ({ nodes: badCount() > 0 && h('span', { cls: 'alert', title: 'Nodes that need attention now' }, badCount()), servers: S.db.hosts.length || null, history: S.db.running.length ? `${S.db.running.length} running` : null, tunnels: S.db.tunnels.filter((t) => t.live.state === 'up').length ? `${S.db.tunnels.filter((t) => t.live.state === 'up').length} open` : null }[id]);
const visit = (id) => { menuOpen = null; S.past = null; go(id); };
function drawNav() {
  const nav = document.getElementById('nav'); const held = nav.contains(document.activeElement) ? document.activeElement.dataset.k : null; const key = (k) => ({ data: { k } });
  const menu = ([name, items]) => { const on = items.some(([id]) => id === S.page); const isOpen = menuOpen === name; const toggle = h('button', { type: 'button', cls: 'tab' + (on ? ' on' : ''), 'aria-haspopup': 'true', 'aria-expanded': String(isOpen), ...key(name), onclick: () => { menuOpen = isOpen ? null : name; drawNav(); }, onkeydown: (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); menuOpen = name; drawNav(); nav.querySelector('.menu li button')?.focus(); } } }, on ? `${name}: ${labelOf(S.page)}` : name, name === 'Commands' && S.db.running.length > 0 && h('span', { cls: 'lamp', data: { s: 'running' }, title: 'Something is running' }));
    const list = isOpen && h('ul', { onkeydown: (e) => { const b = [...e.currentTarget.querySelectorAll('button')]; const i = b.indexOf(document.activeElement); if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); b[(i + (e.key === 'ArrowDown' ? 1 : -1) + b.length) % b.length].focus(); } } }, items.map(([id, text]) => h('li', null, h('button', { type: 'button', 'aria-current': S.page === id ? 'page' : null, ...key(id), onclick: () => visit(id) }, h('span', null, labelOf(id)), badge(id) && h('span', { cls: 'soft' }, badge(id)), h('small', null, text))))); return h('div', { cls: 'menu' }, toggle, list); };
  fill(nav, h('button', { type: 'button', cls: 'brand', title: 'Nodes', ...key('brand'), onclick: () => visit('nodes') }, h('img', { src: 'logo.svg', alt: '' }), 'Umbra Fleet'), h('nav', { cls: 'row', 'aria-label': 'Main' }, MAIN.map((id) => h('button', { type: 'button', cls: 'tab', 'aria-current': S.page === id ? 'page' : null, ...key(id), onclick: () => visit(id) }, labelOf(id), badge(id))), h('span', { cls: 'sep' }), MENUS.map(menu)),
    h('div', { cls: 'right' }, h('button', { type: 'button', cls: 'find', 'aria-label': 'Quick search', ...key('find'), onclick: quickSearch }, h('span', null, 'Search'), h('kbd', null, 'Ctrl K')), h('button', { type: 'button', cls: 'theme', title: 'Switch between night and day', 'aria-label': 'Switch between night and day', ...key('theme'), onclick: () => { S.quiet = true; call('saveSettings', { theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'light' : 'dark' }).catch(fail); } }, h('i'))));
  if (held) nav.querySelector(`[data-k="${held}"]`)?.focus();
}
addEventListener('pointerdown', (e) => { if (menuOpen && !e.target.closest('.menu')) { menuOpen = null; drawNav(); } });
const badCount = () => Object.values(S.umbra.status).filter((s) => s.problems?.[0]?.[0] === 2).length;
function render() { drawNav(); const m = document.getElementById('main'); const y = m.scrollTop; const p = S.page; fill(m, PAGES.find((x) => x[0] === p)[2]()); if (S.drawn === p) m.scrollTop = y; else m.scrollTop = 0; S.drawn = p; }
function go(page) { S.page = page; render(); }
let keysOfData = '';
window.fleet.on((name, d) => {
  if (!S.db) return;
  // A run can report before its view exists; keep those messages until it does.
  if (S.starting) { if (name === 'run:host') S.starting.push(['host', d]); else if (name === 'run:output') d.forEach((o) => S.starting.push(['output', o])); else if (name === 'run:status' || name === 'run:done') S.starting.push(['status', d]); }
  if (name === 'data') {
    S.db = d; for (const id of S.sel) if (!d.hosts.some((x) => x.id === id)) S.sel.delete(id);
    // Redraw only when this page shows something that changed, so typing isn't interrupted.
    const k = JSON.stringify({ run: [d.hosts, d.sets], servers: [d.hosts, d.has], jobs: d.jobs, schedules: [d.schedules, d.jobs, d.runbooks], runbooks: [d.runbooks, d.books, d.jobs], status: d.hosts, nodes: d.hosts, staking: d.hosts, webhosts: d.hosts, deploy: d.hosts, workbond: d.hosts, history: [d.history, d.running], tunnels: d.tunnels }[S.page] || 0); const changed = k !== keysOfData || S.drawn !== S.dataPage; keysOfData = k; S.dataPage = S.page;
    if (S.quiet) { S.quiet = false; drawNav(); } else if (changed && !['keys', 'options', 'settings'].includes(S.page) && !(S.page === 'history' && S.past)) render(); else drawNav();
  } else if (name === 'run:host') { S.views.get(d.runId)?.host(d); if (S.view?.runId === d.runId && S.page === 'run') S.panel.update(d.hostId, d.state); }
  else if (name === 'run:output') for (const o of d) S.views.get(o.runId)?.output(o);
  else if (name === 'run:status' || name === 'run:done') { S.views.get(d.runId)?.status(d); if (name === 'run:done' && S.view?.runId !== d.runId) S.views.delete(d.runId); }
  else if (name === 'tunnel') { const t = S.db.tunnels.find((x) => x.id === d.id); if (t) { t.live = d; if (S.page === 'tunnels') render(); else drawNav(); } }
  else if (name === 'status') { S.status = d; if (S.page === 'status') drawStatus(); }
  else if (name === 'umbra') { S.umbra = d; drawNav(); if (UPAGES.includes(S.page)) drawUmbra?.(); }
  else if (name === 'workbond') { S.workbond = d; drawNav(); if (S.page === 'workbond' && !wbTyping()) render(); }
  else if (name === 'runbook') { S.db.books[d.id] = d; if (S.page === 'runbooks') render(); }
  else if (name === 'error') fail(new Error(d));
});
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && menuOpen) { menuOpen = null; drawNav(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && S.db && !document.querySelector('dialog')) { e.preventDefault(); quickSearch(); }
  if (e.altKey && /^[1-4]$/.test(e.key) && !document.querySelector('dialog')) { e.preventDefault(); visit(MAIN[e.key - 1]); }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && S.page === 'run' && S.sel.size && !document.querySelector('dialog')) { e.preventDefault(); S.start().catch(fail); } });
for (const n of ['dragover', 'drop']) addEventListener(n, (e) => { if (!e.target.closest?.('textarea')) e.preventDefault(); });
(async () => {
  [S.db, S.catalog, S.umbra, S.workbond] = await Promise.all([call('getState'), call('getCatalog'), call('umbraState'), call('workbondState')]);
  try { const d = JSON.parse(localStorage.getItem('draft')); S.job = fullJob(d.job); S.sel = new Set(d.sel.filter((i) => S.db.hosts.some((x) => x.id === i))); } catch {}
  if (!S.db.hosts.length) S.page = 'servers'; render(); S.db.notices.forEach((n) => toast(n, true));
})().catch(fail);
