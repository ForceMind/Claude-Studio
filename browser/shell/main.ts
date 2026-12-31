import path from 'node:path';
import { pruneRecovery, trackRecovery } from './session-recovery';
import { appliedProfile, lookupRegion } from './exit-locale';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, powerMonitor, safeStorage, screen, session, WebContentsView } from 'electron';
import type { IpcMainInvokeEvent, MenuItemConstructorOptions, WebContents } from 'electron';
import { addMailbox, addProfile, checkIdleHibernateMinutes, checkPort, checkProfile, loadSettings, moveProfile, removeProfile, saveSettings } from '../settings.mjs';
import { effectiveMailbox } from '../preferences.mjs';
import { resolveDeviceFingerprint } from '../fingerprint.mjs';
import { startRelay } from '../relay.mjs';
import { detectWindowsProxyPort } from './proxy-detection';
import { AccountNetwork, securePreferences } from './network';
import { address, compareInstanceRenderers, compareRenderers, effectiveProxyPort, effectiveProxyTarget, environmentWidth, home, linkedTabMode, maxTabs, profileName, restorableURL, sameAccountEnvironment, webURL } from './model';
import { buildDiagnosticsReport, buildSanitizedBackup, LinkHistory, observeLinks } from './diagnostics';
import { configuredPageEnvironment, decodePageEnvironment } from './environment';
import { isClaudeSite, isMailboxSpace, mailboxSpaceKey, restorableHandoffURL, transferableClaudeURL } from './mailbox-route';
import type { Account, Command, Destination, ExitState, Mailbox, Page, PageCheck, Profile, Saved, Settings, SettingsPanelKind, ShellState, Tab } from './model';
import { initialWorkspace, insertLinkedTab, loadState, makeTab, saveState, saveTabSelection } from './state';
import { cacheablePageURL, ClosedPages } from './closed-pages';
import { createProductionUpdates } from './production-updates';
import type { ProductionUpdates } from './production-updates';
import { choosePortableDirectory, installedMarker, readInstalledChoice, saveInstalledChoice, windowsTaskbarDetails } from './windows-edition';
import { createElectronWorkerSpawner, InstanceManager } from '../instances/manager';
import { sharedPartition } from '../instances/migration';
import type { ShortcutAction } from '../instances/protocol';

declare const __DESKTOP_RELEASE__: unknown;

const topHeight = 44;
const shellHeight = 92;
const html = path.join(__dirname, 'index.html');
const shellURL = pathToFileURL(html).href;
const emptyPage = path.join(__dirname, 'profile-empty.html');
const appIcon = path.join(__dirname, 'icon.png');
const windowsPackage = process.platform === 'win32' && app.isPackaged;
const installedEdition = windowsPackage && typeof process.resourcesPath === 'string' &&
  existsSync(path.join(process.resourcesPath, installedMarker));
const installDir = process.env.PORTABLE_EXECUTABLE_DIR ||
  (app.isPackaged ? path.dirname(process.execPath) : app.getAppPath());
const productionBuild = app.isPackaged && typeof __DESKTOP_RELEASE__ !== 'undefined' && __DESKTOP_RELEASE__ !== null;
const dataOverride = productionBuild ? undefined : process.env.CLAUDE_BROWSER_DATA_DIR;
const isolatedInstances = process.env.CLAUDE_BROWSER_ISOLATED_INSTANCES !== '0' &&
  !process.argv.includes('--shared-browser-process');
const taskbar = windowsTaskbarDetails(installedEdition ? 'installed' : 'portable',
  installedEdition ? process.execPath : process.env.PORTABLE_EXECUTABLE_FILE);
