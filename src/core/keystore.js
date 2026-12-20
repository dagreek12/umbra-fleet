'use strict';
// Reads an Umbra wallet file (founder.keystore.json): scrypt, then AES-256-GCM.
const c = require('crypto'); const { promisify } = require('util'); const scrypt = promisify(c.scrypt);
const hex = (s) => typeof s === 'string' && s.length % 2 === 0 && /^[0-9a-f]+$/i.test(s);
const sealed = (o) => o && typeof o === 'object' && o.kdf === 'scrypt' && [o.salt, o.iv, o.tag, o.ct].every(hex) && [o.N, o.r, o.p].every(Number.isInteger) && o.tag.length === 32;
function check(text) {
  let k; try { k = JSON.parse(text); } catch { throw new Error('That file is not an Umbra wallet. Choose a founder.keystore.json'); }
  if (k?.version !== 1 || !/^umb1[0-9a-f]{40}$/.test(k.address) || !hex(k.publicKey) || !hex(k.kemPublicKey) || !sealed(k.crypto) || !sealed(k.kemCrypto)) throw new Error('That file is not an Umbra wallet. Choose a founder.keystore.json, not public.json');
  let h = null; try { h = c.createHash('sha3-256').update(Buffer.from(k.publicKey, 'hex')).digest('hex'); } catch { /* not in every Electron; the server checks this too */ }
  if (h && `umb1${h.slice(0, 40)}` !== k.address) throw new Error('That wallet file is damaged: its address doesn’t match its key');
  return k;
}
// Opens both keys to prove the passphrase; the opened keys are wiped at once.
async function verify(k, pass) {
  for (const b of [k.crypto, k.kemCrypto]) {
    let key; try { key = await scrypt(pass, Buffer.from(b.salt, 'hex'), 32, { N: b.N, r: b.r, p: b.p, maxmem: 128 * 1024 * 1024 }); } catch { throw new Error('That wallet file is damaged'); }
    const d = c.createDecipheriv('aes-256-gcm', key, Buffer.from(b.iv, 'hex'), { authTagLength: 16 }); d.setAAD(Buffer.from('umbra-keystore')); d.setAuthTag(Buffer.from(b.tag, 'hex'));
    try { d.update(Buffer.from(b.ct, 'hex')).fill(0); d.final(); } catch { throw new Error('That passphrase doesn’t open this wallet'); } finally { key.fill(0); }
  }
}
module.exports = { check, verify };
