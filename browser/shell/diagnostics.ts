import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { WebContents } from 'electron';
import { restorableURL, webURL } from './model.ts';
import type { InstanceSnapshot } from '../instances/protocol.ts';
import type { Profile, Settings } from './model.ts';

const linkEvents = [
  'mail-offered', 'mail-cancelled', 'mail-routed', 'link-tab', 'link-blocked',
  'auth-start', 'auth-redirect', 'auth-loaded', 'auth-failed',
  'popup-open', 'popup-redirect', 'popup-loaded', 'popup-failed', 'popup-closed'
] as const;
export type LinkEvent = typeof linkEvents[number];

type HistoryVault = {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
};
type LinkRow = { event: LinkEvent; owner: string; target?: string };

// Opt-in is represented by the encrypted journal itself. Account numbers are
// resolved at export, never persisted across reorders or reused for another ID.
export class LinkHistory {
  private rows: LinkRow[] = [];
  private disk?: { file: string; vault: HistoryVault; warn: () => void };
  private timer?: ReturnType<typeof setTimeout>;
  private salt: string = randomUUID();
  private enabled = false;
  get persistent() { return this.enabled; }
  private key(id: string) {
    return createHash('sha256').update(this.salt).update(id).digest('hex');
  }
  connect(root: string, vault: HistoryVault, ids: string[], warn: () => void) {
    const file = path.join(root, 'link-history.bin');
    this.disk = { file, vault, warn };
    if (!existsSync(file)) return;
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.size > 131072 || !vault.isEncryptionAvailable()) throw new Error();
      const data = JSON.parse(vault.decryptString(readFileSync(file)));
      if (data.version !== 1 || typeof data.salt !== 'string' || !/^[a-f0-9-]{36}$/.test(data.salt) ||
          !Array.isArray(data.rows) || data.rows.length > 100) throw new Error();
      this.salt = data.salt;
      const byKey = new Map(ids.map(id => [this.key(id), id]));
      this.rows = data.rows.flatMap((row: LinkRow) => {
        const owner = byKey.get(row.owner);
        const target = row.target === undefined ? undefined : byKey.get(row.target);
        if (!linkEvents.includes(row.event) || !owner || (row.target !== undefined && !target)) return [];
        return [{ event: row.event, owner, target }];
      });
      this.enabled = true;
      if (this.rows.length !== data.rows.length) this.flush();
    } catch {
      warn();
    }
  }
  setPersistent(value: boolean) {
    if (!this.disk) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!value) {
      try { rmSync(this.disk.file, { force: true }); }
      catch { this.disk.warn(); return; }
      this.rows = [];
      this.salt = randomUUID();
    }
    this.enabled = value;
    if (value) this.flush();
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.enabled || !this.disk) return;
    const { file, vault, warn } = this.disk;
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      if (!vault.isEncryptionAvailable()) throw new Error();
      const rows = this.rows.map(({ event, owner, target }) => ({
        event, owner: this.key(owner), target: target === undefined ? undefined : this.key(target)
      }));
      const bytes = vault.encryptString(JSON.stringify({ version: 1, salt: this.salt, rows }));
      writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, file);
    } catch {
      this.enabled = false;
      // A failed rewrite must not resurrect pre-clear records at restart.
      try { rmSync(temp, { force: true }); rmSync(file, { force: true }); } catch { /* report below */ }
      warn();
    }
  }
  record(event: LinkEvent, owner: string, target?: string) {
    if (!linkEvents.includes(event)) return;
    this.rows.push({ event, owner, target });
    if (this.rows.length > 100) this.rows.shift();
    if (this.enabled && !this.timer) {
      this.timer = setTimeout(() => this.flush(), 500);
      this.timer.unref();
    }
  }
  forget(id: string) {
    this.rows = this.rows.filter(row => row.owner !== id && row.target !== id);
    this.flush();
  }
  export(settings: Settings) {
    const ids = new Map(Object.keys(settings.profiles).map((id, i) => [id, i + 1]));
    return this.rows.flatMap(({ event, owner, target }) => {
      const source = ids.get(owner);
      const destination = target === undefined ? undefined : ids.get(target);
      if (!source || (target !== undefined && !destination)) return [];
      return [{ event, source, ...(destination ? { target: destination } : {}) }];
    });
  }
}

