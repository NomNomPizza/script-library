// Script Library - standalone app shell (Electron main process)
// The renderer is the same single-file web app; this process gives it
// native folder access so the library can live in a Google Drive folder.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, MenuItem, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

// The app was renamed to Scripture in v1.6.0. Pin the userData folder to
// the original "Script Library" location so the rename does not orphan
// the remembered library folder, the backup folder, or the update logs.
app.setPath('userData', path.join(app.getPath('appData'), 'Script Library'));
app.setName('Scripture');

let mainWindow = null;

// ---- auto-update (fed by GitHub Releases) ----
// Only active in the packaged app; in dev there is nothing to update.
// Flow: check quietly on launch -> download in the background -> tell the
// renderer, which shows a "Restart & install" banner.
//
// Windows uses electron-updater. macOS uses a small built-in updater
// instead of electron-updater's Squirrel.Mac: this app is ad-hoc signed
// (no paid Developer ID yet) and is often run from outside /Applications,
// and in both situations Squirrel's install step fails silently. The
// download succeeds and the banner shows, but "Restart & install" and
// install-on-quit do nothing and no error ever reaches the user. The
// built-in Mac updater downloads the release zip itself, verifies it
// against the sha512 in the update feed, and hands it to a detached
// helper script that swaps the app bundle once this process exits.
// Every step is logged to update.log in the userData folder, and install
// problems are surfaced in the banner and Settings instead of vanishing.
let updateState = { status: 'idle', version: null, percent: null, installError: null };
let updatesWired = false;
let stagedMacUpdate = null;      // { version, zipPath } once a Mac update is downloaded
let installHelperSpawned = false;

function updateLog(msg) {
  try {
    const p = path.join(app.getPath('userData'), 'update.log');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, new Date().toISOString() + ' ' + msg + '\n');
  } catch { /* logging must never break updating */ }
}

function pushUpdateState(patch) {
  // A downloaded update is waiting for the user to install it. Later checks
  // (the 6-hour recheck, or the user clicking "Check for updates" in
  // Settings) can produce error / not-available results for the still-running
  // old version; never let those overwrite the ready state, or the install
  // banner in the renderer vanishes before it can be clicked. An install
  // error is the one exception: it is attached to the ready state as
  // `installError` so the user actually sees what went wrong. A genuinely
  // newer update still lands, because it arrives as its own 'downloaded'.
  if (updateState.status === 'downloaded' && patch.status && patch.status !== 'downloaded') {
    if (patch.status === 'error') {
      updateState = { ...updateState, installError: patch.message || 'Something went wrong while installing.' };
      updateLog('error surfaced on the ready state: ' + updateState.installError);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updates:status', updateState);
      }
    }
    return;
  }
  if (patch.status === 'downloaded') patch = { ...patch, installError: null };
  updateState = { ...updateState, ...patch };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updates:status', updateState);
  }
}

/* ---------- shared helpers (also exercised by the test rig) ---------- */

function semverNewer(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

function parseMacFeed(text) {
  const version = (String(text).match(/^version:\s*(\S+)\s*$/m) || [])[1] || null;
  const file = (String(text).match(/-\s*url:\s*(\S+)\s*$/m) || [])[1] || null;
  const sha512 = (String(text).match(/sha512:\s*(\S+)\s*$/m) || [])[1] || null;
  return { version, file, sha512 };
}

function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// The detached helper that performs a Mac install after the app exits:
// wait for our pid, unzip the verified download, swap the app bundle
// (keeping a backup until the new one is in place), strip the quarantine
// flag, optionally relaunch, and log everything it does.
function buildMacInstallScript(opts) {
  return [
    '#!/bin/sh',
    'PID=' + Number(opts.pid),
    'ZIP=' + shq(opts.zipPath),
    'DEST=' + shq(opts.dest),
    'LOG=' + shq(opts.logPath),
    'RELAUNCH=' + (opts.relaunch ? '1' : '0'),
    'exec >>"$LOG" 2>&1',
    'echo "=== install attempt $(date) pid=$PID dest=$DEST relaunch=$RELAUNCH"',
    'while kill -0 "$PID" 2>/dev/null; do sleep 0.3; done',
    'echo "app exited; installing"',
    'TMP=$(mktemp -d)',
    'if ! ditto -x -k "$ZIP" "$TMP"; then echo "FAIL: unzip"; rm -rf "$TMP"; exit 1; fi',
    'NEWAPP=$(find "$TMP" -maxdepth 2 -name "*.app" -type d | head -1)',
    'if [ -z "$NEWAPP" ]; then echo "FAIL: no .app in the download"; rm -rf "$TMP"; exit 1; fi',
    'FINAL="$(dirname "$DEST")/$(basename "$NEWAPP")"',
    'BACKUP="$FINAL.backup"',
    'rm -rf "$BACKUP"',
    'if [ -e "$FINAL" ]; then mv "$FINAL" "$BACKUP" || { echo "FAIL: could not move the old app aside"; rm -rf "$TMP"; exit 1; }; fi',
    'if ! mv "$NEWAPP" "$FINAL"; then echo "FAIL: could not move the new app in"; [ -e "$BACKUP" ] && mv "$BACKUP" "$FINAL"; rm -rf "$TMP"; exit 1; fi',
    'if [ "$FINAL" != "$DEST" ] && [ -e "$DEST" ]; then rm -rf "$DEST"; echo "removed the old-named bundle"; fi',
    'xattr -dr com.apple.quarantine "$FINAL" 2>/dev/null',
    'rm -rf "$BACKUP" "$TMP" "$ZIP"',
    'echo "installed OK"',
    'if [ "$RELAUNCH" = "1" ]; then open "$FINAL"; echo "relaunched"; fi',
    ''
  ].join('\n');
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    const request = (current, redirects) => {
      https.get(current, { headers: { 'User-Agent': 'Script-Library-Updater' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects > 8) return reject(new Error('Too many redirects'));
          return request(new URL(res.headers.location, current).toString(), redirects + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('Update feed failed: HTTP ' + res.statusCode)); }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve(body));
        res.on('error', reject);
      }).on('error', reject);
    };
    request(url, 0);
  });
}

function downloadToFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const request = (current, redirects) => {
      https.get(current, { headers: { 'User-Agent': 'Script-Library-Updater' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects > 8) return reject(new Error('Too many redirects'));
          return request(new URL(res.headers.location, current).toString(), redirects + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('Download failed: HTTP ' + res.statusCode)); }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let received = 0;
        const out = fs.createWriteStream(dest);
        res.on('data', (chunk) => { received += chunk.length; if (total && onProgress) onProgress(Math.min(99, Math.round(received / total * 100))); });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve(received)));
        out.on('error', reject);
        res.on('error', reject);
      }).on('error', reject);
    };
    request(url, 0);
  });
}

function sha512Base64(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha512');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('base64')));
    s.on('error', reject);
  });
}

/* ---------- Windows / Linux: electron-updater ---------- */

function setupElectronUpdater() {
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch { return; }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const launchedAt = Date.now();
  autoUpdater.on('checking-for-update', () => pushUpdateState({ status: 'checking', percent: null }));
  autoUpdater.on('update-available', (info) => pushUpdateState({ status: 'available', version: info && info.version || null }));
  autoUpdater.on('update-not-available', () => pushUpdateState({ status: 'none', percent: null }));
  autoUpdater.on('download-progress', (p) => pushUpdateState({ status: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => {
    pushUpdateState({ status: 'downloaded', version: info && info.version || null, percent: 100 });
    // Kyle's rule: an update found by the startup check, before he has
    // settled into work, installs itself. No banner click, no installer
    // wizard (the installer is one-click and this runs it silently).
    // An update that arrives later in the session still waits for the
    // banner button or for the app to close.
    if (Date.now() - launchedAt < 90000) {
      updateLog('update downloaded at startup; auto-installing silently');
      setTimeout(() => { try { autoUpdater.quitAndInstall(true, true); } catch (err) { updateLog('auto quitAndInstall threw: ' + (err && err.message || err)); } }, 5000);
    }
  });
  autoUpdater.on('error', (err) => {
    updateLog('updater error: ' + (err && err.message || err));
    pushUpdateState({ status: 'error', message: String(err && err.message || err || 'Update error') });
  });

  const check = () => { try { autoUpdater.checkForUpdates().catch(() => {}); } catch { /* offline etc. */ } };
  setTimeout(check, 4000);
  setInterval(check, 6 * 60 * 60 * 1000);

  ipcMain.handle('updates:check', async () => {
    try { await autoUpdater.checkForUpdates(); } catch { pushUpdateState({ status: 'error', message: 'Could not check for updates.' }); }
    return updateState;
  });
  ipcMain.handle('updates:install', () => {
    updateLog('install requested (electron-updater)');
    try {
      autoUpdater.quitAndInstall(true, true);
    } catch (err) {
      updateLog('quitAndInstall threw: ' + (err && err.message || err));
      pushUpdateState({ status: 'error', message: String(err && err.message || err) });
    }
  });
}

/* ---------- macOS: built-in updater (see the header note) ---------- */

const MAC_FEED_URL = 'https://github.com/NomNomPizza/script-library/releases/latest/download/latest-mac.yml';
let macCheckInFlight = false;

async function macCheck() {
  if (macCheckInFlight) return updateState;
  macCheckInFlight = true;
  try {
    pushUpdateState({ status: 'checking', percent: null });
    const feed = parseMacFeed(await fetchText(MAC_FEED_URL));
    if (!feed.version || !feed.file) throw new Error('The update feed could not be read.');
    updateLog('mac check: running ' + app.getVersion() + ', latest ' + feed.version);
    if (!semverNewer(feed.version, app.getVersion())) {
      stagedMacUpdate = null;
      pushUpdateState({ status: 'none', percent: null });
      return updateState;
    }
    if (stagedMacUpdate && stagedMacUpdate.version === feed.version && fs.existsSync(stagedMacUpdate.zipPath)) {
      pushUpdateState({ status: 'downloaded', version: feed.version, percent: 100 });
      maybeAutoInstallMacAtStartup();
      return updateState;
    }
    pushUpdateState({ status: 'available', version: feed.version });
    const dir = path.join(app.getPath('userData'), 'updates');
    await fs.promises.mkdir(dir, { recursive: true });
    const zipPath = path.join(dir, feed.file);
    const partPath = zipPath + '.partial';
    const url = 'https://github.com/NomNomPizza/script-library/releases/download/v' + feed.version + '/' + encodeURIComponent(feed.file);
    await downloadToFile(url, partPath, (pct) => pushUpdateState({ status: 'downloading', version: feed.version, percent: pct }));
    if (feed.sha512) {
      const digest = await sha512Base64(partPath);
      if (digest !== feed.sha512) {
        try { fs.unlinkSync(partPath); } catch { /* ignore */ }
        throw new Error('The downloaded update did not pass its integrity check.');
      }
    }
    fs.renameSync(partPath, zipPath);
    stagedMacUpdate = { version: feed.version, zipPath };
    updateLog('mac update downloaded and verified: ' + feed.version);
    pushUpdateState({ status: 'downloaded', version: feed.version, percent: 100 });
    maybeAutoInstallMacAtStartup();
  } catch (err) {
    updateLog('mac check failed: ' + (err && err.message || err));
    pushUpdateState({ status: 'error', message: String(err && err.message || err || 'Check failed') });
  } finally {
    macCheckInFlight = false;
  }
  return updateState;
}

/* Kyle's rule, same as Windows: an update that is ready within moments
   of launch (found by the startup check, or already downloaded) installs
   itself and relaunches. One that arrives later in the session waits for
   the banner button or for the app to close. */
function maybeAutoInstallMacAtStartup() {
  if (!macLaunchedAt || Date.now() - macLaunchedAt >= 90000 || installHelperSpawned) return;
  updateLog('mac update ready at startup; auto-installing');
  setTimeout(() => { if (spawnMacInstallHelper(true)) app.quit(); }, 5000);
}

function macBundlePath() {
  // process.execPath is <App>.app/Contents/MacOS/<binary>
  return path.resolve(process.execPath, '..', '..', '..');
}

function macInstallDestination() {
  const current = macBundlePath();
  // A quarantined app launched from outside /Applications runs from a
  // read-only translocated copy; its bundle path cannot be replaced, so
  // install to /Applications instead (which also ends the translocation
  // for good). The same fallback applies if the current folder is not
  // writable for any other reason.
  if (!current.includes('/AppTranslocation/')) {
    try { fs.accessSync(path.dirname(current), fs.constants.W_OK); return current; } catch { /* fall through */ }
  }
  try { fs.accessSync('/Applications', fs.constants.W_OK); return path.join('/Applications', path.basename(current)); } catch { /* fall through */ }
  const homeApps = path.join(app.getPath('home'), 'Applications');
  try { fs.mkdirSync(homeApps, { recursive: true }); return path.join(homeApps, path.basename(current)); } catch { /* fall through */ }
  return current;
}

function spawnMacInstallHelper(relaunch) {
  if (!stagedMacUpdate || installHelperSpawned) return installHelperSpawned;
  installHelperSpawned = true;
  try {
    const dest = macInstallDestination();
    const scriptPath = path.join(app.getPath('userData'), 'updates', 'install-update.sh');
    const script = buildMacInstallScript({
      pid: process.pid,
      zipPath: stagedMacUpdate.zipPath,
      dest,
      logPath: path.join(app.getPath('userData'), 'update-install.log'),
      relaunch
    });
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });
    const child = spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' });
    child.unref();
    updateLog('install helper spawned: dest=' + dest + ' relaunch=' + relaunch + ' version=' + stagedMacUpdate.version);
    return true;
  } catch (err) {
    installHelperSpawned = false;
    updateLog('could not spawn the install helper: ' + (err && err.message || err));
    pushUpdateState({ status: 'error', message: 'Could not start the installer: ' + String(err && err.message || err) });
    return false;
  }
}