let root: string;
for (const [name, value] of [
  ['disable-quic', ''], ['disable-background-networking', ''], ['no-pings', ''],
  ['force-webrtc-ip-handling-policy', 'disable_non_proxied_udp'],
  ['host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
]) app.commandLine.appendSwitch(name, value);
app.enableSandbox();

type Space = Awaited<ReturnType<AccountNetwork['connect']>>;
type LiveTab = {
  recovery?: ReturnType<typeof trackRecovery>;
  account: Account;
  mailboxId?: string;
  handoff?: boolean;
  lastMailboxPage?: string;
  recoveringMailboxPage?: boolean;
  space: Space;
  view: WebContentsView;
  visible?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
  cachedMute?: boolean;
  page: Page;
  requested?: string;
  startingNativeNavigation?: boolean;
  environment?: PageCheck;
};

let win: BrowserWindow | undefined;
let productionUpdates: ProductionUpdates | undefined;
let updatePolicyInvalid = false;
let settings: Settings;
let menuProfiles: Settings['profiles'] | undefined;
let saved: Saved;
let account: Account = 'A';
let resettingAccount: Account | undefined;
let panel: SettingsPanelKind = null;
let settingsDirty = false;
let discardOnClose = false;
let confirmingClose = false;
let mailPicker = false;
let claudeLink: { id: string; source: Account; tabId: string; mailboxId: string; url: string } | undefined;
let environmentOpen = false;
let notice: string | undefined;
let closing = false;
let stateWriteRevision = 0;
let stateWriteSucceeded = false;
const stateWriteError = '无法保存标签和窗口状态。请检查应用目录的写入权限。';
let navigationSaveTimer: NodeJS.Timeout | undefined;
let queued: Promise<unknown> = Promise.resolve();

const network = new AccountNetwork(publish, id => sharedPartition(root, id));
let instances: InstanceManager | undefined;
const instancePageEnv = new Map<string, PageCheck>();
const instanceExits = new Map<Account, ExitState>();
const live = new Map<string, LiveTab>();
let environmentEntry: LiveTab | undefined;
const closedPages = new ClosedPages(closeView);
const pending = new Map<string, Promise<LiveTab | undefined>>();
const failures = new Map<string, string>();
const links = new LinkHistory();
const handoffTabs = new WeakSet<Tab>();
const handoffTargets = new Map<string, string>();
const popups = new Map<BrowserWindow, { account: Account; sourceTabId: string; mailboxId?: string; ready: boolean }>();

const workspace = (id = account) => saved.workspaces[id];
const accountLabel = (id = account) => profileName(id, settings.profiles[id]);

function knownAccount(id: unknown): Account {
  if (typeof id !== 'string' || !Object.hasOwn(settings.profiles, id)) throw new Error('无效的账号。');
  return id;
}
const selected = () => workspace().tabs.find(tab => tab.id === workspace().active)!;
const pageSpace = (owner: Account, mailboxId?: string) => mailboxId ? mailboxSpaceKey(mailboxId) : owner;
const pageOverlay = () => !!(panel || mailPicker || claudeLink);
const settingsPanelOpen = () => panel === 'settings' || panel === 'add-account';
const hasSettingsDraft = () => settingsDirty && settingsPanelOpen();
const displayTabURL = (entry: LiveTab, input: string) => entry.handoff ? restorableHandoffURL(input) ?? home : webURL(input)?.href;
const tabById = (id: string) => {
  const tab = workspace().tabs.find(candidate => candidate.id === id);
  if (!tab) throw new Error('标签不属于当前账户。');
  return tab;
};

function environmentVisible(): boolean {
  return environmentOpen && !pageOverlay();
}

function readyPageOrigin(entry: LiveTab | undefined): string | undefined {
  if (!entry?.requested || entry.mailboxId || entry.startingNativeNavigation || entry.page.loading || entry.page.error) return;
  const contents = entry.view.webContents;
  if (contents.isDestroyed() || contents.isLoadingMainFrame()) return;
  return webURL(contents.getURL())?.origin;
}

// Only compare live top-level account tabs. A shared mailbox deliberately has another owner.
function* accountFrames(): Generator<[Account, number]> {
  for (const [id, entry] of live) {
    if (entry.mailboxId || closedPages.has(id) || !entry.requested) continue;
    let pid = 0;
    const contents = entry.view.webContents;
    try {
      if (!pending.has(id) && readyPageOrigin(entry) && !contents.isCrashed() &&
          contents.session === entry.space.session) pid = contents.getOSProcessId();
    } catch { /* A renderer may exit between the readiness check and the PID read. */ }
    yield [entry.account, pid];
  }
}

function activeEnvironment(): ShellState['environment'] {
  if (!environmentVisible()) return;
  const tabId = workspace().active;
  if (instances) {
    const activeTab = selected();
    const spaceKey = pageSpace(account, activeTab.mailboxId);
    const snap = instances.has(spaceKey) ? instances.snapshot(spaceKey) : undefined;
    const tabInfo = snap?.tabs.find(item => item.id === tabId);
    const pageOrigin = activeTab.mailboxId || snap?.status !== 'running' || !tabInfo?.rendererPid ||
      tabInfo.loading || tabInfo.error ? undefined : webURL(tabInfo.url)?.origin;
    const application = activeTab.mailboxId ? 'mailbox' : snap?.status === 'crashed' ? 'failed' :
      tabInfo?.error ? 'failed' : pageOrigin ? 'applied' : 'pending';
    const page: PageCheck = activeTab.mailboxId ? { state: 'mailbox' } :
      snap?.status !== 'running' ? { state: 'unavailable' } :
      (pageOrigin && instancePageEnv.get(tabId)) || { state: 'idle' };
    const renderers = application === 'mailbox' ? 'mailbox' :
      application === 'applied' ? compareInstanceRenderers(account, instances.snapshots()) : 'pending';
    const effectiveTarget = effectiveProxyTarget(activeTab.mailboxId ? undefined : settings.profiles[account], settings.port);
    const status: ShellState['status'] = !effectiveTarget ? 'unset' :
      !activeTab.mailboxId && locales.get(account)?.starting ? 'connecting' :
      snap?.status === 'running' ? (snap.proxyOnline === false ? 'offline' : 'online') :
      snap?.status === 'starting' ? 'connecting' : 'offline';
    return {
      configured: configuredPageEnvironment(
        appliedProfile(settings.profiles[account]), app.getPreferredSystemLanguages(), Intl.DateTimeFormat().resolvedOptions().timeZone
      ),
      page, pageOrigin, application, renderers,
      processIsolation: 'isolated-instance',
      deviceFingerprint: activeTab.mailboxId ? undefined : resolveDeviceFingerprint(account, settings.profiles[account]),
      clientHintsScope: application !== 'applied' ? undefined : snap?.clientHintsScope,
      versions: { electron: process.versions.electron, chromium: process.versions.chrome },
      status,
      hibernations: snap?.hibernations ?? 0,
      ...localeStatus(account, instanceExits.get(spaceKey) ?? { state: 'unmeasured' })
    };
  }
  const entry = live.get(tabId);
  const spaceKey = pageSpace(account, selected().mailboxId);
  const pageOrigin = readyPageOrigin(entry);
  const application = selected().mailboxId ? 'mailbox' : failures.has(tabId) ? 'failed' :
    !entry || pending.has(tabId) || entry.startingNativeNavigation ? 'pending' :
    entry.account === account && !entry.mailboxId && sameAccountEnvironment(entry.space.profile, settings.profiles[account])
      ? 'applied' : 'failed';
  let page: PageCheck = { state: 'idle' };
  if (selected().mailboxId) page = { state: 'mailbox' };
  else if (!entry || entry.page.error || failures.has(workspace().active)) page = { state: 'unavailable' };
  else if (pageOrigin && entry.environment) page = entry.environment;
  return {
    configured: configuredPageEnvironment(
      appliedProfile(settings.profiles[account]), app.getPreferredSystemLanguages(), Intl.DateTimeFormat().resolvedOptions().timeZone
    ),
    page, pageOrigin, application,
    renderers: application === 'mailbox' ? 'mailbox' :
      application === 'applied' && pageOrigin ? compareRenderers(account, accountFrames()) : 'pending',
    processIsolation: 'shared-browser',
    deviceFingerprint: selected().mailboxId ? undefined : resolveDeviceFingerprint(account, settings.profiles[account]),
    clientHintsScope: application !== 'applied' ? undefined :
      typeof entry?.space.session.setRestrictHighEntropyUserAgentHints === 'function' ? 'native' : 'page',
    versions: { electron: process.versions.electron, chromium: process.versions.chrome },
    status: network.status(spaceKey, effectiveProxyTarget(selected().mailboxId ? undefined : settings.profiles[account], settings.port)),
    ...localeStatus(account, network.exits.read(spaceKey))
  };
}

function snapshot(): ShellState {
  const space = workspace();
  if (instances) {
    const activeTab = space.tabs.find(tab => tab.id === space.active);
    const activeSpaceKey = pageSpace(account, activeTab?.mailboxId);
    const activeSnap = instances.has(activeSpaceKey) ? instances.snapshot(activeSpaceKey) : undefined;
    const effectiveTarget = effectiveProxyTarget(activeTab?.mailboxId ? undefined : settings.profiles[account], settings.port);
    const status: ShellState['status'] = !effectiveTarget ? 'unset' :
      !activeTab?.mailboxId && locales.get(account)?.starting ? 'connecting' :
      activeSnap?.status === 'running' ? (activeSnap.proxyOnline === false ? 'offline' : 'online') :
      activeSnap?.status === 'starting' ? 'connecting' : 'offline';
    return {
      account, active: space.active, canRestore: space.closed.length > 0,
      tabs: space.tabs.map(tab => {
        const key = pageSpace(account, tab.mailboxId);
        const snap = instances!.has(key) ? instances!.snapshot(key) : undefined;
        const remote = snap?.tabs.find(item => item.id === tab.id);
        const crashError = snap?.status === 'crashed' ? '该账号的独立浏览器进程已异常退出，请点击重试恢复。' : undefined;
        return {
          ...tab,
          url: remote?.url ?? tab.url,
          title: remote?.title,
          loading: remote?.loading ?? (snap?.status === 'starting' || (!tab.mailboxId && !!locales.get(account)?.starting && tab.id === space.active)),
          back: remote?.back ?? false,
          forward: remote?.forward ?? false,
          error: failures.get(tab.id) ?? remote?.error ?? crashError
        };
      }),
      settings, status,
      panel, mailPicker, claudeLink: claudeLink && { id: claudeLink.id, source: claudeLink.source }, environment: activeEnvironment(),
      fullscreen: win?.isFullScreen() ?? false, notice
    };
  }
  const activeTab = space.tabs.find(tab => tab.id === space.active);
  const sharedTarget = effectiveProxyTarget(activeTab?.mailboxId ? undefined : settings.profiles[account], settings.port);
  return {
    account, active: space.active, canRestore: space.closed.length > 0,
    tabs: space.tabs.map(tab => ({
      ...tab, ...live.get(tab.id)?.page, url: live.get(tab.id)?.page.url ?? tab.url, error: failures.get(tab.id) ?? live.get(tab.id)?.page.error
    })),
    settings, status: network.status(pageSpace(account, activeTab?.mailboxId), sharedTarget),
    panel, mailPicker, claudeLink: claudeLink && { id: claudeLink.id, source: claudeLink.source }, environment: activeEnvironment(),
    fullscreen: win?.isFullScreen() ?? false, notice
  };
}

function layout(): void {
  if (!win || win.isDestroyed() || !saved) return;
  if (instances) {
    const content = win.getContentBounds();
    const pageWidth = Math.max(content.width - (environmentVisible() ? environmentWidth : 0), 1);
    const pageHeight = Math.max(content.height - shellHeight, 1);
    const activeSpace = pageSpace(account, selected().mailboxId);
    const crashed = instances.has(activeSpace) && instances.snapshot(activeSpace).status === 'crashed';
    const effectiveTarget = effectiveProxyTarget(selected().mailboxId ? undefined : settings.profiles[account], settings.port);
    instances.setHostVisible(instances.active === activeSpace && !pageOverlay() && win.isVisible() && !win.isMinimized() && !crashed && Boolean(effectiveTarget) &&
      (selected().mailboxId !== undefined || !locales.get(account)?.starting));
    instances.setContentBounds({ x: content.x, y: content.y + shellHeight, width: pageWidth, height: pageHeight });
    return;
  }
  const [width, height] = win.getContentSize();
  for (const [id, entry] of live) {
    if (closedPages.has(id)) {
      if (!network.canReuse(pageSpace(entry.account, entry.mailboxId), entry.space)) closedPages.discard(id);
      continue;
    }
    const nextVisible = !pageOverlay() && id === workspace().active && !!entry.requested &&
      !entry.startingNativeNavigation && !entry.page.error && !failures.has(id);
    if (entry.visible !== nextVisible) {
      entry.visible = nextVisible;
      entry.view.setVisible(nextVisible);
      entry.recovery?.setActive(nextVisible);
    }
    if (id === workspace().active) {
      const pageWidth = Math.max(width - (environmentVisible() ? environmentWidth : 0), 1);
      const pageHeight = Math.max(height - shellHeight, 1);
      const prev = entry.bounds;
      if (!prev || prev.width !== pageWidth || prev.height !== pageHeight) {
        entry.bounds = { x: 0, y: shellHeight, width: pageWidth, height: pageHeight };
        entry.view.setBounds(entry.bounds);
      }
    }
  }
  for (const [popup, info] of popups) {
    if (popup.isDestroyed()) continue;
    if ((info.account !== account || pageOverlay()) && popup.isVisible()) popup.hide();
    if (info.account === account && info.ready && !pageOverlay() && !popup.isVisible()) popup.showInactive();
  }
}

const pageEnvironmentScript = `(async () => {
  const reading = { language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, localFonts: 'unavailable' };
  reading.clientHints = 'unavailable';
  if (!window.isSecureContext) return reading;
  async function measure(read) {
    let timer;
    try {
      return await Promise.race([read(), new Promise(resolve => { timer = setTimeout(() => resolve('unavailable'), 2500); })]);
    } catch {
      return 'unavailable';
    } finally {
      clearTimeout(timer);
    }
  }
  [reading.localFonts, reading.clientHints] = await Promise.all([
    measure(async () => typeof window.queryLocalFonts === 'function'
      ? (await navigator.permissions.query({ name: 'local-fonts' })).state : 'unavailable'),
    measure(async () => {
      if (!navigator.userAgentData) return 'unavailable';
      const keys = ['architecture', 'bitness', 'platformVersion'];
      const details = await navigator.userAgentData.getHighEntropyValues(keys);
      return keys.some(key => typeof details[key] === 'string' && details[key]) ? 'available' : 'limited';
    })
  ]);
  return reading;
})()`;

function readActivePageEnvironment(refresh = false): void {
  if (!environmentVisible()) return;
  const tabId = workspace().active;
  if (instances) {
    const activeTab = selected();
    if (activeTab.mailboxId) return;
    const spaceKey = pageSpace(account, undefined);
    const snap = instances.has(spaceKey) ? instances.snapshot(spaceKey) : undefined;
    const active = snap?.tabs.find(item => item.id === tabId);
    if (snap?.status !== 'running' || !active?.rendererPid || active.error || active.loading || !webURL(active.url)) {
      instancePageEnv.delete(tabId);
      return;
    }
    const prev = instancePageEnv.get(tabId);
    if (prev && (!refresh || prev.state === 'checking')) return;
    const attempt: PageCheck = { state: 'checking' };
    instancePageEnv.set(tabId, attempt);
    void instances.readPageEnvironment(spaceKey, tabId).then(
      reading => {
        if (instancePageEnv.get(tabId) !== attempt) return;
        instancePageEnv.set(tabId, { state: 'checked', reading, checkedAt: Date.now() });
        if (workspace().active === tabId && environmentVisible()) publish();
      },
      () => {
        if (instancePageEnv.get(tabId) !== attempt) return;
        instancePageEnv.set(tabId, { state: 'failed', checkedAt: Date.now() });
        if (workspace().active === tabId && environmentVisible()) publish();
      }
    );
    return;
  }
  const entry = live.get(tabId);
  const origin = readyPageOrigin(entry);
  if (!entry || !origin) return;
  const contents = entry.view.webContents;

  if (entry.environment && (!refresh || entry.environment.state === 'checking')) return;
  const attempt: PageCheck = { state: 'checking' };
  entry.environment = attempt;
  const finish = (raw?: unknown) => {
    clearTimeout(timer);
    if (live.get(tabId) !== entry || entry.environment !== attempt) return;
    if (readyPageOrigin(entry) !== origin) {
      entry.environment = undefined;
      return;
    }
    const reading = decodePageEnvironment(raw);
    const checkedAt = Date.now();
    entry.environment = reading ? { state: 'checked', reading, checkedAt } : { state: 'failed', checkedAt };
    if (account === entry.account && workspace().active === tabId && environmentVisible()) publish();
  };
  const timer = setTimeout(() => finish(), 8000);
  // Read native preferences in a separate world without trusting the remote page's JavaScript.
  void contents.executeJavaScriptInIsolatedWorld(1001, [{
    code: pageEnvironmentScript
  }]).then(finish, () => finish());
}

function publish(): void {
  if (!win || win.isDestroyed() || closing) return;
  if (!settingsPanelOpen() || mailPicker || claudeLink) settingsDirty = false;
  layout();
  const entry = environmentVisible() ? live.get(workspace().active) : undefined;
  if (entry !== environmentEntry) {
    if (environmentEntry) environmentEntry.environment = undefined;
    environmentEntry = entry;
  }
  readActivePageEnvironment();
  win.webContents.send('shell:state', snapshot());
}

function beginStateWrite(): number {
  clearTimeout(navigationSaveTimer);
  navigationSaveTimer = undefined;
  stateWriteSucceeded = false;
  return ++stateWriteRevision;
}

function flushState(): void {
  beginStateWrite();
  saveState(root, saved);
  stateWriteSucceeded = true;
}

// Commands are serialized, but native navigation and window close can checkpoint during the write.
async function persistTabSelection(): Promise<void> {
  const revision = beginStateWrite();
  const isCurrent = () => revision === stateWriteRevision;
  try {
    await saveTabSelection(root, saved, isCurrent);
    if (isCurrent()) stateWriteSucceeded = true;
  } catch {
    if (isCurrent()) throw new Error(stateWriteError);
  }
  if (!stateWriteSucceeded) throw new Error(stateWriteError);
}

function persist(): void {
  try {
    flushState();
  } catch {
    notify(stateWriteError);
  }
}

// Anchor the deadline at the first event so continuous SPA navigation still reaches disk.
function scheduleNavigationSave(): void {
  navigationSaveTimer ??= setTimeout(persist, 100);
}

function prepareUpdateExit(): Promise<void> {
  return serialize(async () => {
    if (!win || win.isDestroyed() || closing) throw new Error('应用窗口已经开始关闭。');
    saved.bounds = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    flushState();
    await Promise.all([...live.values()].map(entry => entry.recovery?.flush()));
    await network.flushStorage();
    if (instances) {
      await Promise.race([
        instances.stopAll().catch(() => {}),
        new Promise<void>(resolve => setTimeout(resolve, 4000))
      ]);
    }
    if (closing) throw new Error('应用窗口已经开始关闭。');
  });
}

function serialize<T>(run: () => Promise<T> | T): Promise<T> {
  const result = queued.then(run);
  queued = result.catch(() => {});
  return result;
}

function recoveryWarning(id: Account, overflow = false) {
  if (!closing && Object.hasOwn(settings.profiles, id))
    notify(accountLabel(id) + (overflow
      ? ' 的草稿超过 10 万字符，本次未保存。请先另存全文，原有恢复记录已保留。'
      : ' 的本机恢复记录不可用，请检查本机加密和资料目录。'));
}

function notify(message: string): void {
  notice = message;
  publish();
}

function navControls(contents: WebContents): MenuItemConstructorOptions[] {
  return [
    { label: '后退', enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
    { label: '前进', enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
    { label: '重新加载', click: () => contents.reload() }
  ];
}

function offerClaudeLink(owner: Account, sourceTabId: string, mailboxId: string, url: string): void {
  void serialize(() => {
    if (closing || owner !== account || resettingAccount === owner || selected().id !== sourceTabId ||
        selected().mailboxId !== mailboxId || panel || mailPicker || claudeLink || !Object.hasOwn(settings.mailboxes, mailboxId)) return;
    links.record('mail-offered', owner);
    claudeLink = { id: randomUUID(), source: owner, tabId: sourceTabId, mailboxId, url };
    publish();
    win?.webContents.focus();
  }).catch(() => {});
}

function configureRemote(contents: WebContents, owner: Account, space: Space, sourceTabId: string, mailboxId?: string): void {
  const requestLink = mailboxId ? (url: string) => offerClaudeLink(owner, sourceTabId, mailboxId, url) : undefined;
  contents.on('will-navigate', (event) => {
    if (closedPages.has(sourceTabId) || resettingAccount === owner) {
      event.preventDefault();
      closedPages.discard(sourceTabId);
      return;
    }
    if (!webURL(event.url) && event.url !== 'about:blank') {
      event.preventDefault();
      links.record('link-blocked', owner);
      if (account === owner) notify('已拦截这个链接使用的协议。');
    }
  });
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame && (closedPages.has(sourceTabId) || resettingAccount === owner)) {
      event.preventDefault();
      closedPages.discard(sourceTabId);
      return;
    }
    if (event.isMainFrame && !webURL(event.url)) {
      event.preventDefault();
      links.record('link-blocked', owner);
      if (account === owner) notify('已拦截这个重定向使用的协议。');
    }
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('context-menu', (_event, params) => {
    const focused = BrowserWindow.getFocusedWindow() ?? win;
    if (!focused || focused.isDestroyed()) return;
    const items: MenuItemConstructorOptions[] = [];
    const target = webURL(params.linkURL);
    if (target) {
      items.push({ label: '在新标签打开链接', click: () => {
        if (mailboxId && isClaudeSite(target.href)) {
          const url = transferableClaudeURL(target.href);
          if (url) requestLink!(url);
        } else addFromPage(owner, target.href, mailboxId);
      } });
      items.push({ type: 'separator' });
    }
    if (params.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' });
    else if (params.selectionText) items.push({ role: 'copy' });
    if (items.length && items.at(-1)?.type !== 'separator') items.push({ type: 'separator' });
    items.push(...navControls(contents));
    Menu.buildFromTemplate(items).popup({ window: focused });
  });

  contents.setWindowOpenHandler(details => {
    const target = webURL(details.url);
    if (!win || closing || closedPages.has(sourceTabId) || resettingAccount === owner || !Object.hasOwn(settings.profiles, owner) ||
        contents.session !== space.session || (!target && details.url !== 'about:blank')) {
      return { action: 'deny' };
    }
    if (mailboxId && isClaudeSite(details.url)) {
      const url = transferableClaudeURL(details.url);
      if (url && !details.postBody) requestLink!(url);
      return { action: 'deny' };
    }
    const mode = linkedTabMode(details.disposition);
    if (mode) {
      if (workspace(owner).tabs.length >= maxTabs) {
        if (owner === account) notify('标签页已达上限，请先关闭不需要的标签。');
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: network.webPreferences(space) },
        createWindow(options) {
          // Electron also supplies webContents at runtime for this callback.
          const { webContents: guest } = options as typeof options & { webContents: WebContents };
          return adoptLinkedTab(owner, sourceTabId, guest, space, details.url, mode === 'foreground', mailboxId);
        }
      };
    }
    if (popups.size >= 16) {
      if (account === owner) notify('窗口数量已达上限，请先关闭不用的登录窗口。');
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        parent: win, modal: false, show: false, frame: true, autoHideMenuBar: true,
        width: 620, height: 760, minWidth: 420, minHeight: 480,
        title: accountLabel(owner) + ' · 网页窗口', icon: appIcon, webPreferences: network.webPreferences(space)
      },
      createWindow(options) {
        // options.webContents carries Chromium's original guest and its opener.
        const popup = new BrowserWindow(options);
        const guest = popup.webContents;
        observeLinks(guest, true, event => links.record(event, owner));
        const info = { account: owner, sourceTabId, mailboxId, ready: false };
        popups.set(popup, info);
        popup.setMenu(null);
        configureRemote(guest, owner, space, sourceTabId, mailboxId);
        guest.on('before-input-event', (event, input) => {
          if (input.type === 'keyDown' && input.control && input.key.toLowerCase() === 'w') {
            event.preventDefault();
            popup.close();
          }
        });
        popup.on('page-title-updated', event => {
          event.preventDefault();
          popup.setTitle(accountLabel(owner) + ' · ' + (webURL(guest.getURL())?.host || '网页窗口'));
        });
        guest.on('did-fail-load', (_event, code, description, url, mainFrame) => {
          if (mainFrame && code !== -3 && account === owner && !(mailboxId && isClaudeSite(url))) notify('弹窗加载失败（' + description + '）。');
        });
        popup.once('closed', () => popups.delete(popup));
        void network.preparePopup(guest, space, requestLink && (link => {
          if (!popup.isDestroyed() && (!webURL(guest.getURL()) || isClaudeSite(guest.getURL()))) popup.destroy();
          requestLink(link);
        })).then(failure => {
          if (popup.isDestroyed()) return;
          if (failure) {
            popup.destroy();
            if (account === owner) notify('无法打开网页弹窗（' + failure + '）。请从原页面重试。');
            return;
          }
          info.ready = true;
          if (owner === account && !pageOverlay()) popup.show();
        });
        return guest;
      }
    };
  });
}

function addFromPage(owner: Account, url: string, mailboxId?: string): void {
  void serialize(() => {
    if (!closing && resettingAccount !== owner && Object.hasOwn(settings.profiles, owner)) {
      addTab(owner, url, { destination: mailboxId ? 'mail' : undefined, activate: account === owner, mailboxId });
      links.record('link-tab', owner);
    }
  }).catch(error => {
    if (account === owner) notify(error.message);
  });
}

function constructTab(owner: Account, tab: Tab, space: Space, guest?: WebContents): LiveTab {
  const view = new WebContentsView(guest ? { webContents: guest } : { webPreferences: network.webPreferences(space) });
  const contents = view.webContents;
  observeLinks(contents, false, event => links.record(event, owner));
  view.setVisible(false);
  view.setBackgroundColor('#ffffff');
  win!.contentView.addChildView(view);
  const entry: LiveTab = { account: owner, mailboxId: tab.mailboxId, handoff: handoffTargets.has(tab.id), space, view, visible: false, page: {} };
  if (!tab.mailboxId && settings.profiles[owner].restoreSession) {
    entry.recovery = trackRecovery(contents, root, owner, tab.id, safeStorage, overflow => recoveryWarning(owner, overflow));
  }
  live.set(tab.id, entry);
  configureRemote(contents, owner, space, tab.id, tab.mailboxId);
  function update(patch: Page = {}): void {
    if (live.get(tab.id) !== entry || contents.isDestroyed()) return;
    const currentURL = contents.getURL();
    if (tab.mailboxId && isClaudeSite(currentURL)) {
      // Some Chromium navigation paths still commit an error document. Keep the token out of shell state.
      if (entry.recoveringMailboxPage) return;
      entry.recoveringMailboxPage = true;
      const original = entry.lastMailboxPage;
      setImmediate(() => {
        if (live.get(tab.id) !== entry || contents.isDestroyed() || !isClaudeSite(contents.getURL())) return;
        const fail = () => {
          if (live.get(tab.id) !== entry) return;
          Object.assign(entry.page, { loading: false, error: '邮件原页面未能恢复。请重新打开邮箱。' });
          publish();
        };
        if (original) void contents.loadURL(original).catch(fail);
        else fail();
      });
      return;
    }
    entry.recoveringMailboxPage = false;
    // load() already announced the destination. Chromium can still report the old URL at load start.
    const url = patch.loading === true && entry.page.loading ? entry.page.url : displayTabURL(entry, currentURL);
    const next: Page = { ...patch, url,
      back: contents.navigationHistory.canGoBack(), forward: contents.navigationHistory.canGoForward() };
    // The environment card also observes native readiness, independently of the visible page fields.
    if (!environmentVisible() && (Object.keys(next) as (keyof Page)[]).every(key => next[key] === entry.page[key])) return;
    Object.assign(entry.page, next);
    publish();
  }
  function navigated(url: string, sameDocument = false): void {
    if (closing || live.get(tab.id) !== entry || contents.isDestroyed()) return;
    if (tab.mailboxId && isClaudeSite(url)) { update(); return; }
    const clean = entry.handoff ? restorableHandoffURL(url) : restorableURL(url);
    if (tab.mailboxId) entry.lastMailboxPage = clean === url && webURL(url)?.protocol === 'https:' ? clean : undefined;
    if (clean && clean !== tab.url) {
      tab.url = clean;
      if (sameDocument) scheduleNavigationSave();
      else persist();
    }
    update({ error: undefined });
  }
  contents.on('did-start-navigation', event => {
    if (event.isMainFrame && closedPages.has(tab.id)) {
      closedPages.discard(tab.id);
      return;
    }
    if (event.isMainFrame && !event.isSameDocument) entry.environment = undefined;
  });
  contents.on('did-start-loading', () => update({ loading: true, error: undefined }));
  contents.on('did-stop-loading', () => update({ loading: false }));
  contents.on('page-title-updated', (_event, title) => update({
    title: entry.handoff ? 'Claude' : title.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180)
  }));
  contents.on('did-navigate', (_event, url) => navigated(url));
  contents.on('did-navigate-in-page', (_event, url, mainFrame) => { if (mainFrame) navigated(url, true); });
  contents.on('did-fail-load', (_event, code, description, url, mainFrame) => {
    if (mainFrame && code !== -3 && !(tab.mailboxId && isClaudeSite(url))) update({ loading: false, error: '网页加载失败（' + description + '）。' });
  });
  contents.on('render-process-gone', () => {
    if (closedPages.has(tab.id)) closedPages.discard(tab.id);
    else update({ loading: false, error: '网页进程已退出，请重试。' });
  });
  contents.once('destroyed', () => closedPages.discard(tab.id));
  return entry;
}

