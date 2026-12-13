import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, Notification, screen, session, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { backendEnvironment, desktopRelaunchOptions, layerFiles, refreshWindowsPath, startBackend, startServer, switchServer, writeJson, type Bundle } from './runtime.js';
import { activateDesktopInstaller, createElectronFetch, detectDesktopInstall, openDownloadedInstaller, stageDesktopInstaller, type StagedInstaller } from './desktop-update.js';
import { isUpdateCanceled } from './update-download.mjs';
import { desktopNotifications } from './notifications.js';
import { chooseEnvironment, type EnvironmentRequest } from './environment-window.js';
import { prepareWsl, startWsl, linuxPath } from './wsl.js';
import { environmentName, readEnvironment, saveEnvironment, type Environment, type EnvironmentAppearance } from './environment.js';
import { reconnectExistingSsh, startSsh, type SshConnection } from './ssh.js';
import { DESKTOP_TOKEN } from './ssh-proxy.js';
import { promptSsh } from './ssh-auth-window.js';
import { overleafSignIn } from './overleaf-sign-in.js';
import { typelessControl } from './typeless-control.js';
import { detectWindowButtons, windowButtonsArgument, type WindowButtons } from './window-buttons.js';
import { isPopout, isZoom, popoutBounds, popoutPlaces, slimPopout, trafficLights } from './popout-windows.js';

const nix = process.env.PAPILOT_INSTALL_METHOD === 'nix';
const packageUpdates = process.env.PAPILOT_DESKTOP_PACKAGE_UPDATES === '1' ||
  (process.platform === 'linux' && app.isPackaged && fs.existsSync(path.join(process.resourcesPath, 'package-managed')));

