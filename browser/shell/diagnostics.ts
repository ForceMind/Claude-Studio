import { resolveDeviceFingerprint, shortGpuName } from '../fingerprint.mjs';
import type { InstanceSnapshot } from '../instances/protocol.ts';
import { redactProxyUrl } from './model.ts';
import type { Settings } from './model.ts';

export type SanitizedBackup = {
  schema: 1;
  exportedAt: string;
  note: string;
  port: number | null;
  idleHibernateMinutes: number;
  profiles: Record<string, {
    name?: string;
    group?: string;
    language: string;
    zone: string;
    mail: string;
    proxyPort?: number | null;
    proxyUrlRedacted?: string;
    autoLocale?: boolean;
    restoreSession?: boolean;
    fingerprint?: Settings['profiles'][string]['fingerprint'];
  }>;
  mailboxes: Record<string, { name: string; url: string }>;
};

export function buildSanitizedBackup(settings: Settings, now = new Date()): SanitizedBackup {
  const profiles: SanitizedBackup['profiles'] = {};
  for (const [id, profile] of Object.entries(settings.profiles)) {
    profiles[id] = {
      ...(profile.name ? { name: profile.name } : {}),
      ...(profile.group ? { group: profile.group } : {}),
      language: profile.language,
      zone: profile.zone,
      mail: profile.mail,
      ...(profile.proxyPort ? { proxyPort: profile.proxyPort } : {}),
      ...(profile.proxyUrl ? { proxyUrlRedacted: redactProxyUrl(profile.proxyUrl) } : {}),
      ...(profile.autoLocale ? { autoLocale: true } : {}),
      ...(profile.restoreSession ? { restoreSession: true } : {}),
      ...(profile.fingerprint ? { fingerprint: structuredClone(profile.fingerprint) } : {})
    };
  }
  const mailboxes: SanitizedBackup['mailboxes'] = {};
  for (const [id, mailbox] of Object.entries(settings.mailboxes)) {
    mailboxes[id] = { name: mailbox.name, url: mailbox.url };
  }
  return {
    schema: 1,
    exportedAt: now.toISOString(),
    note: '脱敏配置备份：已移除代理账号密码、邮箱地址、Cookie 与登录凭据。',
    port: settings.port,
    idleHibernateMinutes: settings.idleHibernateMinutes ?? 30,
    profiles,
    mailboxes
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
  now?: Date;
}) {
  const { appVersion, electronVersion, chromiumVersion, platform, arch, isolatedInstances, settings, snapshots = [] } = options;
  const byId = new Map(snapshots.map(item => [item.accountId, item]));
  const groups = new Map<string, number>();
  const accounts = Object.entries(settings.profiles).map(([id, profile]) => {
    const group = profile.group || '未分组';
    groups.set(group, (groups.get(group) ?? 0) + 1);
    const snap = byId.get(id);
    const fp = resolveDeviceFingerprint(id, profile);
    return {
      id: id.length > 8 ? id.slice(0, 8) + '…' : id,
      group,
      language: profile.language,
      zone: profile.zone,
      autoLocale: Boolean(profile.autoLocale),
      restoreSession: Boolean(profile.restoreSession),
      proxyMode: profile.proxyUrl ? redactProxyUrl(profile.proxyUrl) :
        profile.proxyPort ? `127.0.0.1:${profile.proxyPort}` :
        settings.port ? `shared:${settings.port}` : 'unset',
      fingerprintSummary: `${fp.seed.slice(0, 8)} / ${shortGpuName(fp.webglRenderer)} / ${fp.hardwareConcurrency}c-${fp.deviceMemory}g / ${fp.screenWidth}x${fp.screenHeight}@${fp.devicePixelRatio}x`,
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
    schema: 1,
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
      groups: Object.fromEntries(groups)
    },
    accounts
  };
}
