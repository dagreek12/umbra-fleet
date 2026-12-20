'use strict';
// Turns a saved server plus a job into an exact ssh/scp/rsync command line.
// Secrets never go into arguments: they reach ssh through the askpass helper's
// environment, and sudo through standard input.
const path = require('path');
const os = require('os');
const { clean } = require('./options');

// Backslashes go outside the quotes too, because fish treats them as escapes inside.
const q = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/['\\]/g, (c) => `'\\${c}'`)}'`);
const READY = '\u0002fleet-ready\u0002';
const WIN = process.platform === 'win32';
const expand = (p) => (/^~(?=$|[\\/])/.test(p) ? os.homedir() + p.slice(1) : p);

function checkHost(h) {
  if (!h.host || !/^[A-Za-z0-9_.:%[\]-]+$/.test(h.host) || h.host.startsWith('-')) throw new Error(`"${h.host || ''}" is not a valid server address`);
  if (h.user && (/[\s'"`$\;&<>|(){}\0]/.test(h.user) || h.user.startsWith('-'))) throw new Error(`"${h.user}" is not a valid user name`);
  if (h.port && !(Number.isInteger(+h.port) && +h.port > 0 && +h.port < 65536)) throw new Error(`"${h.port}" is not a valid port`);
}
const bare = (h) => h.replace(/^\[|\]$/g, '');

// Later layers win: all servers < group < server. The run's own options come last, in connection().
function mergeOptions(db, host) {
  return Object.assign({}, clean(db.options), clean(db.groups?.[host.group]?.options), clean(host.options));
}
const groupVars = (db, host) => Object.assign({}, db.groups?.[host.group]?.vars, host.vars);

// "quote" keeps file names with spaces in one piece, as ssh_config requires.
const FILES = new Set(['IdentityFile', 'CertificateFile', 'ControlPath', 'RevokedHostKeys', 'IdentityAgent', 'PKCS11Provider']);
function optionArgs(opts) {
  const out = [];
  for (const [k, v] of Object.entries(opts)) {
    // ssh only honours the first SetEnv on the command line, so join them.
    const list = k === 'SetEnv' && Array.isArray(v) ? [v.map((x) => (/\s/.test(x) && !x.includes('"') ? `"${x}"` : x)).join(' ')] : [].concat(v);
    for (const x of list) out.push('-o', `${k}=${FILES.has(k) && /\s/.test(x) && !x.startsWith('"') ? `"${x}"` : x}`);
  }
  return out;
}

function jumpChain(db, host) {
  const chain = [];
  const seen = new Set([host.id]);
  let cur = host;
  while (cur.jumpId) {
    const next = db.hosts.find((h) => h.id === cur.jumpId);
    if (!next) throw new Error(`The jump server saved for ${cur.name} no longer exists`);
    if (seen.has(next.id)) throw new Error(`The jump servers for ${host.name} form a loop`);
    seen.add(next.id); chain.push(next); cur = next;
  }
  return chain;
}

function connection(db, host, runOptions, secrets, forJump, interactive) {
  checkHost(host);
  const opts = mergeOptions(db, host);
  if (host.port) opts.Port = String(host.port);
  if (host.user) opts.User = host.user;
  if (host.keyFile) { opts.IdentityFile = [host.keyFile]; opts.IdentitiesOnly ??= 'yes'; }
  // Offering keys first can use up the server's allowed attempts.
  if (host.auth === 'password') opts.PreferredAuthentications ??= 'password,keyboard-interactive';
  if (!forJump) Object.assign(opts, clean(runOptions));
  if (forJump) for (const k of ['LocalForward', 'RemoteForward', 'DynamicForward', 'RemoteCommand', 'RequestTTY', 'SessionType', 'Tunnel', 'LocalCommand', 'ControlMaster', 'ControlPath', 'ControlPersist']) delete opts[k];
  if (interactive) { delete opts.BatchMode; opts.StrictHostKeyChecking ??= 'ask'; return opts; }
  const anySecret = secrets.some((s) => s.password || s.passphrase);
  if (!opts.BatchMode && !anySecret) opts.BatchMode = 'yes';
  if (anySecret) opts.NumberOfPasswordPrompts ??= '1';
  opts.StrictHostKeyChecking ??= 'accept-new';
  if (opts.StrictHostKeyChecking === 'ask') opts.StrictHostKeyChecking = 'yes'; // nobody can answer a prompt
  return opts;
}