app.setName('Papilot');
if (process.platform === 'win32') app.setAppUserModelId('ai.papilot.desktop');
if (process.env.PAPILOT_DESKTOP_DATA) app.setPath('userData', path.resolve(process.env.PAPILOT_DESKTOP_DATA));
let window: BrowserWindow | null = null;
let backend: ReturnType<typeof startBackend> | Awaited<ReturnType<typeof startWsl>> | undefined;
let remote: SshConnection | undefined;
let remoteSession: Electron.Session | undefined;
let sshAuthParent: BrowserWindow | undefined;
const remoteStartup = new AbortController();
let environment: Environment = { kind: 'native' };
let quitting = false, stopping = false, stopped = false, switching = false, origin = '';
let openingRemote = false;
const notifications = desktopNotifications({
  supported: () => Notification.isSupported(),
  create: options => {
    const notification = new Notification(options);
    notification.on('failed', (_event, error) => console.warn('Could not show a desktop notification:', error));
    return notification;
  },
  open: taskId => {
    showWindow();
    if (taskId) window?.webContents.send('papilot:open-task', taskId);
  },
});
const typeless = typelessControl();
let typelessSending = false;
// The running instance reads the desktop's window button layout while the
// backend starts; the first window waits for it (see launch).
let windowButtonsLayout: Promise<WindowButtons | null> = Promise.resolve(null);
let windowButtons: WindowButtons | null = null;
// papilot://new?template=<id>&version=<version> starts a paper from a Universe template.
let pendingTemplate: { id: string; version: string } | null = null;
function templateLink(url: string) {
  try {
    const link = new URL(url), id = link.searchParams.get('template') || '', version = link.searchParams.get('version') || '';
    if (link.protocol !== 'papilot:' || link.hostname !== 'new') return null;
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && id.length <= 80 && /^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.]+)?$/.test(version) && version.length <= 40 ? { id, version } : null;
  } catch { return null; }
}
function openLink(url: string | undefined) {
  const choice = url ? templateLink(url) : null;
  if (!choice) return false;
  pendingTemplate = choice;
  showWindow();
  window?.webContents.send('papilot:new-paper');
  return true;
}
function external(url: string) {
  try { if (['https:', 'http:'].includes(new URL(url).protocol)) void shell.openExternal(url); } catch { /* invalid link */ }
}
function zoom(direction: 'in' | 'out' | 'reset') {
  window?.webContents.send('papilot:zoom', direction);
}
// Ask the focused window's tabs before closing that window. This also
// reaches tab groups portaled into a pop-out's document.
const closingTabs = new Set<BrowserWindow>();
async function closeActiveTab(target: BrowserWindow | undefined) {
  if (!target || target.isDestroyed() || closingTabs.has(target)) return;
  closingTabs.add(target);
  try {
    const handled = await target.webContents.executeJavaScript("!window.dispatchEvent(new Event('papilot:close-tab', { cancelable: true }))");
    if (!handled && !target.isDestroyed()) target.close();
  } catch (error) { console.warn('Could not close the active tab:', error); }
  finally { closingTabs.delete(target); }
}
// The workspace's pop-out windows, which take its interface size.
// Each pop-out, with how it saves its place.
const popouts = new Map<BrowserWindow, () => void>();
// Pop-outs without a title bar, whose traffic lights follow the interface size.
const slimPopouts = new Set<BrowserWindow>();
function showWindow() {
  if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); return; }
  if (!origin) return;
  window = new BrowserWindow({ title: 'Papilot', width: 1380, height: 900, minWidth: 900, minHeight: 620,
    titleBarStyle: 'hidden', trafficLightPosition: { x: 18, y: 16 },
    autoHideMenuBar: process.platform !== 'darwin',
    icon: process.platform === 'win32'
      ? path.join(nix && process.env.PAPILOT_DESKTOP_ROOT ? process.env.PAPILOT_DESKTOP_ROOT : app.isPackaged ? process.resourcesPath : path.resolve(fileURLToPath(new URL('../..', import.meta.url))), 'desktop/assets/icon.ico')
      : process.platform === 'linux' ? path.join(nix && process.env.PAPILOT_DESKTOP_ROOT ? process.env.PAPILOT_DESKTOP_ROOT : app.isPackaged ? process.resourcesPath : path.resolve(fileURLToPath(new URL('../..', import.meta.url))), 'desktop/assets/icon.png') : undefined,
    show: false, backgroundColor: '#ffffff', webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      ...(remoteSession ? { session: remoteSession } : {}),
      additionalArguments: [...(windowButtons ? [windowButtonsArgument(windowButtons)] : []), ...(remoteSession ? ['--papilot-ssh-window'] : [])] } });
  // A pop-out of the workspace, such as the source editor, opens as a framed
  // window where it was last closed; any other window opens in the browser.
  const places = popoutPlaces(app.getPath('userData'));
  window.webContents.setWindowOpenHandler(({ url, frameName, features }) => {
    if (!isPopout(url, frameName)) { external(url); return { action: 'deny' }; }
    const zoom = window?.webContents.getZoomFactor() ?? 1;
    const place = popoutBounds(features, zoom, places.read(frameName), screen.getAllDisplays().map(display => display.workArea));
    const slim = slimPopout(frameName, process.platform) ? { titleBarStyle: 'hidden' as const, trafficLightPosition: trafficLights(zoom) } : { titleBarStyle: 'default' as const };
    return { action: 'allow', overrideBrowserWindowOptions: { ...place, minWidth: 360, minHeight: 300, ...slim, autoHideMenuBar: process.platform !== 'darwin' } };
  });
  window.webContents.on('did-create-window', (child, { url, frameName }) => {
    // Only the workspace itself, not a frame within it, opens a pop-out.
    if (!isPopout(url, frameName) || child.webContents.opener !== window?.webContents.mainFrame) { child.destroy(); return; }
    const remember = () => { if (!child.isDestroyed() && !child.isMinimized() && !child.isFullScreen()) places.save(frameName, child.getNormalBounds()); };
    popouts.set(child, remember);
    // While a pop-out shows the workspace, the page behind it keeps its pace
    // even when its own window is hidden.
    window?.webContents.setBackgroundThrottling(false);
    child.on('closed', () => { popouts.delete(child); slimPopouts.delete(child); if (!popouts.size && window && !window.isDestroyed()) window.webContents.setBackgroundThrottling(true); });
    // Its blank page resets the zoom as it loads.
    if (slimPopout(frameName, process.platform)) slimPopouts.add(child);
    const size = () => {
      if (!window || child.isDestroyed()) return;
      const zoom = window.webContents.getZoomFactor();
      child.webContents.setZoomFactor(zoom);
      if (slimPopouts.has(child)) child.setWindowButtonPosition(trafficLights(zoom));
    };
    size(); child.webContents.on('did-finish-load', size);
    child.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
    child.webContents.on('will-navigate', (event, url) => { event.preventDefault(); external(url); });
    child.webContents.on('will-attach-webview', event => event.preventDefault());
    child.on('close', remember);
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) { event.preventDefault(); external(url); }
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  // macOS keeps tasks running after Close. Keep their notification observer too.
  window.on('close', event => {
    if (process.platform === 'darwin' && !quitting) { event.preventDefault(); window?.hide(); }
  });
  // Destroying skips a pop-out's close event, so its place is saved first.
  window.on('closed', () => { window = null; for (const [child, remember] of popouts) { remember(); child.destroy(); } });
  window.once('ready-to-show', () => window?.show());
  void window.loadURL(origin).catch(error => { if (!quitting) dialog.showErrorBox('Could not open Papilot', String(error)); });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (process.platform === 'linux') windowButtonsLayout = detectWindowButtons();
  // macOS delivers links as events; Windows and Linux pass them as arguments.
  app.on('open-url', (event, url) => { event.preventDefault(); openLink(url); });
  app.on('second-instance', (_event, argv) => { if (!openLink(argv.find(arg => arg.startsWith('papilot://')))) showWindow(); });
  openLink(process.argv.find(arg => arg.startsWith('papilot://')));
  if (app.isPackaged && !nix) app.setAsDefaultProtocolClient('papilot');
  app.on('activate', showWindow);
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !openingRemote && !switching) app.quit(); });
  app.on('before-quit', event => {
    quitting = true;
    remoteStartup.abort();
    void remote?.stop();
    notifications.close();
    if (stopped || !backend) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    void backend.stop()
      .catch(error => console.error('Could not stop the local server cleanly:', error))
      .finally(() => { stopped = true; app.quit(); });
  });
  void app.whenReady().then(async () => {
    const data = app.getPath('userData'), log = path.join(app.getPath('logs'), 'backend.log');
    const wslAssets = process.env.PAPILOT_DESKTOP_LINUX_PAYLOAD || (app.isPackaged ? path.join(process.resourcesPath, 'wsl') : path.resolve(fileURLToPath(new URL('../wsl', import.meta.url))));
    let appearance: EnvironmentAppearance | undefined;
    const environmentAppearance = () => appearance ?? { locale: app.getLocale(), dark: nativeTheme.shouldUseDarkColors };
    const openEnvironment = (error?: string) => chooseEnvironment({ parent: window || undefined, current: readEnvironment(data) || (process.platform === 'win32' ? null : { kind: 'native' }), assets: wslAssets, root: app.isPackaged ? path.join(process.resourcesPath, 'server') : path.resolve(fileURLToPath(new URL('../..', import.meta.url))), error, appearance: environmentAppearance(),
      apply: async (value, request) => {
        if (backend && !await backend.idle()) throw new Error('Finish or stop running tasks and builds before switching environments.');
        if (value.kind === 'ssh') return connectRemote(value, request);
        saveEnvironment(data, value);
        switching = true;
        return () => {
          const relaunch = desktopRelaunchOptions();
          if (relaunch) app.relaunch(relaunch);
          else app.relaunch();
          app.quit();
        };
      },
    });
    type AppEvent = Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>;
    const appPage = (event: AppEvent) => window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && event.senderFrame && new URL(event.senderFrame.url).origin === origin ? window : null;
    ipcMain.handle('papilot:typeless-status', event => process.platform === 'darwin' && environment.kind !== 'ssh' && appPage(event) ? typeless.status() : { status: 'unavailable' });
    ipcMain.handle('papilot:typeless-shortcut', async (event, inputId: unknown) => {
      if (process.platform !== 'darwin' || environment.kind === 'ssh' || !appPage(event) || typeof inputId !== 'string' || inputId.length > 200) return { status: 'unavailable' };
      if (typelessSending) return { status: 'busy' };
      typelessSending = true;
      const contents = event.sender, swallow = (event: Electron.Event) => event.preventDefault();
      // The global Typeless listener still receives the chord. Papilot must
      // not treat an unconsumed Return/Escape/Cmd+Q as a note or menu action.
      contents.on('before-input-event', swallow);
      contents.setIgnoreMenuShortcuts(true);
      try {
        return await typeless.send(async () => {
          if (!appPage(event) || !window?.isFocused()) return false;
          return await event.senderFrame!.executeJavaScript(`document.hasFocus() && document.activeElement?.id === ${JSON.stringify(inputId)} && document.activeElement.matches('textarea.pdf-note-input:not([readonly]):not([disabled])')`) === true;
        });
      } finally {
        typelessSending = false;
        if (!contents.isDestroyed()) { contents.removeListener('before-input-event', swallow); contents.setIgnoreMenuShortcuts(false); }
      }
    });
    const rememberAppearance = (value: unknown) => {
      if (value && typeof value === 'object' && 'locale' in value && typeof value.locale === 'string'
        && /^[a-z]{2,8}(?:-[a-z0-9]{2,8}){0,3}$/i.test(value.locale) && 'dark' in value && typeof value.dark === 'boolean') {
        appearance = { locale: value.locale, dark: value.dark };
      }
    };
    ipcMain.on('papilot:environment-appearance', (event, value: unknown) => { if (appPage(event)) rememberAppearance(value); });
    ipcMain.handle('papilot:open-environment', (event, value: unknown) => {
      if (appPage(event)) { rememberAppearance(value); openEnvironment(); }
    });
    ipcMain.handle('papilot:take-new-paper', event => { if (!appPage(event)) return null; const choice = pendingTemplate; pendingTemplate = null; return choice; });
    ipcMain.handle('papilot:current-environment', event => appPage(event) ? environmentName(environment) : '');
    ipcMain.handle('papilot:ssh-reconnect', event => appPage(event) && environment.kind === 'ssh' && remote ? remote.reconnect() : false);
    const saved = readEnvironment(data);
    if (saved) environment = saved;
    ipcMain.handle('papilot:notify', (event, alert: unknown) => {
      if (!appPage(event)) return false;
      return notifications.show(alert);
    });
    const choosePath = async (parent: BrowserWindow, options: Pick<Electron.OpenDialogOptions, 'properties' | 'filters'>) => {
      const result = await dialog.showOpenDialog(parent, { ...options,
        ...(environment.kind === 'wsl' ? { defaultPath: `\\\\wsl.localhost\\${environment.distribution}\\home` } : {}) });
      const selected = result.canceled ? null : result.filePaths[0] || null;
      return selected && environment.kind === 'wsl' ? linuxPath(environment.distribution, selected) : selected;
    };
    const chooseDirectory = (parent: BrowserWindow) => choosePath(parent, { properties: ['openDirectory'] });
    // A Markdown file opens on its own, without its folder (see documents.ts).
    const chooseMarkdown = (parent: BrowserWindow) => choosePath(parent, { properties: ['openFile'], filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }] });
    ipcMain.handle('papilot:overleaf-sign-in', async (event, server: unknown) => {
      const parent = appPage(event);
      if (!parent || environment.kind === 'ssh' || typeof server !== 'string') return null;
      try { return await overleafSignIn(new URL(server).origin, parent); } catch { return null; }
    });
    ipcMain.handle('papilot:choose-directory', async event => {
      const parent = appPage(event);
      return parent && environment.kind !== 'ssh' ? chooseDirectory(parent) : null;
    });
    // Like an editor's File › Open Paper…: the chosen folder opens as a paper.
    const openFolder = async (markdown = false) => {
      showWindow();
      const target = window;
      if (!target || !target.webContents.getURL().startsWith(origin + '/')) return;
      if (environment.kind === 'ssh') { target.webContents.send('papilot:open-folder'); return; }
      try {
        const folder = await (markdown ? chooseMarkdown : chooseDirectory)(target);
        if (folder && window === target) target.webContents.send('papilot:open-folder', folder);
      } catch (error) { dialog.showErrorBox('Could not open folder', error instanceof Error ? error.message : String(error)); }
    };
    ipcMain.on('papilot:zoomed', (event, factor: unknown) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !isZoom(factor)) return;
      for (const child of popouts.keys()) if (!child.isDestroyed()) { child.webContents.setZoomFactor(factor); if (slimPopouts.has(child)) child.setWindowButtonPosition(trafficLights(factor)); }
    });
    ipcMain.on('papilot:window', (event, action: unknown) => {
      const target = appPage(event);
      if (!target) return;
      if (action === 'minimize') target.minimize();
      else if (action === 'maximize') { if (target.isMaximized()) target.unmaximize(); else target.maximize(); }
      else if (action === 'close') target.close();
    });
    const root = nix && process.env.PAPILOT_DESKTOP_ROOT ? process.env.PAPILOT_DESKTOP_ROOT : app.isPackaged ? path.join(process.resourcesPath, 'server') : path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const node = nix ? process.env.PAPILOT_DESKTOP_NODE : app.isPackaged ? path.join(process.resourcesPath, 'runtime/bin', process.platform === 'win32' ? 'node.exe' : 'node') : process.env.PAPILOT_DESKTOP_NODE;
    if (!node) throw new Error('Use npm run desktop to start the development app.');
    const bundledCloudflaredCandidate = !nix && app.isPackaged
      ? path.join(process.resourcesPath, 'runtime/bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
      : '';
    const bundledCloudflared = bundledCloudflaredCandidate && fs.existsSync(bundledCloudflaredCandidate) ? bundledCloudflaredCandidate : '';
    const read = (file: string) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
    // Only packaged apps know their shell and install update layers or host installers.
    const bundle: Bundle = { root, version: read(path.join(root, 'package.json'))?.version || '',
      fingerprint: !nix && !packageUpdates && app.isPackaged ? String(read(path.join(app.getAppPath(), 'package.json'))?.desktopFingerprint || '') : '' };
    const updatePaths = layerFiles(data);
    const pending = read(updatePaths.status);
    if (app.isPackaged && pending?.phase === 'restarting' && pending.installerHandoff === true
      && Number.isInteger(pending.pid) && pending.pid > 0 && pending.pid !== process.pid
      && typeof pending.checkedAt === 'number' && Date.now() - pending.checkedAt < 10 * 60_000) {
      // Prevent a manual reopen from racing the detached installer helper while it replaces this app.
      try {
        process.kill(pending.pid, 0);
        app.quit();
        return;
      } catch { /* Normal interrupted-update recovery will report the failure. */ }
    }
    const wslResultFile = path.join(updatePaths.folder, 'installer-result.json');
    let pendingWslResult: { phase: 'updated' | 'failed'; version?: string | null; error?: string | null } | undefined;
    let hasWslResultFile = false;
    if (environment.kind === 'wsl') {
      const previousResult = read(wslResultFile);
      if (previousResult) {
        hasWslResultFile = true;
        if (previousResult.succeeded === true) {
          pendingWslResult = {
            phase: 'updated',
            version: typeof previousResult.version === 'string' ? previousResult.version : null,
          };
        } else if (previousResult.succeeded === false) {
          pendingWslResult = {
            phase: 'failed',
            error: typeof previousResult.error === 'string' && previousResult.error.trim()
              ? previousResult.error.trim()
              : 'Could not start the desktop installer.',
          };
        }
      }
    }
    // A stable localhost origin preserves renderer drafts and preferences.
    const portFile = path.join(data, environment.kind === 'wsl' ? `desktop-port-wsl-${Buffer.from(environment.distribution).toString('hex')}.json` : 'desktop-port.json');
    const readPort = (file: string) => { const value = read(file); return Number.isInteger(value) && value > 0 && value < 65536 ? Number(value) : 0; };
    let port = readPort(portFile);
    // Run startup host probes concurrently so update capability detection adds no launch latency.
    const canHostInstall = Boolean(bundle.fingerprint) && process.env.PAPILOT_INSTALL_METHOD !== 'managed';
    const [proxy, inheritedEnv, desktopInstall] = await Promise.all([
      (!process.env.HTTPS_PROXY && !process.env.https_proxy && !process.env.HTTP_PROXY && !process.env.http_proxy && !process.env.ALL_PROXY && !process.env.all_proxy)
        ? session.defaultSession.resolveProxy('https://api.openai.com').then(resolved => {
          const address = /^PROXY ([^; ]+)/.exec(resolved)?.[1];
          return address ? `http://${address}` : '';
        }).catch(() => '')
        : Promise.resolve(''),
      environment.kind === 'native' ? refreshWindowsPath() : Promise.resolve(process.env),
      detectDesktopInstall(data, { isPackaged: app.isPackaged && canHostInstall }),
    ]);
    const installerMode = canHostInstall && (desktopInstall.mode === 'auto-installer' || desktopInstall.mode === 'open-installer')
      ? desktopInstall.mode : undefined;
    const installerAssetKey = installerMode ? desktopInstall.assetKey : null;
    const directAssetKey = desktopInstall.directAssetKey;
    const backendEnv = (server: string) => {
      const env: NodeJS.ProcessEnv = backendEnvironment(node, server, data, inheritedEnv);
      if (port) env.PAPILOT_PORT = String(port);
      if (packageUpdates) env.PAPILOT_DESKTOP_PACKAGE_UPDATES = '1';
      if (proxy) env.HTTPS_PROXY = env.HTTP_PROXY = proxy;
      env.NO_PROXY = [env.NO_PROXY || env.no_proxy, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
      // Node's fetch and SDK HTTP clients can use the system proxy as well.
      env.NODE_USE_ENV_PROXY = '1';
      if (bundle.fingerprint) { env.PAPILOT_DESKTOP_BUNDLE = root; env.PAPILOT_DESKTOP_FINGERPRINT = bundle.fingerprint; }
      if (bundledCloudflared) env.PAPILOT_BUNDLED_CLOUDFLARED_PATH = bundledCloudflared;
      if (installerMode && installerAssetKey) {
        env.PAPILOT_DESKTOP_INSTALLER_MODE = installerMode;
        env.PAPILOT_DESKTOP_ASSET_KEY = installerAssetKey;
      }
      if (directAssetKey) env.PAPILOT_DESKTOP_DIRECT_ASSET_KEY = directAssetKey;
      return env;
    };
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Papilot', submenu: [
        { role: 'about' },
        ...(process.platform === 'darwin' ? [{
          id: 'open-settings', label: 'Settings…', accelerator: 'Cmd+,',
          click: () => { showWindow(); window?.webContents.send('papilot:open-settings'); },
        }] : []),
        {
          id: 'check-updates',
          label: nix ? 'Updates managed by Nix' : packageUpdates ? 'Updates managed outside Papilot' : 'Check for Updates…',
          enabled: !nix && !packageUpdates,
          click: () => { showWindow(); window?.webContents.send('papilot:open-settings', 'updates'); },
        },
        { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
      ] },
      { label: 'File', submenu: [
        { id: 'open-folder', label: 'Open Document…', accelerator: 'CmdOrCtrl+O', click: () => void openFolder() },
        { id: 'open-markdown', label: 'Open Markdown File…', accelerator: 'CmdOrCtrl+Shift+O', click: () => void openFolder(true) }, { type: 'separator' },
        { id: 'print', label: 'Print…', accelerator: 'CmdOrCtrl+P', click: (_item, target) => { if (target instanceof BrowserWindow && !target.isDestroyed()) target.webContents.print(); } }, { type: 'separator' },
        { id: 'close-tab', label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: (_item, target) => { if (target instanceof BrowserWindow) void closeActiveTab(target); else target?.close(); } },
        { id: 'close-window', role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W' },
        ...(process.platform === 'darwin' ? [] : [{ role: 'quit' as const }]),
      ] },
      { label: 'Environment', submenu: [{ label: 'Change Environment…', click: () => openEnvironment() }] },
      { role: 'editMenu' },
      // Zoom steps the interface size saved in Settings › Appearance, so the
      // setting, the menu and the next launch agree.
      { label: 'View', submenu: [
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' },
        { id: 'zoom-reset', label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => zoom('reset') },
        { id: 'zoom-in', label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => zoom('in') },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', visible: false, acceleratorWorksWhenHidden: true, click: () => zoom('in') },
        { id: 'zoom-out', label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => zoom('out') },
        { type: 'separator' }, { role: 'togglefullscreen' },
      ] },
      { role: 'windowMenu' },
      { role: 'help', submenu: [{ label: 'Papilot Guide', click: () => external('https://github.com/PapilotAI/papilot#readme') }, { label: 'Show Logs', click: () => shell.showItemInFolder(log) }] },
    ]));
    let server = root;
    let stagedInstaller: StagedInstaller | null = null;
    const stageControllers = new Map<string, AbortController>();
    let lastStage: Promise<void> = Promise.resolve();
    const electronFetch = createElectronFetch(options => net.request(options));
    if (process.env.PAPILOT_UPDATE_PROBE === '1') (globalThis as Record<string, unknown>).__papilotElectronFetch = electronFetch;
    const installerFetch: typeof fetch = process.env.PAPILOT_DESKTOP_UPDATE_SOURCE ? fetch : electronFetch;
    const fatal = (message: string) => { dialog.showErrorBox('Papilot stopped', `${message}\n\nLog: ${log}`); app.quit(); };
    // Starts a backend and resolves once it serves requests. The window follows
    // it if an occupied port moved it to a new origin.
    const launch = async (folder: string) => {
      const wslResult = pendingWslResult;
      pendingWslResult = undefined;
      const next = environment.kind === 'wsl'
        ? await startWsl({
          distribution: environment.distribution,
          assets: wslAssets,
          fingerprint: bundle.fingerprint,
          nodeMajor: read(path.join(wslAssets, 'manifest.json'))?.nodeMajor || '',
          port,
          log,
          installerMode,
          assetKey: installerAssetKey,
          directAssetKey,
          installerResult: wslResult,
        })
        : startBackend({ node, root: folder, data, log, env: backendEnv(folder) });
      backend = next;
      let url: string;
      try { url = await next.ready; } catch (error) { await next.stop(); throw error; }
      next.child.once('exit', () => { if (!quitting && !switching && backend === next) fatal('The local server stopped unexpectedly. Reopen Papilot to continue.'); });
      // The backend asks for installer staging or activation once ready/idle.
      next.child.on('message', message => {
        const request = message as Record<string, any> | null;
        if (environment.kind === 'wsl' && request?.type === 'papilot:ready') {
          const url = new URL(request.url);
          if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !Number(url.port)) return;
          port = Number(url.port); fs.writeFileSync(portFile, JSON.stringify(port));
          if (origin && url.origin !== origin) { origin = url.origin; void window?.loadURL(origin); }
          return;
        }
        if (nix || packageUpdates || backend !== next || quitting || !request) return;
        if (request.type === 'papilot:installer-cancel' && typeof request.requestId === 'string') {
          stageControllers.get(request.requestId)?.abort();
          return;
        }
        if (request.type === 'papilot:installer-stage' && typeof request.requestId === 'string' && installerMode && installerAssetKey) {
          const requestId = request.requestId;
          const controller = new AbortController();
          stageControllers.set(requestId, controller);
          const previous = lastStage;
          const run = previous.catch(() => {}).then(async () => {
            if (controller.signal.aborted || quitting) return;
            const staged = await stageDesktopInstaller(data, desktopInstall, request.target, {
              fetcher: installerFetch,
              signal: controller.signal,
              onProgress: (downloaded, total) => {
                if (backend === next && !quitting) next.send({ type: 'papilot:installer-progress', requestId, downloaded, total });
              },
            });
            if (controller.signal.aborted || quitting) return;
            if (desktopInstall.mode === 'open-installer') {
              const opened = await openDownloadedInstaller(staged, {
                downloadsDir: app.getPath('downloads'),
                openPath: filePath => shell.openPath(filePath),
                showItemInFolder: filePath => shell.showItemInFolder(filePath),
              });
              if (backend === next && !quitting) next.send({ type: 'papilot:installer-opened', requestId, filename: opened.filename });
            } else {
              stagedInstaller = staged;
              if (backend === next && !quitting) next.send({ type: 'papilot:installer-staged', requestId });
            }
          }).catch(error => {
            if (backend !== next || quitting) return;
            next.send({
              type: 'papilot:installer-error',
              requestId,
              canceled: isUpdateCanceled(error) || controller.signal.aborted,
              error: error instanceof Error ? error.message : 'The desktop installer could not be verified.',
            });
          }).finally(() => { stageControllers.delete(requestId); });
          lastStage = run;
          return;
        }
        if (switching) return;
        if (request.type === 'papilot:installer-activate' && desktopInstall.mode === 'auto-installer') {
          switching = true;
          void activateDesktopInstaller({
            data,
            capability: desktopInstall,
            staged: stagedInstaller,
            currentVersion: bundle.version,
            request,
            readStatus: () => read(updatePaths.status),
            writeStatus: value => writeJson(updatePaths.status, value),
            removeLock: () => fs.rmSync(updatePaths.lock, { force: true }),
            stop: () => next.stop(),
            notifyError: error => backend === next && !quitting && next.send({ type: 'papilot:installer-activate-error', error }),
            launch: () => launch(server),
            isQuitting: () => quitting,
            onHandoffStarted: () => { stopped = true; app.quit(); },
            onFailureAfterStop: message => { if (environment.kind === 'wsl') pendingWslResult = { phase: 'failed', error: message }; },
            resultPath: environment.kind === 'wsl' ? wslResultFile : undefined,
          })
            .catch(error => fatal(`Papilot could not restart after the update: ${error instanceof Error ? error.message : error}`))
            .finally(() => { switching = false; });
          return;
        }
        if (environment.kind === 'wsl' || request.type !== 'papilot:activate') return;
        switching = true;
        void switchServer(data, bundle, request, server, () => next.stop(), launch).then(running => { server = running; })
          .catch(error => fatal(`Papilot could not restart after the update: ${error instanceof Error ? error.message : error}`))
          .finally(() => { switching = false; });
      });
      port = Number(new URL(url).port);
      fs.writeFileSync(portFile, JSON.stringify(port), { mode: 0o600 });
      // A window opens only once the origin is known; by then the layout has
      // long been read, so this rarely waits.
      windowButtons = await windowButtonsLayout;
      if (url !== origin) { const moved = Boolean(origin); origin = url; if (moved) void window?.loadURL(origin); }
    };
    async function connectRemote(value: Extract<Environment, { kind: 'ssh' }>, request?: EnvironmentRequest) {
      if (openingRemote || switching) throw new Error('An environment is already opening.');
      const signal = request ? AbortSignal.any([remoteStartup.signal, request.signal]) : remoteStartup.signal;
      const previousAuthParent = sshAuthParent;
      openingRemote = true;
      sshAuthParent = request?.parent;
      let connection: SshConnection | undefined;
      try {
        const reused = await reconnectExistingSsh({
          currentEnvironment: environment,
          currentOrigin: origin,
          remote,
          target: value,
          signal,
          progress: request?.progress,
          whenUploading: request?.whenUploading,
          allowInstall: true,
        });
        if (reused !== 'not-applicable') {
          openingRemote = false;
          sshAuthParent = previousAuthParent;
          return showWindow;
        }
        const profile = createHash('sha256').update(value.host).digest('hex');
        const remotePort = path.join(data, `desktop-port-ssh-${profile}.json`);
        const helper = app.getAppPath().endsWith('.asar') ? app.getAppPath() + '.unpacked' : app.getAppPath();
        const next = connection = await startSsh({ host: value.host, assets: wslAssets, port: readPort(remotePort), log, signal, progress: request?.progress, whenUploading: request?.whenUploading,
          auth: { directory: helper, node: node!, ask: (prompt, promptSignal) => {
            const parent = sshAuthParent && !sshAuthParent.isDestroyed() ? sshAuthParent : window ?? undefined;
            return promptSsh(value.host, prompt, promptSignal, environmentAppearance(), parent);
          } },
          reconnected: () => { if (remote === next && window && !window.isDestroyed()) window.webContents.send('papilot:ssh-reconnected'); } });
        signal.throwIfAborted();
        const partition = session.fromPartition(`persist:papilot-ssh-${profile}-${next.workspace}`);
        fs.writeFileSync(remotePort, JSON.stringify(Number(new URL(next.origin).port)), { mode: 0o600 });
        windowButtons = await windowButtonsLayout;
        if (backend && !await backend.idle()) throw new Error('Finish or stop running tasks and builds before switching environments.');
        signal.throwIfAborted();
        request?.beginActivation();
        switching = true;
        await backend?.stop(); backend = undefined;
        await remote?.stop();
        saveEnvironment(data, value);
        partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        partition.setPermissionCheckHandler(() => false);
        partition.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1/*'] }, (details, callback) => {
          if (new URL(details.url).origin === next.origin && (!details.initiatorOrigin || details.initiatorOrigin === next.origin)) {
            details.requestHeaders[DESKTOP_TOKEN] = next.key;
          }
          callback({ requestHeaders: details.requestHeaders });
        });
        // These actions drive the local file picker and installer. Switching
        // back to a local environment relaunches with a fresh application menu.
        for (const id of ['open-markdown', 'check-updates']) {
          const item = Menu.getApplicationMenu()?.getMenuItemById(id);
          if (item) item.enabled = false;
        }
        remoteSession = partition;
        environment = value;
        remote = next;
        origin = next.origin;
        return () => {
          window?.destroy();
          showWindow();
          openingRemote = switching = false;
          sshAuthParent = previousAuthParent;
        };
      } catch (error) {
        await connection?.stop();
        openingRemote = switching = false;
        sshAuthParent = previousAuthParent;
        throw error;
      }
    }
    // Legacy npm activations (updates/active.json) are never used.
    if (!saved && process.platform === 'win32') { openEnvironment(); return; }
    try {
      if (environment.kind === 'ssh') (await connectRemote(environment))();
      else if (environment.kind === 'wsl') {
        // After a Windows installer update, the bundled WSL server archive ID changed;
        // run the idempotent WSL preparation step before starting the new runtime.
        if (pendingWslResult?.phase === 'updated') {
          await prepareWsl(environment.distribution, wslAssets, text => {
            try { fs.appendFileSync(log, text); } catch {}
          });
        }
        await launch(root);
        if (hasWslResultFile) {
          fs.rmSync(wslResultFile, { force: true });
          hasWslResultFile = false;
        }
      } else {
        server = await startServer(data, bundle, launch);
      }
    } catch (error) {
      if (quitting) return;
      if (process.platform !== 'win32' && environment.kind !== 'ssh') throw error;
      await remote?.stop(); remote = undefined;
      await backend?.stop(); backend = undefined;
      openEnvironment(error instanceof Error ? error.message : String(error)); return;
    }
    showWindow();
  }).catch(error => {
    dialog.showErrorBox('Could not start Papilot', `${error instanceof Error ? error.message : error}\n\nSee backend.log in ${app.getPath('logs')}.`);
    app.quit();
  });
}