function adoptLinkedTab(owner: Account, sourceTabId: string, guest: WebContents, space: Space,
  url: string, foreground: boolean, mailboxId?: string): WebContents {
  const work = workspace(owner);
  const tab = makeTab(restorableURL(url) ?? (mailboxId ? settings.mailboxes[mailboxId].url : home), mailboxId ? 'mail' : undefined);
  tab.mailboxId = mailboxId;
  const entry = constructTab(owner, tab, space, guest);
  // Chromium owns the first navigation, including its initiator and any POST body.
  entry.requested = url;
  entry.startingNativeNavigation = true;
  entry.page = { loading: true, url };

  insertLinkedTab(work, tab, sourceTabId);
  links.record('link-tab', owner);
  if (foreground && owner === account && !hasSettingsDraft()) {
    work.active = tab.id;
    panel = null;
    mailPicker = false;
    claudeLink = undefined;
  }
  guest.once('destroyed', () => {
    void serialize(() => {
      if (!closing && live.get(tab.id) === entry) closeTab(tab.id, owner);
    }).catch(error => {
      if (owner === account) notify(error.message);
    });
  });
  void network.preparePopup(guest, space, mailboxId ? link => {
    void serialize(() => {
      if (closing || owner !== account || work.active !== tab.id || live.get(tab.id) !== entry) return;
      const opener = work.tabs.find(item => item.id === sourceTabId && item.mailboxId === mailboxId);
      if (opener && (!webURL(guest.getURL()) || isClaudeSite(guest.getURL()))) {
        work.active = opener.id;
        closeTab(tab.id, owner, false);
        offerClaudeLink(owner, opener.id, mailboxId, link);
      } else offerClaudeLink(owner, tab.id, mailboxId, link);
    }).catch(() => {});
  } : undefined).then(failure => {
    if (live.get(tab.id) !== entry || guest.isDestroyed() || closing) return;
    if (failure) {
      closeView(tab.id);
      failures.set(tab.id, '无法初始化新标签（' + failure + '）。请从原页面重新打开。');
      publish();
      return;
    }
    entry.startingNativeNavigation = false;
    entry.page.loading = guest.isLoadingMainFrame();
    publish();
    if (owner === account && work.active === tab.id && !pageOverlay() && !entry.page.error) guest.focus();
  });
  persist();
  publish();
  return guest;
}

