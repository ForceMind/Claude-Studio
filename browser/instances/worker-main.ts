import { randomUUID, X509Certificate } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { cacheablePageURL, ClosedPages } from '../shell/closed-pages.ts';
import { observeLinks, type LinkEvent } from '../shell/diagnostics.ts';
import { trackRecovery } from '../shell/session-recovery.ts';
import { app, BrowserWindow, Menu, safeStorage, session, WebContentsView } from 'electron';
import type { Input, MenuItemConstructorOptions, WebContents } from 'electron';
import { decodePageEnvironment, probeExit } from '../shell/environment.ts';
import { isClaudeSite, isMailboxSpace, transferableClaudeURL } from '../shell/mailbox-route.ts';
import { linkedTabMode, profileName, restorableURL, webURL } from '../shell/model.ts';
import { AccountNetwork } from '../shell/network.ts';
import { recoverPopupConnection } from './popup-recovery.ts';
import type { HostToWorkerMessage, InstanceLaunchConfig, Rect, ShortcutAction, TabSummary, WorkerToHostMessage } from './protocol.ts';

const rawConfig = process.env.CLAUDE_INSTANCE_CONFIG_B64;
if (!rawConfig) {
  process.stderr.write('Missing CLAUDE_INSTANCE_CONFIG_B64\n');
  process.exit(2);
}

const config = JSON.parse(Buffer.from(rawConfig, 'base64').toString('utf8')) as InstanceLaunchConfig;
const mailboxInstance = isMailboxSpace(config.accountId);

// Every account/mailbox instance owns an isolated Chromium userData/sessionData root.
mkdirSync(config.userDataDir, { recursive: true });
app.setPath('userData', config.userDataDir);
app.setPath('sessionData', config.userDataDir);