// Only classify navigation locally. A completed load says nothing about authentication success.
export function observeLinks(contents: WebContents, popup: boolean, emit: (event: LinkEvent) => void) {
  let auth = false;
  const start = (url: string) => {
    if (!popup && !auth && webURL(url) && !restorableURL(url)) {
      auth = true;
      emit('auth-start');
    }
  };
  if (popup) {
    emit('popup-open');
    contents.once('destroyed', () => emit('popup-closed'));
  }
  contents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) start(event.url);
  });
  contents.on('will-redirect', event => {
    if (!event.isMainFrame) return;
    start(event.url);
    if (popup || auth) emit(popup ? 'popup-redirect' : 'auth-redirect');
  });
  contents.on('did-navigate', (_event, url) => {
    start(url);
    if (popup || auth) emit(popup ? 'popup-loaded' : 'auth-loaded');
    auth = false;
  });
  contents.on('did-fail-load', (_event, code, _message, url, main) => {
    if (!main || code === -3) return;
    start(url);
    if (popup || auth) emit(popup ? 'popup-failed' : 'auth-failed');
    auth = false;
  });
}

// Do not serialize user text, origins, URLs, endpoints or stable identifiers.
// Only the type of connection is needed for troubleshooting.
function mode(profile: Profile, settings: Settings) {
  if (profile.proxyUrl) return profile.proxyUrl.startsWith('socks5:') ? 'socks5' : 'http';
  return profile.proxyPort ? 'local' : settings.port ? 'shared' : 'unset';
}

export function buildSanitizedBackup(settings: Settings, now = new Date()) {
  const groups = new Map<string, number>();
  const profiles = Object.values(settings.profiles).map((profile, index) => {
    if (profile.group && !groups.has(profile.group)) groups.set(profile.group, groups.size + 1);
    return {
      id: index + 1,
      group: profile.group ? groups.get(profile.group) : null,
      language: profile.language === 'system' ? 'system' : new Intl.Locale(profile.language).baseName,
      zone: profile.zone === 'system' ? 'system' : new Intl.DateTimeFormat('en', { timeZone: profile.zone }).resolvedOptions().timeZone,
      proxyMode: mode(profile, settings),
      autoLocale: !!profile.autoLocale,
      restoreSession: !!profile.restoreSession,
      localFontsRestricted: !profile.fingerprint?.localFontsOrigin,
      limitClientHints: !!profile.fingerprint?.limitClientHints
    };
  });
  return {
    schema: 2, exportedAt: now.toISOString(),
    note: '匿名配置摘要。保留设置选项与分组关系，省略名称、地址、凭据及设备标识，不能恢复登录。',
    idleHibernateMinutes: settings.idleHibernateMinutes ?? 30,
    profiles, mailboxCount: Object.keys(settings.mailboxes).length
  };
}

export function buildDiagnosticsReport(options: {
  appVersion: string;
  electronVersion: string;
  chromiumVersion: string;
  platform: string;
  arch: string;
  isolatedInstances: boolean;
  settings: Settings;
  snapshots?: InstanceSnapshot[];
  links?: LinkHistory;
  now?: Date;
}) {
  const { appVersion, electronVersion, chromiumVersion, platform, arch, isolatedInstances, settings, snapshots = [] } = options;
  const byId = new Map(snapshots.map(item => [item.accountId, item]));
  const accounts = Object.entries(settings.profiles).map(([id, profile], index) => {
    const snap = byId.get(id);
    return {
      id: index + 1,
      proxyMode: mode(profile, settings),
      limitClientHints: Boolean(profile.fingerprint?.limitClientHints),
      localFontsRestricted: !profile.fingerprint?.localFontsOrigin,
      instance: snap ? {
        status: snap.status,
        proxyOnline: snap.proxyOnline ?? null,
        tabs: snap.tabs.length,
        clientHintsScope: snap.clientHintsScope ?? null,
        restarts: snap.restarts,
        hibernations: snap.hibernations ?? 0
      } : null
    };
  });
  return {
    schema: 2,
    generatedAt: (options.now ?? new Date()).toISOString(),
    note: '脱敏诊断报告：不包含账号邮箱、Cookie、浏览历史、代理凭据或本机绝对路径。',
    runtime: {
      appVersion,
      electronVersion,
      chromiumVersion,
      platform,
      arch,
      processIsolation: isolatedInstances ? 'isolated-instance' : 'shared-browser',
      idleHibernateMinutes: settings.idleHibernateMinutes ?? 30
    },
    counts: {
      accounts: accounts.length,
      mailboxes: Object.keys(settings.mailboxes).length,
      groups: new Set(Object.values(settings.profiles).map(p => p.group).filter(Boolean)).size
    },
    linkEvents: options.links?.export(settings) ?? [],
    accounts
  };
}