function mount(owner: Account, tab: Tab): Promise<LiveTab | undefined> {
  const opening = pending.get(tab.id);
  if (opening) return opening;
  const existing = live.get(tab.id);
  if (existing && !existing.view.webContents.isDestroyed()) return Promise.resolve(existing);
  const mailboxId = tab.mailboxId;
  if (mailboxId && !Object.hasOwn(settings.mailboxes, mailboxId)) return Promise.resolve(undefined);
  const profile = mailboxId ? { language: 'system', zone: 'system', mail: '' } : appliedProfile(settings.profiles[owner]);
  const targetProxy = effectiveProxyTarget(mailboxId ? undefined : profile, settings.port);
  if (!targetProxy || closing || resettingAccount === owner) return Promise.resolve(undefined);
  failures.delete(tab.id);

  const task = network.connect(pageSpace(owner, mailboxId), targetProxy, profile).then(async space => {
    if (pending.get(tab.id) !== task || closing) return;
    const entry = constructTab(owner, tab, space);
    const ok = await network.prepare(entry.view.webContents, space, emptyPage,
      mailboxId ? link => offerClaudeLink(owner, tab.id, mailboxId, link) : undefined);
    if (pending.get(tab.id) !== task || closing) return;
    if (!ok) {
      closeView(tab.id);
      failures.set(tab.id, '无法初始化网页的账户语言和时区。请重试或检查时区设置。');
      return;
    }
    return entry;
  }).catch(error => {
    if (pending.get(tab.id) === task && !closing)
      failures.set(tab.id, error instanceof Error && error.message.startsWith('账号会话归属冲突')
        ? '账号会话归属冲突，已阻止加载。请退出后重新打开应用。' : '无法连接本地代理。请检查端口并重试。');
    return undefined;
  }).finally(() => {
    if (pending.get(tab.id) === task) pending.delete(tab.id);
    publish();
  });
  pending.set(tab.id, task);
  return task;
}

function load(entry: LiveTab, url: string): void {
  const contents = entry.view.webContents;
  if (contents.isDestroyed()) return;
  entry.requested = url;
  entry.environment = undefined;
  entry.page.error = undefined;
  entry.page.loading = true;
  entry.page.url = displayTabURL(entry, url);
  publish();
  void contents.loadURL(url).catch(error => {
    if (!contents.isDestroyed() && entry.requested === url && error.code !== 'ERR_ABORTED' &&
        !(entry.mailboxId && isClaudeSite(url))) {
      entry.page.loading = false;
      entry.page.error ||= '网页未能打开。请检查代理和网页地址后重试。';
      publish();
    }
  });
}

function syncInstanceSpecs(): void {
  if (!instances || !settings) return;
  if (settings.port) instances.setProxyPort(settings.port);
  for (const [id, profile] of Object.entries(settings.profiles)) {
    const work = saved.workspaces[id];
    const firstTab = work?.tabs.find(t => t.id === work.active && !t.mailboxId) ?? work?.tabs.find(t => !t.mailboxId);
    instances.registerAccount({
      accountId: id,
      profile: appliedProfile(profile),
      proxyPort: effectiveProxyPort(profile, settings.port) ?? undefined,
      proxyTarget: effectiveProxyTarget(profile, settings.port) ?? undefined,
      initialUrl: firstTab?.url || home,
      initialTabId: firstTab?.id
    });
  }
  for (const [id, mailbox] of Object.entries(settings.mailboxes)) {
    instances.registerAccount({
      accountId: mailboxSpaceKey(id),
      profile: { language: 'system', zone: 'system', mail: '' },
      proxyPort: settings.port ?? undefined,
      initialUrl: mailbox.url
    });
  }
}

type Lookup = { starting: boolean; controller: AbortController; exit: ExitState; region?: string; deferred?: boolean;
  resume?: () => void };
const locales = new Map<Account, Lookup>();

function forgetLocale(id: Account) {
  locales.get(id)?.controller.abort();
  locales.delete(id);
}

function localeStatus(id: Account, exit: ExitState) {
  const lookup = locales.get(id);
  if (!settings.profiles[id].autoLocale || selected().mailboxId) return { exit };
  return { exit: lookup?.exit ?? { state: 'unmeasured' as const },
    localeRegion: lookup?.region, localePending: lookup?.deferred };
}

function matchLocale(id: Account, target: number | string, manualTab?: string): Lookup {
  forgetLocale(id);
  const task: Lookup = { starting: !manualTab, controller: new AbortController(), exit: { state: 'checking' } };
  locales.set(id, task);
  const valid = () => !closing && locales.get(id) === task && settings.profiles[id]?.autoLocale &&
    effectiveProxyTarget(settings.profiles[id], settings.port) === target;
  const relevant = () => account === id && selected().id === manualTab && environmentVisible() && !panel;
  const run = async () => {
    const partition = session.fromPartition('locale-' + id, { cache: false });
    const tempRelay = typeof target === 'string' ? await startRelay(target) : undefined;
    let result;
    try {
      result = await lookupRegion(partition, tempRelay ? tempRelay.port : (target as number), task.controller.signal);
    } finally {
      tempRelay?.close();
    }
    await serialize(async () => {
      if (!valid()) return;
      const profile = settings.profiles[id];
      const matchedLocale = { language: result.language, zone: result.zone };
      const prior = appliedProfile(profile);
      const changed = prior.language !== result.language || prior.zone !== result.zone;
      task.region = result.region;
      if (manualTab && changed) {
        const accepted = relevant() && win && (await dialog.showMessageBox(win, {
          type: 'question', message: '应用新的语言和时区？',
          detail: result.region + ' · ' + result.language + ' · ' + result.zone +
            '。将重新打开此账号的网页并关闭它的弹窗。',
          buttons: ['暂不更改', '重新打开并应用'], defaultId: 0, cancelId: 0
        })).response === 1;
        if (!valid()) return;
        if (accepted && relevant()) await updateSettings(id, settings.port!, profile, matchedLocale);
        else task.deferred = true;
      } else if (!profile.matchedLocale || changed) {
        const next = { ...settings, profiles: { ...settings.profiles, [id]: { ...profile, matchedLocale } } };
        await storeAccountSettings(next);
        settings = next;
      }
      task.exit = { state: 'checked', address: result.address, checkedAt: Date.now() };
    });
  };
  void run().catch(() => {
    task.exit = { state: 'failed', checkedAt: Date.now() };
    task.region = undefined;
  }).finally(() => {
    task.starting = false;
    const resume = task.resume;
    task.resume = undefined;
    if (closing || locales.get(id) !== task) return;
    if (!valid()) locales.delete(id);
    if (settings.profiles[id]) resume?.();
    publish();
  });
  return task;
}

function showTab(owner = account, tab = selected(), target?: string, focus = true, reopening = false): void {
  const profile = settings.profiles[owner];
  const proxyTarget = effectiveProxyTarget(profile, settings.port);
  if (!tab.mailboxId && profile.autoLocale && proxyTarget && !closing && resettingAccount !== owner) {
    const task = locales.get(owner) ?? matchLocale(owner, proxyTarget);
    if (task.exit.state === 'checking' && task.starting) {
      task.resume = () => {
        if (owner === account && tab.id === workspace().active) showTab(owner, tab, target, focus, reopening);
      };
      publish();
      return;
    }
  }
  if (instances) {
    publish();
    const targetProxy = effectiveProxyTarget(tab.mailboxId ? undefined : settings.profiles[owner], settings.port);
    if (!targetProxy || closing || resettingAccount === owner) return;
    syncInstanceSpecs();
    const spaceKey = pageSpace(owner, tab.mailboxId);
    const handoff = handoffTargets.get(tab.id);
    if (handoff) handoffTargets.delete(tab.id);
    const desiredUrl = handoff ?? target ?? tab.url;
    // Restore the selected tab directly. A mailbox homepage or a stale tab may belong to a different session.
    const cold = ['stopped', 'crashed'].includes(instances.snapshot(spaceKey).status);
    void instances.activate(spaceKey, {
      focus: focus && !pageOverlay(), firstTab: { id: tab.id, url: desiredUrl }
    }).then(async snap => {
      if (closing || owner !== account || tab.id !== workspace().active) return;
      const existingTab = snap.tabs.find(item => item.id === tab.id);
      // A snapshot taken before close-tab was handled can still contain the old ID.
      if (!existingTab || reopening) {
        await instances!.openTab(spaceKey, tab.id, desiredUrl, true);
      } else if (!cold && (target || handoff)) {
        instancePageEnv.delete(tab.id);
        await instances!.navigate(spaceKey, desiredUrl, tab.id);
      } else {
        instances!.selectTab(spaceKey, tab.id);
      }
      layout();
      publish();
    }).catch(error => {
      if (!closing) {
        failures.set(tab.id, error instanceof Error ? error.message : '无法启动独立账号实例。');
        publish();
      }
    });
    return;
  }
  const existing = live.get(tab.id);
  // For an already mounted destination, load() publishes the loading state in the next microtask.
  if (!target || !existing || existing.view.webContents.isDestroyed() || pending.has(tab.id)) publish();
  void mount(owner, tab).then(entry => {
    if (!entry || closing || (owner !== account || tab.id !== workspace().active)) return;
    const handoff = handoffTargets.get(tab.id);
    if (handoff) handoffTargets.delete(tab.id);
    if (target || !entry.requested) load(entry, handoff ?? target ?? tab.url);
    if (focus && !pageOverlay() && !entry.startingNativeNavigation && !entry.page.error && !entry.view.webContents.isDestroyed()) {
      entry.view.webContents.focus();
    }
  });
}

function closeView(id: string): void {
  closedPages.forget(id);
  pending.delete(id);
  failures.delete(id);
  const entry = live.get(id);
  if (!entry) return;
  entry.recovery?.dispose();
  live.delete(id);
  if (win && !win.isDestroyed() && entry.cachedMute === undefined) win.contentView.removeChildView(entry.view);
  if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close({ waitForBeforeUnload: false });
}

function addTab(owner: Account, url = home, { destination, activate = true, mailboxId, handoff }: {
  destination?: Destination; activate?: boolean; mailboxId?: string; handoff?: string;
} = {}): Tab {
  const space = workspace(owner);
  if (space.tabs.length >= maxTabs) throw new Error('标签页已达上限，请先关闭不需要的标签。');
  const tab = makeTab(url, destination);
  if (mailboxId) tab.mailboxId = mailboxId;
  if (handoff) {
    handoffTabs.add(tab);
    handoffTargets.set(tab.id, handoff);
  }
  space.tabs.push(tab);
  if (activate) {
    space.active = tab.id;
    panel = null;
    mailPicker = false;
    claudeLink = undefined;
  }
  persist();
  if (activate) showTab(owner, tab);
  else publish();
  return tab;
}