// Builds { opts, env, secrets } for one server, including nested jump servers.
function connect(db, host, { runOptions, getSecret, bins, interactive }) {
  const ownRoute = Object.keys(clean(runOptions)).some((k) => k === 'ProxyJump' || k === 'ProxyCommand');
  const chain = ownRoute ? [] : jumpChain(db, host);
  const all = [host, ...chain].map((h) => ({
    match: bare(h.host).toLowerCase(), host: h,
    password: h.auth === 'password' || h.auth === 'any' ? getSecret(h.id, 'password') : '',
    passphrase: getSecret(h.id, 'passphrase'), keyFile: h.keyFile,
  }));
  const opts = connection(db, host, runOptions, all, false, interactive);
  const cfg = db.settings?.configFile ? ['-F', expand(db.settings.configFile)] : [];
  if (chain.length) {
    let proxy = null;
    for (const j of [...chain].reverse()) {
      const jo = connection(db, j, null, all, true, interactive);
      if (proxy) { jo.ProxyCommand = proxy; delete jo.ProxyJump; }
      const argv = [bins.ssh, ...cfg, ...optionArgs(jo), '-W', '[%h]:%p', '--', bare(j.host)];
      const quote = WIN ? (s) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s) : q;
      // %h and %p belong to the outer connection; other percent signs are literal.
      proxy = argv.map((a) => (a === '[%h]:%p' ? quote(a) : quote(a.replace(/%/g, '%%')))).join(' ');
      if (!WIN) proxy = 'exec ' + proxy;
    }
    opts.ProxyCommand = proxy;
    delete opts.ProxyJump;
  }
  return { opts, cfg, secrets: all };
}

function askpassEnv(askpass, secrets, extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (k.startsWith('FLEET_')) delete env[k];
  let n = 0; let k = 0;
  for (const s of secrets) {
    if (s.password) { env[`FLEET_H${n}`] = s.match; env[`FLEET_P${n}`] = s.password; n++; }
    if (s.passphrase) { env[`FLEET_K${k}`] = s.keyFile ? expand(s.keyFile) : ''; env[`FLEET_W${k}`] = s.passphrase; k++; }
  }
  if (n || k) {
    env.FLEET_N = String(n); env.FLEET_M = String(k);
    env.SSH_ASKPASS = askpass; env.SSH_ASKPASS_REQUIRE = 'force'; env.DISPLAY ||= ':0';
  }
  return env;
}

