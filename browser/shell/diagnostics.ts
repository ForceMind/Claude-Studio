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

// Session-only, bounded. Resolve IDs only at export, after any reorder or removal.
export class LinkHistory {
  private rows: { event: LinkEvent; owner: string; target?: string }[] = [];
  record(event: LinkEvent, owner: string, target?: string) {
    if (!linkEvents.includes(event)) return;
    this.rows.push({ event, owner, target });
    if (this.rows.length > 100) this.rows.shift();
  }
  forget(id: string) {
    this.rows = this.rows.filter(row => row.owner !== id && row.target !== id);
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
