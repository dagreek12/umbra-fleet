'use strict';
// The Workbond page is shared with the other Fleet app through the Workbond repository.
const test = require('node:test'); const assert = require('node:assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const { createHash } = require('crypto');
const S = require('../tools/sync-workbond.js');
const sha = (s) => createHash('sha256').update(s).digest('hex'); const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
// A pretend checkout of Workbond: the four shared files and their manifest.
const checkout = (edit = {}) => { const d = tmp(); const files = {}; for (const from of Object.keys(S.MAP)) { const s = edit[from] ?? `// ${from}\n`; fs.mkdirSync(path.dirname(path.join(d, from)), { recursive: true }); fs.writeFileSync(path.join(d, from), s); files[from] = sha(s); } fs.writeFileSync(path.join(d, 'deploy/fleet-page/manifest.json'), JSON.stringify({ workbond: '9.9.9', files })); return d; };

test('the Workbond page here is the copy that was brought in', () => {
  assert.deepEqual(S.drift(), [], 'Change these files in the Workbond repository (deploy/fleet-page), then run: npm run sync-workbond -- /path/to/Workbond');
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', S.LOCK), 'utf8')); assert.match(lock.workbond, /^\d+\.\d+\.\d+$/); assert.deepEqual(Object.keys(lock.files).sort(), Object.values(S.MAP).sort());
});
test('bringing a checkout in, and noticing a change made here', () => {
  const src = checkout(); const app = tmp(); assert.deepEqual(S.differing(src, app).sort(), Object.values(S.MAP).sort());
  const r = S.sync(src, app); assert.equal(r.workbond, '9.9.9'); assert.equal(r.changed.length, 4); assert.deepEqual(S.differing(src, app), []); assert.deepEqual(S.drift(app), []); assert.deepEqual(S.sync(src, app).changed, []);
  assert.equal(fs.readFileSync(path.join(app, 'src/core/workbond.js'), 'utf8'), '// deploy/fleet-page/core.js\n'); if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(app, 'src/server/workbond-fleet.sh')).mode & 0o100, 'the server tool stays executable');
  // a Windows checkout with other line endings is still the same copy
  fs.writeFileSync(path.join(app, 'src/ui/workbond.js'), '// deploy/fleet-page/ui.js\r\n'); assert.deepEqual(S.drift(app), []); assert.deepEqual(S.differing(src, app), []);
  fs.appendFileSync(path.join(app, 'src/ui/workbond.js'), '// a change made in the app\n'); assert.deepEqual(S.drift(app), ['src/ui/workbond.js was changed in this app']); assert.deepEqual(S.differing(src, app), ['src/ui/workbond.js']);
  fs.rmSync(path.join(app, 'test/workbond.test.js')); assert.equal(S.drift(app).length, 2);
});
test('a checkout whose files do not match its own manifest is refused', () => {
  const src = checkout(); fs.appendFileSync(path.join(src, 'deploy/workbond-fleet.sh'), 'echo changed\n'); const app = tmp();
  assert.throws(() => S.sync(src, app), /does not match the manifest/); assert.ok(!fs.existsSync(path.join(app, S.LOCK)), 'nothing was copied'); assert.throws(() => S.read(tmp()), /not a checkout of Workbond/);
});