function openDestination(destination: Destination): void {
  if (destination !== 'claude' && destination !== 'mail') throw new Error('无效的网页入口。');
  const target = destination === 'claude' ? home : effectiveMailbox(settings.profiles[account].mail);
  const tab = workspace().tabs.find(item => item.destination === destination && !item.mailboxId);
  if (!tab) {
    addTab(account, target, { destination });
    return;
  }
  const current = live.get(tab.id)?.page.url ?? tab.url;
  const useTarget = webURL(current)?.origin !== webURL(target)?.origin ||
    (destination === 'mail' && !current.startsWith(target) && !live.has(tab.id));
  if (useTarget) tab.url = target;
  workspace().active = tab.id;
  panel = null;
  persist();
  showTab(account, tab, useTarget ? target : undefined);
}

function openMailbox(owner: Account, id: string): void {
  if (owner !== account || !Object.hasOwn(settings.mailboxes, id)) throw new Error('邮箱选择已失效，请重新选择。');
  mailPicker = false;
  panel = null;
  const work = workspace(owner);
  const tab = work.tabs.find(item => item.mailboxId === id);
  if (!tab) {
    addTab(owner, settings.mailboxes[id].url, { destination: 'mail', mailboxId: id });
    return;
  }
  work.active = tab.id;
  persist();
  showTab(owner, tab);
}

function chooseClaudeLink(id: string, target: unknown): void {
  const request = claudeLink;
  if (!request || request.id !== id) return;
  if (target === undefined || account !== request.source || selected().id !== request.tabId ||
      selected().mailboxId !== request.mailboxId || !Object.hasOwn(settings.mailboxes, request.mailboxId)) {
    links.record('mail-cancelled', request.source);
    claudeLink = undefined;
    publish();
    return;
  }
  const owner = knownAccount(target);
  if (workspace(owner).tabs.length >= maxTabs) throw new Error('目标账号的标签已达上限。请改选账号，或取消后关闭标签再试。');
  claudeLink = undefined;
  const tab = addTab(owner, home, { activate: owner === account, handoff: request.url });
  links.record('mail-routed', request.source, owner);
  if (owner !== account) {
    workspace(owner).active = tab.id;
    persist();
    switchAccount(owner);
  }
}

function closeTab(id: string, owner = account, remember = true): void {
  const space = workspace(owner);
  const index = space.tabs.findIndex(tab => tab.id === id);
  if (index < 0) throw new Error('标签不属于当前账户。');
  const tab = space.tabs[index];
  handoffTargets.delete(id);
  if (claudeLink?.tabId === id) claudeLink = undefined;
  const entry = live.get(id);
  if (instances) {
    instances.closeTab(pageSpace(owner, tab.mailboxId), id,
      remember && !handoffTabs.has(tab) && !tab.mailboxId && tab.destination !== 'mail' && !closing);
    instancePageEnv.delete(id);
  }
  const contents = entry?.view.webContents;
  const retain = remember && win && !win.isDestroyed() && entry?.requested && !pending.has(id) &&
    !entry.handoff && !entry.startingNativeNavigation && !entry.page.error && !failures.has(id) && contents &&
    !contents.isDestroyed() && !contents.isLoadingMainFrame() && cacheablePageURL(contents.getURL()) &&
    network.canReuse(pageSpace(owner, tab.mailboxId), entry.space) && ![...popups.values()].some(info => info.sourceTabId === id);
  space.tabs.splice(index, 1);
  if (remember) space.closed = [tab, ...space.closed].slice(0, 12);
  if (retain && entry && contents && win) {
    entry.visible = false;
    entry.recovery?.setActive(false);
    entry.view.setVisible(false);
    entry.cachedMute = contents.isAudioMuted();
    contents.setAudioMuted(true);
    win.contentView.removeChildView(entry.view);
    closedPages.remember(id, owner);
  } else closeView(id);
  if (!space.tabs.length) space.tabs.push(makeTab(home, 'claude'));
  if (space.active === id) space.active = space.tabs[Math.min(index, space.tabs.length - 1)].id;
  persist();
  if (owner === account) showTab();
  else publish();
}

function restoreTab(): void {
  const space = workspace();
  if (space.tabs.length >= maxTabs) throw new Error('标签页已达上限，请先关闭不需要的标签。');
  const tab = space.closed.shift();
  if (!tab) return;
  if (closedPages.take(tab.id, account)) {
    const entry = live.get(tab.id);
    const contents = entry?.view.webContents;
    if (win && entry?.cachedMute !== undefined && contents && !contents.isDestroyed() &&
        !contents.isLoadingMainFrame() && cacheablePageURL(contents.getURL()) && network.canReuse(pageSpace(account, tab.mailboxId), entry.space)) {
      win.contentView.addChildView(entry.view);
      entry.bounds = undefined;
      contents.setAudioMuted(entry.cachedMute);
      entry.cachedMute = undefined;
    } else closeView(tab.id);
  }
  space.tabs.push(tab);
  sortTabs();
  space.active = tab.id;
  panel = null;
  persist();
  showTab(account, tab, undefined, true, true);
}

function sortTabs(): void {
  workspace().tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

async function createAccount(draft: Profile): Promise<void> {
  const next = addProfile(settings, draft);
  await storeAccountSettings(next.settings);
  settingsDirty = false;
  if (closing) return;
  saved.workspaces[next.id] = initialWorkspace();
  settings = next.settings;
  persist();
  environmentOpen = true;
  switchAccount(next.id);
}

async function orderAccount(id: Account, direction: -1 | 1): Promise<void> {
  const next = moveProfile(settings, knownAccount(id), direction);
  if (next === settings) return;
  await saveSettings(root, next);
  settings = next;
  refreshMenu();
  publish();
}

async function closeAccountContents(id: Account): Promise<void> {
  const entries = [...live].filter(([, entry]) => entry.account === id);
  const windows = [...popups].filter(([popup, info]) => info.account === id && !popup.isDestroyed())
    .map(([popup]) => popup);
  const contents = [...entries.map(([, entry]) => entry.view.webContents), ...windows.map(popup => popup.webContents)];
  const waiting = new Map<WebContents, () => void>();
  for (const item of contents) {
    if (!item.isDestroyed()) {
      const closed = () => waiting.delete(item);
      waiting.set(item, closed);
      item.once('destroyed', closed);
    }
  }
  for (const tab of workspace(id).tabs) {
    pending.delete(tab.id);
    handoffTargets.delete(tab.id);
  }
  try {
    for (const [tabId] of entries) closeView(tabId);
    for (const popup of windows) popup.destroy();
    for (let attempts = 0; waiting.size && attempts < 100; attempts++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (waiting.size) throw new Error('账号的网页尚未退出。');
  } finally {
    for (const [item, listener] of waiting) item.removeListener('destroyed', listener);
  }
}

async function resetAccount(id: Account, remove: boolean): Promise<void> {
  knownAccount(id);
  const next = remove ? removeProfile(settings, id) : settings;
  const label = accountLabel(id);
  const action = remove ? '移除账号' : '清除本机登录';
  const { response } = await dialog.showMessageBox(win!, {
    type: 'warning', message: action + '「' + label + '」？',
    detail: '将关闭该账号的网页，清除其 Cookie、网站存储和缓存，网站本地草稿也可能丢失。邮箱空间的登录由邮箱空间保存。' +
      (instances ? '旧版备份会保留，本版本不会再载入该账号的旧登录。' : '') +
      (remove ? '该账号的设置和本机标签记录也会删除。' : '该账号的设置和已保存的标签地址会保留。'),
    buttons: ['取消', action], defaultId: 0, cancelId: 0, noLink: true
  });
  if (response !== 1 || closing) return;
  resettingAccount = id;
  try {
    forgetLocale(id);
    await closeAccountContents(id);
    if (closing) return;
    if (instances) {
      instanceExits.delete(id);
      if (remove) await instances.deleteInstanceData(id);
      else await instances.clearInstanceLogin(id);
    } else {
      await network.clearAccountData(id, settings.profiles[id]);
    }
    links.forget(id);
    pruneRecovery(root, id);
    if (remove) {
      await saveSettings(root, next);
      settings = next;
      delete saved.workspaces[id];
      if (account === id) account = Object.keys(settings.profiles)[0];
    } else {
      workspace(id).closed = [];
    }
  } catch {
    throw new Error('账号配置已保留。本机清理可能只完成了一部分，请重试。');
  } finally {
    resettingAccount = undefined;
  }
  if (closing) return;
  let orphanMailboxNote = '';
  if (remove) {
    const referenced = new Set(Object.values(saved.workspaces).flatMap(work => work.tabs.map(t => t.mailboxId).filter(Boolean)));
    const orphanCount = Object.keys(settings.mailboxes).filter(mid => !referenced.has(mid)).length;
    if (orphanCount > 0) orphanMailboxNote = ' 关联的共享邮箱空间已保留。';
  }
  persist();
  panel = null;
  switchAccount(account);
  notify('已' + action + '「' + label + '」。' + orphanMailboxNote);
}

async function storeAccountSettings(next: Settings): Promise<void> {
  try {
    await saveSettings(root, next);
  } catch {
    throw new Error('无法保存账户设置。请检查资料目录的写入权限后重试。');
  }
}

async function updateSettings(id: Account, port: number, draft: Profile, match?: Profile['matchedLocale'], idleMinutes?: number): Promise<void> {
  knownAccount(id);
  checkPort(port);
  const nextIdleMinutes = idleMinutes === undefined ? settings.idleHibernateMinutes : checkIdleHibernateMinutes(idleMinutes);
  const profile: Profile = checkProfile({ fingerprint: settings.profiles[id].fingerprint, ...draft,
    matchedLocale: match ?? settings.profiles[id].matchedLocale });
  const oldPort = settings.port;
  const portChanged = settings.port !== port;
  const previous = settings.profiles[id];
  const preferencesChanged = !sameAccountEnvironment(previous, profile) ||
    !!previous.autoLocale !== !!profile.autoLocale || !!previous.restoreSession !== !!profile.restoreSession;
  const affected = new Set(portChanged ? [...Object.keys(settings.profiles), ...Object.keys(settings.mailboxes).map(mailboxSpaceKey)] :
    preferencesChanged ? [id] : []);
  const next: Settings = {
    ...settings,
    port,
    ...(nextIdleMinutes !== undefined ? { idleHibernateMinutes: nextIdleMinutes } : {}),
    profiles: { ...settings.profiles, [id]: profile }
  };
  await storeAccountSettings(next);
  settings = next;
  settingsDirty = false;
  if (instances && process.env.CLAUDE_BROWSER_IDLE_HIBERNATE_MS === undefined) {
    instances.setIdleTimeout((settings.idleHibernateMinutes ?? 30) * 60 * 1000);
  }
  if (portChanged) productionUpdates?.proxyChanged();
  for (const key of affected) {
    if (key === id && match) continue;
    if ((key === id && !!profile.autoLocale !== !!previous.autoLocale) ||
        effectiveProxyTarget(next.profiles[key], port) !== effectiveProxyTarget(key === id ? previous : next.profiles[key], oldPort))
      forgetLocale(key);
  }
  await Promise.all([...live.values()].filter(entry => affected.has(entry.account)).map(entry => entry.recovery?.flush()));
  if (previous.mail !== profile.mail && profile.mail) {
    for (const tab of [...workspace(id).tabs, ...workspace(id).closed].filter(tab => tab.destination === 'mail' && !tab.mailboxId)) {
      tab.url = profile.mail;
      closeView(tab.id);
    }
    persist();
  }
  for (const [tabId, entry] of live) if (affected.has(pageSpace(entry.account, entry.mailboxId))) closeView(tabId);
  for (const [owner, work] of Object.entries(saved.workspaces)) {
    for (const tab of work.tabs) if (affected.has(pageSpace(owner, tab.mailboxId))) {
      pending.delete(tab.id);
      instancePageEnv.delete(tab.id);
    }
  }
  for (const [popup, data] of popups) if (affected.has(pageSpace(data.account, data.mailboxId))) popup.destroy();
  await Promise.all([...affected].map(key => network.disconnect(key)));
  if (instances) {
    syncInstanceSpecs();
    await Promise.all([...affected].map(async key => {
      instanceExits.delete(key);
      if (instances!.has(key) && ['running', 'starting'].includes(instances!.snapshot(key).status)) {
        if (settings.profiles[key]?.autoLocale && !locales.has(key)) await instances!.stop(key);
        else await instances!.restart(key);
      }
    }));
  }
  if (previous.restoreSession && !profile.restoreSession) {
    try { pruneRecovery(root, id); }
    catch { recoveryWarning(id); }
  }
  try {
    await network.applyNativeClientHints(id, profile);
  } catch {
    await network.disconnect(id);
    throw new Error('账户设置已保存，内核尚未确认应用。请重试。');
  }
  if (closing) return;
  panel = null;
  if (preferencesChanged && id === account) environmentOpen = true;
  // A setting can be edited while viewing another account or a shared mailbox.
  const nextTarget = effectiveProxyTarget(profile, port);
  if (profile.autoLocale && nextTarget && !locales.has(id) && (id !== account || selected().mailboxId))
    matchLocale(id, nextTarget);
  win?.setTitle(accountLabel() + ' · Claude Browser');
  refreshMenu();
  showTab();
}

function menuAction(command: Command): () => void {
  return () => {
    void serialize(() => dispatch(command)).catch(error => notify(error.message));
  };
}

function popupMenu(items: MenuItemConstructorOptions[], x?: number, y?: number): void {
  if (!win) return;
  const [width, height] = win.getContentSize();
  const coordinate = (n: number | undefined, max: number) =>
    Number.isFinite(n) ? Math.max(0, Math.min(max - 1, Math.round(n!))) : undefined;
  Menu.buildFromTemplate(items).popup({ window: win, x: coordinate(x, width), y: coordinate(y, height) });
}

function appMenu(): MenuItemConstructorOptions[] {
  return [
    { label: '标签页', submenu: [
      { label: '新建标签页', accelerator: 'Ctrl+T', click: menuAction({ type: 'new' }) },
      { label: '关闭当前标签页', accelerator: 'Ctrl+W', click: () => menuAction({ type: 'close', id: selected().id })() },
      { label: '恢复关闭的标签页', accelerator: 'Ctrl+Shift+T', click: menuAction({ type: 'restore' }) },
      { type: 'separator' },
      { label: '下一个标签页', accelerator: 'Ctrl+Tab', click: () => stepTab(1) },
      { label: '上一个标签页', accelerator: 'Ctrl+Shift+Tab', click: () => stepTab(-1) }
    ] },
    { label: '编辑', submenu: [
      { label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, { type: 'separator' },
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' }, { label: '粘贴', role: 'paste' },
      { label: '全选', role: 'selectAll' }
    ] },
    { label: '浏览', submenu: [
      { label: '打开 Claude', click: menuAction({ type: 'open', destination: 'claude' }) },
      { label: '打开邮箱', click: menuAction({ type: 'mail-picker', open: true }) },
      { label: '邮箱空间', click: menuAction({ type: 'mailboxes', open: true }) },
      { label: '转到地址栏', accelerator: 'Ctrl+L', click: focusAddress },
      { label: '后退', accelerator: 'Alt+Left', click: menuAction({ type: 'back' }) },
      { label: '前进', accelerator: 'Alt+Right', click: menuAction({ type: 'forward' }) },
      { label: '重新加载', accelerator: 'Ctrl+R', click: menuAction({ type: 'reload' }) },
      { label: '强制刷新', accelerator: 'Ctrl+Shift+R', click: menuAction({ type: 'force-reload' }) }
    ] },
    { label: '账户', submenu: accountMenu() },
    { label: '诊断', submenu: [
      { label: '加密保留最近 100 条脱敏事件', type: 'checkbox', checked: links.persistent, click: () => {
        links.setPersistent(!links.persistent);
        refreshMenu();
      } },
      { label: '关闭保留并清空记录', click: () => { links.setPersistent(false); refreshMenu(); } },
      { label: '导出脱敏诊断报告', click: menuAction({ type: 'export-diagnostics' }) }
    ] },
    productionUpdates?.menu() ?? { label: '更新', submenu: [{
      label: updatePolicyInvalid ? '更新策略无效，检查已暂停' : '未配置生产更新源', enabled: false
    }] },
    { label: '窗口', submenu: [
      { label: '最小化', role: 'minimize' },
      { label: '最大化或还原', click: () => { if (win?.isMaximized()) win.unmaximize(); else win?.maximize(); } },
      { label: '切换全屏', accelerator: 'F11', click: menuAction({ type: 'fullscreen' }) },
      { type: 'separator' },
      { label: '关闭窗口', accelerator: 'Ctrl+Shift+W', role: 'close' }
    ] }
  ];
}

function accountMenu(): MenuItemConstructorOptions[] {
  return [
    ...Object.keys(settings.profiles).map(id => ({
      id: 'switch-account-' + id, label: accountLabel(id), type: 'radio' as const, checked: id === account,
      accelerator: id === 'A' ? 'Ctrl+Alt+1' : id === 'B' ? 'Ctrl+Alt+2' : undefined,
      click: menuAction({ type: 'account', id })
    })),
    { type: 'separator' },
    { label: '添加账号', accelerator: 'Ctrl+Shift+N', click: menuAction({ type: 'add-account' }) },
    { label: '账户环境', click: menuAction({ type: 'environment', open: true }) },
    { label: '账户与代理设置', click: menuAction({ type: 'settings', open: true }) }
  ];
}

function refreshMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu()));
  menuProfiles = settings.profiles;
  win?.setMenuBarVisibility(false);
}

