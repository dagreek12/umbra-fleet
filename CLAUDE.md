# Notes for anyone working on this repository

Umbra Fleet (`dagreek12/umbra-fleet`) and Workbond Fleet (`dagreek12/Workbond-Fleet`) are two separate
apps with one owner, often worked on in separate chats. What both have to know is written here, and
the firewall section is the same in both repositories.

## The two apps

- Umbra Fleet has **no Workbond page**. Workbond nodes are managed in Workbond Fleet only. Workbond Fleet does have the Umbra pages.
- A release is started by a tag with a **small v** (`v1.2.3`) that matches the version in `package.json`. `V1.2.3` builds nothing.

## The firewall (shared)

One feature, carried by both apps as the same files:

`src/server/firewall.sh`, `src/core/firewall.js`, `src/ui/firewall.js`, `test/firewall.test.js`, `test/firewall-live.sh`

(In Workbond Fleet they are under `client/`.) `test/firewall.lock.json` holds their checksums, and a test
fails when one was changed. **To change one: make the change, copy the files to the other app, update
the lock in both, and open a pull request in both repositories.** `src/core/index.js`, `src/ui/app.js` and
`src/ui/index.html` only connect it.

Decisions to keep:

- **The app gives the orders, over the SSH connection it already has.** No new port, no chat channel, and a server can never ask for a firewall change: one that is broken into must not be able to open the others.
- **A lock down undoes itself.** The server starts a 3-minute timer before it changes anything. The app cancels it (`confirm`) over a new SSH connection, never a shared one, because only that proves the server can still be reached.
- **The SSH port in use is always kept open**, whatever was asked for.
- Only ports of Umbra and Workbond nodes, their wallets, the VPN and a website on 80 or 443 are ticked beforehand. The owner sees every other open port and decides.
- Rules with an address or anything else special in them are the owner's own and are left alone. So is a fail2ban that was already set up.
- It works through ufw. A server with firewalld is refused. Ports that Docker publishes go around ufw, and the page says so.
- Removals in the script use `"${VAR:?}"`, so an empty variable stops it instead of deleting something else.

`test/firewall-live.sh` tries all of it on a real ufw and systemd. It changes the machine it runs on;
Workbond Fleet's `tests` workflow runs it on GitHub's own throwaway machine.