let macLaunchedAt = 0;
function setupMacUpdater() {
  macLaunchedAt = Date.now();
  ipcMain.handle('updates:check', () => macCheck());
  ipcMain.handle('updates:install', () => {
    updateLog('install requested (mac helper)');
    if (!stagedMacUpdate) {
      pushUpdateState({ status: 'error', message: 'No downloaded update is ready to install.' });
      return updateState;
    }
    if (spawnMacInstallHelper(true)) setTimeout(() => app.quit(), 200);
    return updateState;
  });
  // Kyle's rule: if an update has been downloaded, simply closing the app
  // installs it too (without relaunching; he closed it on purpose).
  app.on('before-quit', () => {
    if (stagedMacUpdate && !installHelperSpawned) {
      updateLog('app quitting with a downloaded update staged; helper will install it');
      spawnMacInstallHelper(false);
    }
  });
  setTimeout(() => { macCheck(); }, 4000);
  setInterval(() => { macCheck(); }, 6 * 60 * 60 * 1000);
}

function setupAutoUpdates() {
  if (updatesWired || !app.isPackaged) return;
  updatesWired = true;
  updateLog('updater starting: platform=' + process.platform + ' version=' + app.getVersion());
  ipcMain.handle('updates:getState', () => updateState);
  if (process.platform === 'darwin') setupMacUpdater();
  else setupElectronUpdater();
}

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); }
  catch { return {}; }
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  } catch { /* remembering the folder is a convenience, never fatal */ }
  return next;
}