// {{name}} placeholders. Anything unknown is left alone, so Docker/Go templates
// such as {{.Names}} pass through untouched. {{name|q}} adds shell quotes.
const TOKEN = /\{\{\s*([A-Za-z_]\w*)\s*(\|\s*q)?\s*\}\}/g;
function render(text, db, host, index = 0) {
  const now = new Date();
  const vars = { ...groupVars(db, host), name: host.name, host: host.host, user: host.user || '', port: String(host.port || 22), group: host.group || '', index: String(index + 1), date: now.toISOString().slice(0, 10), time: now.toISOString().slice(11, 19).replace(/:/g, '-') };
  return String(text ?? '').replace(TOKEN, (all, name, quoted) => {
    if (!(name in vars)) {
      if (db.hosts.some((h) => name in groupVars(db, h))) throw new Error(`${host.name} has no value for the variable "${name}"`);
      return all;
    }
    return quoted ? `'${String(vars[name]).replace(/'/g, `'\\''`)}'` : String(vars[name]);
  });
}

const INTERP = {
  sh: ['sh', '-c'], bash: ['bash', '-c'], 'bash-login': ['bash', '-lc'], zsh: ['zsh', '-c'],
  python3: ['python3', '-c'], perl: ['perl', '-e'], node: ['node', '-e'], ruby: ['ruby', '-e'], php: ['php', '-r'],
};
function remoteCommand(job, text, env, cwd, hasSudoPassword) {
  const it = job.interpreter || 'sh';
  const sudo = job.sudo?.on;
  if (it === 'raw' || it === 'powershell') {
    if (sudo) throw new Error('sudo needs a Unix shell. Choose another "Run with" setting.');
    if (it === 'raw') {
      if (env.length || cwd) throw new Error('Variables and a working folder need a shell. Choose another "Run with" setting.');
      return { cmd: text };
    }
    const ps = (s) => `'${s.replace(/'/g, "''")}'`;
    const script = env.map(([k, v]) => `$env:${k}=${ps(v)}\n`).join('') + (cwd ? `Set-Location -ErrorAction Stop ${ps(cwd)}\n` : '') + "$ProgressPreference='SilentlyContinue'\n" + text;
    return { cmd: 'powershell -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64') };
  }
  const [bin, flag] = INTERP[it] || INTERP.sh;
  // ~ must stay outside the quotes to mean the home folder.
  const dir = cwd && (/^~(\/|$)/.test(cwd) ? '~' + (cwd.length > 1 ? '/' + q(cwd.slice(2)) : '') : q(cwd));
  const setup = (dir ? `cd -- ${dir} || exit 1\n` : '') + env.map(([k, v]) => `export ${k}=${q(v)}\n`).join('');
  const body = it === 'sh' || it === 'bash' || it === 'zsh' || it === 'bash-login' ? `${bin} ${flag} ${q(setup + text)}` : `sh -c ${q(`${setup}exec ${bin} ${flag} ${q(text)}`)}`;
  if (!sudo) return { cmd: body };
  const as = job.sudo.user ? `-u ${q(job.sudo.user)} ` : '';
  const root = job.sudo.unlessRoot && !job.sudo.user; const direct = root ? `if [ "$(id -u)" = 0 ]; then exec ${body}; fi; ` : '';
  if (!hasSudoPassword) return { cmd: root ? `sh -c ${q(`${direct}exec sudo -n -- ${body}`)}` : `sudo -n ${as}-- ${body}` };
  // Say when ready, read the password with echo off, authenticate, then run.
  const wrap = `stty -echo 2>/dev/null; printf '\\002fleet-ready\\002'; IFS= read -r p; stty echo 2>/dev/null; ${direct}printf '%s\\n' "$p" | sudo -S -p '' -v || exit 1; unset p; sudo -n ${as}-- ${body}`;
  return { cmd: `sh -c ${q(wrap)}`, ready: true };
}

