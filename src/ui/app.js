'use strict';
const S = { page: 'nodes', umbra: null, umbraRun: null, sel: new Set(), find: '', job: newJob(), jobName: '', views: new Map(), view: null, scope: '*', past: null, status: {}, busy: false, starting: null };
const PAGES = [['nodes', 'Nodes', nodesPage], ['staking', 'Staking', stakingPage], ['webhosts', 'Webhosts', webhostsPage], ['deploy', 'Deploy', deployPage], ['run', 'Run', runPage], ['servers', 'Servers', serversPage], ['status', 'Server health', statusPage], ['jobs', 'Saved jobs', jobsPage], ['runbooks', 'Runbooks', runbooksPage], ['schedules', 'Schedules', schedulesPage], ['history', 'History', historyPage], ['tunnels', 'Tunnels', tunnelsPage], ['keys', 'Keys', keysPage], ['options', 'SSH options', optionsPage], ['settings', 'Settings', settingsPage]];
const drawNav = () => fill(document.getElementById('nav'), h('strong', null, 'Umbra Fleet'), PAGES.map(([id, label]) => [id === 'run' && h('span', { cls: 'rule' }), id === 'options' && h('span', { cls: 'gap' }), h('button', { type: 'button', 'aria-current': S.page === id ? 'page' : null, onclick: () => { S.past = null; go(id); } }, label, id === 'nodes' && badCount() > 0 && h('span', { cls: 'alert', title: 'Nodes that need attention now' }, badCount()), id === 'servers' && h('span', null, S.db.hosts.length), id === 'history' && S.db.running.length > 0 && h('span', null, S.db.running.length), id === 'tunnels' && S.db.tunnels.some((t) => t.live.state === 'up') && h('span', null, S.db.tunnels.filter((t) => t.live.state === 'up').length))]));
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
    const k = JSON.stringify({ run: [d.hosts, d.sets], servers: [d.hosts, d.has], jobs: d.jobs, schedules: [d.schedules, d.jobs, d.runbooks], runbooks: [d.runbooks, d.books, d.jobs], status: d.hosts, nodes: d.hosts, staking: d.hosts, webhosts: d.hosts, deploy: d.hosts, history: [d.history, d.running], tunnels: d.tunnels }[S.page] || 0); const changed = k !== keysOfData || S.drawn !== S.dataPage; keysOfData = k; S.dataPage = S.page;
    if (S.quiet) { S.quiet = false; drawNav(); } else if (changed && !['keys', 'options', 'settings'].includes(S.page) && !(S.page === 'history' && S.past)) render(); else drawNav();
  } else if (name === 'run:host') { S.views.get(d.runId)?.host(d); if (S.view?.runId === d.runId && S.page === 'run') S.panel.update(d.hostId, d.state); }
  else if (name === 'run:output') for (const o of d) S.views.get(o.runId)?.output(o);
  else if (name === 'run:status' || name === 'run:done') { S.views.get(d.runId)?.status(d); if (name === 'run:done' && S.view?.runId !== d.runId) S.views.delete(d.runId); }
  else if (name === 'tunnel') { const t = S.db.tunnels.find((x) => x.id === d.id); if (t) { t.live = d; if (S.page === 'tunnels') render(); else drawNav(); } }
  else if (name === 'status') { S.status = d; if (S.page === 'status') drawStatus(); }
  else if (name === 'umbra') { S.umbra = d; drawNav(); if (UPAGES.includes(S.page)) drawUmbra?.(); }
  else if (name === 'runbook') { S.db.books[d.id] = d; if (S.page === 'runbooks') render(); }
  else if (name === 'error') toast(d, true);
});
addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && S.page === 'run' && S.sel.size && !document.querySelector('dialog')) { e.preventDefault(); S.start().catch(fail); } });
for (const n of ['dragover', 'drop']) addEventListener(n, (e) => { if (!e.target.closest?.('textarea')) e.preventDefault(); });
(async () => {
  [S.db, S.catalog, S.umbra] = await Promise.all([call('getState'), call('getCatalog'), call('umbraState')]);
  try { const d = JSON.parse(localStorage.getItem('draft')); S.job = fullJob(d.job); S.sel = new Set(d.sel.filter((i) => S.db.hosts.some((x) => x.id === i))); } catch {}
  if (!S.db.hosts.length) S.page = 'servers'; render(); S.db.notices.forEach((n) => toast(n, true));
})().catch(fail);
