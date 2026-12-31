import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { LinkEvent } from '../shell/diagnostics.ts';
import type { Account, PageReading, Profile } from '../shell/model.ts';
import { isMailboxSpace } from '../shell/mailbox-route.ts';
import { ensureInstanceMigrated, instanceDirectoryName, retireLegacyLogin } from './migration.ts';
import type {
  HostToWorkerMessage,
  InstanceLaunchConfig,
  InstanceSnapshot,
  InstanceStatus,
  PendingClaudeLink,
  Rect,
  ShortcutAction,
  TabSummary,
  WorkerToHostMessage
} from './protocol.ts';

export type ManagedChild = Pick<ChildProcess, 'pid' | 'connected' | 'send' | 'kill' | 'on' | 'once' | 'stdout' | 'stderr'>;

export type SpawnWorker = (config: InstanceLaunchConfig) => ManagedChild;

export type AccountSpec = {
  accountId: Account;
  profile: Profile;
  proxyPort?: number;
  proxyTarget?: number | string;
  initialUrl: string;
  initialTabId?: string;
};

type ManagedEntry = {
  spec: AccountSpec;
  userDataDir: string;
  status: InstanceStatus;
  child: ManagedChild | null;
  pid: number | null;
  rendererPid: number | null;
  activeTabId: string | null;
  tabs: TabSummary[];
  clientHintsScope?: 'native' | 'page';
  proxyOnline?: boolean;
  url: string;
  title: string;
  visible: boolean;
  bounds: Rect | null;
  lastExitCode: number | null;
  lastSignal: string | null;
  restarts: number;
  hibernations: number;
  lastHiddenAt: number | null;
  stopping: boolean;
  readyPromise: Promise<void> | null;
  resolveReady: (() => void) | null;
  rejectReady: ((error: Error) => void) | null;
  pendingRequests: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
};

export function instanceDataDir(dataRoot: string, spaceKey: Account): string {
  const dirName = instanceDirectoryName(spaceKey);
  const base = path.resolve(dataRoot, 'instances');
  const resolved = path.resolve(base, dirName);
  const relative = path.relative(base, resolved);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('账号实例目录超出允许根目录。');
  }
  return resolved;
}

export function createElectronWorkerSpawner(options: {
  electronExecutable: string;
  workerEntryPath?: string;
  dispatchViaMain?: boolean;
  trustedCertPemPath?: string;
  trustedHosts?: string[];
  env?: NodeJS.ProcessEnv;
}): SpawnWorker {
  return (config: InstanceLaunchConfig) => {
    mkdirSync(config.userDataDir, { recursive: true });
    const payload = Buffer.from(JSON.stringify({
      ...config,
      trustedCertPemPath: config.trustedCertPemPath ?? options.trustedCertPemPath,
      trustedHosts: config.trustedHosts ?? options.trustedHosts
    }), 'utf8').toString('base64');
    // Electron initializes the browser locale before the worker entry point runs.
    // A renderer's additionalArguments do not set the language for dedicated workers.
    const args: string[] = [];
    if (config.profile.language !== 'system') {
      const [locale] = Intl.getCanonicalLocales(config.profile.language);
      args.push('--lang=' + locale);
    }
    if (options.workerEntryPath) args.push(options.workerEntryPath);
    return spawn(options.electronExecutable, args, {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...(options.env ?? process.env),
        ...(options.dispatchViaMain ? { CLAUDE_INSTANCE_WORKER: '1' } : {}),
        CLAUDE_INSTANCE_CONFIG_B64: payload
      },
      windowsHide: false
    });
  };
}

