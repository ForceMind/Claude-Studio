import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { Account, Profile } from '../shell/model.ts';
import type {
  HostToWorkerMessage,
  InstanceLaunchConfig,
  InstanceSnapshot,
  InstanceStatus,
  Rect,
  WorkerToHostMessage
} from './protocol.ts';

export type ManagedChild = Pick<ChildProcess, 'pid' | 'connected' | 'send' | 'kill' | 'on' | 'once' | 'stdout' | 'stderr'>;

export type SpawnWorker = (config: InstanceLaunchConfig) => ManagedChild;

type AccountSpec = {
  accountId: Account;
  profile: Profile;
  initialUrl: string;
};

type ManagedEntry = {
  spec: AccountSpec;
  userDataDir: string;
  status: InstanceStatus;
  child: ManagedChild | null;
  pid: number | null;
  rendererPid: number | null;
  url: string;
  title: string;
  visible: boolean;
  bounds: Rect | null;
  lastExitCode: number | null;
  lastSignal: string | null;
  restarts: number;
  stopping: boolean;
  readyPromise: Promise<void> | null;
  resolveReady: (() => void) | null;
  rejectReady: ((error: Error) => void) | null;
  pendingEvals: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
};

const safeAccountId = /^[A-Za-z0-9_-]{1,64}$/;

export function instanceDataDir(dataRoot: string, accountId: Account): string {
  if (!safeAccountId.test(accountId)) {
    throw new Error('无效的账号实例标识：' + accountId);
  }
  const base = path.resolve(dataRoot, 'instances');
  const resolved = path.resolve(base, accountId);
  const relative = path.relative(base, resolved);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('账号实例目录超出允许根目录。');
  }
  return resolved;
}

export function createElectronWorkerSpawner(options: {
  electronExecutable: string;
  workerEntryPath: string;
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
    return spawn(options.electronExecutable, [options.workerEntryPath], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...(options.env ?? process.env),
        CLAUDE_INSTANCE_CONFIG_B64: payload
      },
      windowsHide: false
    });
  };
}

export class InstanceManager {
  private readonly entries = new Map<Account, ManagedEntry>();
  private readonly dataRoot: string;
  private readonly proxyPort: number;
  private readonly spawnWorker: SpawnWorker;
  private readonly onChange: () => void;
  private activeId: Account | null = null;
  private contentBounds: Rect | null = null;
  private hostVisible = true;
  private shuttingDown = false;

  constructor(options: {
    dataRoot: string;
    proxyPort: number;
    accounts: AccountSpec[];
    spawnWorker: SpawnWorker;
    onChange?: () => void;
  }) {
    this.dataRoot = path.resolve(options.dataRoot);
    this.proxyPort = options.proxyPort;
    this.spawnWorker = options.spawnWorker;
    this.onChange = options.onChange ?? (() => {});
    for (const spec of options.accounts) {
      const userDataDir = instanceDataDir(this.dataRoot, spec.accountId);
      this.entries.set(spec.accountId, {
        spec,
        userDataDir,
        status: 'stopped',
        child: null,
        pid: null,
        rendererPid: null,
        url: spec.initialUrl,
        title: '',
        visible: false,
        bounds: null,
        lastExitCode: null,
        lastSignal: null,
        restarts: 0,
        stopping: false,
        readyPromise: null,
        resolveReady: null,
        rejectReady: null,
        pendingEvals: new Map()
      });
    }
    this.activeId = options.accounts[0]?.accountId ?? null;
  }

  get active(): Account | null {
    return this.activeId;
  }