function syncAccountMenu(): void {
  const item = menuProfiles === settings.profiles
    ? Menu.getApplicationMenu()?.getMenuItemById('switch-account-' + account) : null;
  if (!item) refreshMenu();
  else if (!item.checked) item.checked = true;
}

function switchAccount(id: Account): void {
  if (!win || win.isDestroyed() || closing) return;
  account = id;
  mailPicker = false;
  claudeLink = undefined;
  win.setTitle(accountLabel() + ' · Claude Browser');
  panel = null;
  syncAccountMenu();
  showTab(id, selected(), undefined, !environmentOpen);
}

function focusAddress(): void {
  if (!win || win.isDestroyed()) return;
  win.webContents.focus();
  win.webContents.send('shell:address');
}

function stepTab(step: number): void {
  const space = workspace();
  const current = space.tabs.findIndex(tab => tab.id === space.active);
  const index = (current + step + space.tabs.length) % space.tabs.length;
  menuAction({ type: 'select', id: space.tabs[index].id })();
}

const commandsLeavingSettings = new Set<Command['type']>([
  'account', 'add-account', 'account-clear', 'account-remove', 'open', 'mailboxes', 'mailbox-open',
  'new', 'select', 'restore', 'navigate'
]);

async function confirmSettingsDiscard(): Promise<boolean> {
  if (!hasSettingsDraft() || !win || win.isDestroyed()) return true;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', message: '放弃未保存的修改？',
    detail: '已保存的账户设置将继续生效。',
    buttons: ['继续编辑', '放弃修改'], defaultId: 0, cancelId: 0, noLink: true
  });
  return response === 1;
}