/* ---------- Library relocation (v1.9.0) ----------
   Google Drive for Windows mounts at a drive letter, and the letter can
   change between sessions (I: one day, E: the next). The remembered
   library path then points at nothing, and the app opens as if no library
   was ever connected: nothing syncs. To survive that, remember two extra
   things about the library: its path relative to the drive root, and a
   marker id stored in a tiny file inside the library folder itself (the
   marker rides along inside the synced folder). When the remembered path
   is gone, scan the other drive roots for the same relative path and
   accept only a folder with a Scripture library's shape (library.json
   plus a scripts folder) and, when a marker id is known, the matching
   marker, so a stray lookalike folder can never be adopted by mistake. */
const LIBRARY_MARKER = '.scripture-library-id';

/* Read a library's marker id: the canonical marker file, or failing that
   one of the suffixed copies a sync service made of it (".scripture-
   library-id (1)"). Adopting an existing id, instead of minting a new one
   whenever the canonical file cannot be read (a not-yet-downloaded cloud
   placeholder reads as missing), is what stops the marker from
   duplicating itself across machines. */
function readLibraryMarker(dir) {
  try {
    const id = fs.readFileSync(path.join(dir, LIBRARY_MARKER), 'utf8').trim();
    if (id) return { id, canonical: true };
  } catch { /* fall through to the suffixed copies */ }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === LIBRARY_MARKER || !name.startsWith(LIBRARY_MARKER)) continue;
      try {
        const id = fs.readFileSync(path.join(dir, name), 'utf8').trim();
        if (id) return { id, canonical: false };
      } catch { /* keep looking */ }
    }
  } catch { /* folder unreadable */ }
  return null;
}

function recordLibraryFingerprint(libPath) {
  try {
    const patch = {};
    const root = path.parse(libPath).root;
    if (root) patch.lastLibraryRel = path.relative(root, libPath);
    const markerFile = path.join(libPath, LIBRARY_MARKER);
    const found = readLibraryMarker(libPath);
    let id = found ? found.id : null;
    if (!id) {
      id = crypto.randomUUID();
      try { fs.writeFileSync(markerFile, id + '\n'); } catch { /* read-only folder: the relative path alone still helps */ }
    } else if (!found.canonical) {
      // Heal: give the adopted id its canonical file, so future reads and
      // the other computer converge on the one marker.
      try { fs.writeFileSync(markerFile, id + '\n'); } catch { /* best-effort */ }
    }
    patch.lastLibraryId = id;
    writeSettings(patch);
  } catch { /* fingerprinting is best-effort, never fatal */ }
}

function looksLikeLibrary(dir, markerId) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    if (!fs.existsSync(path.join(dir, 'library.json'))) return false;
    if (!fs.statSync(path.join(dir, 'scripts')).isDirectory()) return false;
    if (markerId) {
      const found = readLibraryMarker(dir);
      if (!found || found.id !== markerId) return false;
    }
    return true;
  } catch { return false; }
}

/* The library root is the folder that holds library.json. Its scripts
   subfolder differs from the library folder's own name only by case on
   most systems, so it is easy to pick one level too deep (or, picking a
   parent folder, one level too shallow), and the app then built a second
   library inside the first. Every path that enters the app resolves to
   the root it belongs to, so a folder inside a library can never become
   a library of its own, and a parent folder lands on the library inside
   it. A folder with no library in or around it passes through unchanged:
   that is a genuinely new library being created on purpose. */
