// Studio Player per Mac: apre il player online in una finestra sua, con una memoria separata da quella dei browser.
const { app, BrowserWindow, Menu, ShareMenu, ipcMain, shell, session } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os');
const TEST = !app.isPackaged && process.env.SP_TEST_URL;
const PLAYER = TEST || 'https://akatina-laflare.github.io/player/';
const BRIDGE = 'https://studio-ponte.dario-ciancio28.workers.dev';
const SCHEME = 'studioplayer';
let win = null, quitting = false, login = null; // login: accesso in corso nel browser, {kind, until}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('use-mock-keychain'); // niente richieste del Portachiavi: il player non usa cookie
if (!app.requestSingleInstanceLock()) app.quit();
app.setAsDefaultProtocolClient(SCHEME);

const isPlayer = u => { try { const a = new URL(u), b = new URL(PLAYER); return a.origin === b.origin && a.pathname === b.pathname; } catch (e) { return false; } };
const openOut = u => { if (/^https:\/\//.test(u)) shell.openExternal(u); };
/* Google e Dropbox si aprono nel browser normale: dentro un'app Google rifiuta l'accesso */
function route(u) {
  let x; try { x = new URL(u); } catch (e) { return; }
  if (x.origin === BRIDGE && x.pathname === '/login') { login = { kind: 'gd', until: Date.now() + 15 * 60e3 }; return openOut(PLAYER + '?mac=gd'); }
  if (x.hostname === 'www.dropbox.com' && x.pathname === '/oauth2/authorize') { login = { kind: 'dbx', until: Date.now() + 15 * 60e3 }; x.searchParams.set('state', 'mac'); return openOut(x.href); }
  openOut(u);
}
/* ritorno dal browser. Si accetta solo se l'accesso è partito da qui, e solo con i campi attesi */
function comeBack(u) {
  show();
  let x; try { x = new URL(u); } catch (e) { return; }
  const kind = x.hostname, l = login;
  if (x.protocol !== SCHEME + ':' || !l || l.kind !== kind || Date.now() > l.until) return;
  const q = x.searchParams; let to = null;
  if (kind === 'gd') { const gk = q.get('gk'), er = q.get('gderr'); if (/^[\w-]+\.[\w-]+$/.test(gk || '')) to = '#gk=' + gk; else if (/^[a-z]+$/.test(er || '')) to = '#gderr=' + er; }
  if (kind === 'dbx') { const c = q.get('code'); if (/^[\w.~-]+$/.test(c || '')) to = '?code=' + c; else if (q.has('error')) to = '?error=1'; }
  if (!to) return; login = null;
  // il caricamento da capo serve anche quando cambia solo la parte dopo #
  const url = PLAYER + to; if (to[0] === '#') win.loadURL('about:blank').then(() => win.loadURL(url)); else win.loadURL(url);
}
app.on('open-url', (e, u) => { e.preventDefault(); if (app.isReady()) comeBack(u); });
app.on('second-instance', () => show());

const stateFile = () => path.join(app.getPath('userData'), 'finestra.json');
function make() {
  let b = {}; try { b = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch (e) {}
  win = new BrowserWindow({ width: b.width || 1080, height: b.height || 780, x: b.x, y: b.y, minWidth: 380, minHeight: 600, title: 'Studio Player', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false } });
  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', e => e.preventDefault());
  const save = () => { try { if (!win.isFullScreen()) fs.writeFileSync(stateFile(), JSON.stringify(win.getNormalBounds())); } catch (e) {} };
  // chiudere la finestra la nasconde: la musica continua, come nell'app Musica
  win.on('close', e => { save(); if (!quitting) { e.preventDefault(); if (win.isFullScreen()) { win.once('leave-full-screen', () => win.hide()); win.setFullScreen(false); } else win.hide(); } });
  const wc = win.webContents;
  const guard = (e, u) => { if (!isPlayer(u)) { e.preventDefault(); route(u); } };
  wc.on('will-navigate', (e, u) => guard(e, u || e.url));
  wc.on('will-redirect', (e, u) => guard(e, u || e.url));
  wc.setWindowOpenHandler(({ url }) => { openOut(url); return { action: 'deny' }; });
  wc.on('did-fail-load', (e, code, d, u, main) => { if (main && code !== -3) win.loadFile(path.join(__dirname, 'offline.html')); });
  win.loadURL(PLAYER);
}
function show() { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

/* Condividi: il vero menu del Mac, con AirDrop, Messaggi e Mail */
const tmp = path.join(os.tmpdir(), 'studio-player');
ipcMain.handle('share', (e, name, data) => {
  if (!isPlayer(e.senderFrame.url)) return false;
  const f = path.join(tmp, path.basename(name).replace(/[/:\\]/g, '-') || 'brano');
  fs.mkdirSync(tmp, { recursive: true }); fs.writeFileSync(f, Buffer.from(data));
  new ShareMenu({ filePaths: [f] }).popup({ window: win }); return true;
});

app.whenReady().then(() => {
  const s = session.defaultSession;
  const ok = new Set(['persistent-storage', 'clipboard-sanitized-write', 'fullscreen', 'screen-wake-lock']);
  s.setPermissionRequestHandler((wc, p, cb) => cb(ok.has(p)));
  s.on('will-download', (e, it) => { const dir = app.getPath('downloads'), n = path.parse(path.basename(it.getFilename())); let f = path.join(dir, n.base); for (let i = 2; fs.existsSync(f); i++) f = path.join(dir, `${n.name} ${i}${n.ext}`); it.setSavePath(f); it.once('done', (x, st) => { if (st === 'completed' && app.dock) app.dock.downloadFinished(f); }); });
  const js = c => () => win && win.webContents.executeJavaScript(c).catch(() => {});
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Studio Player', submenu: [{ role: 'about', label: 'Informazioni su Studio Player' }, { type: 'separator' }, { role: 'hide', label: 'Nascondi Studio Player' }, { role: 'hideOthers', label: 'Nascondi altre' }, { role: 'unhide', label: 'Mostra tutte' }, { type: 'separator' }, { role: 'quit', label: 'Esci da Studio Player' }] },
    { label: 'Modifica', submenu: [{ role: 'undo', label: 'Annulla' }, { role: 'redo', label: 'Ripristina' }, { type: 'separator' }, { role: 'cut', label: 'Taglia' }, { role: 'copy', label: 'Copia' }, { role: 'paste', label: 'Incolla' }, { role: 'selectAll', label: 'Seleziona tutto' }] },
    { label: 'Riproduzione', submenu: [{ label: 'Play / Pausa', accelerator: 'Cmd+P', click: js('toggle()') }, { label: 'Brano successivo', accelerator: 'Alt+Cmd+Right', click: js('next(false)') }, { label: 'Brano precedente', accelerator: 'Alt+Cmd+Left', click: js('prev()') }] },
    { label: 'Vista', submenu: [{ label: 'Ricarica', accelerator: 'Cmd+R', click: () => win && win.loadURL(PLAYER) }, { type: 'separator' }, { role: 'zoomIn', label: 'Ingrandisci' }, { role: 'zoomOut', label: 'Riduci' }, { role: 'resetZoom', label: 'Dimensione reale' }, { type: 'separator' }, { role: 'togglefullscreen', label: 'Schermo intero' }] },
    { label: 'Finestra', role: 'window', submenu: [{ role: 'minimize', label: 'Contrai' }, { role: 'close', label: 'Chiudi' }, { type: 'separator' }, { label: 'Studio Player', accelerator: 'Cmd+0', click: show }] }
  ]));
  make();
  if (TEST) global.__t = { route, comeBack, get login() { return login; } };
});
app.on('activate', show);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => app.quit());
app.on('quit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {} });