async function dispatch(command: Command): Promise<void> {
  if (closing || !win || win.isDestroyed()) return;
  const leavesSettings = commandsLeavingSettings.has(command.type) ||
    (command.type === 'settings' && (!command.open || panel === 'add-account')) ||
    ((command.type === 'environment' || command.type === 'mail-picker') && command.open);
  if (leavesSettings && !await confirmSettingsDiscard()) {
    // A native radio item can already be checked before the user cancels the switch.
    if (command.type === 'account' && !closing) syncAccountMenu();
    return;
  }
  if (closing || !win || win.isDestroyed()) return;
  const tab = selected();
  const page = live.get(tab.id)?.view.webContents;
  const history = page && !page.isDestroyed() ? page.navigationHistory : undefined;
  notice = undefined;
  if (command.type !== 'claude-link' && claudeLink) {
    links.record('mail-cancelled', claudeLink.source);
    claudeLink = undefined;
  }
  if (command.type !== 'mail-picker') mailPicker = false;
  switch (command.type) {
    case 'account':
      switchAccount(knownAccount(command.id));
      break;
    case 'account-order':
      await orderAccount(command.id, command.direction);
      break;
    case 'account-clear':
    case 'account-remove':
      await resetAccount(command.id, command.type === 'account-remove');
      break;
    case 'add-account':
      if (panel !== 'add-account') settingsDirty = false;
      panel = 'add-account';
      publish();
      break;
    case 'create-account':
      if (panel !== 'add-account') throw new Error('请先打开添加账号页面。');
      await createAccount(command.profile);
      break;
    case 'environment': {
      if (typeof command.open !== 'boolean') throw new Error('无效的环境卡操作。');
      const resumePage = panel && command.open;
      environmentOpen = command.open;
      if (resumePage) {
        panel = null;
        showTab(account, tab, undefined, false);
      } else publish();
      break;
    }
    case 'check-exit': {
      if (!environmentVisible() || command.id !== account || command.tabId !== workspace().active)
        throw new Error('环境卡已切换，请在当前账户重新检测。');
      const key = pageSpace(account, tab.mailboxId);
      readActivePageEnvironment(true);
      if (settings.profiles[account].autoLocale && !tab.mailboxId) {
        const proxyTarget = effectiveProxyTarget(settings.profiles[account], settings.port);
        if (proxyTarget && locales.get(account)?.exit.state !== 'checking') matchLocale(account, proxyTarget, tab.id);
      } else if (instances) {
        const snap = instances.has(key) ? instances.snapshot(key) : undefined;
        if (snap?.status === 'running' && snap.proxyOnline !== false && instanceExits.get(key)?.state !== 'checking') {
          const targetAccount = key;
          const pendingExit: ExitState = { state: 'checking' };
          instanceExits.set(targetAccount, pendingExit);
          void instances.checkExit(targetAccount).then(
            address => {
              if (instanceExits.get(targetAccount) !== pendingExit) return;
              instanceExits.set(targetAccount, { state: 'checked', address, checkedAt: Date.now() });
              if (pageSpace(account, selected().mailboxId) === targetAccount && environmentVisible()) publish();
            },
            () => {
              if (instanceExits.get(targetAccount) !== pendingExit) return;
              instanceExits.set(targetAccount, { state: 'failed', checkedAt: Date.now() });
              if (pageSpace(account, selected().mailboxId) === targetAccount && environmentVisible()) publish();
            }
          );
        }
      } else if (network.status(key, effectiveProxyTarget(tab.mailboxId ? undefined : settings.profiles[account], settings.port)) === 'online') {
        network.checkExit(key);
      }
      publish();
      break;
    }
    case 'settings':
      if (typeof command.open !== 'boolean') throw new Error('无效的设置操作。');
      if (panel !== 'settings') settingsDirty = false;
      panel = command.open ? 'settings' : null;
      publish();
      if (!panel) showTab();
      break;
    case 'save':
      await updateSettings(command.id, command.port, command.profile, undefined, command.idleHibernateMinutes);
      break;
    case 'export-backup': {
      const picked = await dialog.showSaveDialog(win!, {
        title: '导出脱敏配置备份',
        defaultPath: 'claude-browser-settings-backup.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (picked.canceled || !picked.filePath) break;
      await writeFile(picked.filePath, JSON.stringify(buildSanitizedBackup(settings), null, 2), 'utf8');
      notify('已导出匿名配置摘要，不含名称、网址、代理地址和设备标识，不能用于恢复登录。');
      break;
    }
    case 'export-diagnostics': {
      const picked = await dialog.showSaveDialog(win!, {
        title: '导出脱敏诊断报告',
        defaultPath: 'claude-browser-diagnostics.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (picked.canceled || !picked.filePath) break;
      const report = buildDiagnosticsReport({
        appVersion: app.getVersion(),
        electronVersion: process.versions.electron,
        chromiumVersion: process.versions.chrome,
        platform: process.platform,
        arch: process.arch,
        isolatedInstances,
        settings,
        links,
        snapshots: instances?.snapshots()
      });
      await writeFile(picked.filePath, JSON.stringify(report, null, 2), 'utf8');
      notify('已导出脱敏运行诊断报告。');
      break;
    }
    case 'open': openDestination(command.destination); break;
    case 'mail-picker':
      mailPicker = command.open === true;
      publish();
      if (!mailPicker && !panel) showTab(account, tab, undefined, false);
      break;
    case 'mailboxes':
      panel = command.open === true ? 'mailboxes' : null;
      publish();
      if (!panel) showTab();
      break;
    case 'mailbox-add': {
      if (panel !== 'mailboxes' || command.owner !== account) throw new Error('请在当前账号打开邮箱空间。');
      if (workspace().tabs.length >= maxTabs) throw new Error('请先关闭不用的标签，再添加邮箱。');
      const next = addMailbox(settings, command.mailbox as Mailbox);
      await saveSettings(root, next.settings);
      if (closing) break;
      settings = next.settings;
      openMailbox(command.owner, next.id);
      break;
    }
    case 'mailbox-open':
      openMailbox(command.owner, command.id);
      break;
    case 'claude-link':
      chooseClaudeLink(command.id, command.target);
      break;
    case 'new': addTab(account); break;
    case 'select': {
      const next = tabById(command.id);
      const needsSave = next.id !== tab.id || !stateWriteSucceeded || navigationSaveTimer !== undefined;
      workspace().active = next.id;
      panel = null;
      showTab();
      if (needsSave) await persistTabSelection();
      break;
    }
    case 'close':
      if (!instances) await live.get(command.id)?.recovery?.flush();
      closeTab(command.id);
      break;
    case 'restore': restoreTab(); break;
    case 'pin': {
      const item = tabById(command.id);
      item.pinned = !item.pinned;
      sortTabs();
      persist();
      publish();
      break;
    }
    case 'move': {
      const space = workspace();
      const from = tabById(command.id);
      const to = tabById(command.target);
      if (from === to || from.pinned !== to.pinned) break;
      const index = space.tabs.indexOf(to);
      space.tabs.splice(space.tabs.indexOf(from), 1);
      space.tabs.splice(index, 0, from);
      persist();
      publish();
      break;
    }
    case 'navigate': {
      const target = typeof command.url === 'string' ? address(command.url) : undefined;
      if (!target) throw new Error('请输入有效的 HTTP 或 HTTPS 地址。');
      if (tab.mailboxId && isClaudeSite(target)) {
        const url = transferableClaudeURL(target);
        if (!url) throw new Error('请在 Claude 账号中打开这个地址。');
        offerClaudeLink(account, tab.id, tab.mailboxId, url);
        break;
      }
      const liveEntry = live.get(tab.id);
      handoffTabs.delete(tab);
      if (liveEntry) liveEntry.handoff = false;
      tab.url = restorableURL(target) || tab.url;
      panel = null;
      persist();
      showTab(account, tab, target);
      break;
    }
    case 'back':
      if (instances) instances.nav(pageSpace(account, tab.mailboxId), 'back', tab.id);
      else if (history?.canGoBack()) history.goBack();
      break;
    case 'forward':
      if (instances) instances.nav(pageSpace(account, tab.mailboxId), 'forward', tab.id);
      else if (history?.canGoForward()) history.goForward();
      break;
    case 'stop':
      if (instances) instances.nav(pageSpace(account, tab.mailboxId), 'stop', tab.id);
      else if (history) page!.stop();
      break;
    case 'force-reload':
    case 'reload': {
      if (instances) {
        instances.nav(pageSpace(account, tab.mailboxId), command.type, tab.id);
        break;
      }
      const entry = live.get(tab.id);
      if (!history || !entry?.requested || entry.page.error) {
        showTab(account, tab, entry?.handoff ? tab.url : entry?.page.url || entry?.requested || tab.url);
      } else if (command.type === 'force-reload') page!.reloadIgnoringCache();
      else page!.reload();
      break;
    }
    case 'retry': {
      if (instances) {
        const spaceKey = pageSpace(account, tab.mailboxId);
        failures.delete(tab.id);
        instancePageEnv.delete(tab.id);
        await instances.restart(spaceKey);
        showTab(account, tab, tab.url);
        break;
      }
      const entry = live.get(tab.id);
      const target = entry?.handoff ? tab.url : entry?.page.url || entry?.requested || tab.url;
      closeView(tab.id);
      showTab(account, tab, target);
      break;
    }
    case 'fullscreen': win.setFullScreen(!win.isFullScreen()); break;
    case 'tab-menu': {
      const item = tabById(command.id);
      popupMenu([
        { label: item.pinned ? '取消固定' : '固定标签', click: menuAction({ type: 'pin', id: item.id }) },
        { label: '关闭标签', click: menuAction({ type: 'close', id: item.id }) },
        { label: '恢复关闭的标签页', enabled: workspace().closed.length > 0, click: menuAction({ type: 'restore' }) }
      ]);
      break;
    }
    case 'menu': {
      const items = command.menu === 'app' ? appMenu() : command.menu === 'accounts' ? accountMenu() :
        command.menu === 'tabs' ? workspace().tabs.map(item => ({
          label: pageTitle(item), type: 'radio' as const, checked: item.id === tab.id,
          click: menuAction({ type: 'select', id: item.id })
        })) : undefined;
      if (!items) throw new Error('无效的菜单。');
      popupMenu(items, command.x, command.y);
      break;
    }
    default: throw new Error('未知的浏览器操作。');
  }
}

function handleIsolatedShortcut(action: ShortcutAction): void {
  if (!win || win.isDestroyed() || closing) return;
  switch (action) {
    case 'new-tab': menuAction({ type: 'new' })(); break;
    case 'close-tab': menuAction({ type: 'close', id: selected().id })(); break;
    case 'restore-tab': menuAction({ type: 'restore' })(); break;
    case 'next-tab': stepTab(1); break;
    case 'prev-tab': stepTab(-1); break;
    case 'focus-address': win.focus(); focusAddress(); break;
    case 'back': menuAction({ type: 'back' })(); break;
    case 'forward': menuAction({ type: 'forward' })(); break;
    case 'reload': menuAction({ type: 'reload' })(); break;
    case 'force-reload': menuAction({ type: 'force-reload' })(); break;
    case 'fullscreen': menuAction({ type: 'fullscreen' })(); break;
    case 'switch-account-A':
      if (Object.hasOwn(settings.profiles, 'A')) menuAction({ type: 'account', id: 'A' })();
      break;
    case 'switch-account-B':
      if (Object.hasOwn(settings.profiles, 'B')) menuAction({ type: 'account', id: 'B' })();
      break;
    case 'add-account': menuAction({ type: 'add-account' })(); break;
    case 'close-window': win.close(); break;
  }
}

function pageTitle(tab: Tab): string {
  const spaceKey = pageSpace(account, tab.mailboxId);
  const isolatedTitle = instances?.has(spaceKey)
    ? instances.snapshot(spaceKey).tabs.find(item => item.id === tab.id)?.title
    : undefined;
  return (tab.mailboxId && settings.mailboxes[tab.mailboxId]?.name) || isolatedTitle || live.get(tab.id)?.page.title || (tab.destination === 'claude' ? 'Claude' :
    tab.destination === 'mail' ? '邮箱' : webURL(tab.url)?.host || '新标签页');
}

function trusted(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean {
  return !!win && !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame && event.senderFrame?.url === shellURL;
}

function createWindow(): void {
  const { maximized, ...stored } = saved.bounds;
  const point = typeof stored.x === 'number' && typeof stored.y === 'number' ? { x: stored.x, y: stored.y } : undefined;
  const onScreen = point && screen.getAllDisplays().some(({ workArea }) =>
    point.x + Math.min(stored.width, 150) > workArea.x && point.x < workArea.x + workArea.width &&
    point.y + 36 > workArea.y && point.y < workArea.y + workArea.height);
  win = new BrowserWindow({
    ...stored, ...(onScreen ? {} : { x: undefined, y: undefined }),
    minWidth: 780, minHeight: 540, title: accountLabel() + ' · Claude Browser', icon: appIcon, show: false,
    backgroundColor: '#f9f7f4', autoHideMenuBar: true, titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#eeeae4', symbolColor: '#322822', height: topHeight },
    webPreferences: { ...securePreferences, preload: path.join(__dirname, 'preload.cjs') }
  });
  if (windowsPackage) win.setAppDetails(taskbar);
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-redirect', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  refreshMenu();
  win.once('ready-to-show', () => {
    if (maximized) win?.maximize();
    win?.show();
    showTab();
  });
  win.on('resize', layout);
  win.on('move', layout);
  win.on('maximize', layout);
  win.on('unmaximize', layout);
  win.on('hide', () => instances?.setHostVisible(false));
  win.on('show', layout);
  win.on('minimize', () => instances?.setHostVisible(false));
  win.on('restore', layout);
  if (instances && typeof screen.on === 'function') screen.on('display-metrics-changed', layout);
  win.on('focus', () => {
    productionUpdates?.resume();
    // Activating the title bar can put the shell above its separate page HWND.
    // Restore stacking without taking keyboard focus away from the address bar.
    // Windows finishes promoting the shell after the synchronous focus event.
    if (instances) setImmediate(() => {
      if (!window.isDestroyed() && window.isFocused()) {
        instances?.syncVisibility(false, window.getMediaSourceId());
      }
    });
  });
  win.on('enter-full-screen', publish);
  win.on('leave-full-screen', publish);
  const window = win;
  win.on('close', event => {
    if (closing) return;
    if (hasSettingsDraft() && !discardOnClose) {
      event.preventDefault();
      if (confirmingClose) return;
      confirmingClose = true;
      void serialize(confirmSettingsDiscard).then(approved => {
        if (!approved || window.isDestroyed()) return;
        discardOnClose = true;
        window.close();
      }).catch(() => notify('无法确认是否放弃修改。请返回设置后重试。')).finally(() => {
        confirmingClose = false;
      });
      return;
    }
    closing = true;
    for (const id of locales.keys()) forgetLocale(id);
    claudeLink = undefined;
    handoffTargets.clear();
    if (win) {
      saved.bounds = { ...win.getNormalBounds(), maximized: win.isMaximized() };
      persist();
    }
    const draining = [...live.values()].flatMap(entry => entry.recovery ? [entry.recovery.flush()] : []);
    if (draining.length && !instances) {
      event.preventDefault();
      window.hide();
      void Promise.allSettled(draining).then(() => {
        for (const id of [...live.keys(), ...pending.keys()]) closeView(id);
        for (const popup of popups.keys()) if (!popup.isDestroyed()) popup.destroy();
        network.close();
        if (!window.isDestroyed()) window.destroy();
      });
      return;
    }
    for (const id of [...live.keys(), ...pending.keys()]) closeView(id);
    for (const popup of popups.keys()) if (!popup.isDestroyed()) popup.destroy();
    if (instances) {
      event.preventDefault();
      if (!window.isDestroyed()) window.hide();
      const activeInstances = instances;
      void Promise.race([
        activeInstances.shutdownAll().catch(() => {}),
        new Promise<void>(resolve => setTimeout(resolve, 3000))
      ]).finally(() => {
        network.close();
        if (!window.isDestroyed()) window.destroy();
      });
      return;
    }
    network.close();
  });
  win.once('closed', () => {
    if (instances && typeof screen.removeListener === 'function') {
      screen.removeListener('display-metrics-changed', layout);
    }
    win = undefined;
  });
  // Use the exact URL checked by trusted(), including escaped '~' in Windows short TEMP paths.
  void win.loadURL(shellURL).catch(() => {
    dialog.showErrorBox('Claude Browser', '应用界面文件无法加载。请重新获取完整的应用包。');
    app.quit();
  });
  // Overlap initial space connection and tab preparation with shell window startup.
  if (settings.port && !instances && !settings.profiles[account].autoLocale) void mount(account, selected());
}

async function pickInstalledData(localRoot: string): Promise<boolean> {
  for (;;) {
    const { response } = await dialog.showMessageBox({
      type: 'question', title: 'Claude Browser 资料目录', message: '选择安装版使用的账号资料',
      detail: '可建立一份安装版资料，也可沿用现有便携版的账号、登录和标签。沿用前请退出便携版。',
      buttons: ['使用安装版资料', '沿用便携版资料', '退出'], defaultId: 0, cancelId: 2, noLink: true
    });
    if (response === 0) {
      saveInstalledChoice(localRoot, { kind: 'local' });
      return true;
    }
    if (response !== 1) return false;
    const selected = await dialog.showOpenDialog({ title: '选择便携版资料目录', properties: ['openDirectory'] });
    if (selected.canceled || !selected.filePaths[0]) continue;
    let portableRoot: string;
    try {
      portableRoot = choosePortableDirectory(selected.filePaths[0]);
      await loadSettings(portableRoot, { repair: false });
    } catch {
      await dialog.showMessageBox({ type: 'warning', title: 'Claude Browser',
        message: '无法读取所选目录的资料。请选择便携版所在的目录，或其中的 .browser-local 文件夹。' });
      continue;
    }
    saveInstalledChoice(localRoot, { kind: 'portable', root: portableRoot });
    app.relaunch();
    return false;
  }
}

async function start(): Promise<void> {
  if (process.env.CLAUDE_INSTANCE_WORKER === '1' && process.env.CLAUDE_INSTANCE_CONFIG_B64) {
    // Run as an isolated account/mailbox browser main process from the same signed executable & ASAR.
    require(path.join(__dirname, 'instance-worker.cjs'));
    return;
  }
  const installedRoot = installedEdition ? path.join(app.getPath('appData'), 'Claude Browser') : undefined;
  const choice = installedRoot ? readInstalledChoice(installedRoot) : undefined;
  root = choice?.kind === 'portable' ? choice.root :
    installedRoot ?? path.resolve(dataOverride || path.join(installDir, '.browser-local'));
  const dataDir = path.join(root, 'electron');
  if (windowsPackage) app.setAppUserModelId(taskbar.appId);
  mkdirSync(dataDir, { recursive: true });
  app.setPath('userData', dataDir);
  app.setPath('sessionData', dataDir);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    productionUpdates?.open();
    if (win?.isMinimized()) win.restore();
    win?.show();
    win?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  await app.whenReady();
  if (installedRoot && !choice && !await pickInstalledData(installedRoot)) {
    app.quit();
    return;
  }
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  let recoveredSettings = false;
  settings = await loadSettings(root, { onRecovery: () => { recoveredSettings = true; } });
  links.connect(root, safeStorage, Object.keys(settings.profiles), () => {
    notice = '无法读写本地脱敏记录，请检查加密和目录权限。';
    if (win && !closing) { refreshMenu(); publish(); }
  });
  app.once('quit', () => links.flush());
  if (!Object.hasOwn(settings.profiles, account)) account = Object.keys(settings.profiles)[0];
  saved = loadState(root, Object.keys(settings.profiles), settings.mailboxes);
  for (const [id, work] of Object.entries(saved.workspaces)) {
    // A backup can predate the user's opt-in. Only explicit disable/reset clears all drafts.
    if (recoveredSettings || !settings.profiles[id].restoreSession) continue;
    try {
      pruneRecovery(root, id, [...work.tabs, ...work.closed].filter(tab => !tab.mailboxId).map(tab => tab.id));
    } catch { recoveryWarning(id); }
  }
  if (isolatedInstances) {
    const rawIdleMs = process.env.CLAUDE_BROWSER_IDLE_HIBERNATE_MS !== undefined
      ? Number(process.env.CLAUDE_BROWSER_IDLE_HIBERNATE_MS)
      : (settings.idleHibernateMinutes ?? 30) * 60 * 1000;
    const idleTimeoutMs = Number.isFinite(rawIdleMs) && rawIdleMs >= 0 ? rawIdleMs : undefined;
    instances = new InstanceManager({
      dataRoot: root,
      proxyPort: settings.port ?? 0,
      accounts: [],
      idleTimeoutMs,
      spawnWorker: createElectronWorkerSpawner({
        electronExecutable: process.execPath,
        workerEntryPath: app.isPackaged ? undefined : __filename,
        dispatchViaMain: true
      }),
      onChange: publish,
      // With the React chooser, the shell owns the pending selection.
      holdForShell: id => !!claudeLink && (id === claudeLink.source || id === mailboxSpaceKey(claudeLink.mailboxId)),
      onClaudeLink: ({ spaceKey, tabId, url }) => {
        const mailboxId = spaceKey.slice('mailbox:'.length);
        const ownerEntry = Object.entries(saved.workspaces).find(([, work]) =>
          work.tabs.some(item => item.id === tabId && item.mailboxId === mailboxId));
        if (!ownerEntry) return;
        offerClaudeLink(ownerEntry[0], tabId, mailboxId, url);
      },
      onOpenLink: ({ spaceKey, tabId, newTabId, url, foreground }) => {
        void serialize(() => {
          if (closing) return;
          let owner: Account | undefined;
          let mailboxId: string | undefined;
          for (const [id, work] of Object.entries(saved.workspaces)) {
            const found = work.tabs.find(item => item.id === tabId && pageSpace(id, item.mailboxId) === spaceKey);
            if (found) {
              owner = id;
              mailboxId = found.mailboxId;
              break;
            }
          }
          if (!owner && !isMailboxSpace(spaceKey) && Object.hasOwn(settings.profiles, spaceKey)) {
            owner = spaceKey;
          }
          if (!owner || resettingAccount === owner || !Object.hasOwn(settings.profiles, owner)) {
            if (newTabId && instances?.has(spaceKey)) instances.closeTab(spaceKey, newTabId);
            return;
          }
          if (!newTabId) {
            addTab(owner, url, { destination: mailboxId ? 'mail' : undefined, activate: foreground && owner === account, mailboxId });
            links.record('link-tab', owner);
            return;
          }
          const work = workspace(owner);
          if (work.tabs.length >= maxTabs) {
            if (instances?.has(spaceKey)) instances.closeTab(spaceKey, newTabId);
            if (owner === account) notify('标签页已达上限，请先关闭不需要的标签。');
            return;
          }
          const tab = makeTab(restorableURL(url) ?? (mailboxId ? settings.mailboxes[mailboxId]?.url ?? home : home), mailboxId ? 'mail' : undefined);
          tab.id = newTabId;
          tab.mailboxId = mailboxId;
          insertLinkedTab(work, tab, tabId);
          links.record('link-tab', owner);
          if (foreground && owner === account && !hasSettingsDraft()) {
            work.active = tab.id;
          }
          persist();
          if (owner === account && foreground && !pageOverlay()) {
            showTab(owner, tab, undefined, false);
          } else {
            publish();
          }
        }).catch(error => {
          if (newTabId && instances?.has(spaceKey)) instances.closeTab(spaceKey, newTabId);
          notify(error instanceof Error ? error.message : '无法打开新标签。');
        });
      },
      onTabClosed: ({ spaceKey, tabId }) => {
        void serialize(() => {
          if (closing) return;
          for (const [owner, work] of Object.entries(saved.workspaces)) {
            const index = work.tabs.findIndex(item => item.id === tabId && pageSpace(owner, item.mailboxId) === spaceKey);
            if (index < 0) continue;
            if (work.tabs.length <= 1) return;
            const wasActive = work.active === tabId;
            work.tabs.splice(index, 1);
            if (wasActive) work.active = work.tabs[Math.min(index, work.tabs.length - 1)].id;
            persist();
            if (owner === account && wasActive && !pageOverlay()) {
              showTab(owner, selected(), undefined, false);
            } else {
              publish();
            }
            return;
          }
        }).catch(() => {});
      },
      onLinkEvent: (spaceKey, tabId, event) => {
        for (const [owner, work] of Object.entries(saved.workspaces)) {
          if (work.tabs.some(t => t.id === tabId && pageSpace(owner, t.mailboxId) === spaceKey)) {
            links.record(event, owner);
            return;
          }
        }
      },
      onNotice: (spaceKey, message) => {
        const activeTab = selected();
        if (pageSpace(account, activeTab.mailboxId) === spaceKey) notify(message);
      },
      onNavigate: ({ spaceKey, tabId, url, sameDocument }) => {
        for (const [owner, work] of Object.entries(saved.workspaces)) {
          const targetTab = work.tabs.find(item => item.id === tabId && pageSpace(owner, item.mailboxId) === spaceKey);
          if (!targetTab) continue;
          if (targetTab.mailboxId && isClaudeSite(url)) return;
          const clean = handoffTabs.has(targetTab) ? restorableHandoffURL(url) : restorableURL(url);
          if (!sameDocument) instancePageEnv.delete(tabId);
          if (clean && clean !== targetTab.url) {
            targetTab.url = clean;
            if (sameDocument) scheduleNavigationSave();
            else persist();
          }
          return;
        }
      },
      onRecoveryWarning: recoveryWarning,
      onShortcut: handleIsolatedShortcut
    });
    syncInstanceSpecs();
  }
  try {
    productionUpdates = createProductionUpdates(root, () => settings.port, () => win, refreshMenu, prepareUpdateExit, installedRoot);
  } catch {
    updatePolicyInvalid = true;
  }
  if (productionUpdates) {
    const updates = productionUpdates;
    const resume = () => updates.resume();
    powerMonitor.on('resume', resume);
    app.once('will-quit', event => {
      event.preventDefault();
      powerMonitor.removeListener('resume', resume);
      void updates.close().finally(() => app.quit()).catch(() => {});
    });
  }
  ipcMain.handle('shell:read', event => {
    if (!trusted(event)) throw new Error('未知的应用界面。');
    return snapshot();
  });
  ipcMain.handle('shell:detect-proxy', event => {
    if (!trusted(event) || !panel) throw new Error('请在账户设置中识别代理端口。');
    return detectWindowsProxyPort();
  });
  ipcMain.on('shell:settings-dirty', (event, dirty: unknown) => {
    if (trusted(event) && typeof dirty === 'boolean' && settingsPanelOpen()) {
      settingsDirty = dirty;
    }
  });
  ipcMain.handle('shell:discard-settings', event => {
    if (!trusted(event)) throw new Error('未知的应用界面。');
    return serialize(confirmSettingsDiscard);
  });
  ipcMain.handle('shell:command', (event, input: Command) => {
    if (!trusted(event)) throw new Error('未知的应用界面。');
    if (!input || typeof input !== 'object') throw new Error('无效的浏览器操作。');
    return serialize(() => dispatch(input)).then(() => undefined, error => {
      publish();
      return error instanceof Error ? error.message : '无法完成操作。';
    });
  });
  createWindow();
  productionUpdates?.open();
}

void start().catch(() => {
  dialog.showErrorBox('Claude Browser', '无法打开应用资料。请检查资料目录的写入权限与设置文件格式。');
  app.quit();
});