export class InstanceManager {
  private readonly entries = new Map<Account, ManagedEntry>();
  private readonly migrations = new Map<Account, ReturnType<typeof ensureInstanceMigrated>>();
  private readonly resetting = new Set<Account>();
  private readonly dataRoot: string;
  private proxyPort: number;
  private readonly spawnWorker: SpawnWorker;
  private readonly migrateLegacy: boolean;
  private readonly onChange: () => void;
  private readonly holdForShell?: (space: Account) => boolean;
  private readonly onClaudeLink?: (link: { spaceKey: Account; tabId: string; url: string }) => void;
  private readonly onOpenLink?: (event: { spaceKey: Account; tabId: string; newTabId?: string; url: string; foreground: boolean }) => void;
  private readonly onTabClosed?: (event: { spaceKey: Account; tabId: string }) => void;
  private readonly onLinkEvent?: (space: Account, tab: string, event: LinkEvent) => void;
  private readonly onNotice?: (spaceKey: Account, message: string) => void;
  private readonly onNavigate?: (event: { spaceKey: Account; tabId: string; url: string; sameDocument: boolean }) => void;
  private readonly onRecoveryWarning?: (id: Account, overflow?: boolean) => void;
  private readonly onShortcut?: (action: ShortcutAction) => void;
  private idleTimeoutMs: number;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private activeId: Account | null = null;
  private pendingClaudeLink: PendingClaudeLink | null = null;
  private contentBounds: Rect | null = null;
  private hostVisible = true;
  private shuttingDown = false;

  constructor(options: {
    dataRoot: string;
    proxyPort: number;
    accounts: AccountSpec[];
    spawnWorker: SpawnWorker;
    migrateLegacy?: boolean;
    idleTimeoutMs?: number;
    holdForShell?: (space: Account) => boolean;
    onChange?: () => void;
    onClaudeLink?: (link: { spaceKey: Account; tabId: string; url: string }) => void;
    onOpenLink?: (event: { spaceKey: Account; tabId: string; newTabId?: string; url: string; foreground: boolean }) => void;
    onTabClosed?: (event: { spaceKey: Account; tabId: string }) => void;
    onLinkEvent?: (space: Account, tab: string, event: LinkEvent) => void;
    onNotice?: (spaceKey: Account, message: string) => void;
    onNavigate?: (event: { spaceKey: Account; tabId: string; url: string; sameDocument: boolean }) => void;
    onRecoveryWarning?: (id: Account, overflow?: boolean) => void;
    onShortcut?: (action: ShortcutAction) => void;
  }) {
    this.dataRoot = path.resolve(options.dataRoot);
    this.proxyPort = options.proxyPort;
    this.spawnWorker = options.spawnWorker;
    this.migrateLegacy = options.migrateLegacy !== false;
    this.idleTimeoutMs = typeof options.idleTimeoutMs === 'number' && Number.isFinite(options.idleTimeoutMs)
      ? Math.max(0, options.idleTimeoutMs)
      : 30 * 60 * 1000;
    this.onChange = options.onChange ?? (() => {});
    this.holdForShell = options.holdForShell;
    this.onClaudeLink = options.onClaudeLink;
    this.onOpenLink = options.onOpenLink;
    this.onTabClosed = options.onTabClosed;
    this.onLinkEvent = options.onLinkEvent;
    this.onNotice = options.onNotice;
    this.onNavigate = options.onNavigate;
    this.onRecoveryWarning = options.onRecoveryWarning;
    this.onShortcut = options.onShortcut;
    for (const spec of options.accounts) {
      this.registerAccount(spec);
    }
    this.activeId = options.accounts[0]?.accountId ?? null;
    this.setIdleTimeout(this.idleTimeoutMs);
  }

