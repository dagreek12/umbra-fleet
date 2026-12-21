'use strict';
const { advise } = require('./advice');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { EventEmitter } = require('events');
const fs = require('fs');
const { READY, WIN, printable } = require('./args');

const NET_ERROR = /(^|\n)(ssh|kex_exchange_identification|client_loop|banner exchange|Connection (closed|reset|timed out)|Host key verification failed|.*Permission denied \(|.*Too many authentication failures|lost connection|Unable to negotiate|@@@@)/i;

function killTree(child, signal) {
  try { if (!WIN && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { try { child.kill(signal); } catch {} }
}

// Runs one process. Returns { promise, kill, write }.
function runProcess(spec, { onData, timeout }) {
  let child; let timedOut = false; let killed = false; let lastData = Date.now(); let timer; let hard;
  const promise = new Promise((resolve) => {
    try {
      if (spec.mkdir) fs.mkdirSync(spec.mkdir, { recursive: true });
      child = spawn(spec.file, spec.args, { env: spec.env, detached: !WIN, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { resolve({ code: null, error: e.message }); return; }
    let done = false; let feedError = '';
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(hard); child.stdout?.destroy(); child.stderr?.destroy(); resolve({ ...r, ...(feedError ? { error: feedError } : {}), timedOut, killed }); };
    child.stdin.on('error', () => {}); // server closed first: not an error of ours
    const afterReady = () => {
      if (spec.feed) { spec.feed(child.stdin).then(() => child.stdin.end(), (e) => { if (!e.closed && !done) { feedError = e.message; stop(); } }); return; }
      if (spec.stdin) child.stdin.write(spec.stdin.endsWith('\n') ? spec.stdin : spec.stdin + '\n');
      if (!spec.keepInput) child.stdin.end();
    };
    let waiting = !!spec.sudoPassword; let held = '';
    const pipe = (stream, name) => {
      const dec = new StringDecoder('utf8');
      const push = (text) => {
        lastData = Date.now();
        if (waiting && name === 'out') {
          held += text;
          const i = held.indexOf(READY);
          if (i < 0) return;
          waiting = false;
          text = held.slice(0, i) + held.slice(i + READY.length); held = '';
          child.stdin.write(spec.sudoPassword + '\n');
          afterReady();
        }
        if (text) onData(name, text);
      };
      stream.on('data', (b) => push(dec.write(b)));
      stream.on('end', () => { const t = dec.end(); if (t) push(t); if (waiting && held) { onData(name, held); held = ''; } });
    };
    pipe(child.stdout, 'out'); pipe(child.stderr, 'err');
    if (!waiting) afterReady();
    child.on('error', (e) => finish({ code: null, error: e.code === 'ENOENT' ? `"${spec.file}" was not found on this computer. Install it or set its location in Settings.` : e.message }));
    child.on('close', (code, signal) => finish({ code, signal }));
    // A shared-connection master can hold our pipes open after ssh itself exits.
    child.on('exit', (code, signal) => {
      const poll = () => { if (done) return; if (Date.now() - lastData > 600) finish({ code, signal }); else setTimeout(poll, 150); };
      setTimeout(poll, 600);
    });
    const arm = () => { clearTimeout(timer); if (timeout > 0 && !done) timer = setTimeout(() => { timedOut = true; stop(); }, timeout * 1000); };
    arm(); if (spec.feed) spec.alive = arm; // uploads time out only when nothing moves
  });
  const stop = () => { if (!child) return; killTree(child, 'SIGTERM'); hard = setTimeout(() => killTree(child, 'SIGKILL'), 2500); };
  return { promise, kill: () => { killed = true; stop(); }, write: (t) => { if (child?.stdin.writable) child.stdin.write(t); }, end: () => child?.stdin.end() };
}

const parseCodes = (s) => new Set(String(s || '0').split(/[\s,]+/).filter(Boolean).map(Number));

class BatchRun extends EventEmitter {
  constructor({ id, job, hosts, buildSpec, maxOutput = 1048576 }) {
    super();
    Object.assign(this, { id, job, hosts, buildSpec, maxOutput });
    this.active = new Map(); this.stopping = null; this.paused = false; this.wakers = new Set(); this.failures = 0;
    this.results = new Map(hosts.map((h) => [h.id, { hostId: h.id, name: h.name, host: h.host, state: 'queued', attempts: 0, chunks: [], size: 0 }]));
    this.startedAt = Date.now();
  }
  update(r, patch) {
    Object.assign(r, patch);
    const { chunks, size, told, ...pub } = r;
    this.emit('host', { runId: this.id, ...pub });
  }
  append(r, stream, data) {
    const last = r.chunks.at(-1);
    if (last && last[0] === stream && last[1].length < 8192) last[1] += data; else r.chunks.push([stream, data]);
    r.size += data.length;
    while (r.size > this.maxOutput && r.chunks.length) {
      const over = r.size - this.maxOutput; const c = r.chunks[0];
      if (c[1].length <= over) { r.chunks.shift(); r.size -= c[1].length; } else { c[1] = c[1].slice(over); r.size -= over; }
      r.truncated = true;
    }
    this.emit('output', { runId: this.id, hostId: r.hostId, stream, data });
  }
  // Only a stop, or cancelling that very server, ends a wait early.
  sleep(ms, hostId) {
    if (ms <= 0 || this.stopping) return Promise.resolve();
    return new Promise((res) => { const t = setTimeout(wake, ms); const self = this; function wake() { clearTimeout(t); self.wakers.delete(wake); res(); } wake.hostId = hostId; this.wakers.add(wake); });
  }
  async gate() { while (this.paused && !this.stopping) await this.sleep(1e8, 'gate'); }
  wake(id) { for (const w of [...this.wakers]) if (id === undefined || w.hostId === id) w(); }
  pause(on) { this.paused = on; if (!on) this.wake('gate'); this.emit('status', this.summary()); }
  stop(reason = 'Cancelled') { if (this.stopping) return; this.stopping = reason; this.wake(); }
  cancel(hostIds) {
    if (!hostIds) { this.stop('Cancelled'); this.cancelled = true; for (const p of this.active.values()) p.kill(); return; }
    for (const id of hostIds) {
      const r = this.results.get(id);
      if (!r) continue;
      r.cancelled = true;
      if (this.active.has(id)) this.active.get(id).kill();
      else if (r.state === 'queued') this.update(r, { state: 'cancelled', message: 'Cancelled' });
      this.wake(id);
    }
  }
  input(text, hostIds) { for (const [id, p] of this.active) if (!hostIds || hostIds.includes(id)) p.write(text); }
  closeInput() { for (const p of this.active.values()) p.end(); }
  limitReached() {
    const s = this.job.strategy || {}; const n = +s.stopAfter || 0;
    if (!n) return false;
    return s.stopUnit === 'percent' ? (this.failures / this.hosts.length) * 100 >= n : this.failures >= n;
  }
  async start() {
    const s = this.job.strategy || {};
    let order = [...this.hosts];
    if (s.order === 'reverse') order.reverse();
    if (s.order === 'random') for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const index = new Map(this.hosts.map((h, i) => [h.id, i]));
    const canary = Math.min(Math.max(0, +s.canary || 0), order.length);
    const size = +s.batchSize || order.length;
    const waves = canary ? [order.slice(0, canary)] : [];
    for (let i = canary; i < order.length; i += size) waves.push(order.slice(i, i + size));
    for (let w = 0; w < waves.length && !this.stopping; w++) {
      if (w) await this.sleep((+s.batchPause || 0) * 1000);
      const queue = [...waves[w]]; let nextStart = 0;
      const worker = async () => {
        for (;;) {
          await this.gate();
          if (this.stopping) return;
          if (s.stagger > 0 && queue.length) { const at = Math.max(Date.now(), nextStart); nextStart = at + s.stagger * 1000; await this.sleep(at - Date.now()); await this.gate(); if (this.stopping) return; }
          const h = queue.shift();
          if (!h) return;
          const r = this.results.get(h.id);
          if (r.cancelled) continue;
          await this.one(h, r, index.get(h.id));
          if (['failed', 'unreachable', 'timeout'].includes(r.state)) { this.failures++; if (queue.length + waves.slice(w + 1).flat().length && this.limitReached()) this.stop(+(this.job.strategy || {}).stopAfter === 1 ? 'Stopped because a server failed. The rest were not touched, so the same problem can’t reach them. Fix it, then run again for the rest.' : 'Stopped: as many servers failed as this run allows. The rest were not touched.'); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(Math.max(1, +s.concurrency || 10), queue.length) }, worker));
      if (w === 0 && canary && this.failures && waves.length > 1) this.stop('Stopped because a trial server failed');
      this.emit('status', this.summary());
    }
    for (const r of this.results.values()) if (r.state === 'queued') this.update(r, { state: this.cancelled ? 'cancelled' : 'skipped', message: this.stopping || 'Skipped' });
    this.endedAt = Date.now();
    this.emit('done', this.summary());
    return this;
  }
  async one(host, r, index) {
    const job = this.job; const ok = parseCodes(job.okCodes); const tries = 1 + Math.max(0, +job.retries || 0);
    this.update(r, { state: 'running', startedAt: Date.now() });
    for (let n = 1; n <= tries; n++) {
      r.attempts = n;
      let spec;
      let early = null; r.summary = ''; r.progress = null;
      const hooks = { track: (p) => (p ? this.active.set(host.id, p) : this.active.delete(host.id)), say: (t, s = 'out') => this.append(r, s, t), progress: (sent, total) => { const now = Date.now(); if (now - (r.told || 0) > 250 || sent === total) { r.told = now; this.update(r, { progress: { sent, total, ms: now - r.startedAt } }); } } };
      try { spec = await this.buildSpec(host, index, hooks); } catch (e) { this.active.delete(host.id); early = { state: e.state || 'failed', message: e.message }; this.append(r, 'err', e.message + '\n'); if (!e.state) { this.update(r, { ...early, endedAt: Date.now(), duration: Date.now() - r.startedAt }); return; } }
      if (spec && !spec.finished) r.commandLine = printable(spec);
      if (r.cancelled || this.cancelled) { this.update(r, { state: 'cancelled', message: 'Cancelled', endedAt: Date.now() }); return; }
      let x = {}; let errTail = ''; let state; let message = '';
      if (early) ({ state, message } = early);
      else if (spec.finished) { state = 'ok'; x.code = 0; r.summary = spec.finished; }
      else {
      const p = runProcess(spec, { timeout: job.type === 'live' ? 0 : +job.timeout || 0, onData: (s, d) => { if (s === 'err') errTail = (errTail + d).slice(-4000); if (spec.mapOut && s === 'out') d = spec.mapOut.push(d); if (d) this.append(r, s, d); } });
      this.active.set(host.id, p);
      x = await p.promise; const tail = spec.mapOut?.flush(); if (tail) this.append(r, 'out', tail);
      this.active.delete(host.id);
      const isSsh = !['upload', 'download'].includes(job.type);
      if (x.killed) { state = 'cancelled'; message = 'Cancelled'; }
      else if (x.timedOut) { state = 'timeout'; message = job.type === 'files' ? `Nothing moved for ${job.timeout} s` : `Timed out after ${job.timeout} s`; }
      else if (x.error) { state = 'failed'; message = x.error; this.append(r, 'err', x.error + '\n'); }
      else if (x.code !== null && ok.has(x.code)) state = 'ok';
      else if ((isSsh && x.code === 255) || (!isSsh && NET_ERROR.test(errTail))) {
        state = 'unreachable'; message = errTail.trim().split('\n').at(-1)?.trim() || 'Connection failed';
      } else { state = 'failed'; message = x.code === null ? `Ended by ${x.signal}` : `Exit code ${x.code}`; }
      if (spec.conclude && ['ok', 'failed'].includes(state) && !x.error) { const c = spec.conclude(x, errTail); r.summary = c.summary || ''; if (state === 'failed') message = c.message || message; }
      }
      // A refused sign-in or changed host key fails the same way every time, and each try can count
      // towards the server blocking this computer, so those are never tried again.
      const again = n < tries && !this.stopping && !r.cancelled && ((state === 'unreachable' && !advise(errTail)?.fatal) || (job.retryOn === 'any' && ['failed', 'timeout'].includes(state)));
      if (again) {
        this.append(r, 'sys', `Attempt ${n} of ${tries}: ${message}. Trying again.\n`);
        await this.sleep((+job.retryDelay || 0) * 1000, host.id); await this.gate();
        if (!r.cancelled && !this.stopping) continue;
        if (r.cancelled || this.cancelled) { state = 'cancelled'; message = 'Cancelled'; }
      }
      this.update(r, { state, message, code: x.code, endedAt: Date.now(), duration: Date.now() - r.startedAt });
      return;
    }
  }
  summary() {
    const counts = {};
    for (const r of this.results.values()) counts[r.state] = (counts[r.state] || 0) + 1;
    return { runId: this.id, title: this.title, startedAt: this.startedAt, endedAt: this.endedAt, paused: this.paused, stopped: this.stopping, counts, total: this.hosts.length };
  }
}
module.exports = { BatchRun, runProcess };
