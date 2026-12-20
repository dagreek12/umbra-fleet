'use strict';
const { app, BrowserWindow, ipcMain, dialog, safeStorage, Notification, Tray, Menu, nativeImage, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const { Core, API } = require('./core');

// The release build starts the finished app once with this set, to prove its window works.
const CHECK = process.env.UMBRA_FLEET_CHECK || '';
if (CHECK) { fs.mkdirSync(CHECK, { recursive: true }); app.setPath('userData', path.join(CHECK, 'data')); }

if (!app.requestSingleInstanceLock()) app.quit();
else {
  // Apps opened from the macOS Finder don't see Homebrew's folders.
  if (process.platform === 'darwin') process.env.PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');
  const PAGE = path.join(__dirname, 'ui', 'index.html');
  let win; let core; let tray; let quitting = false;

  const platform = {
    // Linux without a keyring falls back to a fixed key, which is not real protection.
    canEncrypt: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
    encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
    decrypt: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')),
    notify: (title, body) => { if (!win?.isFocused() && Notification.isSupported()) { const n = new Notification({ title, body }); n.on('click', show); n.show(); } },
    pick: async (kind) => { const r = await dialog.showOpenDialog(win, { properties: kind === 'folder' ? ['openDirectory', 'createDirectory'] : kind === 'files' ? ['openFile', 'multiSelections'] : ['openFile', 'showHiddenFiles'] }); return r.canceled ? [] : r.filePaths; },
    saveFile: async (name, text) => { const r = await dialog.showSaveDialog(win, { defaultPath: name }); if (r.canceled) return null; fs.writeFileSync(r.filePath, text); return r.filePath; },
    settingsChanged: apply,
  };
  function apply(s) {
    nativeTheme.themeSource = ['light', 'dark'].includes(s.theme) ? s.theme : 'system';
    if (s.closeToTray && !tray) {
      tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'ui', 'tray.png'))); tray.setToolTip('Umbra Fleet');
      tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Umbra Fleet', click: show }, { label: 'Quit', click: () => app.quit() }])); tray.on('click', show);
    } else if (!s.closeToTray && tray) { tray.destroy(); tray = null; }
  }
  function show() { if (!win) create(); else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } }
  function mayQuit() {
    const busy = [...core.runs.values()].filter((r) => !r.silent).length; const up = [...core.tunnels.values()].filter((t) => t.wanted).length;
    if (!busy && !up) return true;
    const ask = { type: 'warning', message: 'Quit Umbra Fleet?', detail: [busy && `${busy} run${busy > 1 ? 's' : ''} in progress will be cancelled.`, up && `${up} tunnel${up > 1 ? 's' : ''} will close.`].filter(Boolean).join(' '), buttons: ['Quit', 'Keep open'], defaultId: 1, cancelId: 1 };
    return (win ? dialog.showMessageBoxSync(win, ask) : dialog.showMessageBoxSync(ask)) === 0;
  }
  function create() {
    win = new BrowserWindow({ width: 1360, height: 880, minWidth: 900, minHeight: 600, title: 'Umbra Fleet', backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1830' : '#ebe7f5', icon: path.join(__dirname, 'ui', 'icon.png'), webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
    win.loadFile(PAGE);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.session.setPermissionRequestHandler((_w, p, cb) => cb(p === 'clipboard-sanitized-write'));
    win.on('close', (e) => {
      if (quitting) return;
      if (core.db.settings.closeToTray) { e.preventDefault(); win.hide(); } else if (!mayQuit()) e.preventDefault(); else quitting = true;
    });
    win.on('closed', () => { win = null; });
  }
  function selfCheck() {
    const bad = []; const done = (r) => { fs.writeFileSync(path.join(CHECK, 'result.json'), JSON.stringify({ ok: !bad.length, bad, ...r }, null, 1)); app.exit(bad.length ? 1 : 0); };
    setTimeout(() => { bad.push('The window did not finish loading'); done(); }, 45000);
    win.webContents.on('console-message', (e) => { if (e.level === 'error') bad.push(e.message); }); win.webContents.on('preload-error', (_e, _f, err) => bad.push(err.message)); win.webContents.on('render-process-gone', (_e, d) => { bad.push(`The window crashed: ${d.reason}`); done(); });
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      let r = {};
      try {
        r = await win.webContents.executeJavaScript(`(async () => { const s = await window.fleet.call('getState'); const out = { tabs: [...document.querySelectorAll('#nav .tab')].map((b) => b.firstChild.textContent), heading: document.querySelector('h1')?.textContent, logo: document.querySelector('#nav img')?.naturalWidth, state: !!s.value, node: typeof process }; for (const b of document.querySelectorAll('#nav .tab:not([aria-haspopup])')) { b.click(); await new Promise((r) => setTimeout(r, 150)); } return out; })()`);
        if (r.tabs.length !== 7) bad.push(`Expected 7 tabs, found ${r.tabs.length}`); if (!r.logo) bad.push('The logo did not load'); if (!r.state) bad.push('The engine did not answer'); if (r.node !== 'undefined') bad.push('The window is not isolated');
        if (require('./core/umbra').tools().length < 1000) bad.push('The server tools are missing'); fs.writeFileSync(path.join(CHECK, 'window.png'), (await win.webContents.capturePage()).toPNG());
      } catch (err) { bad.push(err.message); }
      done({ ...r, version: app.getVersion(), electron: process.versions.electron, platform: process.platform, arch: process.arch });
    }, 2000));
  }
  app.on('second-instance', show);
  app.whenReady().then(() => {
    core = new Core(app.getPath('userData'), platform);
    core.on('event', (name, data) => { if (win && !win.isDestroyed()) win.webContents.send('event', name, data); });
    const allowed = new Set(API);
    ipcMain.handle('call', async (e, method, args) => {
      if (!win || e.senderFrame !== win.webContents.mainFrame || !allowed.has(method)) return { error: 'Not allowed' };
      try { return { value: await core[method](...args) }; } catch (err) { return { error: err.message }; }
    });
    const mac = process.platform === 'darwin';
    Menu.setApplicationMenu(Menu.buildFromTemplate([...(mac ? [{ role: 'appMenu' }] : []), { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]));
    apply(core.db.settings); create(); core.startAutoTunnels();
    app.on('activate', show);
    if (CHECK) selfCheck();
  });
  app.on('before-quit', (e) => { if (quitting || !core) return; if (mayQuit()) quitting = true; else e.preventDefault(); });
  app.on('will-quit', () => core?.shutdown());
  app.on('window-all-closed', () => { app.quit(); });
}