  setIdleTimeout(ms: number): void {
    this.idleTimeoutMs = Number.isFinite(ms) ? Math.max(0, ms) : 30 * 60 * 1000;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.shuttingDown && this.idleTimeoutMs > 0) {
      const interval = Math.min(60_000, Math.max(50, Math.floor(this.idleTimeoutMs / 2)));
      this.idleTimer = setInterval(() => { void this.hibernateIdle(); }, interval);
      this.idleTimer.unref();
    }
  }

  registerAccount(spec: AccountSpec): void {
    const existing = this.entries.get(spec.accountId);
    if (existing) {
      existing.spec = spec;
      return;
    }
    const userDataDir = instanceDataDir(this.dataRoot, spec.accountId);
    this.entries.set(spec.accountId, {
      spec,
      userDataDir,
      status: 'stopped',
      child: null,
      pid: null,
      rendererPid: null,
      activeTabId: null,
      tabs: [],
      url: spec.initialUrl,
      title: '',
      visible: false,
      bounds: null,
      lastExitCode: null,
      lastSignal: null,
      restarts: 0,
      hibernations: 0,
      lastHiddenAt: null,
      stopping: false,
      readyPromise: null,
      resolveReady: null,
      rejectReady: null,
      pendingRequests: new Map()
    });
  }

  setProxyPort(port: number): void {
    this.proxyPort = port;
  }

  has(accountId: Account): boolean {
    return this.entries.has(accountId);
  }

  async removeAccount(accountId: Account): Promise<void> {
    if (!this.entries.has(accountId)) return;
    await this.stop(accountId);
    this.entries.delete(accountId);
    if (this.activeId === accountId) {
      this.activeId = this.entries.keys().next().value ?? null;
    }
    this.onChange();
  }

  get active(): Account | null {
    return this.activeId;
  }

  get claudeLink(): PendingClaudeLink | null {
    return this.pendingClaudeLink ? { ...this.pendingClaudeLink } : null;
  }

  snapshot(accountId: Account): InstanceSnapshot {
    const entry = this.requireEntry(accountId);
    return {
      accountId: entry.spec.accountId,
      status: entry.status,
      pid: entry.pid,
      rendererPid: entry.rendererPid,
      userDataDir: entry.userDataDir,
      activeTabId: entry.activeTabId,
      tabs: entry.tabs.map(tab => ({ ...tab })),
      clientHintsScope: entry.clientHintsScope,
      proxyOnline: entry.proxyOnline,
      url: entry.url,
      title: entry.title,
      visible: entry.visible,
      bounds: entry.bounds ? { ...entry.bounds } : null,
      lastExitCode: entry.lastExitCode,
      lastSignal: entry.lastSignal,
      restarts: entry.restarts,
      hibernations: entry.hibernations
    };
  }

  snapshots(): InstanceSnapshot[] {
    return [...this.entries.keys()].map(id => this.snapshot(id));
  }

  private requireEntry(accountId: Account): ManagedEntry {
    const entry = this.entries.get(accountId);
    if (!entry) throw new Error('未知的账号实例：' + accountId);
    return entry;
  }

  private send(entry: ManagedEntry, message: HostToWorkerMessage): boolean {
    if (!entry.child || !entry.child.connected || typeof entry.child.send !== 'function') return false;
    try {
      entry.child.send(message);
      return true;
    } catch {
      return false;
    }
  }

  private request<T>(accountId: Account, makeMessage: (id: string) => HostToWorkerMessage): Promise<T> {
    const entry = this.requireEntry(accountId);
    if (entry.status !== 'running' || !entry.child) {
      return Promise.reject(new Error(`账号 ${accountId} 实例未运行。`));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pendingRequests.delete(id);
        reject(new Error(`账号 ${accountId} 实例指令超时。`));
      }, 15_000);
      entry.pendingRequests.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value as T); },
        reject: err => { clearTimeout(timer); reject(err); }
      });
      if (!this.send(entry, makeMessage(id))) {
        clearTimeout(timer);
        entry.pendingRequests.delete(id);
        reject(new Error(`无法向账号 ${accountId} 实例发送指令。`));
      }
    });
  }

  async ensureRunning(accountId: Account, firstTab?: { id: string; url: string }): Promise<InstanceSnapshot> {
    if (this.shuttingDown) throw new Error('协调壳正在关闭。');
    if (this.resetting.has(accountId)) throw new Error('账号正在清理。');
    const entry = this.requireEntry(accountId);
    if (entry.stopping && entry.child) {
      const child = entry.child;
      await new Promise<void>(resolve => child.once('exit', () => resolve()));
      return this.ensureRunning(accountId, firstTab);
    }
    if (entry.status === 'running' && entry.child) return this.snapshot(accountId);
    if (entry.status === 'starting' && entry.readyPromise) {
      await entry.readyPromise;
      return this.snapshot(accountId);
    }

    if (this.migrateLegacy) {
      const pending = this.migrations.get(accountId);
      if (pending) {
        await pending;
        return this.ensureRunning(accountId, firstTab);
      }
      const migration = ensureInstanceMigrated(this.dataRoot, accountId, entry.userDataDir);
      this.migrations.set(accountId, migration);
      try {
        await migration;
      } finally {
        this.migrations.delete(accountId);
      }
      if (this.resetting.has(accountId) || this.shuttingDown || this.entries.get(accountId) !== entry) {
        throw new Error('账号启动已取消。');
      }
    }

    const wasCrashed = entry.status === 'crashed';
    entry.status = 'starting';
    entry.stopping = false;
    entry.lastExitCode = null;
    entry.lastSignal = null;
    entry.visible = false;

    const effectivePort = entry.spec.proxyPort ?? entry.spec.profile.proxyPort ?? this.proxyPort;
    const effectiveTarget = entry.spec.proxyTarget ?? entry.spec.profile.proxyUrl ?? effectivePort;
    const child = this.spawnWorker({
      accountId: entry.spec.accountId,
      userDataDir: entry.userDataDir,
      proxyPort: effectivePort,
      ...(typeof effectiveTarget === 'string' ? { proxyTarget: effectiveTarget } : {}),
      profile: entry.spec.profile,
      recoveryRoot: entry.spec.profile.restoreSession && !isMailboxSpace(accountId) ? this.dataRoot : undefined,
      initialUrl: firstTab?.url ?? (entry.url || entry.spec.initialUrl),
      initialTabId: firstTab?.id ?? entry.spec.initialTabId
    });
    entry.child = child;
    entry.pid = child.pid ?? null;

    let readyTimeout: ReturnType<typeof setTimeout> | undefined;
    const readyPromise = new Promise<void>((resolve, reject) => {
      entry.resolveReady = resolve;
      entry.rejectReady = reject;
      readyTimeout = setTimeout(() => {
        if (entry.child === child && entry.status === 'starting') {
          reject(new Error(`账号 ${accountId} 实例启动超时。`));
        }
      }, 20_000);
    });
    entry.readyPromise = readyPromise;
    this.onChange();

    let lastError = '';
    child.stderr?.on('data', chunk => {
      lastError = (lastError + chunk.toString()).slice(-1000);
    });

    child.on('message', (raw: unknown) => {
      if (entry.child !== child || !raw || typeof raw !== 'object') return;
      const msg = raw as WorkerToHostMessage;
      if (msg.type === 'error') {
        lastError = msg.message;
      } else if (msg.type === 'ready') {
        clearTimeout(readyTimeout);
        entry.status = 'running';
        entry.pid = msg.browserPid;
        entry.rendererPid = msg.rendererPid;
        entry.activeTabId = msg.activeTabId;
        entry.tabs = msg.tabs;
        entry.clientHintsScope = msg.clientHintsScope;
        entry.proxyOnline = msg.proxyOnline;
        entry.url = msg.url;
        entry.title = msg.title;
        entry.visible = msg.visible;
        entry.bounds = msg.bounds;
        if (wasCrashed) entry.restarts += 1;
        entry.resolveReady?.();
        entry.resolveReady = null;
        entry.rejectReady = null;
        this.syncVisibility();
        this.onChange();
      } else if (msg.type === 'state') {
        entry.activeTabId = msg.activeTabId;
        entry.tabs = msg.tabs;
        if (typeof msg.proxyOnline === 'boolean') entry.proxyOnline = msg.proxyOnline;
        entry.url = msg.url;
        entry.title = msg.title;
        entry.rendererPid = msg.rendererPid;
        entry.visible = msg.visible;
        entry.bounds = msg.bounds;
        this.onChange();
      } else if (msg.type === 'open-link') {
        this.onOpenLink?.({
          spaceKey: msg.spaceKey,
          tabId: msg.tabId,
          ...(msg.newTabId ? { newTabId: msg.newTabId } : {}),
          url: msg.url,
          foreground: msg.foreground
        });
      } else if (msg.type === 'tab-closed') {
        this.onTabClosed?.({
          spaceKey: msg.spaceKey,
          tabId: msg.tabId
        });
      } else if (msg.type === 'link-event') {
        this.onLinkEvent?.(entry.spec.accountId, msg.tabId, msg.event);
      } else if (msg.type === 'notice') {
        this.onNotice?.(msg.spaceKey, msg.message);
      } else if (msg.type === 'navigated') {
        this.onNavigate?.({
          spaceKey: msg.spaceKey,
          tabId: msg.tabId,
          url: msg.url,
          sameDocument: msg.sameDocument
        });
      } else if (msg.type === 'recovery-warning') {
        this.onRecoveryWarning?.(entry.spec.accountId, msg.overflow);
      } else if (msg.type === 'shortcut') {
        this.onShortcut?.(msg.action);
      } else if (msg.type === 'claude-link') {
        if (!isMailboxSpace(entry.spec.accountId)) return;
        if (this.onClaudeLink) {
          this.onClaudeLink({ spaceKey: msg.spaceKey, tabId: msg.tabId, url: msg.url });
          return;
        }
        if (this.pendingClaudeLink) return;
        this.pendingClaudeLink = {
          id: randomUUID(),
          sourceSpace: msg.spaceKey,
          sourceTabId: msg.tabId,
          url: msg.url
        };
        this.syncVisibility(false);
        this.onChange();
      } else if (msg.type === 'eval-result' || msg.type === 'command-result') {
        const pending = entry.pendingRequests.get(msg.id);
        if (!pending) return;
        entry.pendingRequests.delete(msg.id);
        if (msg.ok) pending.resolve(msg.value);
        else pending.reject(new Error(msg.error || '实例指令执行失败。'));
      } else if (msg.type === 'env-result') {
        const pending = entry.pendingRequests.get(msg.id);
        if (!pending) return;
        entry.pendingRequests.delete(msg.id);
        if (msg.ok && msg.reading) pending.resolve(msg.reading);
        else pending.reject(new Error(msg.error || '无法读取实例网页环境。'));
      } else if (msg.type === 'exit-result') {
        const pending = entry.pendingRequests.get(msg.id);
        if (!pending) return;
        entry.pendingRequests.delete(msg.id);
        if (msg.ok && msg.address) pending.resolve(msg.address);
        else pending.reject(new Error(msg.error || '无法检测实例出口地址。'));
      }
    });

    child.once('exit', (code, signal) => {
      clearTimeout(readyTimeout);
      if (entry.child !== child) return;
      const intentional = entry.stopping || this.shuttingDown;
      entry.child = null;
      entry.pid = null;
      entry.rendererPid = null;
      entry.clientHintsScope = undefined;
      entry.proxyOnline = undefined;
      entry.visible = false;
      entry.lastHiddenAt = null;
      entry.lastExitCode = code;
      entry.lastSignal = signal;
      entry.status = intentional ? 'stopped' : 'crashed';
      const detail = lastError.trim() ? `: ${lastError.trim()}` : '';
      const err = new Error(`账号 ${accountId} 实例已退出 (code=${code}, signal=${signal})${detail}`);
      entry.rejectReady?.(err);
      entry.resolveReady = null;
      entry.rejectReady = null;
      entry.readyPromise = null;
      for (const pending of entry.pendingRequests.values()) pending.reject(err);
      entry.pendingRequests.clear();
      this.onChange();
    });

    try {
      await readyPromise;
    } finally {
      clearTimeout(readyTimeout);
    }
    return this.snapshot(accountId);
  }

  async activate(accountId: Account, { focus = true, firstTab }: {
    focus?: boolean; firstTab?: { id: string; url: string };
  } = {}): Promise<InstanceSnapshot> {
    const target = this.requireEntry(accountId);
    this.activeId = accountId;
    target.lastHiddenAt = null;
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (id !== accountId && entry.status === 'running') {
        if (entry.visible) {
          this.send(entry, { type: 'hide' });
          entry.visible = false;
        }
        entry.lastHiddenAt ??= now;
      }
    }
    this.onChange();
    const snap = await this.ensureRunning(accountId, firstTab);
    this.syncVisibility(focus);
    return snap;
  }

  async resolveClaudeLink(requestId: string, targetAccount?: Account): Promise<{ tabId?: string; cancelled: boolean }> {
    const request = this.pendingClaudeLink;
    if (!request || request.id !== requestId) {
      return { cancelled: true };
    }
    this.pendingClaudeLink = null;
    if (!targetAccount) {
      this.syncVisibility(true);
      this.onChange();
      return { cancelled: true };
    }
    if (isMailboxSpace(targetAccount)) {
      this.syncVisibility(true);
      this.onChange();
      throw new Error('目标必须是 Claude 账号实例。');
    }
    await this.activate(targetAccount, { focus: true });
    const tabId = 'handoff-' + randomUUID();
    await this.openTab(targetAccount, tabId, request.url, true);
    this.onChange();
    return { tabId, cancelled: false };
  }

  async openTab(accountId: Account, tabId: string, url: string, activate = true): Promise<{ tabId: string; url: string }> {
    await this.ensureRunning(accountId);
    return this.request<{ tabId: string; url: string }>(accountId, id => ({
      type: 'open-tab', id, tabId, url, activate
    }));
  }

  selectTab(accountId: Account, tabId: string): void {
    const entry = this.requireEntry(accountId);
    if (entry.status === 'running') {
      this.send(entry, { type: 'select-tab', tabId });
    }
  }

  closeTab(accountId: Account, tabId: string, retain = false): void {
    const entry = this.requireEntry(accountId);
    if (entry.status === 'running') {
      this.send(entry, { type: 'close-tab', tabId, retain });
    }
  }

  setContentBounds(bounds: Rect): void {
    const prev = this.contentBounds;
    if (prev && prev.x === bounds.x && prev.y === bounds.y &&
        prev.width === bounds.width && prev.height === bounds.height) return;
    this.contentBounds = { ...bounds };
    if (!this.activeId || !this.hostVisible || this.pendingClaudeLink) return;
    const entry = this.entries.get(this.activeId);
    if (entry?.status === 'running') {
      this.send(entry, { type: 'set-bounds', bounds: this.contentBounds });
      entry.bounds = { ...this.contentBounds };
    }
  }

  setHostVisible(visible: boolean): void {
    if (this.hostVisible === visible) return;
    this.hostVisible = visible;
    this.syncVisibility(false);
  }

  syncVisibility(focusActive = false, above?: string): void {
    const overlayActive = Boolean(this.pendingClaudeLink);
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (entry.status !== 'running') continue;
      if (!overlayActive && id === this.activeId && this.hostVisible && this.contentBounds) {
        entry.lastHiddenAt = null;
        if (entry.visible && !focusActive && !above) continue;
        this.send(entry, { type: 'show', bounds: this.contentBounds, focus: focusActive, ...(above ? { above } : {}) });
        entry.visible = true;
        entry.bounds = { ...this.contentBounds };
      } else {
        if (entry.visible) {
          this.send(entry, { type: 'hide' });
          entry.visible = false;
        }
        if (id !== this.activeId) entry.lastHiddenAt ??= now;
      }
    }
  }

  async navigate(accountId: Account, url: string, tabId?: string): Promise<void> {
    const entry = this.requireEntry(accountId);
    entry.url = url;
    if (entry.status === 'running') {
      this.send(entry, { type: 'navigate', tabId, url });
    } else {
      await this.ensureRunning(accountId);
    }
  }

  nav(accountId: Account, action: 'back' | 'forward' | 'reload' | 'force-reload' | 'stop', tabId?: string): void {
    const entry = this.requireEntry(accountId);
    if (entry.status === 'running') {
      this.send(entry, { type: 'nav', tabId, action });
    }
  }

  evalInPage(accountId: Account, code: string, tabId?: string): Promise<unknown> {
    return this.request(accountId, id => ({ type: 'eval', id, tabId, code }));
  }

  readPageEnvironment(accountId: Account, tabId?: string): Promise<PageReading> {
    return this.request<PageReading>(accountId, id => ({ type: 'read-env', id, tabId }));
  }

  checkExit(accountId: Account): Promise<string> {
    return this.request<string>(accountId, id => ({ type: 'check-exit', id }));
  }

  clearInstanceLogin(accountId: Account): Promise<void> {
    return this.resetData(accountId, false);
  }

  deleteInstanceData(accountId: Account): Promise<void> {
    return this.resetData(accountId, true);
  }

  private async resetData(accountId: Account, remove: boolean): Promise<void> {
    if (isMailboxSpace(accountId) || this.resetting.has(accountId)) throw new Error('无法清理该账号。');
    const dir = instanceDataDir(this.dataRoot, accountId);
    this.resetting.add(accountId);
    try {
      // Drain any copy before deleting its destination. The launcher checks resetting before spawning.
      await this.migrations.get(accountId);
      if (this.entries.has(accountId)) await this.stop(accountId);
      await retireLegacyLogin(this.dataRoot, accountId);
      const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 };
      if (remove) {
        await rm(dir, options);
        await this.removeAccount(accountId);
      } else {
        // Keep any existing migration receipt. The external reset survives a missing receipt too.
        await rm(path.join(dir, 'Partitions'), options);
        await rm(path.join(dir, 'Cache'), options);
      }
    } finally {
      this.resetting.delete(accountId);
    }
  }

  async stop(accountId: Account): Promise<void> {
    const entry = this.requireEntry(accountId);
    const child = entry.child;
    if (!child) {
      entry.status = 'stopped';
      this.onChange();
      return;
    }
    entry.stopping = true;
    const exited = new Promise<void>(resolve => {
      if (!entry.child) { resolve(); return; }
      child.once('exit', () => resolve());
    });
    this.send(entry, { type: 'shutdown' });
    const forceTimer = setTimeout(() => {
      try { child.kill(); } catch { /* already exited */ }
    }, 3000);
    try {
      await exited;
    } finally {
      clearTimeout(forceTimer);
    }
  }

  async restart(accountId: Account): Promise<InstanceSnapshot> {
    const entry = this.requireEntry(accountId);
    if (entry.child) await this.stop(accountId);
    entry.restarts += 1;
    const snap = await this.ensureRunning(accountId);
    if (this.activeId === accountId) this.syncVisibility(true);
    return snap;
  }

  killForCrashTest(accountId: Account): number {
    const entry = this.requireEntry(accountId);
    if (!entry.child || !entry.pid) throw new Error(`账号 ${accountId} 实例未运行，无法模拟崩溃。`);
    const pid = entry.pid;
    entry.stopping = false;
    entry.child.kill('SIGKILL');
    return pid;
  }

  async hibernateIdle(now = Date.now()): Promise<Account[]> {
    if (this.shuttingDown || this.idleTimeoutMs <= 0) return [];
    const eligible = (id: Account, entry: ManagedEntry) =>
      !this.shuttingDown && this.idleTimeoutMs > 0 && id !== this.activeId &&
      !entry.visible && entry.status === 'running' && !entry.stopping && !this.resetting.has(id) &&
      !entry.pendingRequests.size && this.pendingClaudeLink?.sourceSpace !== id && !this.holdForShell?.(id) &&
      entry.lastHiddenAt !== null && now - entry.lastHiddenAt >= this.idleTimeoutMs;
    const candidates = [...this.entries].filter(([id, entry]) => eligible(id, entry));
    const hibernated: Account[] = [];
    await Promise.all(candidates.map(async ([id, entry]) => {
      const child = entry.child;
      const hiddenAt = entry.lastHiddenAt;
      // Don't evict a worker that can't confirm that work has drained.
      const ready = await this.request<boolean>(id, requestId => ({
        type: 'prepare-hibernate', id: requestId
      })).catch(() => false);
      if (ready !== true || entry.child !== child || entry.lastHiddenAt !== hiddenAt ||
          this.entries.get(id) !== entry || !eligible(id, entry)) return;
      await this.stop(id);
      if (entry.lastSignal || entry.lastExitCode !== 0) return;
      entry.hibernations += 1;
      hibernated.push(id);
    }));
    if (hibernated.length) this.onChange();
    return hibernated;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map(id => this.stop(id)));
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    await this.stopAll();
  }
}