const safeName = (s) => String(s).replace(/[^\w.@-]+/g, '_').replace(/^\.+/, '_') || 'server';
// Names that look the same once cleaned up get a piece of the id added.
const folderName = (db, host) => { const n = safeName(host.name); return db.hosts.some((h) => h.id !== host.id && safeName(h.name).toLowerCase() === n.toLowerCase()) ? `${n}-${host.id.slice(0, 8)}` : n; };
function rsyncQuote(a) {
  if (!/[\s'"]/.test(a)) return a;
  if (!a.includes('"')) return `"${a}"`;
  if (!a.includes("'")) return `'${a}'`;
  throw new Error('rsync cannot pass an SSH option that contains both kinds of quotes. Use scp for this server.');
}

// The whole command for one server.
function build(db, host, job, ctx, index = 0) {
  const { getSecret, bins, askpass } = ctx;
  const c = connect(db, host, { runOptions: job.options, getSecret, bins });
  const dest = bare(host.host);
  const r = (t) => render(t, db, host, index);
  const base = { cwd: undefined, env: askpassEnv(askpass, c.secrets), conn: c };
  const ssh = (extra, cmd) => ({ ...base, file: bins.ssh, args: [...c.cfg, ...optionArgs(c.opts), ...extra, '--', dest, ...(cmd ? [cmd] : [])] });

  if (job.type === 'check') return ssh(['-T'], 'exit 0');
  if (job.type === 'live') { c.opts.RequestTTY = 'force'; return { ...ssh([]), keepInput: true }; }
  if (job.type === 'upload' || job.type === 'download') {
    const up = job.type === 'upload';
    const t = job.transfer || {};
    for (const k of ['LocalForward', 'RemoteForward', 'DynamicForward', 'RemoteCommand', 'RequestTTY']) delete c.opts[k];
    const locals = String(t.local || '').split('\n').map((s) => s.trim()).filter(Boolean).map((s) => expand(r(s)));
    const remotes = String(t.remote || '').split('\n').map((s) => s.trim()).filter(Boolean).map(r);
    if (!locals.length) throw new Error(up ? 'Choose a file to upload' : 'Choose a folder to download into');
    if (!remotes.length) throw new Error('Enter the path on the servers');
    if (locals.some((p) => !path.isAbsolute(p))) throw new Error('Use a full path for files on this computer');
    const rh = dest.includes(':') ? `[${dest}]` : dest;
    if (up && remotes.length > 1) throw new Error('Upload to one folder at a time');
    const localDir = path.join(locals[0], folderName(db, host)) + path.sep;
    const pair = up ? [...locals, `${rh}:${remotes[0]}`] : [...remotes.map((p) => `${rh}:${p}`), localDir];
    const mkdir = up ? null : localDir;
    if (t.tool === 'rsync') {
      const a = ['-s', '-v', '--stats', '-e', [bins.ssh, ...c.cfg, ...optionArgs(c.opts)].map(rsyncQuote).join(' ')];
      if (t.recursive !== false) a.push('-r');
      a.push('-l');
      if (t.preserve) a.push('-ptgoD');
      if (t.compress) a.push('-z');
      if (t.limit) a.push(`--bwlimit=${Math.max(1, Math.round(+t.limit / 8))}`);
      if (t.delete) a.push('--delete');
      if (t.dryRun) a.push('--dry-run');
      if (t.checksum) a.push('-c');
      if (t.partial) a.push('--partial');
      for (const x of String(t.exclude || '').split('\n').map((s) => s.trim()).filter(Boolean)) a.push(`--exclude=${x}`);
      if (job.sudo?.on) a.push(`--rsync-path=sudo -n ${job.sudo.user ? `-u ${q(job.sudo.user)} ` : ''}rsync`);
      return { ...base, file: bins.rsync, args: [...a, '--', ...pair], mkdir };
    }
    const a = [...c.cfg, ...optionArgs(c.opts)];
    if (bins.custom) a.push('-S', bins.ssh);
    if (t.recursive !== false) a.push('-r');
    if (t.preserve) a.push('-p');
    if (t.compress) a.push('-C');
    if (t.legacy) a.push('-O');
    if (t.limit) a.push('-l', String(Math.round(+t.limit)));
    return { ...base, file: bins.scp, args: [...a, '--', ...pair], mkdir };
  }
  const text = job.rendered ? job.command : r(job.command);
  if (!text.trim()) throw new Error('Enter a command to run');
  const env = (job.env || []).filter((e) => e.key).map((e) => {
    if (!/^[A-Za-z_]\w*$/.test(e.key)) throw new Error(`"${e.key}" is not a valid variable name`);
    return [e.key, r(e.value)];
  });
  const sudoPw = job.sudo?.on ? getSecret(host.id, 'sudo') || (job.sudo.useLogin ? getSecret(host.id, 'password') : '') : '';
  const rc = remoteCommand(job, text, env, r(job.cwd || '').trim(), !!sudoPw);
  if (Buffer.byteLength(rc.cmd) > (WIN ? 30000 : 120000)) throw new Error('This script is too long to send as a command. Upload it as a file, then run it.');
  if (job.tty) c.opts.RequestTTY = 'force'; else c.opts.RequestTTY = 'no';
  return { ...ssh([], rc.cmd), sudoPassword: rc.ready ? sudoPw : '', stdin: job.stdin ? (job.rendered ? job.stdin : r(job.stdin)) : '', keepInput: !!job.keepInput };
}
const printable = (spec) => [spec.file, ...spec.args].map(q).join(' ');

// Which secrets a job would need that aren't saved.
function missingSecrets(hosts, job, getSecret) {
  const unix = !['raw', 'powershell'].includes(job.interpreter); const sudo = (job.type === 'files' || job.type === 'umbra' || (job.type === 'command' && unix)) && job.sudo?.on;
  return { password: hosts.filter((h) => h.auth === 'password' && !getSecret(h.id, 'password')).map((h) => h.name), sudo: sudo ? hosts.filter((h) => !(job.sudo.unlessRoot && (h.user === 'root' || h.user === 'umbra')) && !getSecret(h.id, 'sudo') && !(job.sudo.useLogin && getSecret(h.id, 'password'))).map((h) => h.name) : [] };
}

module.exports = { folderName, safeName, missingSecrets, build, connect, optionArgs, askpassEnv, render, printable, checkHost, q, READY, expand, bare, WIN };
