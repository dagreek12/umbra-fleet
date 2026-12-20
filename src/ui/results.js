'use strict';
const WORD = { queued: 'Waiting', running: 'Running', ok: 'Succeeded', failed: 'Failed', unreachable: 'Unreachable', timeout: 'Timed out', cancelled: 'Cancelled', skipped: 'Skipped' };
const BAD = ['failed', 'unreachable', 'timeout'];
const lamp = (s) => h('span', { cls: 'lamp', data: { s: s || '' }, role: 'img', 'aria-label': WORD[s] || 'Not run', title: WORD[s] || '' });
const plain = (t) => t.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[@-Z\\^_=>]/g, '').replace(/\r+\n/g, '\n').replace(/[^\n]*\r(?!\n)/g, '');
// Draws output with basic terminal colours; other control sequences are removed.
function paint(pre, chunks, truncated) {
  const out = []; if (truncated) out.push(h('span', { cls: 'sys' }, 'Earlier output was dropped to stay within the size limit.\n'));
  // Very long output slows the window, so show the end. Copy and export still have all of it.
  let room = 200000; let from = chunks.length; while (from > 0 && room > 0) room -= chunks[--from][1].length;
  if (from > 0) { out.push(h('span', { cls: 'sys' }, 'Only the end is shown here. Copy or export to get everything.\n')); chunks = chunks.slice(from); }
  let bold = false; let fg = '';
  const merged = []; for (const [s, t] of chunks) { if (merged.at(-1)?.[0] === s) merged.at(-1)[1] += t; else merged.push([s, t]); }
  for (const [stream, raw] of merged) {
    const t = raw.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-ln-~]/g, '').replace(/\x1b[@-Z\\^_=>]/g, '').replace(/\r+\n/g, '\n').replace(/[^\n]*\r(?!\n)/g, '');
    let at = 0; const emit = (x) => { if (x) { const c = [stream !== 'out' && stream, bold && 'a1', fg].filter(Boolean).join(' '); out.push(c ? h('span', { cls: c }, x) : x); } };
    for (const m of t.matchAll(/\x1b\[([\d;]*)m/g)) { emit(t.slice(at, m.index)); at = m.index + m[0].length; const cs = (m[1] || '0').split(';').map(Number); for (let i = 0; i < cs.length; i++) { const c = cs[i]; if (c === 38 || c === 48) { i += cs[i + 1] === 5 ? 2 : 4; continue; } if (c === 0) { bold = false; fg = ''; } else if (c === 1) bold = true; else if (c === 22) bold = false; else if (c === 39) fg = ''; else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) fg = 'f' + c; } }
    emit(t.slice(at));
  }
  const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 12;
  fill(pre, out.length ? out : h('span', { cls: 'sys' }, 'No output'));
  if (stick) pre.scrollTop = pre.scrollHeight;
}
const progressText = (p) => { const v = p.ms > 500 ? p.sent / (p.ms / 1000) : 0; return p.sent >= p.total ? 'Checking and putting files in place' : `${fileSize(p.sent)} of ${fileSize(p.total)}${v ? `, ${fileSize(v)}/s, ${took(Math.round((p.total - p.sent) / v) * 1000)} left` : ''}`; };
// Live or finished run. Returns { el, host(), output(), status() }.
function resultsView(run, { onRerun } = {}) {
  const hosts = new Map(run.hosts.map((x) => [x.hostId, { chunks: [], ...x }]));
  const open = new Set(hosts.size <= 3 ? hosts.keys() : []); let filter = ''; let grouped = false; let compare = false; let term = ''; let info = run; let touched = false;
  const advice = h('div'); const head = h('div', { cls: 'row' }); const bar = h('div', { cls: 'bar' }); const list = h('div'); const chips = h('div', { cls: 'row' }); const rows = new Map(); const dirty = new Set(); let frame = 0;
  const text = (x) => x.chunks.map((c) => c[1]).join(''); const all = () => [...hosts.values()];
  const count = (s) => all().filter((x) => x.state === s).length; const over = () => !!info.endedAt; const live = run.job?.type === 'live';
  const shown = (x) => (!filter || (filter === 'bad' ? BAD.includes(x.state) : x.state === filter)) && (!term || (x.name + '\n' + plain(text(x))).toLowerCase().includes(term));
  const lastLine = (x) => (x.state === 'running' && x.progress?.total ? progressText(x.progress) : '') || (x.state !== 'ok' && x.message) || x.summary || plain(x.chunks.slice(-3).map((c) => c[1]).join('')).trimEnd().split('\n').at(-1).slice(0, 300);
  function drawHead() {
    const n = hosts.size; const ok = count('ok'); const bad = BAD.reduce((a, s) => a + count(s), 0); const off = count('cancelled') + count('skipped');
    bar.replaceChildren(...[['ok', ok], ['bad', bad], ['off', off]].map(([c, v]) => { const i = h('i', { cls: c }); i.style.width = (v / n) * 100 + '%'; return i; }));
    fill(head, h('h2', null, info.title || 'Results'), h('span', { cls: 'soft' }, over() && live ? `Ended after ${took(info.endedAt - info.startedAt)}` : over() ? `${ok} of ${n} succeeded in ${took(info.endedAt - info.startedAt)}` : info.paused ? `Paused, ${ok + bad + off} of ${n} done` : `${ok + bad + off} of ${n} done`), info.stopped && info.stopped !== 'Cancelled' && h('span', { cls: 'bad' }, info.stopped),
      h('span', { cls: 'right row' }, !over() && !live && btn(info.paused ? 'Resume' : 'Pause', () => call('pauseRun', run.runId, !info.paused)), !over() && btn(live ? 'Disconnect all' : 'Cancel run', () => call('cancelRun', run.runId), 'danger'),
        over() && onRerun && bad + off > 0 && btn(`Run again on ${plural(bad + off, 'server')}`, () => onRerun(run, all().filter((x) => x.state !== 'ok').map((x) => x.hostId))),
        over() && onRerun && btn('Run again', () => onRerun(run, [...hosts.keys()])),
        over() && select('', [['', 'Export'], ['txt', 'Text'], ['csv', 'CSV'], ['json', 'JSON'], ['folder', 'One file per server']], (v) => { if (v) (v === 'folder' ? call('exportRunFolder', run.id || run.runId) : call('exportRun', run.id || run.runId, v)).then((p) => p && toast(`Saved to ${p}`)).catch(fail); drawHead(); }, { 'aria-label': 'Export results' })));
    const chip = (v, l) => h('button', { type: 'button', cls: 'chip', 'aria-pressed': String(filter === v), onclick: () => { filter = filter === v ? '' : v; drawChips(); drawList(); } }, l);
    drawChips = () => fill(chips, Object.keys(WORD).filter(count).map((s) => chip(s, `${WORD[s]} ${count(s)}`)), h('span', { cls: 'right row' }, search, !grouped && btn(open.size ? 'Close all' : 'Open all', () => { touched = true; if (open.size) open.clear(); else all().filter(shown).forEach((x) => open.add(x.hostId)); drawChips(); drawList(); }, 'quiet'), check('Group matching output', grouped, (v) => { grouped = v; drawChips(); drawList(); }), grouped && check('Show only differences', compare, (v) => { compare = v; drawList(); }))); drawChips();
  }
  let drawChips = () => {}; const search = h('input', { type: 'search', placeholder: 'Search output', 'aria-label': 'Search output', oninput: (e) => { term = e.target.value.toLowerCase(); drawList(); } });
  function drawRow(x) {
    let r = rows.get(x.hostId); if (!r) return;
    r.lamp.dataset.s = x.state; r.lamp.setAttribute('aria-label', WORD[x.state]); r.last.textContent = lastLine(x); r.last.classList.toggle('bad', BAD.includes(x.state)); const pr = x.state === 'running' && x.progress?.total ? x.progress.sent / x.progress.total : 0; r.meter.hidden = !pr; r.meter.firstChild.style.width = pr * 100 + '%'; r.time.textContent = pr ? Math.floor(pr * 100) + '%' : took(x.duration) + (x.attempts > 1 ? `, ${x.attempts} tries` : '');
    const isOpen = open.has(x.hostId); r.button.setAttribute('aria-expanded', isOpen); r.detail.hidden = !isOpen; if (isOpen) { paint(r.pre, x.chunks, x.truncated); r.stop.hidden = over() || !['queued', 'running'].includes(x.state); }
  }
  function makeRow(x) {
    const r = { lamp: lamp(x.state), last: h('span', { cls: 'last mono soft' }), time: h('span', { cls: 'soft small' }), meter: h('div', { cls: 'bar', hidden: true }, h('i', { cls: 'ok' })), pre: h('pre', { cls: 'out', tabindex: 0, 'aria-label': `Output from ${x.name}` }) };
    r.stop = btn('Cancel this server', () => call('cancelRun', run.runId, [x.hostId]), 'quiet');
    r.detail = h('div', null, r.pre, h('div', { cls: 'row' }, r.stop, btn('Copy output', () => navigator.clipboard.writeText(plain(text(x))).then(() => toast('Output copied')), 'quiet'), x.commandLine && btn('Show SSH command', () => dialog({ title: x.name, body: h('pre', { cls: 'out' }, x.commandLine), ok: '', cancel: 'Close' }), 'quiet')));
    r.button = h('button', { type: 'button', onclick: () => { touched = true; if (!open.delete(x.hostId)) open.add(x.hostId); drawRow(x); drawChips(); } }, r.lamp, h('b', null, x.name), r.last, r.time);
    rows.set(x.hostId, r); return h('div', { cls: 'res' }, r.button, r.meter, r.detail);
  }
  function drawList() {
    rows.clear(); const xs = all().filter(shown);
    if (!grouped) { fill(list, xs.map(makeRow), !xs.length && h('p', { cls: 'soft' }, 'No servers match.')); xs.forEach(drawRow); return; }
    const g = new Map(); for (const x of xs) { const k = x.state + '\0' + plain(text(x)).trim(); if (!g.has(k)) g.set(k, []); g.get(k).push(x); }
    const groups = [...g.values()].sort((a, b) => b.length - a.length); const ref = compare && (groups.find((m) => m[0].state === 'ok') || groups[0]);
    fill(list, groups.map((m) => { const pre = h('pre', { cls: 'out' }); const d = ref && m !== ref ? diffLines(plain(text(ref[0])).trim(), plain(text(m[0])).trim()) : null; if (d) fill(pre, h('span', { cls: 'sys' }, 'Compared with the most common output\n'), d.map(([k, l]) => h('span', { cls: { '-': 'gone', '+': 'new' }[k] || '' }, `${k} ${l}\n`))); else paint(pre, m[0].chunks, m[0].truncated); return h('div', { cls: 'res' }, h('div', { cls: 'row' }, lamp(m[0].state), h('b', null, plural(m.length, 'server')), m.map((x) => h('span', { cls: 'chip' }, x.name))), pre); }));
  }
  const later = (id) => { dirty.add(id); frame ||= setTimeout(() => { frame = 0; const ids = [...dirty]; dirty.clear(); drawHeadSoon(); if (grouped || filter || term) drawList(); else ids.forEach((i) => drawRow(hosts.get(i))); }, 80); };
  // One suggestion box per kind of problem, naming the servers it happened on.
  const drawAdvice = () => { const g = new Map(); for (const x of all().filter((y) => BAD.includes(y.state))) { const t = plain(text(x)); const a = adviceFor((x.message || '') + '\n' + t.slice(-1500), x.hostId) || adviceFor(t.slice(-6000), x.hostId); if (!a) continue; if (!g.has(a.key)) g.set(a.key, { a, ids: [], names: [] }); g.get(a.key).ids.push(x.hostId); g.get(a.key).names.push(x.name); } fill(advice, [...g.values()].map((v) => adviceBox(v.a, { ids: v.ids, names: v.names, job: run.job, retry: onRerun && over() ? (ids) => onRerun(run, ids) : null }))); };
  let headState = ''; const drawHeadSoon = () => { const k = all().map((x) => x.state).join() + info.paused + info.endedAt; if (k !== headState) { headState = k; drawAdvice(); if (!(document.activeElement === search)) drawHead(); else drawHeadKeep(); } }; const drawHeadKeep = () => { drawHead(); search.focus(); };
  const input = h('input', { cls: 'grow mono', placeholder: live ? 'Type a command and press Enter to send it to every connected server' : 'Send a line to running servers', 'aria-label': 'Send input' }); const past = []; let pos = 0;
  const send = (t) => call('sendInput', run.runId, t).catch(fail);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { send(input.value + '\n'); past.push(input.value); pos = past.length; input.value = ''; } else if (e.key === 'ArrowUp' && pos > 0) { input.value = past[--pos]; e.preventDefault(); } else if (e.key === 'ArrowDown') { pos = Math.min(past.length, pos + 1); input.value = past[pos] || ''; } });
  const inputRow = (live || run.job?.keepInput) && !over() ? h('div', { cls: 'row' }, input, live && btn('Ctrl+C', () => send('\x03'), '', { title: 'Interrupt what is running' }), btn('End input', () => (live ? send('\x04') : call('closeInput', run.runId)))) : null;
  const el = h('section', { cls: 'results', 'aria-label': 'Results' }, head, bar, advice, chips, inputRow, list); drawHead(); drawList(); drawAdvice();
  return { el, over, runId: run.runId, state: (id) => hosts.get(id)?.state, hosts,
    host(p) { const x = hosts.get(p.hostId); if (!x) return; Object.assign(x, p); if (!touched && BAD.includes(p.state) && open.size < 5) open.add(p.hostId); later(p.hostId); },
    output(o) { const x = hosts.get(o.hostId); const l = x.chunks.at(-1); if (l && l[0] === o.stream && l[1].length < 8192) l[1] += o.data; else x.chunks.push([o.stream, o.data]); x.size = (x.size || 0) + o.data.length; const cap = (S.db.settings.maxOutputKB || 1024) * 1024; while (x.size > cap && x.chunks.length > 1) { x.size -= x.chunks.shift()[1].length; x.truncated = true; } later(o.hostId); },
    status(s) { info = { ...info, ...s }; headState = ''; if (info.endedAt && inputRow) inputRow.hidden = true; drawHeadSoon(); if (info.endedAt) drawList(); } };
}
