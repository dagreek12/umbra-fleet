'use strict';
const { randomBytes, scrypt, createCipheriv, createDecipheriv } = require('crypto');
const { promisify } = require('util');
const key = (pass, salt) => promisify(scrypt)(pass.normalize('NFKC'), salt, 32, { N: 2 ** 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
async function seal(data, pass) {
  const salt = randomBytes(16); const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', await key(pass, salt), iv);
  const body = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  return JSON.stringify({ format: 'fleet-ssh-backup', version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), body: body.toString('base64') });
}
async function open(text, pass) {
  let f; try { f = JSON.parse(text); } catch {}
  if (f?.format !== 'fleet-ssh-backup' || f.version !== 1) throw new Error('This is not a Umbra Fleet backup');
  const b = (k) => Buffer.from(f[k], 'base64'); const tag = b('tag'); if (tag.length !== 16) throw new Error('This backup is damaged');
  const d = createDecipheriv('aes-256-gcm', await key(pass, b('salt')), b('iv')); d.setAuthTag(tag);
  try { return JSON.parse(Buffer.concat([d.update(b('body')), d.final()]).toString('utf8')); } catch { throw new Error('The passphrase is wrong, or the backup is damaged'); }
}
module.exports = { seal, open };