function resolveLibraryRoot(candidate) {
  if (!candidate) return candidate;
  try {
    if (fs.existsSync(path.join(candidate, 'library.json'))) return candidate;
    // Too deep: an ancestor is the root. Covers the scripts subfolder,
    // .locks, and any deeper nesting of the two.
    let cur = candidate;
    for (let i = 0; i < 5; i++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      if (fs.existsSync(path.join(parent, 'library.json'))) return parent;
      cur = parent;
    }
    // Too shallow: exactly one child folder is a library.
    const children = fs.readdirSync(candidate, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'));
    const libs = children.filter(e => fs.existsSync(path.join(candidate, e.name, 'library.json')));
    if (libs.length === 1) return path.join(candidate, libs[0].name);
  } catch { /* best-effort: fall through with the path as given */ }
  return candidate;
}

function relocationRoots(savedPath) {
  // Test hook: lets the automated tests aim the scan at fake drive roots
  // on any platform. Never set in normal runs.
  if (process.env.SCRIPTURE_RELOCATE_ROOTS) {
    return process.env.SCRIPTURE_RELOCATE_ROOTS.split(',').map(s => s.trim()).filter(Boolean);
  }
  if (process.platform !== 'win32') return [];
  const current = path.parse(savedPath).root.toUpperCase();
  const roots = [];
  for (let c = 65; c <= 90; c++) {
    const root = String.fromCharCode(c) + ':\\';
    if (root !== current) roots.push(root);
  }
  return roots;
}

function findRelocatedLibrary(savedPath, settings) {
  const rel = settings.lastLibraryRel;
  if (!rel) return null;
  for (const root of relocationRoots(savedPath)) {
    const candidate = path.join(root, rel);
    if (looksLikeLibrary(candidate, settings.lastLibraryId || null)) return candidate;
  }
  return null;
}

/* Fallback for a library whose path broke before the fingerprint existed
   (the upgrade itself lands on an already-broken setup): Google Drive's
   Windows layout is always <letter>:\My Drive\<folder>, so scan the
   roots for a folder with the remembered folder's name and a Scripture
   library's shape. Structural match only; the fingerprint is recorded
   on adoption so later recoveries are marker-strict. */
function findLibraryByDriveLayout(savedPath) {
  const base = path.basename(savedPath);
  if (!base) return null;
  for (const root of relocationRoots(savedPath)) {
    const candidate = path.join(root, 'My Drive', base);
    if (looksLikeLibrary(candidate, null)) return candidate;
  }
  return null;
}

/* ---------- Safe Sync (v1.7.0) ----------
   Three layers that make a synced library folder safe to open on two
   computers at once:
   1. Edit locks: opening a script drops a small lock file into
      <library>/.locks/ with a heartbeat. A second copy of the app that
      finds a fresh lock opens the script read-only instead of letting
      two editors race. Locks go stale after 45s without a heartbeat
      (crash, sleep, lost connection), so nobody can lock themselves out.
   2. Live reload: this process watches the library's scripts folder.
      Changes that arrive from the other computer (through Drive) are
      reported to the renderer, which reloads clean scripts in place.
      Writes this app makes itself are recognized by content hash and
      never reported back as "external".
   3. Conflict copies: enforced in the renderer (see app/index.html);
      the watcher and the per-file baselines here are what make the
      collisions detectable. */

const LOCK_STALE_MS = 45000;

function hashBuffer(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

const selfWrites = new Map();   // resolved file path -> sha1 of last own write

function syncIdentity() {
  const s = readSettings();
  if (!s.instanceId) writeSettings({ instanceId: crypto.randomUUID() });
  const cur = readSettings();
  return { instanceId: cur.instanceId, machine: os.hostname() || 'This computer' };
}

function lockFilePath(root, scriptId) {
  return path.join(root, '.locks', scriptId + '.json');
}

function readLock(root, scriptId) {
  try { return JSON.parse(fs.readFileSync(lockFilePath(root, scriptId), 'utf8')); }
  catch { return null; }
}

function lockIsFresh(lock) {
  return !!lock && (Date.now() - (lock.heartbeat || 0)) <= LOCK_STALE_MS;
}

function writeLock(root, scriptId, lock) {
  const p = lockFilePath(root, scriptId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(lock, null, 2));
}

/* ---- library watcher ---- */
let watchRoot = null;
let watchHandles = [];
let watchBaseline = new Map();  // scriptId -> sha1 of file content at last scan
let watchLibraryHash = null;    // sha1 of library.json at last scan
let watchTimer = null;

async function scanLibrary(root) {
  const scripts = new Map();
  let libraryHash = null;
  // `readable` separates "the folder is empty" from "the folder cannot
  // be read at all" (sync mount down, drive letter not back yet). The
  // old code could not tell them apart, which mattered: see the
  // sleep/wake guard in rescanLibrary.
  let readable = true;
  try {
    const dir = path.join(root, 'scripts');
    const names = await fs.promises.readdir(dir);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const buf = await fs.promises.readFile(path.join(dir, name));
        scripts.set(name.slice(0, -5), hashBuffer(buf));
      } catch { /* file mid-sync; the next scan catches it */ }
    }
  } catch { readable = false; }
  try {
    libraryHash = hashBuffer(await fs.promises.readFile(path.join(root, 'library.json')));
  } catch (e) {
    // A missing index is normal for a brand-new library; an index that
    // exists but will not read means the mount is not really back.
    if (e && e.code !== 'ENOENT') readable = false;
  }
  return { scripts, libraryHash, readable };
}

/* Sleep/wake guard state. When the PC sleeps, the Google Drive mount
   drops, and for a while after wake the library folder reads as missing
   or empty. A scan landing in that window once reported every script as
   deleted and the app emptied itself until restarted. So: a scan that
   cannot read the folder is never trusted and never touches the
   baseline, and a readable scan that would delete half or more of the
   library at once has to be confirmed by three consecutive scans,
   five seconds apart, before any deletion is reported. A real mass
   deletion is only delayed by seconds; a phantom one never lands. */
let wipeConfirmations = 0;
let suspectTimer = null;

function queueSuspectRescan() {
  if (suspectTimer) return;
  suspectTimer = setTimeout(() => { suspectTimer = null; rescanLibrary().catch(() => {}); }, 5000);
}