  snapshot(accountId: Account): InstanceSnapshot {
    const entry = this.requireEntry(accountId);
    return {
      accountId: entry.spec.accountId,
      status: entry.status,
      pid: entry.pid,
      rendererPid: entry.rendererPid,
      userDataDir: entry.userDataDir,
      url: entry.url,
      title: entry.title,
      visible: entry.visible,
      bounds: entry.bounds ? { ...entry.bounds } : null,
      lastExitCode: entry.lastExitCode,
      lastSignal: entry.lastSignal,
      restarts: entry.restarts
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

  async ensureRunning(accountId: Account): Promise<InstanceSnapshot> {
    if (this.shuttingDown) throw new Error('协调壳正在关闭。');
    const entry = this.requireEntry(accountId);
    if (entry.status === 'running' && entry.child) return this.snapshot(accountId);
    if (entry.status === 'starting' && entry.readyPromise) {
      await entry.readyPromise;
      return this.snapshot(accountId);
    }

    const wasCrashed = entry.status === 'crashed';
    entry.status = 'starting';
    entry.stopping = false;
    entry.lastExitCode = null;
    entry.lastSignal = null;
    entry.visible = false;

    const child = this.spawnWorker({
      accountId: entry.spec.accountId,
      userDataDir: entry.userDataDir,
      proxyPort: this.proxyPort,
      profile: entry.spec.profile,
      initialUrl: entry.url || entry.spec.initialUrl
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
        entry.url = msg.url;
        entry.title = msg.title;
        entry.rendererPid = msg.rendererPid;
        entry.visible = msg.visible;
        entry.bounds = msg.bounds;
        this.onChange();
      } else if (msg.type === 'eval-result') {
        const pending = entry.pendingEvals.get(msg.id);
        if (!pending) return;
        entry.pendingEvals.delete(msg.id);
        if (msg.ok) pending.resolve(msg.value);
        else pending.reject(new Error(msg.error || '实例脚本执行失败。'));
      }
    });

    child.once('exit', (code, signal) => {
      clearTimeout(readyTimeout);
      if (entry.child !== child) return;
      const intentional = entry.stopping || this.shuttingDown;
      entry.child = null;
      entry.pid = null;
      entry.rendererPid = null;
      entry.visible = false;
      entry.lastExitCode = code;
      entry.lastSignal = signal;
      entry.status = intentional ? 'stopped' : 'crashed';
      const detail = lastError.trim() ? `: ${lastError.trim()}` : '';
      const err = new Error(`账号 ${accountId} 实例已退出 (code=${code}, signal=${signal})${detail}`);
      entry.rejectReady?.(err);
      entry.resolveReady = null;
      entry.rejectReady = null;
      entry.readyPromise = null;
      for (const pending of entry.pendingEvals.values()) pending.reject(err);
      entry.pendingEvals.clear();
      this.onChange();
    });

    try {
      await readyPromise;
    } finally {
      clearTimeout(readyTimeout);
    }
    return this.snapshot(accountId);
  }

  async activate(accountId: Account, { focus = true } = {}): Promise<InstanceSnapshot> {
    this.requireEntry(accountId);
    this.activeId = accountId;
    // Hide other instances immediately so the user never sees the previous account overlap.
    for (const [id, entry] of this.entries) {
      if (id !== accountId && entry.status === 'running' && entry.visible) {
        this.send(entry, { type: 'hide' });
        entry.visible = false;
      }
    }
    this.onChange();
    const snap = await this.ensureRunning(accountId);
    this.syncVisibility(focus);
    return snap;
  }

  setContentBounds(bounds: Rect): void {
    this.contentBounds = { ...bounds };
    if (!this.activeId || !this.hostVisible) return;
    const entry = this.entries.get(this.activeId);
    if (entry?.status === 'running') {
      this.send(entry, { type: 'set-bounds', bounds: this.contentBounds });
      entry.bounds = { ...this.contentBounds };
    }
  }

  setHostVisible(visible: boolean): void {
    this.hostVisible = visible;
    this.syncVisibility(false);
  }

  syncVisibility(focusActive = false): void {
    for (const [id, entry] of this.entries) {
      if (entry.status !== 'running') continue;
      if (id === this.activeId && this.hostVisible && this.contentBounds) {
        this.send(entry, { type: 'show', bounds: this.contentBounds, focus: focusActive });
        entry.visible = true;
        entry.bounds = { ...this.contentBounds };
      } else if (entry.visible) {
        this.send(entry, { type: 'hide' });
        entry.visible = false;
      }
    }
  }

  async navigate(accountId: Account, url: string): Promise<void> {
    const entry = this.requireEntry(accountId);
    entry.url = url;
    if (entry.status === 'running') {
      this.send(entry, { type: 'navigate', url });
    } else {
      await this.ensureRunning(accountId);
    }
  }

  async evalInPage(accountId: Account, code: string): Promise<unknown> {
    const entry = this.requireEntry(accountId);
    if (entry.status !== 'running' || !entry.child) {
      throw new Error(`账号 ${accountId} 实例未运行。`);
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pendingEvals.delete(id);
        reject(new Error(`账号 ${accountId} 页面执行超时。`));
      }, 10_000);
      entry.pendingEvals.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: err => { clearTimeout(timer); reject(err); }
      });
      if (!this.send(entry, { type: 'eval', id, code })) {
        clearTimeout(timer);
        entry.pendingEvals.delete(id);
        reject(new Error(`无法向账号 ${accountId} 实例发送指令。`));
      }
    });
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

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all([...this.entries.keys()].map(id => this.stop(id)));
  }
}
