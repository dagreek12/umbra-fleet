'use strict';
// What went wrong, in plain words, and what to do about it. Used by the main process
// (to decide what is worth trying again) and by the window (the suggestion boxes).
// Each entry: a test on the output, then title, why, steps, commands to copy, and the
// buttons to offer. "fatal" means trying again with the same sign-in can't help, and only
// risks getting this computer blocked by the server.
(function (root) {
  const R = [
    { key: 'hostkey', fatal: true, test: /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|host key .* has changed/i,
      title: 'The server’s identity key has changed',
      why: 'Usually the server was reinstalled or rebuilt, which gives it a new key. If you didn’t do that, someone may be intercepting the connection, so don’t type a password until you have checked.',
      steps: ['Open your VPS provider’s web console (not SSH) and sign in there.', 'Run the command below. Compare its result with the key the server sent{fp}.', 'If they match, use Host keys to forget the old key and trust the new one. If they don’t, contact your provider.'],
      cmds: ['ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'], actions: ['hostkeys'] },
    { key: 'expired', fatal: true, test: /password has expired|required to change your password|password change required|must change your password/i,
      title: 'The server wants a new password first',
      why: 'Many VPS providers make you choose a new password the first time you sign in. Umbra Fleet can’t answer that question for you.',
      steps: ['Open a terminal to the server and sign in once. It asks for the current password, then a new one twice.', 'Enter the new password here, then try again.'], actions: ['terminal', 'password'] },
    { key: 'toomany', fatal: true, test: /Too many authentication failures/i,
      title: 'Too many keys were tried before the password',
      why: 'SSH offers every key on your computer first, and the server hangs up after about six tries. Repeated failures can also get your address blocked for a while.',
      steps: ['If you sign in to this server with a password, set its sign-in to Password, so no keys are offered.', 'If you sign in with a key, choose that key file in the server’s settings.'], actions: ['use-password', 'edit'] },
    { key: 'keysonly', fatal: true, test: /Permission denied \(publickey\)\.?\s*$/im, when: (c) => c.auth === 'password',
      title: 'This server doesn’t accept passwords',
      why: 'Password sign-in is turned off on the server (common for root on Ubuntu cloud images), so it only accepts SSH keys.',
      steps: ['In your provider’s panel, add your public key to the server, or sign in through the web console and add it to ~/.ssh/authorized_keys.', 'Then set this server’s sign-in to SSH key.'], actions: ['edit'] },
    { key: 'badkey', fatal: true, test: /Permission denied \(publickey[^)]*\)/i, when: (c, t) => c.auth === 'key' || (c.auth !== 'password' && !/password/.test(/Permission denied \(([^)]*)\)/i.exec(t)?.[1] || '')),
      title: 'Your key wasn’t accepted',
      why: 'The server doesn’t have this key for {user}. Common causes: a different user name (root, ubuntu, umbra), or the server was rebuilt and the umbra user is gone.',
      steps: ['Check the user name and key file in the server’s settings.', 'If the server was rebuilt, sign in as root with its password again and deploy.'], actions: ['edit', 'use-password'] },
    { key: 'badpass', fatal: true, test: /Permission denied, please try again|Permission denied \([^)]*password[^)]*\)|Authentication failed|authentication failure/i,
      title: 'The password was refused',
      why: 'The password or the user name ({user}) is wrong, or the server doesn’t allow this user to sign in with a password. Umbra Fleet won’t try this password again in the background, so the server doesn’t block you.',
      steps: ['Check the user name. Many providers use root, some use ubuntu or debian.', 'Enter the password again. If you changed it recently, use the new one.', 'If it is certainly right, the server may only allow keys for this user. Try signing in once in a terminal to see what it says.'], actions: ['password', 'edit', 'terminal'] },
    { key: 'passphrase', fatal: true, test: /incorrect passphrase|bad passphrase|Load key .*: (incorrect|invalid)/i,
      title: 'The key’s passphrase was wrong', why: 'Your SSH key is locked with a passphrase, and the one saved for it didn’t open it.',
      steps: ['Enter the key’s passphrase again.'], actions: ['passphrase'] },
    { key: 'nokey', fatal: true, test: /no such identity|identity file .* not accessible/i,
      title: 'The key file isn’t there', why: 'The server’s settings name a key file that doesn’t exist on this computer.',
      steps: ['Choose an existing key in the server’s settings, or create one on the Keys page.'], actions: ['edit'] },
    { key: 'dns', fatal: true, test: /Could not resolve hostname|nodename nor servname|Name or service not known/i,
      title: 'That server address doesn’t exist', why: 'The name couldn’t be looked up. It may have a typo, or your internet connection is down.',
      steps: ['Check the address in the server’s settings. An IP address such as 203.0.113.5 always works.'], actions: ['edit'] },
    { key: 'refused', test: /Connection refused/i,
      title: 'Nothing answers on the SSH port', why: 'The server is up but not accepting SSH on port {port}. It may still be starting, SSH may use another port, or a firewall or ban tool (such as fail2ban) is turning you away after earlier failed sign-ins.',
      steps: ['Wait a few minutes and try again, especially right after a reboot or rebuild.', 'Check the port in the server’s settings.', 'In your provider’s web console, check that SSH runs, and lift a ban on your address if there is one.'],
      cmds: ['sudo systemctl status ssh', 'sudo fail2ban-client status sshd', 'sudo fail2ban-client set sshd unbanip YOUR-IP-ADDRESS'], actions: ['retry', 'edit'] },
    { key: 'timeout', test: /Connection timed out|Operation timed out|No route to host|Network is unreachable|connect to host .* port \d+: (Connection timed out|Operation timed out)/i,
      title: 'The server can’t be reached', why: 'Nothing came back. The server may be off, the address may be wrong, a firewall may block port {port}, or your address was blocked after several failed sign-ins (such blocks often look like this, and last 10 minutes to an hour).',
      steps: ['Check in your provider’s panel that the server is running.', 'If you had failed sign-ins, wait, then try once. Fix the password first.', 'In the provider’s web console you can check for and lift a block.'],
      cmds: ['sudo fail2ban-client status sshd', 'sudo fail2ban-client set sshd unbanip YOUR-IP-ADDRESS'], actions: ['retry', 'edit'] },
    { key: 'hangup', test: /kex_exchange_identification|ssh_exchange_identification|Connection reset by peer|Connection closed by (remote host|[\d.:a-f]+ port \d+)/i,
      title: 'The server hung up before signing in', why: 'It refused the connection early. This happens when too many connections arrive at once, when the server is still starting, or when it is blocking your address after failed sign-ins.',
      steps: ['Wait a minute and try again.', 'If it keeps happening, check for a block in the provider’s web console.'], cmds: ['sudo fail2ban-client status sshd'], actions: ['retry'] },
    { key: 'sudopass', test: /incorrect password attempt|Sorry, try again/i,
      title: 'The sudo password was wrong', why: '{user} needs its own password to use sudo, and the one given was refused.',
      steps: ['Enter the sudo password again (usually the same as the sign-in password).'], actions: ['sudo'] },
    { key: 'sudoask', test: /a password is required|a terminal is required to read the password|no askpass program/i,
      title: 'sudo needs a password for this user', why: '{user} has to type a password to use sudo, and none was given.',
      steps: ['Enter the sudo password, then try again.'], actions: ['sudo'] },
    { key: 'nosudo', test: /is not in the sudoers file|not allowed to run sudo|may not run sudo/i,
      title: 'This user can’t use sudo', why: 'Umbra Fleet needs root, or a user allowed to use sudo.',
      steps: ['Sign in as root instead, or as root add this user to the sudo group with the command below.'], cmds: ['usermod -aG sudo {user}'], actions: ['edit'] },
    { key: 'apt', test: /Could not get lock|dpkg frontend lock|Unable to acquire the dpkg|dpkg was interrupted/i,
      title: 'The server is busy installing updates', why: 'New servers install updates by themselves for the first 10 to 30 minutes, and only one installer can run at a time.',
      steps: ['Wait a few minutes and try again.', 'If it says dpkg was interrupted, run the command below on the server first.'], cmds: ['sudo dpkg --configure -a'], actions: ['retry'] },
    { key: 'disk', test: /less than 3 GB is free|No space left on device/i,
      title: 'The server’s disk is full', why: 'Umbra needs about 3 GB free to build and keep the chain.',
      steps: ['Delete what you don’t need, or move to a larger server. The commands below show what is large and clear old logs and packages.'], cmds: ['df -h /', 'sudo journalctl --vacuum-size=200M', 'sudo apt-get clean'], actions: ['retry'] },
    { key: 'memory', test: /JavaScript heap out of memory|Cannot allocate memory|ENOMEM|\bKilled\b/,
      title: 'The server ran out of memory', why: 'Building Umbra needs more memory than this server has free. Umbra Fleet now adds 2 GB of swap by itself on small servers when you deploy.',
      steps: ['Deploy again. If it still fails, add swap yourself with the commands below, or choose a server with 2 GB of memory.'], cmds: ['sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile', "echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab"], actions: ['retry'] },
    { key: 'os', test: /needs Debian or Ubuntu/i, title: 'This server’s system isn’t supported', why: 'Umbra Fleet installs Umbra on Debian or Ubuntu only.', steps: ['Rebuild the server with Ubuntu 24.04 in your provider’s panel, then deploy.'], actions: [] },
    { key: 'ratelimit', test: /HTTP 403|rate limit/i, title: 'GitHub is limiting this server', why: 'GitHub allows about 60 requests an hour from one address without signing in. Servers that share an address run out quickly.', steps: ['Wait an hour and try again.'], actions: ['retry'] },
    { key: 'internet', test: /Node\.js could not be downloaded|download from GitHub failed|could not read .* on GitHub|GitHub did not answer|Temporary failure in name resolution|Could not resolve host/i,
      title: 'The server can’t reach the internet', why: 'It couldn’t download from GitHub or nodejs.org. Its DNS may be broken, or a firewall blocks outgoing connections.',
      steps: ['On the server, check that the commands below work.', 'Allow outgoing HTTPS (port 443) in your provider’s firewall.'], cmds: ['curl -I https://github.com', 'resolvectl status'], actions: ['retry'] },
    { key: 'selftest', test: /self-test failed/i, title: 'This Umbra version failed its own test', why: 'The newest code on GitHub didn’t pass Umbra’s self-test on this server, so it wasn’t installed. Your node keeps running the version it had.', steps: ['Try again later, or set Version to Releases only on the Deploy page.'], actions: ['deploy-page'] },
    { key: 'cert', test: /no certificate for|the website .* could not be set up/i, title: 'The website certificate couldn’t be made', why: 'Let’s Encrypt has to reach the server under its domain name.', steps: ['Point the domain’s DNS A record at this server’s address and wait for it to take effect.', 'Open ports 80 and 443 in your provider’s firewall.', 'Deploy again.'], cmds: ['dig +short YOUR-DOMAIN'], actions: ['retry'] },
    { key: 'email', test: /needs your email address|needs --email/i, title: 'An email address is needed', why: 'A webhost with a domain gets a certificate, and Let’s Encrypt wants an email address for it.', steps: ['Enter it under Email for certificates on the Deploy page.'], actions: ['deploy-page'] },
    { key: 'oldstake', test: /has [\d.,]+ UMB staked\. Choose|can't be checked: its API doesn't answer/i, title: 'The node already running here may have a stake', why: 'Turning it off would get it jailed and cost part of its stake.', steps: ['On the Deploy page, tick Take over to keep that node and its wallet under Umbra Fleet.', 'Or unstake it first and deploy after the coins are free.'], actions: ['deploy-page'] },
    { key: 'busy', test: /another umbra-fleet task is still running/i, title: 'Another task is still running on this server', why: 'Only one deploy, upgrade or stake can run at a time on a server.', steps: ['Wait for it to finish, then try again.'], actions: ['retry'] },
    { key: 'halt', test: /could stop the network/i, title: 'Stopping now could stall the network', why: 'Too few other validators are signing right now, so taking this one away could stop new blocks.', steps: ['Wait until the others are back, then try again.', 'If you are sure, run it with Force.'], actions: ['retry', 'force'] },
    { key: 'down', test: /did not come up|did not come back|did not start|node is not answering|isn't healthy/i, title: 'The node didn’t start properly', why: 'Its log usually says why. If an earlier version was running, it was put back.', steps: ['Open the log and look at the last lines.'], actions: ['log', 'retry'] },
    { key: 'jail', test: /jailed until block|still jailed/i, title: 'It can’t rejoin yet', why: 'A jailed validator has to wait until its jail ends. The node rejoins by itself then, as long as it is running.', steps: ['Keep the node running. Nothing else is needed.'], actions: [] },
    { key: 'gone', test: /isn't deployed on this server|nothing to remove/i, title: 'Umbra isn’t on this server', why: 'It was never deployed there, or it was removed. The wallet stays in /var/lib/umbra after a removal.', steps: ['Deploy the server again. An existing wallet is used again.'], actions: ['deploy-page'] },
    { key: 'funds', test: /insufficient balance|not enough staked|nothing to stake beyond|only [\d.]+ UMB is staked/i, title: 'There aren’t enough coins for that', why: 'The wallet doesn’t hold that much, or 1 UMB is kept back for fees.', steps: ['Send coins to the node’s wallet address, or use a smaller amount.'], actions: [] },
    { key: 'wallet', test: /already has a wallet|already has that wallet|Unstake (it|that node’s current wallet) first/i, title: 'That server’s wallet can’t be replaced now', why: 'A wallet with coins staked can’t be swapped out, or the server already uses this wallet.', steps: ['Unstake the current wallet first, then upload again after the coins are free.'], actions: [] },
    { key: 'slow', test: /Timed out after \d+ s/i, title: 'It took too long', why: 'Small servers can take 20 minutes or more to build Umbra, and slow connections stretch uploads.', steps: ['Try again. Work already done on the server is kept.'], actions: ['retry'] },
  ];
  const fill = (t, c) => t.replace(/\{(\w+)\}/g, (_, k) => (c[k] === undefined || c[k] === '' ? (k === 'user' ? 'this user' : k === 'port' ? '22' : '') : c[k]));
  // text: the output or message; c: { user, port, auth }
  function advise(text, c = {}) {
    const t = String(text || ''); const r = R.find((x) => x.test.test(t) && (!x.when || x.when(c, t))); if (!r) return null;
    const fp = /SHA256:[A-Za-z0-9+/=]{20,}/.exec(t)?.[0]; const ctx = { ...c, fp: fp ? ` (${fp})` : '' };
    return { key: r.key, fatal: !!r.fatal, title: r.title, why: fill(r.why, ctx), steps: r.steps.map((s) => fill(s, ctx)), cmds: (r.cmds || []).map((s) => fill(s, ctx)), actions: r.actions };
  }
  const X = { advise };
  if (typeof module === 'object' && module.exports) module.exports = X; else root.ADVICE = X;
})(this);
