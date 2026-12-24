'use strict';
// Everything the window can ask for. No Electron imports here, so it can be tested on its own.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID, createHash } = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const A = require('./args');
const { CATALOG, clean } = require('./options');
const { BatchRun, runProcess } = require('./runner');
const importers = require('./importers');
const cron = require('./cron');
const installAskpass = require('./askpass');
const status = require('./status');
const F = require('./files');
const U = require('./umbra');
const W = require('./workbond');
const backup = require('./backup');
const keystore = require('./keystore'); const { advise } = require('./advice');

const DEFAULTS = {
  hosts: [], groups: {}, options: { ConnectTimeout: '10', ServerAliveInterval: '15', ServerAliveCountMax: '3', StrictHostKeyChecking: 'accept-new' },
  jobs: [], sets: [], schedules: [], tunnels: [], runbooks: [], umbra: { common: {}, nodes: {} }, workbond: { common: {}, nodes: {} },
  settings: { sshPath: '', rsyncPath: '', configFile: '', confirmOver: 20, historyKeep: 200, keepOutput: true, maxOutputKB: 1024, theme: 'dark', look: 0, closeToTray: false, notify: true },
};
const COLLECTIONS = ['hosts', 'jobs', 'sets', 'schedules', 'tunnels', 'runbooks'];
const RISKY = [
  [/\brm\s+(-\w*\s+)*-\w*[rf]/, 'deletes files without asking'], [/\b(mkfs|wipefs|fdisk|parted)\b/, 'changes disks or file systems'], [/\bdd\b.*\bof=/, 'writes directly to a device or file'],
  [/\b(shutdown|reboot|poweroff|halt)\b|\binit\s+[06]\b/, 'restarts or shuts down servers'], [/\bsystemctl\s+(stop|disable|mask)\b/, 'stops services'],
  [/\b(drop|truncate)\s+(database|table|schema)\b/i, 'deletes database data'], [/\b(iptables\s+-F|ufw\s+(enable|reset)|nft\s+flush)\b/, 'could cut off network access'],
  [/\b(userdel|deluser|passwd)\b/, 'changes user accounts'], [/:\(\)\s*\{/, 'is a fork bomb'], [/\bchmod\s+(-R\s+)?0?777\b/, 'makes files writable by everyone'],
];
const ID = /^[\w-]{1,64}$/;
// The access token of a private Workbond repository, in the secret store (the dot keeps it apart from every server id).
const WB_TOKEN = ['workbond.repo', 'token'];

class Core extends EventEmitter {
  constructor(dir, platform = {}) {
    super();
    this.dir = dir; this.platform = platform; this.runs = new Map(); this.refused = new Map(); this.tunnels = new Map(); this.memorySecrets = {}; this.status = {}; this.books = new Map(); this.notices = [];
    fs.mkdirSync(path.join(dir, 'history'), { recursive: true, mode: 0o700 });
    this.askpass = installAskpass(path.join(dir, 'bin'));
    this.db = { ...structuredClone(DEFAULTS), ...this.read('data.json', {}) };
    this.db.settings = { ...DEFAULTS.settings, ...this.db.settings };
    // 2.1 brought Umbra's own night colours. Start everyone there once; the choice is theirs after that.
    if (!this.db.settings.look) Object.assign(this.db.settings, { theme: 'dark', look: 1 });
    this.secrets = this.read('secrets.json', {});
    this.historyIndex = this.read('history.json', []);
    this.umbra = this.read('umbra-status.json', {}); this.umbraAt = 0;
    this.workbond = this.read('workbond-status.json', {}); this.workbondAt = 0; this.db.workbond ||= { common: {}, nodes: {} }; this.db.workbond.common ||= {}; this.db.workbond.nodes ||= {};
    this.lastTick = Math.floor(Date.now() / 60000);
    this.timer = setInterval(() => this.tick(), 5000); this.timer.unref?.();
  }
  // ---- storage
  read(f, fallback) {
    const p = path.join(this.dir, f);
    if (!fs.existsSync(p)) return fallback;
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { const copy = `${p}.damaged-${Date.now()}`; fs.copyFileSync(p, copy); if (!f.startsWith('history/')) this.notices.push(`${f} could not be read, so Umbra Fleet started without it. The damaged file was kept at ${copy}`); return fallback; }
  }
  write(f, data) {
    const p = path.join(this.dir, f);
    fs.writeFileSync(p + '.tmp', JSON.stringify(data, null, 1), { mode: 0o600 });
    fs.renameSync(p + '.tmp', p);
  }
  saveDb() { this.write('data.json', this.db); this.emit('event', 'data', this.getState()); }
  bins() {
    const s = this.db.settings; const custom = !!s.sshPath; const ext = A.WIN ? '.exe' : '';
    const sib = (n) => (custom && path.dirname(s.sshPath) !== '.' ? path.join(path.dirname(s.sshPath), n + ext) : n);
    return { ssh: s.sshPath || 'ssh', custom, scp: sib('scp'), keygen: sib('ssh-keygen'), keyscan: sib('ssh-keyscan'), add: sib('ssh-add'), rsync: s.rsyncPath || 'rsync' };
  }
  getSecret(id, kind) {
    const k = `${id}:${kind}`;
    if (this.memorySecrets[k]) return this.memorySecrets[k];
    if (!this.secrets[k]) return '';
    try { return this.platform.decrypt(this.secrets[k]); } catch {
      if (!(this.told ||= new Set()).has(k)) { this.told.add(k); this.emit('event', 'error', id === WB_TOKEN[0] ? 'The saved access token for the Workbond repository could not be unlocked. Enter it again on the Workbond page.' : `The saved ${kind === 'passphrase' ? 'key passphrase' : kind + ' password'.replace('password password', 'password')} for ${this.db.hosts.find((h) => h.id === id)?.name || 'a server'} could not be unlocked. Enter it again.`); }
      return '';
    }
  }
  setSecret(id, kind, value) {
    if (!ID.test(id) || !['password', 'passphrase', 'sudo'].includes(kind)) throw new Error('Unknown secret');
    if (/[\r\n\0]/.test(value || '')) throw new Error("A password can't contain line breaks");
    const k = `${id}:${kind}`;
    delete this.memorySecrets[k]; delete this.secrets[k]; this.told?.delete(k);
    let stored = true;
    if (value) { if (this.platform.canEncrypt?.()) this.secrets[k] = this.platform.encrypt(value); else { this.memorySecrets[k] = value; stored = false; } }
    this.write('secrets.json', this.secrets);
    this.emit('event', 'data', this.getState());
    return { stored };
  }
  getState() {
    const has = {};
    for (const k of [...Object.keys(this.secrets), ...Object.keys(this.memorySecrets)]) { const [id, kind] = k.split(':'); (has[id] ||= {})[kind] = true; }
    return {
      ...this.db, has, canEncrypt: !!this.platform.canEncrypt?.(), history: this.historyIndex, notices: this.notices, books: Object.fromEntries(this.books),
      schedules: this.db.schedules.map((s) => { let next = null; try { next = s.enabled ? cron.next(s.cron)?.getTime() ?? null : null; } catch {} return { ...s, next }; }),
      tunnels: this.db.tunnels.map((t) => ({ ...t, live: this.tunnels.get(t.id)?.info || { state: 'off' } })),
      running: [...this.runs.values()].filter((r) => !r.silent).map((r) => r.summary()),
    };
  }
  getCatalog() { return { options: CATALOG, home: os.homedir(), platform: process.platform }; }

  save(collection, item) {
    if (!COLLECTIONS.includes(collection)) throw new Error('Unknown collection');
    item = structuredClone(item); item.id ||= randomUUID();
    if (!ID.test(item.id)) throw new Error('Invalid id');
    delete item.live; delete item.next;
    if (collection === 'hosts') this.normalizeHost(item);
    else if (!String(item.name || '').trim()) throw new Error('Enter a name');
    if (collection === 'schedules') { cron.parse(item.cron); if (![...this.db.jobs, ...this.db.runbooks].some((j) => j.id === item.jobId)) throw new Error('Choose a saved job or runbook to run'); }
    if (collection === 'runbooks') { if (!item.steps?.length) throw new Error('Add at least one step'); if (!item.hostIds?.length) throw new Error('Choose at least one server'); for (const s of item.steps) { if (!this.db.jobs.some((j) => j.id === s.jobId)) throw new Error('Every step needs a saved job'); if (!['stop', 'drop', 'continue'].includes(s.onFail)) s.onFail = 'stop'; } }
    if (collection === 'tunnels') this.checkTunnel(item);
    if (collection === 'hosts') {
      const taken = Object.keys(item.vars).find((k) => ['name', 'host', 'user', 'port', 'group', 'index', 'date', 'time'].includes(k)); if (taken) throw new Error(`{{${taken}}} is built in. Use another name for your value.`);
      if (this.db.hosts.some((h) => h.id !== item.id && h.name === item.name)) throw new Error(`A server named ${item.name} is already saved. Choose another name.`);
      if (item.jumpId) A.connect({ ...this.db, hosts: [...this.db.hosts.filter((h) => h.id !== item.id), item] }, item, { getSecret: () => '', bins: this.bins() });
    }
    const list = this.db[collection]; const i = list.findIndex((x) => x.id === item.id);
    if (i < 0) list.push(item); else list[i] = item;
    this.saveDb(); return item;
  }
  normalizeHost(h) {
    h.host = String(h.host || '').trim(); h.name = String(h.name || '').trim() || h.host; h.user = String(h.user || '').trim(); h.port = h.port ? +h.port : '';
    h.group = String(h.group || '').trim(); h.tags = [...new Set((h.tags || []).map((t) => String(t).trim()).filter(Boolean))];
    h.auth = ['key', 'password', 'any'].includes(h.auth) ? h.auth : 'key'; h.keyFile = String(h.keyFile || '').trim();
    h.vars = Object.fromEntries(Object.entries(h.vars || {}).map(([k, v]) => { if (!/^[A-Za-z_]\w*$/.test(k)) throw new Error(`"${k}" is not a valid variable name`); return [k, String(v)]; }));
    h.options = clean(h.options); A.checkHost(h);
  }
  updateHosts(ids, patch) {
    const allowed = ['group', 'user', 'port', 'keyFile', 'jumpId', 'auth'];
    const copies = this.db.hosts.filter((h) => ids.includes(h.id)).map((h) => {
      const c = structuredClone(h);
      for (const k of allowed) if (patch[k] !== undefined && !(k === 'jumpId' && patch[k] === h.id)) c[k] = patch[k];
      if (patch.addTags) c.tags = [...c.tags, ...patch.addTags];
      if (patch.removeTags) c.tags = c.tags.filter((t) => !patch.removeTags.includes(t));
      this.normalizeHost(c); return c;
    });
    const next = this.db.hosts.map((h) => copies.find((c) => c.id === h.id) || h);
    for (const c of copies) if (c.jumpId) A.connect({ ...this.db, hosts: next }, c, { getSecret: () => '', bins: this.bins() });
    this.db.hosts = next; this.saveDb(); return copies.length;
  }
  remove(collection, ids) {
    if (!COLLECTIONS.includes(collection)) throw new Error('Unknown collection');
    ids = [].concat(ids);
    if (collection === 'hosts') {
      for (const h of this.db.hosts) if (ids.includes(h.jumpId) && !ids.includes(h.id)) throw new Error(`${h.name} connects through a server you are deleting. Change its jump server first.`);
      for (const t of this.db.tunnels) if (ids.includes(t.hostId)) throw new Error(`The tunnel "${t.name}" uses a server you are deleting. Delete the tunnel first.`);
      for (const id of ids) for (const k of ['password', 'passphrase', 'sudo']) { delete this.secrets[`${id}:${k}`]; delete this.memorySecrets[`${id}:${k}`]; }
      this.write('secrets.json', this.secrets);
      for (const id of ids) { delete this.db.umbra.nodes[id]; delete this.umbra[id]; delete this.db.workbond?.nodes[id]; delete this.workbond[id]; }
      for (const s of [...this.db.sets, ...this.db.jobs, ...this.db.runbooks]) if (s.hostIds) s.hostIds = s.hostIds.filter((x) => !ids.includes(x));
    }
    if (collection === 'jobs') for (const r of this.db.runbooks) if (r.steps.some((s) => ids.includes(s.jobId))) throw new Error(`The runbook "${r.name}" uses this job. Remove that step first.`);
    if (collection === 'jobs' || collection === 'runbooks') for (const s of this.db.schedules) if (ids.includes(s.jobId)) throw new Error(`The schedule "${s.name}" uses this. Delete the schedule first.`);
    if (collection === 'tunnels') ids.forEach((id) => this.stopTunnel(id));
    this.db[collection] = this.db[collection].filter((x) => !ids.includes(x.id)); this.saveDb();
  }
  saveOptions(scope, options, vars) {
    const o = clean(options);
    if (scope === '*') this.db.options = o; else this.db.groups[scope] = { options: o, vars: vars || this.db.groups[scope]?.vars || {} };
    this.saveDb();
  }
  saveSettings(s) { for (const k of Object.keys(DEFAULTS.settings)) if (k in s) this.db.settings[k] = s[k]; this.rsyncKind = null; this.saveDb(); this.platform.settingsChanged?.(this.db.settings); }

  // ---- import and export
  previewImport(format, text) { return importers.parse(format, text); }
  importSshConfig() { const f = this.db.settings.configFile ? A.expand(this.db.settings.configFile) : path.join(os.homedir(), '.ssh', 'config'); if (!fs.existsSync(f)) throw new Error(`There is no file at ${f}`); return importers.parse('ssh', fs.readFileSync(f, 'utf8')); }
  importHosts(list, { group, replace } = {}) {
    let added = 0; let updated = 0; const errors = []; const next = structuredClone(this.db.hosts); const jumps = [];
    for (const raw of list) {
      try {
        const { jumpName, id, jumpId, ...h } = structuredClone(raw); h.options = clean(h.options, { allowLocal: false });
        if (group) h.group = group;
        const old = next.find((x) => x.name === (String(h.name || '').trim() || String(h.host || '').trim()));
        // Updating: blank or missing fields in the file leave the saved ones alone.
        if (old && replace) { for (const [k, v] of Object.entries(h)) if (v === '' || v === undefined || v === null || (typeof v === 'object' && !Object.keys(v).length)) delete h[k]; const m = { ...structuredClone(old), ...h, vars: { ...old.vars, ...h.vars }, options: { ...old.options, ...h.options } }; this.normalizeHost(m); Object.assign(h, m); } else this.normalizeHost(h);
        if (old && !replace) { errors.push(`${h.name} is already saved`); continue; }
        if (old) { Object.assign(old, h); updated++; } else { h.id = randomUUID(); next.push(h); added++; }
        if (jumpName) jumps.push([(old || h).id, jumpName]);
      } catch (e) { errors.push(`${raw.name || raw.host || 'Unnamed'}: ${e.message}`); }
    }
    for (const [id, name] of jumps) {
      const h = next.find((x) => x.id === id); const j = next.find((x) => x.name === name);
      if (!j) { errors.push(`${h.name}: jump server "${name}" was not found`); continue; }
      h.jumpId = j.id;
      try { A.connect({ ...this.db, hosts: next }, h, { getSecret: () => '', bins: this.bins() }); } catch (e) { h.jumpId = ''; errors.push(e.message); }
    }
    this.db.hosts = next; this.saveDb(); return { added, updated, errors };
  }
  exportHosts(format, ids) { return this.platform.saveFile(`servers.${{ json: 'json', csv: 'csv', ssh: 'conf' }[format]}`, importers.exportHosts(this.db, format, ids)); }
  pick(kind) { return this.platform.pick(kind); }
  async openText() { const f = await this.platform.pick('file'); if (!f?.length) return null; if (fs.statSync(f[0]).size > 5e6) throw new Error('That file is larger than 5 MB'); return { path: f[0], text: fs.readFileSync(f[0], 'utf8') }; }

  // ---- runs
  ctx() { return { getSecret: (i, k) => this.getSecret(i, k), bins: this.bins(), askpass: this.askpass }; }
  resolveHosts(job) {
    const ids = new Set(job.hostIds || []);
    if (job.setId) this.db.sets.find((s) => s.id === job.setId)?.hostIds.forEach((i) => ids.add(i));
    return this.db.hosts.filter((h) => ids.has(h.id) || (job.groups || []).includes(h.group) || (job.tags || []).some((t) => h.tags.includes(t)));
  }
  previewFiles(job, hosts) {
    let found; try { F.checkOptions(job.files, job.sudo?.on); found = F.scan(job.files.items, job.files.exclude); if (!found.files.length) throw new Error('There are no files to upload in what you chose'); } catch (e) { return hosts.map((h) => ({ name: h.name, error: e.message })); }
    return hosts.map((h, i) => { try { A.connect(this.db, h, this.ctx()); const d = F.destinations(this.db, h, job, found.files, i); return { name: h.name, line: d.slice(0, 40).map((x) => `${x.file}  to  ${x.to}`).join('\n') + (d.length > 40 ? `\nand ${d.length - 40} more` : '') + (job.files.after ? `\nthen run: ${A.render(job.files.after, this.db, h, i)}` : '') }; } catch (e) { return { name: h.name, error: e.message }; } });
  }
  inspectPaths(paths, exclude) { return F.inspect(paths, exclude); }
  // Compares with the server, then prepares an upload of only what differs.
  async uploadSpec(h, i, job, up, ctx, hooks) {
    const f = job.files; const entries = F.destinations(this.db, h, job, up.found.files, i);
    for (const [n, e] of entries.entries()) { Object.assign(e, await up.hash(e, this.db, h, i)); e.n = String(n + 1); e.modeText = f.mode ? '=' + f.mode : 'k' + e.mode.toString(8); }
    const make = async (command, extra) => { const s = A.build(this.db, h, { type: 'command', interpreter: 'sh', command, rendered: true, sudo: job.sudo, options: job.options, ...extra }, ctx, i); await this.resolvePasswordName(s); return s; };
    let out = ''; let err = ''; const p = runProcess(await make(F.CHECK, { stdin: entries.map((e) => `${e.n}\t${e.to}`).join('\n') }), { timeout: Math.max(60, +job.timeout || 0), onData: (s, d) => { if (s === 'out') out += d; else err = (err + d).slice(-4000); } });
    hooks.track(p); const x = await p.promise; hooks.track(null);
    if (x.killed) return { finished: 'Cancelled' };
    const last = err.trim().split('\n').at(-1)?.trim();
    if (x.code !== 0 || !out.includes('\x01FLEET\tend\tok')) throw Object.assign(new Error(x.error || (x.timedOut ? 'Comparing files took too long' : last || 'The server could not compare files. It needs a Unix shell; use scp for other systems.')), { state: x.code === 255 ? 'unreachable' : x.timedOut ? 'timeout' : 'failed' });
    const there = new Map([...out.matchAll(/\x01FLEET\t(\d+)\t(\w+)\t(\S*)/g)].map((m) => [m[1], m])); const send = []; let same = 0; let kept = 0; const n = (c, w) => `${c} ${w}`;
    for (const e of entries) {
      const [, , what, sum] = there.get(e.n) || []; e.was = what;
      if (what === 'has' && sum === e.sum) { same++; if (entries.length <= 200) hooks.say(`Same      ${e.to}\n`); } else if (what === 'has' && f.exists === 'skip') { kept++; hooks.say(`Kept      ${e.to}\n`); } else send.push(e);
    }
    if (same && entries.length > 200) hooks.say(`${same} files are already the same\n`);
    const rest = [same && n(same, 'already the same'), kept && n(kept, 'kept')].filter(Boolean);
    if (f.dryRun) { for (const e of send) hooks.say(`${e.was === 'new' ? 'Would add' : e.was === 'folder' ? 'Blocked by a folder' : 'Would replace'}  ${e.to}\n`); const add = send.filter((e) => e.was === 'new').length; return { finished: [n(add, 'to add'), n(send.length - add, 'to replace'), ...rest].join(', ') }; }
    const after = f.after ? A.render(f.after, this.db, h, i) : '';
    if (!send.length && !(after && f.afterAlways)) return { finished: rest.join(', ') || 'Nothing to upload' };
    const at = (send[0] || entries[0]).to; const spec = await make(F.installScript({ undo: f.undo, backup: f.exists === 'backup' ? up.stamp : '', owner: f.owner, firstDir: at.slice(0, at.lastIndexOf('/')) || '/', after, afterAlways: f.afterAlways }));
    spec.stdin = ''; spec.feed = F.feeder(send, { limit: f.limit, progress: (a, b) => { spec.alive?.(); hooks.progress(a, b); } });
    const read = spec.mapOut = F.reader(new Map(send.map((e) => [e.n, e.to])));
    spec.conclude = (_x, tail) => { const t = read.tally; const bits = [t.added && n(t.added, 'added'), t.replaced && n(t.replaced, 'replaced'), ...rest].filter(Boolean); const undone = t.undo === null ? '' : t.undo ? '. Changes undone' : '. Some changes could not be undone'; return { summary: bits.join(', ') || 'Command finished', message: (t.failed ? `${t.failed} of ${send.length} files failed` : t.command !== null ? `Files uploaded, but the command failed with exit code ${t.command}` : tail.trim().split('\n').at(-1) || 'The upload failed') + undone }; };
    return spec;
  }
  preview(job) {
    const hosts = this.resolveHosts(job); const unknown = new Set(); if (job.type === 'workbond') job.hasToken = job.action === 'deploy' && this.workbondHasToken();
    const lines = job.type === 'workbond' ? hosts.map((h) => { try { A.connect(this.db, h, this.ctx()); return { name: h.name, line: `workbond-fleet ${W.argv(job, h).map(A.q).join(' ')}` }; } catch (e) { return { name: h.name, error: e.message }; } }) : job.type === 'umbra' ? hosts.map((h) => { try { A.connect(this.db, h, this.ctx()); return { name: h.name, line: `umbra-fleet ${U.argv(job, h).map(A.q).join(' ')}` }; } catch (e) { return { name: h.name, error: e.message }; } }) : job.type === 'files' ? this.previewFiles(job, hosts) : hosts.map((h, i) => { try { const s = A.build(this.db, h, job, this.ctx(), i); return { name: h.name, line: A.printable(s) }; } catch (e) { return { name: h.name, error: e.message }; } });
    const isFiles = job.type === 'files'; const command = isFiles ? job.files?.after : job.command; const text = (isFiles ? [command, job.files?.dest, ...(job.files?.items || []).map((x) => x.dest)] : [job.command, job.cwd, job.transfer?.remote]).join('\n');
    const known = new Set(['name', 'host', 'user', 'port', 'group', 'index', 'date', 'time', ...this.db.hosts.flatMap((h) => Object.keys({ ...this.db.groups[h.group]?.vars, ...h.vars }))]);
    for (const m of text.matchAll(/\{\{\s*([A-Za-z_]\w*)\s*(?:\|\s*q)?\s*\}\}/g)) if (!known.has(m[1])) unknown.add(m[1]);
    const risks = ['command', 'script', 'files'].includes(job.type) && !(isFiles && job.files?.dryRun) ? RISKY.filter(([re]) => re.test(command || '')).map(([, why]) => why) : [];
    if (job.type === 'upload' && job.transfer?.delete && job.transfer.tool === 'rsync') risks.push('deletes files on the servers that are not in the source');
    return { lines, unknown: [...unknown], risks, needs: A.missingSecrets(hosts, job, (i, k) => (this.memorySecrets[`${i}:${k}`] || this.secrets[`${i}:${k}`] ? 'saved' : '')) };
  }
  // Apple's rsync doesn't know -s.
  async adjustRsync(spec) { if (spec.file !== this.bins().rsync) return; this.rsyncKind ||= this.tool(spec.file, ['--version']).then((r) => r.out + r.err).catch(() => ''); if (/openrsync/i.test(await this.rsyncKind)) spec.args = spec.args.filter((a, i) => !(a === '-s' && i === 0)); }
  async resolveName(h) {
    const c = A.connect(this.db, h, this.ctx()); const r = await this.tool(this.bins().ssh, [...c.cfg, '-G', ...A.optionArgs(c.opts), '--', A.bare(h.host)]).catch(() => ({ out: '' }));
    const get = (k) => new RegExp(`^${k} (\\S+)`, 'm').exec(r.out)?.[1]; const host = get('hostname') || A.bare(h.host); const port = +(get('port') || h.port || 22); const alias = get('hostkeyalias');
    const via = !!h.jumpId || (get('proxyjump') || 'none') !== 'none' || (/^proxycommand (.+)/m.exec(r.out)?.[1] || 'none') !== 'none';
    return { host, port, via, name: alias && alias !== 'none' ? alias : port === 22 ? host : `[${host}]:${port}` };
  }
  // With a password saved, ask ssh for the real host name first, so the password
  // helper can recognise prompts for servers named by a config alias.
  async resolvePasswordName(spec) {
    const s = spec.conn.secrets[0];
    if (!s.password) return;
    let out = '';
    const p = runProcess({ file: this.bins().ssh, args: [...spec.conn.cfg, '-G', ...A.optionArgs(spec.conn.opts), '--', A.bare(s.host.host)], env: process.env }, { timeout: 10, onData: (n, d) => { if (n === 'out') out += d; } });
    await p.promise;
    const real = /^hostname (\S+)/m.exec(out)?.[1]?.toLowerCase();
    const alias = /^hostkeyalias (\S+)/m.exec(out)?.[1]?.toLowerCase();
    const extra = [real, alias].filter((x) => x && x !== s.match).map((match) => ({ ...s, match, passphrase: '' }));
    if (extra.length) spec.env = A.askpassEnv(this.askpass, [...spec.conn.secrets, ...extra]);
  }
  startRun(job, meta = {}) {
    job = structuredClone(job); if (job.type === 'workbond') job.hasToken = job.action === 'deploy' && this.workbondHasToken();
    const hosts = this.resolveHosts(job);
    if (!hosts.length) throw new Error('Select at least one server');
    const errors = this.preview({ ...job }).lines.filter((l) => l.error);
    if (errors.length === hosts.length) throw new Error(errors[0].error);
    if (job.type === 'live') job.strategy = { concurrency: hosts.length };
    const creds = meta.creds || {}; const hostById = new Map(hosts.map((h) => [h.id, h]));
    // Passwords typed for this run live only in this closure.
    const getSecret = (i, k) => this.getSecret(i, k) || (k === 'sudo' ? (!(job.sudo?.useLogin && this.getSecret(i, 'password')) && creds.sudo) || '' : k === 'password' && hostById.get(i)?.auth === 'password' ? creds.password || '' : '');
    const up = job.type === 'files' ? { found: F.scan(job.files.items, job.files.exclude), hash: F.hasher(), stamp: new Date().toISOString().replace(/\D/g, '').slice(0, 14) } : null;
    const id = randomUUID();
    const run = new BatchRun({ id, job, hosts, maxOutput: Math.max(16, +this.db.settings.maxOutputKB || 1024) * 1024, buildSpec: async (h, i, hooks) => { if (job.type === 'workbond') { const c = A.build(this.db, h, { type: 'command', interpreter: 'bash', command: W.command(job, h), rendered: true, stdin: W.stdin(job, job.hasToken ? this.getSecret(...WB_TOKEN) : '') ?? creds.stdin, sudo: job.action === 'status' ? null : job.sudo, options: job.options }, { ...this.ctx(), getSecret }, i); await this.resolvePasswordName(c); return c; } if (job.type === 'umbra') { const c = A.build(this.db, h, { type: 'command', interpreter: 'bash', command: U.command(job, h), rendered: true, stdin: creds.stdin, sudo: job.action === 'status' ? null : job.sudo, options: job.options }, { ...this.ctx(), getSecret }, i); await this.resolvePasswordName(c); return c; }
      if (up) return this.uploadSpec(h, i, job, up, { ...this.ctx(), getSecret }, hooks); const s = A.build(this.db, h, job, { ...this.ctx(), getSecret }, i); await this.resolvePasswordName(s); await this.adjustRsync(s); return s; } });
    run.title = meta.title || { check: 'Connection check', live: 'Live session', upload: 'Upload', download: 'Download', umbra: U.ACTIONS[job.action] || 'Umbra', workbond: W.ACTIONS[job.action] || 'Workbond', files: up && `${job.files.dryRun ? 'Compare' : 'Upload'} ${up.found.files.length} file${up.found.files.length === 1 ? '' : 's'}` }[job.type] || String(job.command).trim().split('\n')[0].slice(0, 80);
    run.source = meta.source || 'manual'; run.silent = !!meta.silent;
    this.runs.set(id, run);
    // Combine output into small batches so a noisy run doesn't flood the window.
    let buf = []; let t = null; const flush = () => { clearTimeout(t); t = null; if (buf.length) { const b = buf; buf = []; this.emit('event', 'run:output', b); } };
    run.flush = flush;
    if (!meta.silent) run.on('output', (o) => { const l = buf.at(-1); if (l && l.hostId === o.hostId && l.stream === o.stream) l.data += o.data; else buf.push({ ...o }); t ||= setTimeout(flush, 60); });
    run.on('host', (h) => { if (!h.endedAt) return; const r = run.results.get(h.hostId); if (r?.state === 'ok') this.refused.delete(h.hostId); else if (r?.state === 'unreachable' && advise(r.chunks.filter((c) => c[0] === 'err').map((c) => c[1]).join('').slice(-4000))?.fatal) this.refused.set(h.hostId, this.signIn(h.hostId)); });
    if (!meta.silent) run.on('host', (h) => { flush(); this.emit('event', 'run:host', h); });
    if (!meta.silent) run.on('status', (s) => this.emit('event', 'run:status', s));
    run.on('done', (s) => {
      flush();
      if (meta.silent) { this.runs.delete(id); meta.onDone?.(run, s); return; }
      const rec = { ...s, id, source: run.source, type: job.type, command: job.command };
      const full = { ...rec, job, hosts: [...run.results.values()].map(({ size, told, progress, ...r }) => ({ ...r, chunks: this.db.settings.keepOutput ? r.chunks : [] })) };
      try { this.write(`history/${id}.json`, full); this.historyIndex.unshift(rec); for (const old of this.historyIndex.splice(Math.max(1, +this.db.settings.historyKeep || 200))) fs.rmSync(path.join(this.dir, 'history', old.id + '.json'), { force: true }); this.write('history.json', this.historyIndex); } catch (e) { this.emit('event', 'error', `This run could not be saved to history: ${e.message}`); }
      this.runs.delete(id);
      this.emit('event', 'run:done', s); this.emit('event', 'data', this.getState()); meta.onDone?.(run, s);
      const bad = s.total - (s.counts.ok || 0);
      if (this.db.settings.notify && !meta.quiet) this.platform.notify?.(bad ? `${bad} of ${s.total} servers need attention` : `Finished on ${s.total} servers`, run.title);
    });
    const initial = { ...run.summary(), job, hosts: [...run.results.values()].map(({ chunks, size, told, ...r }) => r) };
    setImmediate(() => run.start().catch((e) => this.emit('event', 'error', e.message)));
    return initial;
  }
  live(id) { const r = this.runs.get(id); if (!r) throw new Error('That run has already finished'); return r; }
  cancelRun(id, hostIds) { this.live(id).cancel(hostIds); }
  pauseRun(id, on) { this.live(id).pause(on); }
  sendInput(id, text, hostIds) { this.live(id).input(String(text), hostIds); }
  closeInput(id) { this.live(id).closeInput(); }
  getRun(id) {
    if (!ID.test(id)) throw new Error('Unknown run');
    const r = this.runs.get(id); r?.flush?.();
    if (r) return { ...r.summary(), id, job: r.job, hosts: [...r.results.values()] };
    const f = this.read(`history/${id}.json`, null); if (!f) throw new Error('That run is no longer in history'); return f;
  }
  deleteHistory(ids) {
    for (const h of this.historyIndex) if (!ids || ids.includes(h.id)) fs.rmSync(path.join(this.dir, 'history', h.id + '.json'), { force: true });
    this.historyIndex = ids ? this.historyIndex.filter((h) => !ids.includes(h.id)) : []; this.write('history.json', this.historyIndex); this.emit('event', 'data', this.getState());
  }
  formatRun(id, format) {
    const r = this.getRun(id); const out = (h, s) => h.chunks.filter((c) => !s || c[0] === s).map((c) => c[1]).join('');
    if (format === 'json') return JSON.stringify({ title: r.title, startedAt: new Date(r.startedAt), endedAt: r.endedAt ? new Date(r.endedAt) : null, counts: r.counts, command: r.job.command, servers: r.hosts.map((h) => ({ name: h.name, host: h.host, state: h.state, exitCode: h.code, message: h.message, attempts: h.attempts, durationMs: h.duration, stdout: out(h, 'out'), stderr: out(h, 'err') })) }, null, 2);
    if (format === 'csv') return importers.toCsv([['name', 'host', 'state', 'exit_code', 'message', 'attempts', 'duration_ms', 'stdout', 'stderr'], ...r.hosts.map((h) => [h.name, h.host, h.state, h.code, h.message, h.attempts, h.duration, out(h, 'out'), out(h, 'err')])]);
    return r.hosts.map((h) => `===== ${h.name} (${h.host}): ${h.state}${h.message ? ', ' + h.message : ''}\n${out(h)}`).join('\n');
  }
  exportRun(id, format) { return this.platform.saveFile(`run-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${format}`, this.formatRun(id, format)); }

  async exportRunFolder(id) {
    const [base] = (await this.platform.pick('folder')) || []; if (!base) return null;
    const r = this.getRun(id); const dir = path.join(base, `run-${new Date(r.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${r.id.slice(0, 4)}`); fs.mkdirSync(dir, { recursive: true });
    const used = new Set();
    for (const h of r.hosts) { let n = A.safeName(h.name); if (used.has(n.toLowerCase())) n += '-' + h.hostId.slice(0, 8); used.add(n.toLowerCase()); fs.writeFileSync(path.join(dir, n + '.txt'), h.chunks.map((c) => c[1]).join('')); }
    return dir;
  }

  // ---- server status
  getStatus() { return this.status; }
  refreshStatus(ids, background) {
    if (background) for (const h of this.db.hosts) if ((!ids || ids.includes(h.id)) && this.refusedNow(h.id)) this.status[h.id] = { ...this.status[h.id], state: 'unreachable', message: `Not checked by itself: it refused the last sign-in. ${this.status[h.id]?.message || ''}`.trim() };
    if (background) this.emit('event', 'status', this.status);
    const hostIds = this.db.hosts.filter((h) => (!ids || ids.includes(h.id)) && this.status[h.id]?.state !== 'checking' && !(background && this.refusedNow(h.id))).map((h) => h.id); if (!hostIds.length) return;
    for (const id of hostIds) this.status[id] = { ...this.status[id], state: 'checking' };
    this.emit('event', 'status', this.status);
    return new Promise((resolve) => {
      const take = (r) => { this.status[r.hostId] = { ...(r.state === 'ok' ? status.parse(r.chunks.filter((c) => c[0] === 'out').map((c) => c[1]).join('')) : {}), state: r.state, message: r.message, at: Date.now() }; this.emit('event', 'status', this.status); };
      try {
        const { runId } = this.startRun({ type: 'command', interpreter: 'sh', command: status.SCRIPT, hostIds, timeout: 30, strategy: { concurrency: 20 }, options: { RemoteCommand: undefined } }, { silent: true, onDone: () => resolve() });
        const run = this.runs.get(runId); run.on('host', (h) => { if (h.endedAt || ['cancelled', 'skipped'].includes(h.state)) take(run.results.get(h.hostId)); });
      } catch (e) { for (const id of hostIds) this.status[id] = { state: 'failed', message: e.message, at: Date.now() }; this.emit('event', 'status', this.status); resolve(); }
    });
  }

  // ---- runbooks: saved jobs, one after another, on the same servers
  startRunbook(id, meta = {}) {
    const rb = structuredClone(this.db.runbooks.find((r) => r.id === id)); if (!rb) throw new Error('That runbook no longer exists');
    if (this.books.get(id) && !this.books.get(id).endedAt) throw new Error(`"${rb.name}" is already running`);
    let hosts = rb.hostIds.filter((h) => this.db.hosts.some((x) => x.id === h)); if (!hosts.length) throw new Error('None of its servers are saved any more');
    const st = { id, name: rb.name, state: 'running', startedAt: Date.now(), steps: rb.steps.map((s) => ({ name: this.db.jobs.find((j) => j.id === s.jobId)?.name, onFail: s.onFail, state: 'queued' })) };
    this.books.set(id, st); const tell = () => this.emit('event', 'runbook', structuredClone(st)); let bad = false;
    const finish = (state) => { st.steps.forEach((s) => { if (s.state === 'queued') s.state = 'skipped'; }); st.state = state; st.endedAt = Date.now(); tell(); this.emit('event', 'data', this.getState()); if (this.db.settings.notify) this.platform.notify?.({ ok: 'Runbook finished', failed: 'Runbook had failures', cancelled: 'Runbook cancelled' }[state], rb.name); };
    const step = (i) => {
      if (st.cancelled) return finish('cancelled');
      if (i >= rb.steps.length) return finish(bad ? 'failed' : 'ok');
      const s = st.steps[i]; const job = this.db.jobs.find((j) => j.id === rb.steps[i].jobId);
      try {
        if (!job) throw new Error('its job was deleted'); if (job.type === 'live') throw new Error("a live session can't be a step");
        const { hostIds, setId, groups, tags, ...rest } = job;
        const r = this.startRun({ ...rest, hostIds: hosts }, { title: `${rb.name}, step ${i + 1}: ${job.name}`, source: meta.source || id, creds: meta.creds, quiet: true, onDone: (run, sum) => {
          const failed = [...run.results.values()].filter((x) => x.state !== 'ok').map((x) => x.hostId); s.ok = sum.counts.ok || 0; s.state = failed.length ? 'failed' : 'ok';
          if (run.cancelled || st.cancelled) { s.state = 'cancelled'; return finish('cancelled'); }
          if (failed.length) { bad = true; if (s.onFail === 'stop') return finish('failed'); if (s.onFail === 'drop') { hosts = hosts.filter((h) => !failed.includes(h)); if (!hosts.length) return finish('failed'); } }
          return step(i + 1);
        } });
        s.state = 'running'; s.runId = r.runId; s.total = hosts.length; tell();
      } catch (e) { s.state = 'failed'; this.emit('event', 'error', `"${rb.name}" stopped at step ${i + 1}: ${e.message}`); finish('failed'); }
    };
    step(0); return structuredClone(st);
  }
  cancelRunbook(id) { const st = this.books.get(id); if (!st || st.endedAt) return; st.cancelled = true; const cur = st.steps.find((s) => s.state === 'running'); this.runs.get(cur?.runId)?.cancel(); }
  runbookNeeds(id) {
    const rb = this.db.runbooks.find((r) => r.id === id); const out = { password: new Set(), sudo: new Set(), risks: new Set() };
    for (const s of rb.steps) { const j = this.db.jobs.find((x) => x.id === s.jobId); if (!j) continue; const p = this.preview({ ...j, setId: undefined, groups: [], tags: [], hostIds: rb.hostIds }); p.needs.password.forEach((x) => out.password.add(x)); p.needs.sudo.forEach((x) => out.sudo.add(x)); p.risks.forEach((r) => out.risks.add(`"${j.name}" ${r}.`)); }
    return { needs: { password: [...out.password], sudo: [...out.sudo] }, risks: [...out.risks], count: rb.hostIds.length };
  }

  // ---- Workbond nodes (the same shape as the Umbra ones below, with far fewer moving parts)
  workbondState() {
    const all = Object.values(this.workbond); const d = this.db.workbond;
    return { common: { ...W.COMMON, ...d.common }, nodes: d.nodes, hasToken: this.workbondHasToken(), modules: W.MODULES, latest: this.workbondLatestSeen || null, at: this.workbondAt * 60000, status: Object.fromEntries(this.db.hosts.filter((h) => this.workbond[h.id]).map((h) => { const s = this.workbond[h.id]; return [h.id, { ...s, problems: W.problems(s, all, { backedUp: d.nodes[h.id]?.backedUp, latest: this.workbondLatestSeen?.version }) }]; })) };
  }
  tellWorkbond() { this.emit('event', 'workbond', this.workbondState()); }
  // The access token for a private Workbond repository. It is sealed like a password; the page only
  // ever learns whether there is one, and it reaches a server on standard input, never in a command.
  workbondHasToken() { const k = WB_TOKEN.join(':'); return !!(this.memorySecrets[k] || this.secrets[k]); }
  workbondToken(value) {
    const t = W.token(value); const k = WB_TOKEN.join(':'); delete this.memorySecrets[k]; delete this.secrets[k]; this.told?.delete(k); let stored = true;
    if (t) { if (this.platform.canEncrypt?.()) this.secrets[k] = this.platform.encrypt(t); else { this.memorySecrets[k] = t; stored = false; } }
    this.write('secrets.json', this.secrets); this.tellWorkbond(); return { stored };
  }
  async workbondRefresh(ids) {
    const hostIds = this.db.hosts.filter((h) => (ids ? ids.includes(h.id) : (this.workbond[h.id]?.installed || this.db.workbond.nodes[h.id]) && !this.refusedNow(h.id))).map((h) => h.id); if (!ids) this.workbondAt = Math.floor(Date.now() / 60000); if (!hostIds.length) return this.workbondState();
    const urgent = () => new Set(Object.entries(this.workbondState().status).flatMap(([id, s]) => s.problems.filter((p) => p[0] === 2).map((p) => `${id}|${p[1].replace(/\d[\d,.]*/g, '#')}`))); const before = urgent();
    for (const r of await this.quietRun({ type: 'workbond', action: 'status', hostIds })) {
      const s = r.state === 'ok' ? W.parseStatus(r.out) : null;
      if (s) this.workbond[r.id] = { ...s, at: Date.now() }; else if (this.workbond[r.id]?.installed) this.workbond[r.id] = { ...this.workbond[r.id], unreachable: r.message || 'It gave no answer' }; else this.workbond[r.id] = { installed: false, failed: r.message || 'It gave no answer', at: Date.now() };
    }
    this.write('workbond-status.json', this.workbond); this.tellWorkbond();
    const fresh = [...urgent()].filter((p) => !before.has(p)); if (fresh.length && this.db.settings.notify) { const [id, text] = fresh[0].split('|'); this.platform.notify?.(`Workbond: ${this.db.hosts.find((h) => h.id === id)?.name}`, text + (fresh.length > 1 ? `, and ${fresh.length - 1} more` : '')); }
    return this.workbondState();
  }
  workbondSave(common, nodes) {
    const d = this.db.workbond; d.common = { ...d.common, ...common }; const used = new Set(Object.values(d.nodes).map((n) => n.slot));
    for (const [id, n] of Object.entries(nodes || {})) { if (!this.db.hosts.some((h) => h.id === id)) continue; const old = d.nodes[id] || {}; let slot = old.slot; if (slot === undefined) { slot = 0; while (used.has(slot)) slot++; used.add(slot); } d.nodes[id] = { ...old, ...n, slot }; }
    this.saveDb(); this.tellWorkbond();
  }
  // Checks everything typed on the Workbond page before a deploy starts.
  workbondCheckDeploy(hostIds) { const c = { ...W.COMMON, ...this.db.workbond.common }; W.network(c.network); W.chains(c.chains); for (const id of hostIds) { const h = this.db.hosts.find((x) => x.id === id); if (h) W.argv({ action: 'deploy', common: c, nodes: this.db.workbond.nodes }, h); } const first = hostIds.filter((id) => !this.workbond[id]?.installed); if (first.length && !String(c.network).trim()) throw new Error('Paste the network\'s network.json first. A server needs it for its first deploy.'); return true; }
  // Every change to Workbond nodes goes through here, one live node at a time.
  async workbondRun(action, hostIds, opt = {}, meta = {}) {
    if (!W.ACTIONS[action]) throw new Error('Unknown action');
    const reads = ['logs', 'doctor'].includes(action);
    if (!reads) for (const run of this.runs.values()) { if (run.endedAt || run.job?.type !== 'workbond' || ['logs', 'doctor', 'status'].includes(run.job.action)) continue; const busy = hostIds.filter((id) => { const r = run.results.get(id); return r && !r.endedAt && !['cancelled', 'skipped'].includes(r.state); }); if (busy.length) throw new Error(`${busy.map((id) => this.db.hosts.find((h) => h.id === id)?.name).slice(0, 3).join(', ')} ${busy.length === 1 ? 'is' : 'are'} still busy with ${W.ACTIONS[run.job.action].toLowerCase()}. Wait for it to finish, or cancel it in its results, then try again.`); }
    const job = { type: 'workbond', action, hostIds, sudo: { on: true, unlessRoot: true, useLogin: true }, timeout: action === 'deploy' || action === 'upgrade' ? 3600 : 900, okCodes: '0', force: !!opt.force };
    if (action === 'deploy') { this.workbondCheckDeploy(hostIds); job.common = { ...W.COMMON, ...this.db.workbond.common }; job.nodes = Object.fromEntries(hostIds.map((id) => [id, this.db.workbond.nodes[id]])); job.fresh = !!opt.fresh; }
    const live = hostIds.some((id) => this.workbond[id]?.installed);
    job.strategy = reads ? { concurrency: 10 } : live ? { concurrency: 1, ...(['upgrade', 'restart'].includes(action) ? { stopAfter: 1 } : {}) } : { concurrency: 5 };
    return this.startRun(job, { title: meta.title, creds: meta.creds, onDone: async () => { try { if (!reads) await this.workbondRefresh(hostIds); } catch (e) { this.emit('event', 'error', e.message); } } });
  }
  async workbondLatest() {
    const repo = { ...W.COMMON, ...this.db.workbond.common }.repo; if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Write the repository as owner/name');
    // (the token goes to api.github.com only, and only for this repository)
    const token = this.getSecret(...WB_TOKEN); const get = (u, accept) => (this.platform.fetch || fetch)(u, { headers: { 'user-agent': 'umbra-fleet', ...(token ? { authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28' } : {}) }, signal: AbortSignal.timeout(15000) });
    const refused = (r) => { if (token && [401, 403].includes(r.status)) throw new Error(`GitHub refused the access token for ${repo}. Check that it has not expired and that it may read this repository (Contents: read-only).`); return r; };
    const r = refused(await get(`https://api.github.com/repos/${repo}/releases/latest`, 'application/vnd.github+json'));
    if (r.status === 200) { const j = await r.json(); this.workbondLatestSeen = { version: String(j.tag_name || '').replace(/^v/, ''), from: 'release' }; }
    else { const v = refused(await get(token ? `https://api.github.com/repos/${repo}/contents/VERSION?ref=main` : `https://raw.githubusercontent.com/${repo}/main/VERSION`, 'application/vnd.github.raw')); if (v.status !== 200) throw new Error(token ? `${repo} could not be read on GitHub with this access token. Does the token cover this repository, and does it have a VERSION file?` : `${repo} could not be read on GitHub. Does it have a VERSION file? A private repository needs an access token (Workbond page).`); this.workbondLatestSeen = { version: (await v.text()).trim(), from: 'main' }; }
    this.tellWorkbond(); return this.workbondLatestSeen;
  }
  // The node's keys (identity, swap seed, Ethereum account), sealed with the same passphrase scheme as Umbra's.
  async workbondBackup(ids, pass, creds) {
    if (String(pass || '').length < 8) throw new Error('Use at least 8 characters'); const res = await this.quietRun({ type: 'workbond', action: 'keys-export', hostIds: ids, sudo: { on: true, unlessRoot: true, useLogin: true } }, { creds }); const keys = []; const bad = [];
    for (const r of res) { const l = r.out.split('\n').find((x) => x.startsWith('FLEETKEYS ')); let k = null; try { k = l && JSON.parse(l.slice(10)); } catch { /* not ours */ } if (r.state === 'ok' && k?.files) keys.push({ hostId: r.id, host: r.name, address: k.address, files: k.files }); else bad.push(`${r.name}: ${(r.err || '').trim().split('\n').at(-1)?.replace(/^error: /, '') || r.message || 'no keys were returned'}`); }
    if (!keys.length) throw new Error(bad[0] || 'No keys were found'); const file = await this.platform.saveFile(`workbond-keys-${new Date().toISOString().slice(0, 10)}.workbondkeys`, await backup.seal({ workbondKeys: keys }, pass)); if (!file) return null;
    for (const k of keys) (this.db.workbond.nodes[k.hostId] ||= {}).backedUp = k.address; this.saveDb(); this.tellWorkbond(); return { file, saved: keys.length, bad };
  }
  // ---- Umbra nodes
  umbraState() {
    const all = Object.values(this.umbra);
    return { common: { ...U.COMMON, ...this.db.umbra.common }, nodes: this.db.umbra.nodes, latest: this.latest || null, at: this.umbraAt * 60000, status: Object.fromEntries(this.db.hosts.filter((h) => this.umbra[h.id]).map((h) => { const s = this.umbra[h.id]; return [h.id, { ...s, problems: U.problems(s, all, { backedUp: this.db.umbra.nodes[h.id]?.backedUp }) }]; })) };
  }
  // What a sign-in to this server depends on. A refusal is remembered until one of these changes.
  signIn(id) { const h = this.db.hosts.find((x) => x.id === id) || {}; const sec = ['password', 'passphrase'].map((k) => createHash('sha256').update(this.getSecret(id, k) || '').digest('hex').slice(0, 12)); return JSON.stringify([h.host, h.port, h.user, h.auth, h.keyFile, h.jumpId, sec, this.hostKeyEpoch || 0]); }
  refusedNow(id) { return this.refused.has(id) && this.refused.get(id) === this.signIn(id); }
  tellUmbra() { this.emit('event', 'umbra', this.umbraState()); }
  quietRun(job, meta = {}) { return new Promise((resolve, reject) => { try { this.startRun({ strategy: { concurrency: 20 }, timeout: 60, ...job }, { ...meta, silent: true, onDone: (run) => resolve([...run.results.values()].map((r) => ({ id: r.hostId, name: r.name, state: r.state, message: r.message, out: r.chunks.filter((c) => c[0] === 'out').map((c) => c[1]).join(''), err: r.chunks.filter((c) => c[0] === 'err').map((c) => c[1]).join('') }))) }); } catch (e) { reject(e); } }); }
  async umbraRefresh(ids) {
    // In the background, a server that refused the last sign-in isn't asked again with the same
    // sign-in: servers block addresses after a few failures.
    const hostIds = this.db.hosts.filter((h) => (ids ? ids.includes(h.id) : (this.umbra[h.id]?.installed || this.db.umbra.nodes[h.id]) && !this.refusedNow(h.id))).map((h) => h.id); if (!ids) this.umbraAt = Math.floor(Date.now() / 60000); if (!hostIds.length) return this.umbraState();
    const urgent = () => new Set(Object.entries(this.umbraState().status).flatMap(([id, s]) => s.problems.filter((p) => p[0] === 2).map((p) => `${id}|${p[1].replace(/\d[\d,.]*/g, '#')}`))); const before = urgent();
    for (const r of await this.quietRun({ type: 'umbra', action: 'status', hostIds })) {
      const s = r.state === 'ok' ? U.parseStatus(r.out) : null;
      if (s) this.umbra[r.id] = { ...s, at: Date.now() }; else if (this.umbra[r.id]?.installed) this.umbra[r.id] = { ...this.umbra[r.id], unreachable: r.message || 'It gave no answer' }; else this.umbra[r.id] = { installed: false, failed: r.message || 'It gave no answer', at: Date.now() };
    }
    this.write('umbra-status.json', this.umbra); this.tellUmbra();
    const fresh = [...urgent()].filter((p) => !before.has(p)); if (fresh.length && this.db.settings.notify) { const [id, text] = fresh[0].split('|'); this.platform.notify?.(`Umbra: ${this.db.hosts.find((h) => h.id === id)?.name}`, text + (fresh.length > 1 ? `, and ${fresh.length - 1} more` : '')); }
    return this.umbraState();
  }
  umbraSave(common, nodes) {
    this.db.umbra.common = { ...this.db.umbra.common, ...common }; const used = new Set(Object.values(this.db.umbra.nodes).map((n) => n.slot));
    for (const [id, n] of Object.entries(nodes || {})) { if (!this.db.hosts.some((h) => h.id === id)) continue; const old = this.db.umbra.nodes[id] || {}; let slot = old.slot; if (slot === undefined) { slot = 0; while (used.has(slot)) slot++; used.add(slot); } this.db.umbra.nodes[id] = { ...old, ...n, slot }; }
    this.saveDb(); this.tellUmbra();
  }
  // Every change to nodes goes through here. Running validators are done one at a time.
  async umbraRun(action, hostIds, opt = {}, meta = {}) {
    if (!U.ACTIONS[action]) throw new Error('Unknown action');
    // One change at a time per server: a second one would only wait on the server for the first.
    if (!['logs', 'status', 'signing'].includes(action)) for (const run of this.runs.values()) { if (run.endedAt || run.job?.type !== 'umbra' || ['logs', 'status', 'signing'].includes(run.job.action)) continue; const busy = hostIds.filter((id) => { const r = run.results.get(id); return r && !r.endedAt && !['cancelled', 'skipped'].includes(r.state); }); if (busy.length) { const n = busy.map((id) => this.db.hosts.find((h) => h.id === id)?.name); const what = { deploy: 'a deploy', upgrade: 'an upgrade', restart: 'a restart', start: 'a start', stop: 'a stop', stake: 'a stake', unstake: 'an unstake', unjail: 'an unjail', remove: 'a removal', 'wallet-import': 'a wallet upload', 'register-webhost': 'a webhost registration' }[run.job.action] || run.job.action; throw new Error(`${n.slice(0, 3).join(', ')}${n.length > 3 ? ` and ${n.length - 3} more` : ''} ${n.length === 1 ? 'is' : 'are'} still busy with ${what}, started ${Math.max(1, Math.round((Date.now() - run.startedAt) / 60000))} min ago. Wait for it to finish, or cancel it in its results, then try again.`); } }
    const job = { type: 'umbra', action, hostIds, sudo: { on: true, unlessRoot: true, useLogin: true }, timeout: action === 'deploy' || action === 'upgrade' ? 3600 : 900, okCodes: '0', amount: opt.amount, force: !!opt.force };
    if (action === 'deploy') { const c = { ...U.COMMON, ...this.db.umbra.common }; if (c.switchUser) { const k = (await this.listKeys()).filter((x) => x.hasPrivate); const key = k.find((x) => x.path === c.keyPath) || k.find((x) => /ed25519$/.test(x.path)) || k[0]; if (!key) throw new Error('Create an SSH key on the Keys page first. The umbra user signs in with it.'); c.adminKey = key.pub; c.keyPath = key.path; } job.common = c; job.nodes = Object.fromEntries(hostIds.map((id) => [id, this.db.umbra.nodes[id]])); job.takeOver = !!opt.takeOver; job.stopOld = !!opt.stopOld; job.fresh = !!opt.fresh; job.stakeAgain = !!opt.stakeAgain; if (this.lab) job.lab = this.lab; }
    const domains = action === 'deploy' ? hostIds.map((id) => (job.nodes[id]?.webhost && job.nodes[id].domain || '').toLowerCase()).filter(Boolean) : []; if (new Set(domains).size !== domains.length) throw new Error('Two servers have the same domain. Each webhost needs its own.');
    const live = hostIds.some((id) => this.umbra[id]?.installed); // One live node at a time. Upgrades and restarts stop at the first failure so a bad version can't
    // take several validators down; a deploy goes on, since a server that fails it is left as it was.
    job.strategy = action === 'logs' ? { concurrency: 10 } : live ? { concurrency: 1, ...(['upgrade', 'restart'].includes(action) ? { stopAfter: 1 } : {}) } : { concurrency: 5 };
    return this.startRun(job, { title: meta.title, creds: meta.creds, onDone: async (run) => { try { if (action === 'deploy' && job.common.switchUser) await this.umbraSignIn([...run.results.values()].filter((r) => r.state === 'ok').map((r) => r.hostId), job.common.keyPath); if (action !== 'logs') await this.umbraRefresh(hostIds); } catch (e) { this.emit('event', 'error', e.message); } } });
  }
  // Switches a saved server to the umbra user, once signing in that way has been seen to work.
  async umbraSignIn(ids, keyPath) {
    for (const id of ids) {
      const h = this.db.hosts.find((x) => x.id === id); if (!h || (h.user === 'umbra' && h.keyFile === keyPath)) continue;
      const trial = { ...h, user: 'umbra', auth: 'key', keyFile: keyPath }; const spec = A.build(this.db, trial, { type: 'command', interpreter: 'sh', command: 'sudo -n true' }, this.ctx()); const r = await runProcess(spec, { timeout: 30, onData() {} }).promise;
      if (r.code === 0) Object.assign(h, trial); else this.emit('event', 'error', `${h.name} was deployed, but signing in as umbra did not work, so its saved sign-in was left alone`);
    }
    this.saveDb();
  }
  async umbraLatest() {
    const repo = { ...U.COMMON, ...this.db.umbra.common }.repo; if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Write the repository as owner/name');
    const get = (u) => (this.platform.fetch || fetch)(u, { headers: { 'user-agent': 'umbra-fleet' }, signal: AbortSignal.timeout(15000) }); const r = await get(`https://api.github.com/repos/${repo}/releases/latest`);
    if (r.status === 200) { const d = await r.json(); this.latest = { version: String(d.tag_name).replace(/^v/, ''), release: true, at: Date.parse(d.published_at) || null }; }
    else if (r.status === 404) { const p = await get(`https://raw.githubusercontent.com/${repo}/main/app/package.json`); if (p.status !== 200) throw new Error(`${repo} could not be read on GitHub`); this.latest = { version: (await p.json()).version, release: false }; }
    else throw new Error(`GitHub did not answer (HTTP ${r.status})`);
    this.tellUmbra(); return this.latest;
  }
  async umbraBackup(ids, pass, creds) {
    if (String(pass || '').length < 8) throw new Error('Use at least 8 characters'); const res = await this.quietRun({ type: 'umbra', action: 'wallet-export', hostIds: ids, sudo: { on: true, unlessRoot: true, useLogin: true } }, { creds }); const keys = []; const bad = [];
    for (const r of res) { const l = r.out.split('\n').find((x) => x.startsWith('FLEETKEY ')); try { keys.push({ ...JSON.parse(l.slice(9)), server: r.name, hostId: r.id }); } catch { bad.push(`${r.name}: ${r.err.trim().split('\n').at(-1) || r.message || 'no wallet found'}`); } }
    if (!keys.length) throw new Error(bad[0] || 'No keys were found'); const file = await this.platform.saveFile(`umbra-keys-${new Date().toISOString().slice(0, 10)}.umbrakeys`, await backup.seal({ umbraKeys: keys }, pass)); if (!file) return null;
    for (const k of keys) (this.db.umbra.nodes[k.hostId] ||= {}).backedUp = k.address; this.saveDb(); this.tellUmbra(); return { file, saved: keys.length, bad };
  }
  async umbraOpenKeys(text, pass) { const d = await backup.open(text, pass); if (!Array.isArray(d.umbraKeys)) throw new Error('This backup holds no Umbra keys'); this.openKeys = d.umbraKeys; return d.umbraKeys.map((k) => ({ address: k.address, server: k.server })); }
  // The user's own wallet file. Without a passphrase it is only recognised; with one it is made ready to install.
  async umbraOpenWallet(text, pass) { const k = keystore.check(text); if (pass === undefined) return { address: k.address }; await keystore.verify(k, String(pass)); this.openKeys = [{ address: k.address, keystore: k, passphrase: String(pass) }]; return { address: k.address }; }
  // Puts a key on a server, after making sure it isn't signing anywhere.
  // The settings a deploy would send, checked before anything is asked or started.
  umbraCheckDeploy(hostIds) { const c = { ...U.COMMON, ...this.db.umbra.common }; U.nodeFlags(c.extra, 'Node flags for every server'); for (const id of hostIds) { const n = { ...U.NODE, ...this.db.umbra.nodes[id] }; const name = this.db.hosts.find((h) => h.id === id)?.name || 'this server'; U.nodeFlags(n.flags, `Node flags for ${name}`); if (n.api) U.apiPort(n.apiPort, name); } return true; }
  // The person's other nodes that run this wallet now.
  umbraKeyUsers(address, hostId) { return Object.entries(this.umbra).filter(([id, s]) => id !== hostId && s.address === address && (s.service?.active || s.unreachable)).map(([id, s]) => ({ id, name: this.db.hosts.find((h) => h.id === id)?.name || id, unreachable: !!s.unreachable })); }
  // Stops them, one by one, before the wallet goes on another server.
  async umbraStopKeyUsers(address, hostId, creds, allServices) {
    const users = this.umbraKeyUsers(address, hostId).filter((u) => !u.unreachable);
    for (const u of users) { const [r] = await this.quietRun({ type: 'umbra', action: 'stop', allServices: !!allServices, hostIds: [u.id], timeout: 300, okCodes: '0', sudo: { on: true, unlessRoot: true, useLogin: true } }, { creds }); if (r.state !== 'ok') throw new Error(`${u.name} could not be stopped: ${(r.err || '').trim().split('\n').at(-1)?.replace(/^error: /, '') || r.message}. Nothing was installed.`); }
    if (users.length) await this.umbraRefresh(users.map((u) => u.id)); return users.map((u) => u.name);
  }
  // override: the person has said to install even though the key looks in use elsewhere (their call: the
  // checks can be out of date, e.g. right after stopping the other copy).
  async umbraInstallKey(address, hostId, sure, creds, replace, override) {
    const k = this.openKeys?.find((x) => x.address === address); if (!k) throw new Error('Open the key backup again'); await this.umbraRefresh(Object.keys(this.umbra).filter((id) => this.umbra[id].installed));
    const user = !override && Object.entries(this.umbra).find(([id, s]) => id !== hostId && s.address === address && (s.service?.active || s.unreachable)); if (user) throw new Error(`${this.db.hosts.find((h) => h.id === user[0])?.name} ${user[1].unreachable ? 'had this key and can’t be reached to check it has stopped' : 'is running with this key'}. Stop it there first: two copies signing lose 5% of the stake.`);
    const waiting = !override && this.db.hosts.find((h) => h.id !== hostId && this.db.umbra.nodes[h.id]?.wallet === address && !this.umbra[h.id]?.installed); if (waiting) throw new Error(`${waiting.name} already holds this wallet and is waiting to be deployed. One wallet can run on one server only. If that server is gone, delete it from your servers first.`);
    // The same wallet again on the server that already runs it is not a second copy.
    const here = this.umbra[hostId]?.address === address;
    const witness = here || override ? null : Object.entries(this.umbra).find(([, s]) => s.answering && !s.unreachable && s.address !== address)?.[0]; let known = here;
    if (witness) { const [r] = await this.quietRun({ type: 'umbra', action: 'signing', address, hostIds: [witness], sudo: { on: true, unlessRoot: true, useLogin: true } }, { creds }); if (/FLEETSIGNING yes/.test(r.out)) throw new Error('This key signed a block in the last minute or two, so it is running somewhere. Stop it there first: two copies signing lose 5% of the stake.'); known = /FLEETSIGNING no/.test(r.out); }
    if (!known && !sure && !override) return { unsure: true };
    const [r] = await this.quietRun({ type: 'umbra', action: 'wallet-import', replace: !!replace, hostIds: [hostId], timeout: 600, sudo: { on: true, unlessRoot: true, useLogin: true } }, { creds: { ...creds, stdin: JSON.stringify({ keystore: k.keystore, passphrase: k.passphrase }) } }); if (r.state !== 'ok') throw new Error(r.err.trim().split('\n').at(-1)?.replace(/^error: /, '') || r.message); Object.assign(this.db.umbra.nodes[hostId] ||= {}, { backedUp: address, wallet: address }, replace && this.umbra[hostId]?.installed ? { staking: false } : {}); this.saveDb(); if (this.umbra[hostId]?.installed) await this.umbraRefresh([hostId]); this.tellUmbra(); return { done: true };
  }
  importFleetSsh() {
    const f = ['Fleet SSH', 'fleet-ssh'].map((n) => path.join(path.dirname(this.dir), n, 'data.json')).find((x) => fs.existsSync(x)); if (!f) throw new Error('Fleet SSH has no saved servers on this computer'); const d = JSON.parse(fs.readFileSync(f, 'utf8')); const name = new Map(d.hosts.map((h) => [h.id, h.name]));
    return this.importHosts(d.hosts.map((h) => ({ ...h, jumpName: name.get(h.jumpId), options: clean(h.options, { allowLocal: false }) })));
  }

  // ---- encrypted backup of everything except history
  async exportBackup(pass) {
    if (String(pass || '').length < 8) throw new Error('Use at least 8 characters');
    const secrets = {}; for (const k of new Set([...Object.keys(this.secrets), ...Object.keys(this.memorySecrets)])) { const [id, kind] = k.split(':'); const v = this.getSecret(id, kind); if (v) secrets[k] = v; }
    return this.platform.saveFile(`fleet-ssh-${new Date().toISOString().slice(0, 10)}.fleetbackup`, await backup.seal({ db: this.db, secrets }, pass));
  }
  async restoreBackup(text, pass) {
    const d = await backup.open(text, pass); if (!d.db) throw new Error('This file holds Umbra keys, not a full backup. Open it on the Deploy page.'); const db = { ...structuredClone(DEFAULTS), ...d.db }; db.settings = { ...DEFAULTS.settings, ...d.db.settings };
    if (this.runs.size) throw new Error('Wait for current runs to finish first');
    for (const c of COLLECTIONS) if (!Array.isArray(db[c]) || db[c].some((x) => !ID.test(x.id))) throw new Error('This backup is damaged');
    db.hosts.forEach((h) => this.normalizeHost(h)); db.options = clean(db.options);
    const before = path.join(this.dir, `data.before-restore-${Date.now()}.json`); if (fs.existsSync(path.join(this.dir, 'data.json'))) fs.copyFileSync(path.join(this.dir, 'data.json'), before);
    for (const id of this.tunnels.keys()) this.stopTunnel(id);
    this.db = db; this.secrets = {}; this.memorySecrets = {}; this.status = {}; this.books.clear(); let temp = false;
    for (const [k, v] of Object.entries(d.secrets)) { if (this.platform.canEncrypt?.()) this.secrets[k] = this.platform.encrypt(v); else { this.memorySecrets[k] = v; temp = true; } }
    this.write('secrets.json', this.secrets); this.saveDb(); this.platform.settingsChanged?.(this.db.settings); return { hosts: db.hosts.length, temp };
  }

  // ---- schedules (while the app is running)
  tick(now = Date.now()) {
    const minute = Math.floor(now / 60000);
    if (minute <= this.lastTick) return;
    // After sleep, skip what was missed instead of running it all at once.
    this.lastTick = minute; const d = new Date(minute * 60000);
    for (const s of this.db.schedules) {
      try { if (s.enabled && cron.matches(cron.parse(s.cron), d)) this.runSchedule(s); } catch (e) { this.emit('event', 'error', `Schedule "${s.name}" did not run: ${e.message}`); }
    }
    this.emit('event', 'data', this.getState());
    if (this.db.umbra.common.watch !== false && minute - this.umbraAt >= 5) this.umbraRefresh().catch(() => {});
    if (this.db.workbond?.common.watch !== false && minute - this.workbondAt >= 5 && Object.keys(this.db.workbond?.nodes || {}).length) this.workbondRefresh().catch(() => {});
  }
  runSchedule(s) {
    if ([...this.runs.values()].some((r) => r.source === s.id)) { this.emit('event', 'error', `Schedule "${s.name}" was skipped because its last run is still going`); return; }
    if (this.db.runbooks.some((r) => r.id === s.jobId)) { this.startRunbook(s.jobId, { source: s.id }); s.lastRun = Date.now(); this.write('data.json', this.db); return; }
    const job = this.db.jobs.find((j) => j.id === s.jobId);
    if (!job) throw new Error('its job was deleted');
    const run = this.startRun(job, { title: s.name, source: s.id }); s.lastRun = Date.now(); s.lastRunId = run.runId; this.write('data.json', this.db);
    return run;
  }
  describeCron(expr) { const out = []; let d = new Date(); for (let i = 0; i < 3; i++) { d = cron.next(expr, d); if (!d) break; out.push(d.getTime()); } return out; }

  // ---- tunnels
  checkTunnel(t) {
    if (!this.db.hosts.some((h) => h.id === t.hostId)) throw new Error('Choose a server for the tunnel');
    const port = (p, n) => { if (!(Number.isInteger(+p) && +p > 0 && +p < 65536)) throw new Error(`Enter a ${n} between 1 and 65535`); };
    if (!['local', 'remote', 'dynamic'].includes(t.kind)) throw new Error('Choose a tunnel direction');
    port(t.port, 'listening port'); if (t.kind !== 'dynamic') { port(t.targetPort, 'destination port'); if (!/^[\w.:-]+$/.test(t.targetHost || '')) throw new Error('Enter a destination address'); }
    if (t.bind && !/^[\w.:*-]+$/.test(t.bind)) throw new Error('The listening address is not valid');
  }
  startTunnel(id) {
    const t = this.db.tunnels.find((x) => x.id === id); if (!t) throw new Error('That tunnel no longer exists');
    if (this.tunnels.get(id)?.wanted) return;
    const entry = { wanted: true, info: { state: 'connecting', message: '' }, delay: 2000 }; this.tunnels.set(id, entry);
    const set = (state, message = '') => { entry.info = { state, message, since: Date.now() }; this.emit('event', 'tunnel', { id, ...entry.info }); };
    const open = async () => {
      if (!entry.wanted) return;
      set('connecting');
      let spec;
      try {
        const host = this.db.hosts.find((h) => h.id === t.hostId); if (!host) throw new Error('Its server was deleted');
        spec = A.build(this.db, host, { type: 'check', options: { ExitOnForwardFailure: 'yes', LogLevel: 'VERBOSE', ControlMaster: 'no', ControlPath: 'none' } }, this.ctx());
        await this.resolvePasswordName(spec);
        const o = { ...spec.conn.opts }; for (const k of ['LocalForward', 'RemoteForward', 'DynamicForward', 'RemoteCommand', 'RequestTTY', 'SessionType', 'ClearAllForwardings']) delete o[k];
        const b = (h) => (h.includes(':') ? `[${h}]` : h); const listen = `${t.bind ? b(t.bind) + ':' : ''}${t.port}`;
        spec.args = [...spec.conn.cfg, ...A.optionArgs(o), '-N', '-T', { local: '-L', remote: '-R', dynamic: '-D' }[t.kind], t.kind === 'dynamic' ? listen : `${listen}:${b(t.targetHost)}:${t.targetPort}`, '--', A.bare(host.host)];
      } catch (e) { entry.wanted = false; set('failed', e.message); return; }
      if (!entry.wanted) return;
      let err = '';
      entry.proc = runProcess({ ...spec, keepInput: true }, { onData: (_, d) => { err = (err + d).slice(-4000); if (entry.info.state === 'connecting' && /Authenticated to /.test(err)) setTimeout(() => { if (entry.info.state === 'connecting' && entry.wanted) { entry.delay = 2000; set('up'); } }, 400); } });
      const x = await entry.proc.promise;
      if (!entry.wanted) return;
      const msg = x.error || err.trim().split('\n').filter((l) => !/^(Transferred|Bytes per|Authenticated)/.test(l)).at(-1)?.trim() || 'The connection closed';
      if (t.reconnect && !x.error) { set('retrying', msg); entry.timer = setTimeout(open, entry.delay); entry.delay = Math.min(entry.delay * 2, 60000); } else { entry.wanted = false; set('failed', msg); }
    };
    open();
  }
  startAutoTunnels() { for (const t of this.db.tunnels) if (t.auto) this.startTunnel(t.id); }
  stopTunnel(id) { const e = this.tunnels.get(id); if (!e) return; e.wanted = false; clearTimeout(e.timer); e.proc?.kill(); e.info = { state: 'off' }; this.emit('event', 'tunnel', { id, state: 'off' }); }

  // ---- keys and host keys
  async tool(file, args, { env, input, timeout = 30 } = {}) {
    let out = ''; let err = '';
    const r = await runProcess({ file, args, env: env || process.env, stdin: input }, { timeout, onData: (s, d) => { if (s === 'out') out += d; else err += d; } }).promise;
    if (r.error) throw new Error(r.error);
    return { code: r.code, out, err, timedOut: r.timedOut };
  }
  async versions() { const b = this.bins(); const ssh = await this.tool(b.ssh, ['-V']).then((r) => (r.err + r.out).trim()).catch((e) => e.message); const rsync = await this.tool(b.rsync, ['--version']).then((r) => r.out.split('\n')[0]).catch(() => 'Not installed'); return { ssh, rsync }; }
  async algorithms() { const out = {}; for (const [k, v] of Object.entries({ Ciphers: 'cipher', MACs: 'mac', KexAlgorithms: 'kex', HostKeyAlgorithms: 'HostKeyAlgorithms', PubkeyAcceptedAlgorithms: 'PubkeyAcceptedAlgorithms', CASignatureAlgorithms: 'sig', HostbasedAcceptedAlgorithms: 'HostKeyAlgorithms' })) out[k] = await this.tool(this.bins().ssh, ['-Q', v]).then((r) => (r.code === 0 ? r.out.trim().split('\n') : [])).catch(() => []); return out; }
  async effectiveConfig(hostId) { const h = this.db.hosts.find((x) => x.id === hostId); const c = A.connect(this.db, h, this.ctx()); const r = await this.tool(this.bins().ssh, [...c.cfg, '-G', ...A.optionArgs(c.opts), '--', A.bare(h.host)]); if (r.code) throw new Error(r.err.trim()); return r.out; }
  sshDir() { return path.join(os.homedir(), '.ssh'); }
  async listKeys() {
    let files = []; try { files = fs.readdirSync(this.sshDir()).filter((f) => f.endsWith('.pub')); } catch {}
    return Promise.all(files.map(async (f) => { const p = path.join(this.sshDir(), f); const r = await this.tool(this.bins().keygen, ['-l', '-f', p]).catch(() => ({ out: '' })); return { path: p.slice(0, -4), pub: fs.readFileSync(p, 'utf8').trim(), info: r.out.trim(), hasPrivate: fs.existsSync(p.slice(0, -4)) }; }));
  }
  async generateKey({ type, bits, name, comment, passphrase }) {
    if (!['ed25519', 'rsa', 'ecdsa', 'ed25519-sk', 'ecdsa-sk'].includes(type)) throw new Error('Choose a key type');
    if (!/^[\w.-]+$/.test(name || '') || name.startsWith('.')) throw new Error('Use letters, numbers, dots, dashes and underscores in the file name');
    const f = path.join(this.sshDir(), name); if (fs.existsSync(f) || fs.existsSync(f + '.pub')) throw new Error(`${f} already exists. Choose another name.`);
    fs.mkdirSync(this.sshDir(), { recursive: true, mode: 0o700 });
    const args = ['-q', '-t', type, '-f', f, '-C', comment || `${os.userInfo().username}@${os.hostname()}`]; if (bits && ['rsa', 'ecdsa'].includes(type)) args.push('-b', String(+bits));
    if (!passphrase) args.push('-N', '');
    const r = await this.tool(this.bins().keygen, args, { timeout: 120, env: passphrase ? A.askpassEnv(this.askpass, [{ passphrase }]) : undefined });
    if (r.code) throw new Error((r.err || r.out).trim() || 'ssh-keygen failed'); return this.listKeys();
  }
  async agentKeys() { const r = await this.tool(this.bins().add, ['-l']); return r.code === 2 ? { running: false, keys: [] } : { running: true, keys: r.code === 0 ? r.out.trim().split('\n') : [] }; }
  async agentAdd(file, passphrase, lifetime) { const r = await this.tool(this.bins().add, [...(lifetime ? ['-t', String(lifetime)] : []), '--', file], { env: passphrase ? A.askpassEnv(this.askpass, [{ passphrase }]) : { ...process.env, SSH_ASKPASS_REQUIRE: 'never' } }); if (r.code) throw new Error(r.err.trim() || 'The key could not be added. Check the passphrase.'); }
  async agentClear() { await this.tool(this.bins().add, ['-D']); }
  keyJob(pub, action) {
    const key = String(pub).trim(); if (!/^(ssh-|ecdsa-|sk-)[\w@.-]+ [A-Za-z0-9+/=]+( .*)?$/.test(key)) throw new Error('That is not a public key');
    const body = key.split(' ')[1];
    return action === 'remove' ? `f="$HOME/.ssh/authorized_keys"\n[ -f "$f" ] || exit 0\nt=$(mktemp "$HOME/.ssh/ak.XXXXXX") || exit 1\ngrep -vF -- '${body}' "$f" > "$t"; [ $? -le 1 ] || exit 1\ncat "$t" > "$f" && rm -f "$t" && echo "Key removed"`
      : `umask 077\nmkdir -p "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" || exit 1\nf="$HOME/.ssh/authorized_keys"\nif grep -qF -- '${body}' "$f"; then echo "Key already present"; else\n[ -s "$f" ] && [ -n "$(tail -c1 "$f")" ] && echo >> "$f"\nprintf '%s\\n' ${A.q(key)} >> "$f" && echo "Key added"; fi`;
  }
  knownFile() { const o = this.db.options.UserKnownHostsFile; return A.expand(o ? o.split(/\s+/)[0].replace(/"/g, '') : path.join('~', '.ssh', 'known_hosts')); }
  async scanHostKeys(ids) {
    const hosts = this.db.hosts.filter((h) => ids.includes(h.id)); const out = []; const queue = [...hosts];
    const work = async () => { for (let h; (h = queue.shift());) {
      A.checkHost(h); const at = await this.resolveName(h);
      if (at.via) { out.push({ hostId: h.id, name: h.name, lines: [], prints: [], status: 'jump' }); continue; }
      const r = await this.tool(this.bins().keyscan, ['-T', '8', '-p', String(at.port), '--', at.host]).catch((e) => ({ out: '', err: e.message }));
      const lines = r.out.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => [at.name, ...l.split(' ').slice(1)].join(' ')); let prints = [];
      if (lines.length) prints = (await this.tool(this.bins().keygen, ['-l', '-f', '-'], { input: lines.join('\n') })).out.trim().split('\n');
      const known = await this.tool(this.bins().keygen, ['-F', at.name, '-f', this.knownFile()]).then((x) => x.out).catch(() => '');
      const body = (l) => l.split(' ').slice(1, 3).join(' '); const have = known.split('\n').filter((l) => l && !l.startsWith('#')).map(body);
      out.push({ hostId: h.id, name: h.name, lines, prints, status: !lines.length ? 'none' : !have.length ? 'new' : lines.some((l) => have.includes(body(l))) ? 'known' : 'changed' });
    } };
    await Promise.all(Array.from({ length: 12 }, work)); return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  async trustHostKeys(items) {
    this.hostKeyEpoch = (this.hostKeyEpoch || 0) + 1;
    const f = this.knownFile(); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    for (const it of items) {
      if (!it.lines?.length) continue;
      if (it.lines.some((l) => !/^\S+ [\w@.-]+ [A-Za-z0-9+/=]+$/.test(l))) throw new Error('A host key could not be read');
      if (fs.existsSync(f)) await this.tool(this.bins().keygen, ['-R', it.lines[0].split(' ')[0], '-f', f]);
      const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      fs.appendFileSync(f, (old && !old.endsWith('\n') ? '\n' : '') + it.lines.join('\n') + '\n', { mode: 0o600 });
    }
  }
  async forgetHostKeys(ids) { this.hostKeyEpoch = (this.hostKeyEpoch || 0) + 1; for (const h of this.db.hosts.filter((x) => ids.includes(x.id))) await this.tool(this.bins().keygen, ['-R', (await this.resolveName(h)).name, '-f', this.knownFile()]); }

  // Opens an ordinary terminal window. Saved passwords are not passed to it.
  openTerminal(id) {
    const h = this.db.hosts.find((x) => x.id === id); if (!h) throw new Error('That server no longer exists');
    const c = A.connect(this.db, h, { getSecret: () => '', bins: this.bins(), interactive: true });
    const argv = [this.bins().ssh, ...c.cfg, ...A.optionArgs(c.opts), '--', A.bare(h.host)];
    const go = (f, a) => new Promise((ok, no) => { const p = spawn(f, a, { detached: true, stdio: 'ignore' }); p.on('error', no); p.on('spawn', () => { p.unref(); ok(); }); });
    if (process.platform === 'darwin') { const f = path.join(this.dir, 'bin', `terminal-${h.id}.command`); fs.writeFileSync(f, `#!/bin/sh\nexec ${argv.map(A.q).join(' ')}\n`, { mode: 0o700 }); return go('open', [f]); }
    if (A.WIN) return go('conhost.exe', argv);
    return [['x-terminal-emulator', ['-e', ...argv]], ['gnome-terminal', ['--', ...argv]], ['konsole', ['-e', ...argv]], ['xfce4-terminal', ['-x', ...argv]], ['xterm', ['-e', ...argv]]]
      .reduce((p, [f, a]) => p.catch(() => go(f, a)), Promise.reject()).catch(() => { throw new Error('No terminal program was found'); });
  }
  shutdown() { clearInterval(this.timer); for (const id of this.tunnels.keys()) this.stopTunnel(id); for (const r of this.runs.values()) r.cancel(); }
}
// The only methods the window may call.
const API = ['getState', 'inspectPaths', 'getCatalog', 'save', 'updateHosts', 'remove', 'setSecret', 'saveOptions', 'saveSettings', 'previewImport', 'importSshConfig', 'importHosts', 'exportHosts', 'pick', 'openText', 'preview', 'startRun', 'cancelRun', 'pauseRun', 'sendInput', 'closeInput', 'getRun', 'deleteHistory', 'exportRun', 'exportRunFolder', 'getStatus', 'refreshStatus', 'startRunbook', 'cancelRunbook', 'runbookNeeds', 'exportBackup', 'restoreBackup', 'workbondState', 'workbondRefresh', 'workbondRun', 'workbondSave', 'workbondCheckDeploy', 'workbondLatest', 'workbondBackup', 'workbondToken', 'umbraState', 'umbraRefresh', 'umbraRun', 'umbraSave', 'umbraLatest', 'umbraBackup', 'umbraOpenKeys', 'umbraKeyUsers', 'umbraCheckDeploy', 'umbraStopKeyUsers', 'umbraOpenWallet', 'umbraInstallKey', 'importFleetSsh', 'describeCron', 'startTunnel', 'stopTunnel', 'versions', 'algorithms', 'effectiveConfig', 'listKeys', 'generateKey', 'agentKeys', 'agentAdd', 'agentClear', 'keyJob', 'scanHostKeys', 'trustHostKeys', 'forgetHostKeys', 'openTerminal'];
module.exports = { Core, API, RISKY };