for (const [name, value] of [
  ['disable-quic', ''],
  ['disable-background-networking', ''],
  ['no-pings', ''],
  ['force-webrtc-ip-handling-policy', 'disable_non_proxied_udp'],
  ['host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
]) app.commandLine.appendSwitch(name, value);
app.enableSandbox();

const pageEnvironmentScript = `(async () => {
  const reading = { language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, localFonts: 'unavailable', clientHints: 'unavailable' };
  if (!window.isSecureContext) return reading;
  try {
    if (typeof window.queryLocalFonts === 'function') {
      reading.localFonts = (await navigator.permissions.query({ name: 'local-fonts' })).state;
    }
  } catch {}
  try {
    if (navigator.userAgentData) {
      const keys = ['architecture', 'bitness', 'platformVersion'];
      const details = await navigator.userAgentData.getHighEntropyValues(keys);
      reading.clientHints = keys.some(key => typeof details[key] === 'string' && details[key]) ? 'available' : 'limited';
    }
  } catch {}
  return reading;
})()`;

function sendToHost(message: WorkerToHostMessage): void {
  if (typeof process.send === 'function' && process.connected) {
    process.send(message);
  }
}

type Space = Awaited<ReturnType<AccountNetwork['connect']>>;
type TabEntry = {
  id: string;
  view: WebContentsView;
  recovery?: ReturnType<typeof trackRecovery>;
  url: string;
  title: string;
  error?: string;
};

let win: BrowserWindow | undefined;
let network: AccountNetwork | undefined;
let space: Space | undefined;
let lastBounds: Rect | null = null;
let closing = false;
let exitAbort: AbortController | undefined;
const tabs = new Map<string, TabEntry>();
const closingTabs = new Map<string, Promise<void>>();
const popups = new Map<BrowserWindow, { ready: boolean; tabId: string }>();
const retained = new Map<string, { entry: TabEntry; muted: boolean }>();
const closedPages = new ClosedPages(id => {
  const page = retained.get(id);
  retained.delete(id);
  if (!page) return;
  finishDetached(page.entry);
});
let activeTabId: string | null = null;
const emptyPage = path.join(__dirname, 'profile-empty.html');
const accountTitle = profileName(config.accountId, config.profile);

function rendererPidOf(entry: TabEntry | undefined): number | null {
  if (!entry || entry.view.webContents.isDestroyed()) return null;
  const pid = entry.view.webContents.getOSProcessId();
  return pid > 0 ? pid : null;
}

function summarizeTabs(): TabSummary[] {
  return [...tabs.values()].map(entry => {
    const alive = !entry.view.webContents.isDestroyed();
    const contents = entry.view.webContents;
    return {
      id: entry.id,
      url: alive ? (contents.getURL() || entry.url) : entry.url,
      title: alive ? contents.getTitle() : entry.title,
      loading: alive ? contents.isLoadingMainFrame() : false,
      back: alive ? contents.navigationHistory.canGoBack() : false,
      forward: alive ? contents.navigationHistory.canGoForward() : false,
      error: entry.error,
      rendererPid: rendererPidOf(entry)
    };
  });
}

function syncRecoveryActivity(): void {
  const shown = Boolean(win && !win.isDestroyed() && win.isVisible());
  for (const [id, entry] of tabs) {
    entry.recovery?.setActive(shown && id === activeTabId);
  }
}

function layoutViews(): void {
  if (!win || win.isDestroyed()) return;
  const [width, height] = win.getContentSize();
  for (const [id, entry] of tabs) {
    const active = id === activeTabId;
    entry.view.setVisible(active);
    if (active) {
      entry.view.setBounds({ x: 0, y: 0, width: Math.max(width, 1), height: Math.max(height, 1) });
    }
  }
  syncRecoveryActivity();
}

function applyWindowBounds(bounds: Rect): void {
  if (!win || win.isDestroyed()) return;
  lastBounds = { ...bounds };
  win.setBounds(bounds, false);
  // Crossing Windows monitors with different DPI scale factors can shift the first setBounds call.
  const actual = win.getBounds();
  if (actual.x !== bounds.x || actual.y !== bounds.y ||
      actual.width !== bounds.width || actual.height !== bounds.height) {
    win.setBounds(bounds, false);
    // On fractional DPI Windows can round a maximized, frameless page outwards
    // twice. Compensate once for small size errors only, never for OS clamping.
    if (process.platform === 'win32') {
      const settled = win.getBounds();
      const dw = settled.width - bounds.width;
      const dh = settled.height - bounds.height;
      if (Math.abs(dw) === 2 || Math.abs(dh) === 2) {
        win.setBounds({
          ...bounds,
          width: Math.abs(dw) === 2 ? Math.max(1, bounds.width - dw) : bounds.width,
          height: Math.abs(dh) === 2 ? Math.max(1, bounds.height - dh) : bounds.height
        }, false);
      }
    }
  }
  layoutViews();
}

function matchShellShortcut(input: Input): ShortcutAction | null {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return null;
  const key = input.key.toLowerCase();
  const ctrl = input.control && !input.meta;
  const alt = input.alt;
  const shift = input.shift;
  if (ctrl && !alt && !shift) {
    if (key === 't') return 'new-tab';
    if (key === 'w') return 'close-tab';
    if (key === 'l') return 'focus-address';
    if (key === 'r') return 'reload';
    if (key === 'tab') return 'next-tab';
  }
  if (ctrl && !alt && shift) {
    if (key === 't') return 'restore-tab';
    if (key === 'r') return 'force-reload';
    if (key === 'tab') return 'prev-tab';
    if (key === 'n') return 'add-account';
    if (key === 'w') return 'close-window';
  }
  if (ctrl && alt && !shift) {
    if (key === '1' || input.code === 'Digit1') return 'switch-account-A';
    if (key === '2' || input.code === 'Digit2') return 'switch-account-B';
  }
  if (!ctrl && alt && !shift) {
    if (key === 'arrowleft') return 'back';
    if (key === 'arrowright') return 'forward';
  }
  if (!ctrl && !alt && !shift) {
    if (key === 'f5') return 'reload';
    if (key === 'f11') return 'fullscreen';
  }
  return null;
}

function publishState(): void {
  if (!win || win.isDestroyed()) return;
  const current = activeTabId ? tabs.get(activeTabId) : undefined;
  const summary = summarizeTabs();
  const currentSummary = summary.find(item => item.id === activeTabId);
  sendToHost({
    type: 'state',
    activeTabId,
    tabs: summary,
    proxyOnline: Boolean(space?.relay.online),
    url: currentSummary?.url ?? config.initialUrl,
    title: currentSummary?.title ?? '',
    rendererPid: rendererPidOf(current),
    visible: win.isVisible(),
    bounds: win.isVisible() ? win.getBounds() : lastBounds
  });
}

function attachPageGuards(contents: WebContents, tabId: string, requestLink?: (link: string) => void, popup = false): void {
  const record = (event: LinkEvent) => sendToHost({ type: 'link-event', event, tabId });
  observeLinks(contents, popup, record);
  contents.on('will-navigate', event => {
    if (!webURL(event.url) && event.url !== 'about:blank') {
      event.preventDefault();
      record('link-blocked');
      sendToHost({ type: 'notice', spaceKey: config.accountId, message: '已拦截这个链接使用的协议。' });
    }
  });
  contents.on('will-redirect', event => {
    if (event.isMainFrame && !webURL(event.url)) {
      event.preventDefault();
      record('link-blocked');
      sendToHost({ type: 'notice', spaceKey: config.accountId, message: '已拦截这个重定向使用的协议。' });
    }
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('context-menu', (_event, params) => {
    const ownerWindow = BrowserWindow.fromWebContents(contents) ?? BrowserWindow.getFocusedWindow() ?? win;
    if (!ownerWindow || ownerWindow.isDestroyed()) return;
    const items: MenuItemConstructorOptions[] = [];
    const target = webURL(params.linkURL);
    if (target) {
      items.push({
        label: '在新标签打开链接',
        click: () => {
          if (mailboxInstance && isClaudeSite(target.href)) {
            const link = transferableClaudeURL(target.href);
            if (link && requestLink) requestLink(link);
          } else {
            sendToHost({ type: 'open-link', spaceKey: config.accountId, tabId, url: target.href, foreground: true });
          }
        }
      });
      items.push({ type: 'separator' });
    }
    if (params.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' });
    else if (params.selectionText) items.push({ role: 'copy' });
    if (items.length && items.at(-1)?.type !== 'separator') items.push({ type: 'separator' });
    items.push(
      { label: '后退', enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
      { label: '前进', enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
      { label: '重新加载', click: () => contents.reload() }
    );
    Menu.buildFromTemplate(items).popup({ window: ownerWindow });
  });
}

function attachTabListeners(entry: TabEntry, requestLink?: (link: string) => void): void {
  const { id: tabId, view } = entry;
  attachPageGuards(view.webContents, tabId, requestLink);

  const contents = view.webContents;
  const inactive = () => tabs.get(tabId) !== entry;
  contents.on('will-navigate', event => { if (inactive()) event.preventDefault(); });
  contents.on('did-start-navigation', event => {
    if (event.isMainFrame && retained.get(tabId)?.entry === entry) closedPages.discard(tabId);
  });
  contents.once('destroyed', () => {
    if (retained.get(tabId)?.entry === entry) closedPages.discard(tabId);
  });
  view.webContents.setWindowOpenHandler(details => {
    if (inactive()) return { action: 'deny' };
    const targetUrl = webURL(details.url);
    if (mailboxInstance && isClaudeSite(details.url)) {
      const target = transferableClaudeURL(details.url);
      if (target && !details.postBody) requestLink!(target);
      return { action: 'deny' };
    }
    if (!win || closing || (!targetUrl && details.url !== 'about:blank')) {
      return { action: 'deny' };
    }
    const mode = linkedTabMode(details.disposition);
    if (mode) {
      const newTabId = randomUUID();
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: {
          webPreferences: network!.webPreferences(space!)
        },
        createWindow(options) {
          const { webContents: guest } = options as typeof options & { webContents: WebContents };
          adoptLinkedTab(newTabId, tabId, guest, targetUrl?.href ?? details.url, mode === 'foreground');
          return guest;
        }
      };
    }
    if (popups.size >= 16) {
      sendToHost({ type: 'notice', spaceKey: config.accountId, message: '窗口数量已达上限，请先关闭不用的登录窗口。' });
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        parent: win,
        modal: false,
        show: false,
        frame: true,
        autoHideMenuBar: true,
        width: 620,
        height: 760,
        minWidth: 420,
        minHeight: 480,
        title: accountTitle + ' · 网页窗口',
        webPreferences: network!.webPreferences(space!)
      },
      createWindow(options) {
        const popup = new BrowserWindow(options);
        const guest = popup.webContents;
        const owner = space!;
        if (targetUrl && !details.postBody) {
          recoverPopupConnection(guest, targetUrl.href, () =>
            !closing && !popup.isDestroyed() && network?.canReuse(config.accountId, owner) === true);
        }
        const info = { ready: false, tabId };
        popups.set(popup, info);
        popup.setMenu(null);
        attachPageGuards(guest, tabId, requestLink, true);
        guest.on('before-input-event', (event, input) => {
          if (input.type === 'keyDown' && input.control && input.key.toLowerCase() === 'w') {
            event.preventDefault();
            popup.close();
          }
        });
        popup.on('page-title-updated', event => {
          event.preventDefault();
          popup.setTitle(accountTitle + ' · ' + (webURL(guest.getURL())?.host || '网页窗口'));
        });
        guest.on('did-fail-load', (_event, code, description, failUrl, mainFrame) => {
          if (mainFrame && code !== -3 && !(mailboxInstance && isClaudeSite(failUrl))) {
            sendToHost({ type: 'notice', spaceKey: config.accountId, message: '弹窗加载失败（' + description + '）。' });
          }
        });
        popup.once('closed', () => popups.delete(popup));
        void network!.preparePopup(guest, space!, requestLink && (link => {
          if (!popup.isDestroyed() && (!webURL(guest.getURL()) || isClaudeSite(guest.getURL()))) popup.destroy();
          requestLink(link);
        })).then(failure => {
          if (popup.isDestroyed()) return;
          if (failure) {
            popup.destroy();
            sendToHost({ type: 'notice', spaceKey: config.accountId, message: '无法打开网页弹窗（' + failure + '）。请从原页面重试。' });
            return;
          }
          info.ready = true;
          if (win && !win.isDestroyed() && win.isVisible()) popup.show();
        });
        return guest;
      }
    };
  });

  if (config.recoveryRoot && config.profile.restoreSession && !mailboxInstance) {
    entry.recovery = trackRecovery(view.webContents, config.recoveryRoot, config.accountId, tabId, safeStorage,
      overflow => sendToHost({ type: 'recovery-warning', overflow }));
  }
  view.webContents.on('before-input-event', (event, input) => {
    if (inactive()) return;
    const action = matchShellShortcut(input);
    if (!action) return;
    event.preventDefault();
    sendToHost({ type: 'shortcut', action });
  });
  view.webContents.on('did-navigate', (_e, nextUrl) => {
    if (inactive()) return;
    entry.error = undefined;
    if (!mailboxInstance || !isClaudeSite(nextUrl)) {
      entry.url = nextUrl;
      sendToHost({ type: 'navigated', spaceKey: config.accountId, tabId, url: nextUrl, sameDocument: false });
    }
    publishState();
  });
  view.webContents.on('did-navigate-in-page', (_e, nextUrl, mainFrame) => {
    if (inactive()) return;
    if (mainFrame && (!mailboxInstance || !isClaudeSite(nextUrl))) {
      entry.error = undefined;
      entry.url = nextUrl;
      sendToHost({ type: 'navigated', spaceKey: config.accountId, tabId, url: nextUrl, sameDocument: true });
      publishState();
    }
  });
  view.webContents.on('did-start-loading', () => {
    entry.error = undefined;
    publishState();
  });
  view.webContents.on('did-stop-loading', publishState);
  view.webContents.on('did-finish-load', publishState);
  view.webContents.on('did-fail-load', (_e, code, description, failUrl, mainFrame) => {
    if (mainFrame && code !== -3 && !(mailboxInstance && isClaudeSite(failUrl))) {
      entry.error = '网页加载失败（' + description + '）。';
      publishState();
    }
  });
  view.webContents.on('render-process-gone', () => {
    if (retained.get(tabId)?.entry === entry) return closedPages.discard(tabId);
    entry.error = '网页进程已退出，请重试。';
    publishState();
  });
  view.webContents.on('page-title-updated', (_e, title) => {
    entry.title = title;
    publishState();
  });
}

function adoptLinkedTab(newTabId: string, sourceTabId: string, guest: WebContents, initialUrl: string, foreground: boolean): void {
  if (!win || !network || !space) return;
  const view = new WebContentsView({ webContents: guest });
  view.setVisible(false);
  view.setBackgroundColor('#ffffff');
  win.contentView.addChildView(view);
  const entry: TabEntry = { id: newTabId, view, url: initialUrl, title: '' };
  tabs.set(newTabId, entry);
  const requestLink = mailboxInstance
    ? (link: string) => sendToHost({ type: 'claude-link', spaceKey: config.accountId, tabId: newTabId, url: link })
    : undefined;
  attachTabListeners(entry, requestLink);
  guest.once('destroyed', () => {
    if (closing || tabs.get(newTabId) !== entry) return;
    closeTab(newTabId);
    sendToHost({ type: 'tab-closed', spaceKey: config.accountId, tabId: newTabId });
  });
  if (foreground || !activeTabId) {
    activeTabId = newTabId;
  }
  layoutViews();
  sendToHost({ type: 'open-link', spaceKey: config.accountId, tabId: sourceTabId, newTabId, url: initialUrl, foreground });
  publishState();
  void network.preparePopup(guest, space, requestLink).then(failure => {
    if (failure && tabs.get(newTabId) === entry) {
      entry.error = '网页初始化失败（' + failure + '）。';
      publishState();
    }
  });
}

async function createTab(tabId: string, url: string, activate = true): Promise<TabEntry> {
  if (!win || !network || !space) throw new Error('实例窗口尚未初始化。');
  if (tabs.has(tabId)) {
    const existing = tabs.get(tabId)!;
    if (activate) {
      activeTabId = tabId;
      layoutViews();
      publishState();
    }
    return existing;
  }
  const page = retained.get(tabId);
  if (page) {
    const { entry, muted } = page;
    const wc = entry.view.webContents;
    if (!wc.isDestroyed() && !wc.isLoadingMainFrame() && !entry.error &&
        cacheablePageURL(wc.getURL()) && restorableURL(wc.getURL()) === url &&
        network.canReuse(config.accountId, space) && closedPages.take(tabId, config.accountId)) {
      retained.delete(tabId);
      tabs.set(tabId, entry);
      win.contentView.addChildView(entry.view);
      wc.setAudioMuted(muted);
      if (activate || !activeTabId) activeTabId = tabId;
      layoutViews();
      publishState();
      return entry;
    }
    closedPages.discard(tabId);
  }
  const view = new WebContentsView({ webPreferences: network.webPreferences(space) });
  view.setVisible(false);
  view.setBackgroundColor('#ffffff');
  win.contentView.addChildView(view);
  const entry: TabEntry = { id: tabId, view, url, title: '' };
  tabs.set(tabId, entry);

  const requestLink = mailboxInstance
    ? (link: string) => sendToHost({ type: 'claude-link', spaceKey: config.accountId, tabId, url: link })
    : undefined;

  // Undo may reuse this ID before the detached document has saved its final edit.
  const pendingClose = closingTabs.get(tabId);
  if (pendingClose) await pendingClose;
  if (closing || tabs.get(tabId) !== entry) throw new Error('标签已关闭。');
  const prepared = await network.prepare(view.webContents, space, emptyPage, requestLink);
  if (closing || tabs.get(tabId) !== entry) throw new Error('标签已关闭。');
  if (!prepared) {
    tabs.delete(tabId);
    if (!win.isDestroyed()) win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    throw new Error('无法初始化标签网页环境。');
  }

  attachTabListeners(entry, requestLink);

  if (activate || !activeTabId) {
    activeTabId = tabId;
  }
  layoutViews();
  await view.webContents.loadURL(url);
  entry.url = view.webContents.getURL() || url;
  entry.title = view.webContents.getTitle();
  publishState();
  return entry;
}

function closeTab(tabId: string, retain = false): void {
  const entry = tabs.get(tabId);
  if (!entry) return;
  tabs.delete(tabId);
  if (win && !win.isDestroyed()) win.contentView.removeChildView(entry.view);
  const contents = entry.view.webContents;
  if (retain && !closing && !mailboxInstance && !entry.error && !contents.isDestroyed() &&
      !contents.isLoadingMainFrame() && !contents.isCurrentlyAudible() && cacheablePageURL(contents.getURL()) &&
      ![...popups.values()].some(p => p.tabId === tabId) && space && network?.canReuse(config.accountId, space)) {
    retained.set(tabId, { entry, muted: contents.isAudioMuted() });
    contents.setAudioMuted(true);
    entry.view.setVisible(false);
    entry.recovery?.setActive(false);
    closedPages.remember(tabId, config.accountId);
  } else finishDetached(entry);
  if (activeTabId === tabId) activeTabId = tabs.keys().next().value ?? null;
  layoutViews();
  publishState();
}

// Eviction can race a quick close. Finish the last edit before releasing the detached view.
function finishDetached(entry: TabEntry) {
  const { id: tabId, view: { webContents: contents } } = entry;
  const destroy = () => {
    entry.recovery?.dispose();
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
  };
  if (!closing && entry.recovery && !contents.isDestroyed()) {
    const saving = entry.recovery.finish().then(destroy, destroy).finally(() => {
      if (closingTabs.get(tabId) === saving) closingTabs.delete(tabId);
    });
    closingTabs.set(tabId, saving);
  } else destroy();
}

// Track request lifetimes, not network contents. In particular, an HTTP response
// may still be streaming after the tab's main frame has finished loading.
const pendingWebRequests = new Set<number>();
function trackWebActivity(session: Electron.Session) {
  const filter = { urls: ['http://*/*', 'https://*/*'] };
  const done = ({ id }: { id: number }) => { pendingWebRequests.delete(id); };
  session.webRequest.onSendHeaders(filter, ({ id }) => { pendingWebRequests.add(id); });
  session.webRequest.onCompleted(filter, done);
  session.webRequest.onBeforeRedirect(filter, done);
  session.webRequest.onErrorOccurred(filter, done);
}

async function prepareHibernate(): Promise<boolean> {
  const busy = () => closing || !win || win.isDestroyed() || win.isVisible() || !!exitAbort ||
    closingTabs.size > 0 || popups.size > 0 || pendingWebRequests.size > 0 || [...tabs.values()].some(({ view }) => {
      const wc = view.webContents;
      return wc.isDestroyed() || wc.isLoading() || wc.isCurrentlyAudible();
    });
  if (busy() || !network) return false;
  const results = await Promise.all(recoveryEntries().map(entry => entry.recovery?.flush()));
  if (results.includes(false) || busy()) return false;
  await network.flushStorage();
  return !busy();
}

function recoveryEntries() {
  return [...tabs.values(), ...Array.from(retained.values(), page => page.entry)];
}

async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  exitAbort?.abort();
  exitAbort = undefined;
  await Promise.all([...closingTabs.values(), ...recoveryEntries().map(entry => entry.recovery?.flush())]);
  try {
    await network?.flushStorage();
  } catch { /* best-effort flush */ }
  for (const popup of [...popups.keys()]) {
    if (!popup.isDestroyed()) popup.destroy();
  }
  popups.clear();
  for (const id of retained.keys()) closedPages.discard(id);
  for (const id of [...tabs.keys()]) closeTab(id);
  network?.close();
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(0);
}

async function start(): Promise<void> {
  await app.whenReady();

  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true })
  );

  network = new AccountNetwork(() => publishState());
  space = await network.connect(config.accountId, config.proxyTarget ?? config.proxyPort, config.profile);

  if (config.trustedCertPemPath && config.trustedHosts?.length) {
    const trustedFingerprint = new X509Certificate(readFileSync(config.trustedCertPemPath, 'utf8')).fingerprint256;
    const allowedHosts = new Set(config.trustedHosts);
    space.session.setCertificateVerifyProc((request, callback) => {
      try {
        const presented = new X509Certificate(request.certificate.data).fingerprint256;
        callback(allowedHosts.has(request.hostname) && presented === trustedFingerprint ? 0 : -2);
      } catch {
        callback(-2);
      }
    });
  }

  trackWebActivity(space.session);
  win = new BrowserWindow({
    width: 960,
    height: 640,
    show: false,
    frame: false,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#ffffff',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  win.on('resize', layoutViews);
  win.on('focus', () => sendToHost({ type: 'focused' }));

  const firstTabId = config.initialTabId || 'tab-1';
  const firstTab = await createTab(firstTabId, config.initialUrl, true);

  process.on('message', async (raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !win || win.isDestroyed()) return;
    const msg = raw as HostToWorkerMessage;
    if (msg.type === 'show') {
      applyWindowBounds(msg.bounds);
      if (msg.focus) {
        win.show();
        win.focus();
      } else {
        win.showInactive();
      }
      if (msg.above && process.platform === 'win32') {
        // Pin the relative order, not a global always-on-top flag. The shell can
        // disappear between the focus notification and delivery to this process.
        try { win.moveAbove(msg.above); } catch { /* owner closed */ }
      } else {
        win.moveTop();
      }
      for (const [popup, info] of popups) {
        if (!popup.isDestroyed() && info.ready && !popup.isVisible()) popup.showInactive();
      }
      syncRecoveryActivity();
      publishState();
    } else if (msg.type === 'hide') {
      if (win.isVisible()) win.hide();
      for (const popup of popups.keys()) {
        if (!popup.isDestroyed() && popup.isVisible()) popup.hide();
      }
      syncRecoveryActivity();
      void network?.flushStorage().catch(() => {});
      publishState();
    } else if (msg.type === 'set-bounds') {
      applyWindowBounds(msg.bounds);
      publishState();
    } else if (msg.type === 'open-tab') {
      try {
        const created = await createTab(msg.tabId, msg.url, msg.activate !== false);
        sendToHost({ type: 'command-result', id: msg.id, ok: true, value: { tabId: created.id, url: created.url } });
      } catch (err) {
        sendToHost({ type: 'command-result', id: msg.id, ok: false, error: String(err) });
      }
    } else if (msg.type === 'select-tab') {
      if (tabs.has(msg.tabId)) {
        activeTabId = msg.tabId;
        layoutViews();
        publishState();
      }
    } else if (msg.type === 'close-tab') {
      closeTab(msg.tabId, msg.retain);
    } else if (msg.type === 'navigate') {
      const target = (msg.tabId ? tabs.get(msg.tabId) : undefined) ?? (activeTabId ? tabs.get(activeTabId) : undefined);
      if (target && !target.view.webContents.isDestroyed()) {
        target.error = undefined;
        await target.view.webContents.loadURL(msg.url).catch(err => sendToHost({ type: 'error', message: String(err) }));
      }
    } else if (msg.type === 'nav') {
      const target = (msg.tabId ? tabs.get(msg.tabId) : undefined) ?? (activeTabId ? tabs.get(activeTabId) : undefined);
      if (target && !target.view.webContents.isDestroyed()) {
        const contents = target.view.webContents;
        if (msg.action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        else if (msg.action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        else if (msg.action === 'reload') contents.reload();
        else if (msg.action === 'force-reload') contents.reloadIgnoringCache();
        else if (msg.action === 'stop') contents.stop();
      }
    } else if (msg.type === 'focus') {
      if (win.isVisible()) {
        win.moveTop();
        win.focus();
      }
    } else if (msg.type === 'eval') {
      const target = (msg.tabId ? tabs.get(msg.tabId) : undefined) ?? (activeTabId ? tabs.get(activeTabId) : undefined);
      if (!target || target.view.webContents.isDestroyed()) {
        sendToHost({ type: 'eval-result', id: msg.id, ok: false, error: '目标标签不存在。' });
        return;
      }
      try {
        const value = await target.view.webContents.executeJavaScript(msg.code, true);
        sendToHost({ type: 'eval-result', id: msg.id, ok: true, value });
      } catch (err) {
        sendToHost({ type: 'eval-result', id: msg.id, ok: false, error: String(err) });
      }
    } else if (msg.type === 'read-env') {
      const target = (msg.tabId ? tabs.get(msg.tabId) : undefined) ?? (activeTabId ? tabs.get(activeTabId) : undefined);
      if (!target || target.view.webContents.isDestroyed()) {
        sendToHost({ type: 'env-result', id: msg.id, ok: false, error: '目标标签不存在。' });
        return;
      }
      try {
        const rawReading = await target.view.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: pageEnvironmentScript }]);
        const reading = decodePageEnvironment(rawReading);
        if (!reading) sendToHost({ type: 'env-result', id: msg.id, ok: false, error: '无法解码网页环境读数。' });
        else sendToHost({ type: 'env-result', id: msg.id, ok: true, reading });
      } catch (err) {
        sendToHost({ type: 'env-result', id: msg.id, ok: false, error: String(err) });
      }
    } else if (msg.type === 'check-exit') {
      if (!space?.relay.online) {
        sendToHost({ type: 'exit-result', id: msg.id, ok: false, error: '本地代理未连通。' });
        return;
      }
      exitAbort?.abort();
      const controller = new AbortController();
      exitAbort = controller;
      void probeExit(space.session, space.relay.port, controller.signal).then(
        address => sendToHost({ type: 'exit-result', id: msg.id, ok: true, address }),
        err => sendToHost({ type: 'exit-result', id: msg.id, ok: false, error: String(err) })
      ).finally(() => {
        if (exitAbort === controller) exitAbort = undefined;
      });
    } else if (msg.type === 'prepare-hibernate') {
      const ready = await prepareHibernate().catch(() => false);
      sendToHost({ type: 'command-result', id: msg.id, ok: true, value: ready });
    } else if (msg.type === 'shutdown') {
      await shutdown();
    }
  });

  process.on('disconnect', () => {
    void shutdown();
  });

  const clientHintsScope: 'native' | 'page' =
    typeof space.session.setRestrictHighEntropyUserAgentHints === 'function' ? 'native' : 'page';

  sendToHost({
    type: 'ready',
    accountId: config.accountId,
    browserPid: process.pid,
    rendererPid: rendererPidOf(firstTab),
    userDataDir: config.userDataDir,
    activeTabId: firstTab.id,
    tabs: summarizeTabs(),
    clientHintsScope,
    proxyOnline: Boolean(space.relay.online),
    url: firstTab.url,
    title: firstTab.title,
    visible: win.isVisible(),
    bounds: lastBounds
  });
}

void start().catch(err => {
  sendToHost({ type: 'error', message: String(err) });
  process.stderr.write(String(err) + '\n');
  app.exit(1);
});
