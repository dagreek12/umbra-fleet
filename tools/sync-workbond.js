#!/usr/bin/env node
'use strict';
// The Workbond page of this app comes from the Workbond repository (deploy/fleet-page there),
// which Umbra Fleet and Workbond Fleet share. This brings a checkout's copy in:
//
//   npm run sync-workbond -- /path/to/Workbond            copy the files, record what was copied
//   npm run sync-workbond -- /path/to/Workbond --check    only say whether this app has that copy
//
// workbond.lock.json records what was copied. test/workbond-sync.test.js fails when one of the
// files was changed here instead of there, so the two apps can't drift apart unnoticed.
const fs = require('fs'); const path = require('path'); const { createHash } = require('crypto');
const ROOT = path.join(__dirname, '..'); const LOCK = 'workbond.lock.json';
// where each shared file lives in the Workbond repository, and where it goes in this app
const MAP = { 'deploy/fleet-page/core.js': 'src/core/workbond.js', 'deploy/fleet-page/ui.js': 'src/ui/workbond.js', 'deploy/fleet-page/test.js': 'test/workbond.test.js', 'deploy/workbond-fleet.sh': 'src/server/workbond-fleet.sh' };
// (line endings are left out of it: a Windows checkout may turn LF into CRLF)
const text = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); const sha = (s) => createHash('sha256').update(s).digest('hex');

// The shared files of a Workbond checkout, each checked against that checkout's own manifest.
function read(src) {
  const mf = path.join(src, 'deploy/fleet-page/manifest.json'); if (!fs.existsSync(mf)) throw new Error(`${src} is not a checkout of Workbond with the Fleet page in it (deploy/fleet-page/manifest.json is missing)`);
  const m = JSON.parse(fs.readFileSync(mf, 'utf8')); const files = {};
  for (const from of Object.keys(MAP)) { const s = text(path.join(src, from)); if (sha(s) !== m.files?.[from]) throw new Error(`${from} does not match the manifest in that checkout. Run tools/fleet-page.sh write there first`); files[from] = s; }
  return { workbond: String(m.workbond || ''), files };
}
// The files of this app that differ from the checkout's.
function differing(src, root = ROOT) { const { files } = read(src); return Object.entries(MAP).filter(([from, to]) => !fs.existsSync(path.join(root, to)) || text(path.join(root, to)) !== files[from]).map(([, to]) => to); }
function sync(src, root = ROOT) {
  const changed = differing(src, root); const { workbond, files } = read(src); const lock = { from: 'the Workbond repository, deploy/fleet-page', workbond, files: {} };
  for (const [from, to] of Object.entries(MAP)) { const dest = path.join(root, to); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, files[from]); lock.files[to] = sha(files[from]); }
  fs.chmodSync(path.join(root, MAP['deploy/workbond-fleet.sh']), 0o755); fs.writeFileSync(path.join(root, LOCK), JSON.stringify(lock, null, 2) + '\n'); return { workbond, changed };
}
// What the lock says was copied, against what is here now.
function drift(root = ROOT) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, LOCK), 'utf8')); const out = [];
  for (const to of Object.values(MAP)) { if (!lock.files?.[to]) out.push(`${to} is not in ${LOCK}`); else if (!fs.existsSync(path.join(root, to)) || sha(text(path.join(root, to))) !== lock.files[to]) out.push(`${to} was changed in this app`); }
  return out;
}
module.exports = { MAP, LOCK, read, differing, sync, drift };

if (require.main === module) {
  const args = process.argv.slice(2); const check = args.includes('--check'); const src = args.find((a) => !a.startsWith('--'));
  if (!src) { console.error('usage: npm run sync-workbond -- /path/to/Workbond [--check]'); process.exit(2); }
  try {
    if (check) { const d = differing(src); if (d.length) { console.error(`Differs from that checkout: ${d.join(', ')}`); process.exit(1); } console.log(`Same as that checkout (Workbond ${read(src).workbond})`); } else { const r = sync(src); console.log(r.changed.length ? `Brought in from Workbond ${r.workbond}: ${r.changed.join(', ')}. Now run npm test.` : `Already the copy from Workbond ${r.workbond}`); }
  } catch (e) { console.error(e.message); process.exit(1); }
}
