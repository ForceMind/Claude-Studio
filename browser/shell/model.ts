import { sameDeviceFingerprint } from '../fingerprint.mjs';

export type DeviceFingerprint = {
  seed: string;
  hardwareConcurrency: number;
  deviceMemory: number;
  screenWidth: number;
  screenHeight: number;
  devicePixelRatio: number;
  webglVendor: string;
  webglRenderer: string;
  canvasNoise: boolean;
  audioNoise: boolean;
};

export const starterAccounts = ['A', 'B'] as const;
export type Account = string;
export type Profile = {
  language: string;
  zone: string;
  mail: string;
  name?: string;
  group?: string;
  proxyPort?: number | null;
  proxyUrl?: string | null;
  autoLocale?: boolean;
  matchedLocale?: PageEnvironment;
  restoreSession?: boolean;
  fingerprint?: { version: 1; localFontsOrigin: string | null; limitClientHints?: boolean; device?: DeviceFingerprint };
};

export function effectiveProxyPort(profile: Profile | undefined, sharedPort: number | null): number | null {
  return profile?.proxyPort ?? sharedPort;
}

export function effectiveProxyTarget(profile: Profile | undefined, sharedPort: number | null): number | string | null {
  if (profile?.proxyUrl) return profile.proxyUrl;
  return profile?.proxyPort ?? sharedPort;
}

export function redactProxyUrl(value: string | null | undefined): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value.trim().replace(/^socks5h:\/\//i, 'socks5://'));
    const hasAuth = Boolean(url.username || url.password);
    return `${url.protocol}//${hasAuth ? '***@' : ''}${url.hostname}:${url.port}`;
  } catch {
    return '***';
  }
}

// Resolve legacy settings without rewriting the user's profile on startup.
export function accountEnvironment(profile: Profile) {
  return {
    ...(profile.autoLocale && profile.matchedLocale ? profile.matchedLocale : { language: profile.language, zone: profile.zone }),
    localFontsOrigin: profile.fingerprint?.localFontsOrigin ?? null,
    limitClientHints: profile.fingerprint?.limitClientHints ?? false
  };
}

export function sameAccountEnvironment(a: Profile, b: Profile): boolean {
  const left = accountEnvironment(a);
  const right = accountEnvironment(b);
  const devA = a.fingerprint?.device;
  const devB = b.fingerprint?.device;
  const sameDevice = (!devA && !devB) || (!!devA && !!devB && sameDeviceFingerprint(devA, devB));
  return left.language === right.language && left.zone === right.zone &&
    left.localFontsOrigin === right.localFontsOrigin && left.limitClientHints === right.limitClientHints &&
    (a.proxyPort ?? null) === (b.proxyPort ?? null) && (a.proxyUrl ?? null) === (b.proxyUrl ?? null) && sameDevice;
}

export type SettingsPanelKind = 'settings' | 'add-account' | 'mailboxes' | null;
export type Mailbox = { name: string; address: string; url: string };
export type ClaudeLinkChoice = { id: string; source: Account };

export function profileName(id: Account, profile: Profile): string {
  return profile.name ?? '账户 ' + id;
}
export type Settings = {
  port: number | null;
  idleHibernateMinutes?: number;
  profiles: Record<Account, Profile>;
  mailboxes: Record<string, Mailbox>;
};
export const home = 'https://claude.ai/';
export const maxTabs = 48;
export const environmentWidth = 320;
export type Destination = 'claude' | 'mail';
export type Tab = { id: string; url: string; pinned: boolean; destination?: Destination; mailboxId?: string };
export type Workspace = { tabs: Tab[]; active: string; closed: Tab[] };
export type Bounds = { x?: number; y?: number; width: number; height: number; maximized: boolean };
export type Saved = { version: 1; workspaces: Record<Account, Workspace>; bounds: Bounds };
export type Page = {
  title?: string; url?: string; loading?: boolean; error?: string; back?: boolean; forward?: boolean;
};
export type PageEnvironment = { language: string; zone: string };
export type FontPermission = PermissionState | 'unavailable';
export type PageReading = PageEnvironment & { localFonts: FontPermission; clientHints?: 'available' | 'limited' | 'unavailable' };
export type ExitState =
  | { state: 'unmeasured' | 'checking' }
  | { state: 'failed'; checkedAt: number }
  | { state: 'checked'; address: string; checkedAt: number };
export type PageCheck =
  | { state: 'idle' | 'mailbox' | 'unavailable' | 'checking' }
  | { state: 'failed'; checkedAt: number }
  | { state: 'checked'; reading: PageReading; checkedAt: number };
export type RendererComparison = 'pending' | 'separate' | 'overlap' | 'mailbox';

export function compareInstanceRenderers(current: Account, snapshots: ReadonlyArray<{
  accountId: Account; status: string;
  tabs: ReadonlyArray<{ rendererPid: number | null; loading?: boolean; error?: string }>;
}>): RendererComparison {
  const frames: [Account, number][] = [];
  for (const item of snapshots) {
    if (item.status !== 'running' || item.accountId.startsWith('mailbox:')) continue;
    for (const tab of item.tabs) frames.push([item.accountId, tab.loading || tab.error ? 0 : tab.rendererPid ?? 0]);
  }
  return compareRenderers(current, frames);
}

export function compareRenderers(current: Account, frames: Iterable<readonly [Account, number]>): RendererComparison {
  const own = new Set<number>();
  const others = new Set<number>();
  let missing = false;
  for (const [id, pid] of frames) {
    if (!Number.isSafeInteger(pid) || pid <= 0) { missing = true; continue; }
    const local = id === current;
    if ((local ? others : own).has(pid)) return 'overlap';
    (local ? own : others).add(pid);
  }
  return !missing && own.size && others.size ? 'separate' : 'pending';
}

