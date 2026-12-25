'use strict';
// The Firewall page. Umbra Fleet and Workbond Fleet carry the same copy (see CLAUDE.md).
let FW = null;
const fwCreds = async (ids) => askSecrets((await call('preview', { type: 'command', interpreter: 'bash', command: 'true', hostIds: ids, sudo: { on: true, unlessRoot: true, useLogin: true } })).needs);
async function fwCheck(ids) { const creds = await fwCreds(ids); if (creds) await call('firewallCheck', ids, creds); }
async function fwLock(host) {
  const s = FW.status[host.id]; const boxes = s.ports.map((p) => ({ p, on: p.needed || (s.shut && p.open && p.listening) })); let ban = s.ban === 'fleet';
  const body = [
    h('p', null, `Only the ticked ports of ${host.name} stay reachable from the internet. Everything else is closed.`),
    h('div', { cls: 'opts' }, boxes.map((b) => check(`${b.p.port}  ${b.p.what || 'unknown program'}${b.p.ssh ? ', always open: Fleet signs in here' : b.p.needed ? '' : b.p.listening ? ', no node needs it' : ', not in use right now'}`, b.on, (v) => { b.on = v; }, { disabled: !!b.p.ssh }))),
    s.rules.length > 0 && h('p', { cls: 'soft small' }, `Rules of your own that stay as they are: ${s.rules.join('; ')}`),
    s.docker.length > 0 && h('p', { cls: 'warn small' }, 'Docker’s own ports go past this firewall and stay open.'),
    s.ban === 'other' ? h('p', { cls: 'soft small' }, 'fail2ban already runs here with its own settings, and is left alone.') : check('Block addresses that keep failing to sign in (installs fail2ban)', ban, (v) => { ban = v; }),
    h('p', { cls: 'soft small' }, 'Fleet then signs in again to make sure it still can. If that fails, the server puts its firewall back by itself within 3 minutes.')];
  await dialog({ title: `Lock down ${host.name}?`, ok: 'Lock down', okClass: 'danger', narrow: true, body, onok: async () => {
    const creds = await fwCreds([host.id]); if (!creds) throw new Error('Cancelled'); const r = await call('firewallLock', host.id, boxes.filter((b) => b.on).map((b) => b.p.port), ban, creds); toast(`${host.name} is locked down`); r.notes.forEach((n) => toast(n)); } });
}
async function fwUndo(host) {
  if (!(await confirmBox(`Put the firewall of ${host.name} back?`, `It becomes what it was before the last lock down, on ${when(FW.status[host.id].undo)}. Ports opened since then may be closed again, and ports closed then are open again.`, 'Put it back'))) return;
  const creds = await fwCreds([host.id]); if (creds) { await call('firewallUndo', host.id, creds); toast(`The firewall of ${host.name} is back as it was`); }
}
function firewallPage() {
  if (!FW) call('firewallState').then((d) => { FW = d; if (S.page === 'firewall') render(); }).catch(fail);
  const hosts = S.db.hosts; const st = FW?.status || {}; const busy = new Set(FW?.busy || []);
  const row = (x) => { const s = st[x.id]; const b = busy.has(x.id); const ready = s && !s.failed;
    return h('tr', null, h('td', null, h('b', null, x.name), h('div', { cls: 'soft small' }, s ? `Checked ${when(s.at)}` : x.host)),
      s?.failed ? h('td', { colspan: 3, cls: 'bad' }, s.failed) : !s ? h('td', { colspan: 3, cls: 'soft' }, 'Not checked yet') : [
        h('td', null, h('span', { cls: s.shut ? 'ok' : s.other ? '' : 'bad' }, s.other || (s.shut ? 'On' : s.fw === 'on' ? 'On, lets all in' : s.fw === 'none' ? 'None' : 'Off')), s.ban && h('div', { cls: 'soft small' }, 'Blocks failed sign-ins')),
        h('td', null, s.other ? '' : s.ports.filter((p) => p.open).map((p) => h('div', { cls: 'small' }, h('span', { cls: 'mono' }, p.port), ` ${p.what}`))),
        h('td', null, s.problems.length ? s.problems.map((p) => h('div', { cls: 'small ' + (p[0] === 2 ? 'bad' : 'warn') }, p[1])) : h('span', { cls: 'soft' }, 'Nothing'))],
      h('td', null, h('div', { cls: 'row' }, b ? h('span', { cls: 'soft' }, 'Working…') : [btn('Check', () => fwCheck([x.id]), 'quiet'), ready && !s.other && !s.waiting && btn('Lock down', () => fwLock(x), s.shut ? 'quiet' : 'primary'), ready && s.undo > 0 && btn('Put back', () => fwUndo(x), 'quiet')]))); };
  return h('div', { cls: 'page' }, title('Firewall', hosts.length > 0 && btn('Check all', () => fwCheck(hosts.map((x) => x.id)), 'primary', { disabled: busy.size > 0 })),
    hosts.length ? [h('div', { cls: 'tablewrap' }, h('table', null, h('thead', null, h('tr', null, ['Server', 'Firewall', 'Reachable ports', 'Needs attention', ''].map((t) => h('th', null, t)))), h('tbody', null, hosts.map(row)))),
      h('p', { cls: 'soft small' }, 'This is the firewall on the server itself (ufw, on Ubuntu and Debian). Your hosting provider may have another one in front of it, which can’t be seen from here.')]
      : empty('Save some servers to see what they have open.', btn('Go to Servers', () => go('servers'), 'primary')));
}