async function rescanLibrary() {
  if (!watchRoot) return;
  const root = watchRoot;
  const { scripts, libraryHash, readable } = await scanLibrary(root);
  if (root !== watchRoot) return; // watcher moved on mid-scan
  const changed = [], added = [], deleted = [];
  for (const [id, hash] of scripts) {
    if (!watchBaseline.has(id)) {
      // A brand-new file counts as "added" only when it is not one this
      // app just wrote itself (a new script's first flush).
      const p = path.resolve(path.join(root, 'scripts', id + '.json'));
      if (selfWrites.get(p) !== hash) added.push(id);
    } else if (watchBaseline.get(id) !== hash) {
      const p = path.resolve(path.join(root, 'scripts', id + '.json'));
      if (selfWrites.get(p) !== hash) changed.push(id);
    }
  }
  for (const id of watchBaseline.keys()) {
    if (!scripts.has(id)) deleted.push(id);
  }
  const libraryChanged = watchLibraryHash !== null && libraryHash !== null && watchLibraryHash !== libraryHash
    && selfWrites.get(path.resolve(path.join(root, 'library.json'))) !== libraryHash;
  const wipeLike = watchBaseline.size > 0 && deleted.length >= 2 && deleted.length * 2 >= watchBaseline.size;
  if (!readable) {
    // The mount is not back yet: believe nothing, change nothing, and
    // look again shortly. The periodic safety rescan is the backstop.
    queueSuspectRescan();
    return;
  }
  if (wipeLike) {
    wipeConfirmations++;
    if (wipeConfirmations < 3) { queueSuspectRescan(); return; }
    // Three readable scans in a row agree the files are really gone.
  }
  wipeConfirmations = 0;
  watchBaseline = scripts;
  if (libraryHash !== null) watchLibraryHash = libraryHash;
  if ((changed.length || added.length || deleted.length || libraryChanged) && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('sync:external', { changed, added, deleted, libraryChanged });
  }
}

function scheduleRescan() {
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(() => { rescanLibrary().catch(() => {}); }, 700);
}

/* Watch self-healing: a dropped sync mount can kill the fs.watch
   handles, and their errors used to be swallowed, leaving the app
   deaf to real changes until a restart. A dead handle now re-arms
   the watcher, and a slow safety rescan runs while watching so the
   library state converges back to the truth on its own after sleep,
   a remount, or a missed event. */
let watchPollTimer = null;
let watchRestartTimer = null;

function scheduleWatchRestart() {
  if (!watchRoot || watchRestartTimer) return;
  const root = watchRoot;
  watchRestartTimer = setTimeout(() => {
    watchRestartTimer = null;
    if (watchRoot === root) startWatch(root).catch(() => {});
  }, 5000);
}

async function startWatch(root) {
  stopWatch();
  watchRoot = root;
  const { scripts, libraryHash } = await scanLibrary(root);
  watchBaseline = scripts;
  watchLibraryHash = libraryHash;
  const onEvent = () => scheduleRescan();
  try { watchHandles.push(fs.watch(root, onEvent)); } catch { /* folder may not exist yet */ }
  try { watchHandles.push(fs.watch(path.join(root, 'scripts'), onEvent)); } catch { /* ditto */ }
  for (const h of watchHandles) h.on('error', () => scheduleWatchRestart());
  watchPollTimer = setInterval(() => { rescanLibrary().catch(() => {}); }, 60000);
}

function stopWatch() {
  for (const h of watchHandles) { try { h.close(); } catch { /* already closed */ } }
  watchHandles = [];
  watchRoot = null;
  watchBaseline = new Map();
  watchLibraryHash = null;
  wipeConfirmations = 0;
  if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
  if (suspectTimer) { clearTimeout(suspectTimer); suspectTimer = null; }
  if (watchPollTimer) { clearInterval(watchPollTimer); watchPollTimer = null; }
  if (watchRestartTimer) { clearTimeout(watchRestartTimer); watchRestartTimer = null; }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 860,
    minHeight: 560,
    title: 'Scripture',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false
    }
  });

  // The app autosaves continuously, so nothing is ever unsaved: never let a
  // beforeunload handler veto closing the window (this was the real cause of
  // the "close button does nothing, must force-quit" bug).
  win.webContents.on('will-prevent-unload', (event) => {
    event.preventDefault();
  });

  // Right-click menu. Electron shows no menu at all unless the app builds
  // one, which is why the spellcheck underlines were a dead end: there was
  // no way to see or apply a correction. When the click lands on a
  // misspelled word, offer the dictionary suggestions (clicking one swaps
  // it in) plus Add to Dictionary; otherwise offer the standard edit
  // actions for the field or selection.
  win.webContents.on('context-menu', (_e, params) => {
    const menu = new Menu();
    if (params.misspelledWord) {
      const suggestions = params.dictionarySuggestions || [];
      for (const suggestion of suggestions) {
        menu.append(new MenuItem({
          label: suggestion,
          click: () => win.webContents.replaceMisspelling(suggestion)
        }));
      }
      if (!suggestions.length) {
        menu.append(new MenuItem({ label: 'No suggestions', enabled: false }));
      }
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({
        label: 'Add to Dictionary',
        click: () => win.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
      }));
      menu.append(new MenuItem({ type: 'separator' }));
    }
    if (params.isEditable) {
      menu.append(new MenuItem({ role: 'cut', enabled: params.editFlags.canCut }));
      menu.append(new MenuItem({ role: 'copy', enabled: params.editFlags.canCopy }));
      menu.append(new MenuItem({ role: 'paste', enabled: params.editFlags.canPaste }));
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({ role: 'selectAll' }));
    } else if (params.selectionText && params.selectionText.trim()) {
      menu.append(new MenuItem({ role: 'copy' }));
    }
    if (menu.items.length) menu.popup({ window: win });
  });

  // The app is a single local file: no navigation away, no pop-up windows.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });

  win.loadFile(path.join(__dirname, 'app', 'index.html'));
  mainWindow = win;
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
}