export type AccountEnvironment = {
  renderers: RendererComparison;
  processIsolation?: 'shared-browser' | 'isolated-instance';
  deviceFingerprint?: DeviceFingerprint;
  configured: PageEnvironment;
  application: 'pending' | 'failed' | 'applied' | 'mailbox';
  clientHintsScope?: 'page' | 'native';
  page: PageCheck;
  pageOrigin?: string;
  versions: { electron: string; chromium: string };
  status: ShellState['status'];
  exit: ExitState;
  localeRegion?: string;
  localePending?: boolean;
  hibernations?: number;
};
export function compareEnvironment(profile: Profile, env: AccountEnvironment) {
  const reading = env.page.state === 'checked' && env.application === 'applied' && env.status === 'online' ? env.page.reading : undefined;
  const permission = accountEnvironment(profile);
  const zone = (value: string) => new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  const allowFonts = !!permission.localFontsOrigin && permission.localFontsOrigin === env.pageOrigin;
  const matches = [
    reading ? reading.language === env.configured.language : undefined,
    reading ? zone(reading.zone) === zone(env.configured.zone) : undefined,
    reading && env.pageOrigin && ['granted', 'denied'].includes(reading.localFonts)
      ? (reading.localFonts === 'granted') === allowFonts : undefined,
    reading?.clientHints === 'available' || reading?.clientHints === 'limited'
      ? (reading.clientHints === 'limited') === permission.limitClientHints : undefined
  ];
  const verdict = matches.includes(false) ? '存在差异' : matches.every(Boolean) ? '网页一致' :
    reading ? '读数不全' : env.page.state === 'failed' ? '读取失败' :
    env.page.state === 'checking' ? '检测中' : '未检测';
  return { matches, verdict };
}

export type ShellState = {
  account: Account; tabs: (Tab & Page)[]; active: string; canRestore: boolean; settings: Settings;
  status: 'unset' | 'connecting' | 'offline' | 'online';
  panel: SettingsPanelKind; mailPicker: boolean; claudeLink?: ClaudeLinkChoice;
  fullscreen: boolean; notice?: string; environment?: AccountEnvironment;
};

export type Command =
  | { type: 'account'; id: Account }
  | { type: 'account-order'; id: Account; direction: -1 | 1 }
  | { type: 'account-clear' | 'account-remove'; id: Account }
  | { type: 'add-account' }
  | { type: 'create-account'; profile: Profile }
  | { type: 'settings' | 'environment'; open: boolean }
  | { type: 'check-exit'; id: Account; tabId: string }
  | { type: 'save'; id: Account; port: number; profile: Profile; idleHibernateMinutes?: number }
  | { type: 'export-backup' | 'export-diagnostics' }
  | { type: 'open'; destination: Destination }
  | { type: 'mail-picker' | 'mailboxes'; open: boolean }
  | { type: 'mailbox-add'; owner: Account; mailbox: Mailbox }
  | { type: 'mailbox-open'; owner: Account; id: string }
  | { type: 'claude-link'; id: string; target?: Account }
  | { type: 'new' | 'restore' | 'back' | 'forward' | 'reload' | 'force-reload' | 'stop' | 'fullscreen' | 'retry' }
  | { type: 'select' | 'close' | 'pin' | 'tab-menu'; id: string }
  | { type: 'move'; id: string; target: string }
  | { type: 'navigate'; url: string }
  | { type: 'menu'; menu: 'app' | 'accounts' | 'tabs'; x: number; y: number };

export type Bridge = {
  read(): Promise<ShellState>;
  detectProxy(): Promise<number | null>;
  markSettingsDirty(dirty: boolean): void;
  confirmSettingsDiscard(): Promise<boolean>;
  send(command: Command): Promise<string | undefined>;
  subscribe(listener: (state: ShellState) => void): () => void;
  onAddress(listener: () => void): () => void;
};

export function webURL(input: unknown): URL | undefined {
  if (typeof input !== 'string' || input.length > 8192) return;
  try {
    const url = new URL(input);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url;
  } catch {
    // An invalid address has no navigation target.
  }
}

export function linkedTabMode(disposition: string): 'foreground' | 'background' | undefined {
  if (disposition === 'foreground-tab') return 'foreground';
  if (disposition === 'background-tab') return 'background';
}

export function address(input: string): string | undefined {
  const value = input.trim();
  if (!value || /\s/.test(value)) return;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^/:]+:\d+(?:[/?#]|$)/.test(value))
    return webURL(value)?.href;
  return webURL('https://' + value)?.href;
}

export function restorableURL(input: unknown): string | undefined {
  const url = webURL(input);
  if (!url) return;
  if (/^(accounts|auth\d*|idmsa|login|oauth|sso)\./i.test(url.hostname) ||
      /(?:^|\/)(?:auth|authenticate|authorization|authorize|callback|signin|sign-in|login|logout|oauth2?|saml|sso|verify)(?:\/|$)/i.test(url.pathname))
    return;
  url.search = '';
  url.hash = '';
  return url.href;
}

export function languagesFor(language: string, system: string[]): string[] {
  const configured = language === 'system' ? system : [language];
  const values = configured.flatMap(value => {
    const [canonical] = Intl.getCanonicalLocales(value);
    return [canonical, new Intl.Locale(canonical).language];
  });
  return [...new Set(values)].slice(0, 10);
}

export function acceptLanguage(languages: string[]): string {
  return languages.map((language, index) => index ? language + ';q=' + (1 - index / 10).toFixed(1) : language).join(',');
}