app.whenReady().then(() => {
  // ---- folder picking (native dialog, remembers the last library) ----
  ipcMain.handle('dialog:pickDir', async () => {
    const remembered = readSettings().lastLibrary;
    const result = await dialog.showOpenDialog({
      title: 'Choose your Scripture library folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: remembered && fs.existsSync(remembered) ? remembered : undefined
    });
    if (result.canceled || !result.filePaths.length) return null;
    // Whatever was picked (the library folder itself, a folder inside it,
    // or a folder containing it) resolves to the one library root.
    const picked = resolveLibraryRoot(result.filePaths[0]);
    writeSettings({ lastLibrary: picked });
    recordLibraryFingerprint(picked);
    return picked;
  });

  // ---- file system primitives used by the preload's handle polyfill ----
  ipcMain.handle('fs:read', async (_e, filePath) => {
    const buf = await fs.promises.readFile(filePath);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  ipcMain.handle('fs:write', async (_e, filePath, arrayBuffer) => {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const buf = Buffer.from(arrayBuffer);
    await fs.promises.writeFile(filePath, buf);
    // Remember the hash of everything this app writes itself, so the
    // library watcher can tell its own saves apart from changes that
    // arrive from another computer through the synced folder.
    selfWrites.set(path.resolve(filePath), hashBuffer(buf));
  });

  ipcMain.handle('fs:mkdir', async (_e, dirPath) => {
    await fs.promises.mkdir(dirPath, { recursive: true });
  });

  ipcMain.handle('fs:touch', async (_e, filePath) => {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    try { await fs.promises.access(filePath); }
    catch { await fs.promises.writeFile(filePath, ''); }
  });

  ipcMain.handle('fs:exists', async (_e, targetPath) => {
    try { await fs.promises.access(targetPath); return true; }
    catch { return false; }
  });

  ipcMain.handle('fs:list', async (_e, dirPath) => {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    return entries.map(e => ({ name: e.name, isDirectory: e.isDirectory() }));
  });

  ipcMain.handle('fs:remove', async (_e, targetPath) => {
    await fs.promises.rm(targetPath, { recursive: true, force: true });
  });

  // ---- saved library folder (window.scriptLibraryNative bridge) ----
  ipcMain.handle('library:getSaved', async () => {
    const settings = readSettings();
    const saved = settings.lastLibrary;
    if (!saved) return null;
    if (fs.existsSync(saved)) {
      // A remembered path can point inside the library (an earlier build
      // let the scripts subfolder itself be remembered); resolve it to
      // the root and re-remember the corrected path.
      const root = resolveLibraryRoot(saved);
      if (root !== saved) writeSettings({ lastLibrary: root });
      // Self-heal: record the relocation fingerprint for libraries that
      // were connected before it existed, so a future drive-letter change
      // can be recovered from.
      if (root !== saved || !settings.lastLibraryRel || !settings.lastLibraryId) recordLibraryFingerprint(root);
      return root;
    }
    // The remembered path is gone. If the library lives on a Google Drive
    // mount whose drive letter changed, find it again and re-remember it
    // at its new home.
    let found = findRelocatedLibrary(saved, settings);
    if (!found && !settings.lastLibraryRel) found = findLibraryByDriveLayout(saved);
    if (found) found = resolveLibraryRoot(found);
    if (found) {
      writeSettings({ lastLibrary: found });
      recordLibraryFingerprint(found);
      return found;
    }
    return null;
  });

  ipcMain.handle('library:clear', async () => {
    const settings = readSettings();
    delete settings.lastLibrary;
    delete settings.lastLibraryRel;
    delete settings.lastLibraryId;
    try {
      fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
      fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
    } catch { /* non-fatal */ }
  });

  // ---- automatic local backup mirror ----
  // The user picks a second folder (kept outside the synced library
  // folder); after every save the renderer sends the full serialized
  // library and this process keeps the backup folder identical to it.
  ipcMain.handle('backup:get', () => {
    const p = readSettings().backupLibrary;
    return p ? { path: p, name: path.basename(p) } : null;
  });

  ipcMain.handle('backup:choose', async () => {
    const current = readSettings();
    const result = await dialog.showOpenDialog({
      title: 'Choose a folder for the automatic local backup',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: current.backupLibrary && fs.existsSync(current.backupLibrary) ? current.backupLibrary : undefined
    });
    if (result.canceled || !result.filePaths.length) return null;
    const picked = result.filePaths[0];
    if (current.lastLibrary && path.resolve(picked) === path.resolve(current.lastLibrary)) {
      return { error: 'That is your library folder itself. Pick a different folder, so the backup stays a separate copy.' };
    }
    writeSettings({ backupLibrary: picked });
    return { path: picked, name: path.basename(picked) };
  });

  ipcMain.handle('backup:clear', async () => {
    const settings = readSettings();
    delete settings.backupLibrary;
    try {
      fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
      fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
    } catch { /* non-fatal */ }
    return true;
  });

  ipcMain.handle('backup:mirror', async (_e, payload) => {
    const dir = readSettings().backupLibrary;
    if (!dir || !payload) return { ok: false };
    const lib = readSettings().lastLibrary;
    if (lib && path.resolve(lib) === path.resolve(dir)) return { ok: false };
    const scriptsDir = path.join(dir, 'scripts');
    await fs.promises.mkdir(scriptsDir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'library.json'), String(payload.library || ''));
    const keep = new Set();
    for (const item of payload.scripts || []) {
      if (!item || !item.id) continue;
      keep.add(item.id + '.json');
      await fs.promises.writeFile(path.join(scriptsDir, item.id + '.json'), String(item.json || ''));
    }
    const existing = await fs.promises.readdir(scriptsDir);
    for (const name of existing) {
      if (name.endsWith('.json') && !keep.has(name)) {
        await fs.promises.rm(path.join(scriptsDir, name), { force: true });
      }
    }
    return { ok: true };
  });

  // ---- Safe Sync: identity, edit locks, library watcher ----
  ipcMain.handle('sync:getIdentity', () => syncIdentity());

  ipcMain.handle('sync:lockAcquire', (_e, root, scriptId, meta, force) => {
    const me = syncIdentity();
    const existing = readLock(root, scriptId);
    if (existing && existing.instanceId !== me.instanceId && lockIsFresh(existing) && !force) {
      return { ok: false, holder: { machine: existing.machine || 'another computer', since: existing.since || null } };
    }
    const lock = {
      scriptId,
      instanceId: me.instanceId,
      machine: me.machine,
      title: (meta && meta.title) || '',
      since: existing && existing.instanceId === me.instanceId ? (existing.since || Date.now()) : Date.now(),
      heartbeat: Date.now()
    };
    try { writeLock(root, scriptId, lock); } catch { return { ok: false, holder: null }; }
    return { ok: true };
  });

  ipcMain.handle('sync:lockHeartbeat', (_e, root, scriptId) => {
    const me = syncIdentity();
    const existing = readLock(root, scriptId);
    if (!existing || existing.instanceId !== me.instanceId) return false;
    existing.heartbeat = Date.now();
    try { writeLock(root, scriptId, existing); } catch { return false; }
    return true;
  });

  ipcMain.handle('sync:lockRelease', (_e, root, scriptId) => {
    const me = syncIdentity();
    const existing = readLock(root, scriptId);
    if (existing && existing.instanceId === me.instanceId) {
      try { fs.unlinkSync(lockFilePath(root, scriptId)); } catch { /* already gone */ }
    }
    return true;
  });

  ipcMain.handle('sync:lockStatus', (_e, root, scriptId) => {
    const me = syncIdentity();
    const existing = readLock(root, scriptId);
    if (!existing) return { locked: false, mine: false, stale: false, holder: null };
    const mine = existing.instanceId === me.instanceId;
    const fresh = lockIsFresh(existing);
    return {
      locked: fresh && !mine,
      mine,
      stale: !fresh,
      holder: mine ? null : { machine: existing.machine || 'another computer', since: existing.since || null }
    };
  });

  // Best-effort instant lock release when the window closes: the preload
  // sends this on beforeunload, where async invoke handlers may not run.
  ipcMain.on('sync:lockReleaseSync', (_e, root, scriptId) => {
    try {
      const me = syncIdentity();
      const existing = readLock(root, scriptId);
      if (existing && existing.instanceId === me.instanceId) fs.unlinkSync(lockFilePath(root, scriptId));
    } catch { /* stale timeout is the backstop */ }
  });

  ipcMain.handle('sync:watchStart', async (_e, root) => { await startWatch(root); return true; });
  ipcMain.handle('sync:watchStop', () => { stopWatch(); return true; });

  ipcMain.handle('app:getVersion', () => app.getVersion());

  // App zoom is applied by the main process with the native webContents
  // zoom, which rescales the whole page including viewport units. The
  // renderer used to set CSS `zoom` on #app instead; that left the
  // 100dvh-tall layout grid rendered short (or overflowing), with a
  // black band at the bottom of the window.
  ipcMain.on('app:setZoom', (e, factor) => {
    const z = Math.max(0.5, Math.min(2.5, Number(factor) || 1));
    try { e.sender.setZoomFactor(z); } catch { /* window going away */ }
  });

  // Manual fallback for updates: open the GitHub releases page.
  ipcMain.handle('shell:openReleasePage', () => {
    shell.openExternal('https://github.com/NomNomPizza/script-library/releases/latest');
  });

  createWindow();
  setupAutoUpdates();

  // After the system wakes, give the sync mount a few seconds to come
  // back, then re-check the library. The watcher's sleep/wake guard
  // covers scans that land mid-remount, and the safety rescan covers
  // anything this misses.
  powerMonitor.on('resume', () => {
    if (watchRoot) setTimeout(() => scheduleRescan(), 5000);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Single-window utility app: closing the window quits, on every platform.
  // (The macOS "stay in the Dock" convention confused the user, who had to
  // force-quit; close means quit here.)
  app.quit();
});
