import { existsSync } from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { app, session } from 'electron';
import type { FromPartitionOptions, Session, WebContents, WebPreferences } from 'electron';
import { startRelay } from '../relay.mjs';
import { buildFingerprintInitScript, buildWorkerFingerprintScript, deriveHardwareProfile, resolveDeviceFingerprint } from '../fingerprint.mjs';
import { acceptLanguage, languagesFor } from './model';
import { restrictDetailedClientHints } from './permissions-policy';
import { ExitChecks, probeExit } from './environment';
import { isClaudeSite, isMailboxSpace, partitionForSpace, transferableClaudeURL } from './mailbox-route';
import type { Account, DeviceFingerprint, Profile, ShellState } from './model';

type Relay = Awaited<ReturnType<typeof startRelay>>;
type AgentMetadata = Record<string, unknown> & { uaFullVersion?: string };
type AccountSession = Session & { setRestrictHighEntropyUserAgentHints?(restricted: boolean): Promise<void> };
type Space = {
  accountId: Account;
  session: AccountSession;
  relay: Relay;
  profile: Profile;
  languages: string[];
  deviceFingerprint?: DeviceFingerprint;
  agent?: AgentMetadata;
};
type LinkRequest = (url: string) => void;
type Connection = { status: ShellState['status']; pending: Promise<Space>; space?: Space };
const webFilters = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
const detailedClientHintHeaders = new Set(['sec-ch-ua-arch', 'sec-ch-ua-bitness', 'sec-ch-ua-platform-version']);

// Chromium may map a browser UI locale to a language-only resource pack.
// Keep the exact page language, timezone, and account environment for child frames and workers.
async function localizeChildren(contents: WebContents, space: Space, nativePopup = false): Promise<void> {
  const { profile, languages, deviceFingerprint } = space;
  const applyDevice = !nativePopup && Boolean(deviceFingerprint);
  if (profile.language === 'system' && profile.zone === 'system' && !applyDevice) return;
  const client = contents.debugger;
  const workerKinds = applyDevice ? new Set(['worker', 'shared_worker', 'service_worker']) : new Set(['worker']);
  const attach = {
    autoAttach: true, flatten: true, waitForDebuggerOnStart: false,
    filter: [
      { type: 'iframe' },
      { type: 'worker' },
      ...(applyDevice ? [{ type: 'shared_worker' }, { type: 'service_worker' }] : []),
      { exclude: true }
    ]
  };
  const attachedShared = new Set<string>();
  let ownContextId: string | undefined;

  const configureTarget = (session: string, kind: string) => {
    const send = async (name: string, args: object) => client.sendCommand(name, args, session);
    const pending = [];
    if ((kind === 'iframe' || kind === 'worker') && profile.language !== 'system') {
      pending.push(send('Emulation.setUserAgentOverride', { userAgent: '', acceptLanguage: languages.join(',') }));
    }
    if (kind === 'iframe' && profile.zone !== 'system') {
      pending.push(send('Emulation.setTimezoneOverride', { timezoneId: profile.zone }));
    }
    if (applyDevice && deviceFingerprint) {
      const primaryLang = languages[0] || 'en-US';
      pending.push(send('Emulation.setHardwareConcurrencyOverride', {
        hardwareConcurrency: deviceFingerprint.hardwareConcurrency
      }));
      if (kind === 'iframe') {
        pending.push(send('Page.enable', {}));
        pending.push(send('Page.addScriptToEvaluateOnNewDocument', {
          source: buildFingerprintInitScript(deviceFingerprint, { language: primaryLang })
        }));
      } else {
        pending.push(send('Runtime.evaluate', {
          expression: buildWorkerFingerprintScript(deviceFingerprint, { language: primaryLang })
        }));
      }
    }
    if (kind === 'iframe') pending.push(send('Target.setAutoAttach', attach));
    // Never suspend navigation or worker startup to configure a child frame.
    void Promise.allSettled(pending).then(results => {
      if (!contents.isDestroyed() && results.some(result => result.status === 'rejected')) {
        console.warn('Child locale was not fully applied');
      }
    });
  };

  const attachSharedWorker = (targetInfo?: { type?: string; targetId?: string; browserContextId?: string }) => {
    if (!applyDevice || !ownContextId || targetInfo?.type !== 'shared_worker' ||
        targetInfo.browserContextId !== ownContextId || !targetInfo.targetId ||
        attachedShared.has(targetInfo.targetId)) return;
    const targetId = targetInfo.targetId;
    attachedShared.add(targetId);
    void client.sendCommand('Target.attachToTarget', { targetId, flatten: true }).then(
      (res: { sessionId?: string } | undefined) => {
        if (res?.sessionId && !contents.isDestroyed()) configureTarget(res.sessionId, 'shared_worker');
      },
      () => { attachedShared.delete(targetId); }
    );
  };

  const onMessage = (_event: unknown, method: string, params: {
    targetInfo?: { type: string; targetId?: string; browserContextId?: string };
    targetId?: string;
    sessionId?: string;
  }) => {
    if (method === 'Target.targetCreated') {
      attachSharedWorker(params.targetInfo);
      return;
    }
    if (method === 'Target.targetDestroyed' && params.targetId) {
      attachedShared.delete(params.targetId);
      return;
    }
    const kind = params.targetInfo?.type;
    if (method !== 'Target.attachedToTarget' || !params.sessionId || (!kind || (kind !== 'iframe' && !workerKinds.has(kind)))) return;
    configureTarget(params.sessionId, kind);
  };
  client.on('message', onMessage);
  const cleanup = () => client.removeListener('message', onMessage);
  contents.once('destroyed', cleanup);
  try {
    await client.sendCommand('Target.setAutoAttach', attach);
    if (applyDevice) {
      const info = await client.sendCommand('Target.getTargetInfo', {}).catch(() => undefined) as {
        targetInfo?: { browserContextId?: string };
      } | undefined;
      ownContextId = info?.targetInfo?.browserContextId;
      if (ownContextId) {
        await client.sendCommand('Target.setDiscoverTargets', {
          discover: true,
          filter: [{ type: 'shared_worker' }, { exclude: true }]
        }).catch(() => {});
      }
    }
  } catch {
    cleanup();
    throw new Error('Child locale setup failed');
  }
}

export const securePreferences: WebPreferences = {
  sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
  webSecurity: true, allowRunningInsecureContent: false, devTools: false
};

function restrictClientHints(id: Account, profile?: Profile): boolean {
  return !isMailboxSpace(id) && profile?.fingerprint?.limitClientHints === true;
}

// Claims persist for the lifetime of the Electron session, including reconnects and cleanup.
const sessionOwners = new WeakMap<Session, Account>();

export function openAccountSession(id: Account, profile?: Profile, partition = partitionForSpace(id)): AccountSession {
  const current = resolvePartition(id, profile, partition);
  const owner = sessionOwners.get(current);
  if (current === session.defaultSession || (owner !== undefined && owner !== id)) {
    throw new Error('账号会话归属冲突，已阻止使用该会话。');
  }
  sessionOwners.set(current, id);
  return current;
}

function resolvePartition(id: Account, profile: Profile | undefined, partition: string): AccountSession {
  const candidate = session.defaultSession as AccountSession | undefined;
  if (typeof candidate?.setRestrictHighEntropyUserAgentHints !== 'function') {
    return session.fromPartition(partition);
  }
  // Electron only reads the cache option when supplied. Preserve its default.
  const options: Partial<FromPartitionOptions> & { restrictHighEntropyUserAgentHints: boolean } = {
    restrictHighEntropyUserAgentHints: restrictClientHints(id, profile)
  };
  return session.fromPartition(partition, options as FromPartitionOptions);
}

export class AccountNetwork {
  private entries = new Map<Account, Connection>();
  private sessions = new Map<Account, AccountSession>();
  private mainFrames = new Map<number, { contents: WebContents; space: Space; ready?: Promise<boolean>; requestLink?: LinkRequest }>();

  readonly exits: ExitChecks;

  constructor(private changed: () => void, private readonly partition = partitionForSpace) {
    this.exits = new ExitChecks(changed);
  }

  status(id: Account, target: number | string | null): ShellState['status'] {
    if (!target) return 'unset';
    const entry = this.entries.get(id);
    if (entry?.space) return entry.space.relay.online ? 'online' : 'offline';
    return entry?.status ?? 'connecting';
  }

  canReuse(id: Account, space: Space): boolean {
    return this.entries.get(id)?.space === space && space.relay.online;
  }

  connect(id: Account, target: number | string, profile: Profile): Promise<Space> {
    const existing = this.entries.get(id);
    if (existing && existing.status !== 'offline') return existing.pending;
    const pending = this.configure(id, target, profile);
    const entry: Connection = { status: 'connecting', pending };
    this.entries.set(id, entry);
    void pending.then(space => {
      entry.space = space;
      entry.status = 'online';
      this.changed();
    }, () => {
      entry.status = 'offline';
      this.changed();
    });
    return pending;
  }

  private async configure(id: Account, target: number | string, profile: Profile): Promise<Space> {
    const relay = await startRelay(target, online => {
      if (this.entries.get(id)?.space?.relay !== relay) return;
      if (!online) this.exits.invalidate(id);
      this.changed();
    });
    try {
      const configured = this.sessions.get(id);
      const accountSession = configured ?? openAccountSession(id, profile, this.partition(id));
      const languages = languagesFor(profile.language, app.getPreferredSystemLanguages());
      const header = acceptLanguage(languages);
      const limitClientHints = restrictClientHints(id, profile);
      const deviceFingerprint = isMailboxSpace(id) ? undefined : resolveDeviceFingerprint(id, profile);
      const hwPlatformVersion = deviceFingerprint ? deriveHardwareProfile(deviceFingerprint, languages[0] || 'en-US').platformVersion : undefined;
      accountSession.setUserAgent(accountSession.getUserAgent(), languages.join(','));
      accountSession.webRequest.onBeforeSendHeaders(webFilters, (details, callback) => {
        const requestHeaders = { ...details.requestHeaders };
        for (const key of Object.keys(requestHeaders)) {
          const name = key.toLowerCase();
          if (name === 'accept-language' || (limitClientHints && detailedClientHintHeaders.has(name))) {
            delete requestHeaders[key];
          } else if (!limitClientHints && hwPlatformVersion && name === 'sec-ch-ua-platform-version') {
            requestHeaders[key] = `"${hwPlatformVersion}"`;
          }
        }
        requestHeaders['Accept-Language'] = header;
        callback({ requestHeaders });
      });
      if (!configured) {
        const allowsFonts = (contents: WebContents | null, isMainFrame: boolean, url: string) => {
          if (!contents || contents.isDestroyed() || !isMainFrame || isMailboxSpace(id)) return false;
          const active = this.entries.get(id)?.space;
          const origin = active?.profile.fingerprint?.localFontsOrigin;
          if (!origin || !active?.relay.online || this.mainFrames.get(contents.id)?.space !== active) return false;
          return URL.canParse(url) && new URL(url).origin === origin;
        };
        accountSession.setPermissionCheckHandler((contents, permission, origin, details) =>
          permission === 'clipboard-sanitized-write' ||
          (permission === 'local-fonts' && allowsFonts(contents, details.isMainFrame, origin)));
        accountSession.setPermissionRequestHandler((contents, permission, callback, details) => {
          callback(permission === 'clipboard-sanitized-write' ||
            (permission === 'local-fonts' && allowsFonts(contents, details.isMainFrame, details.requestingUrl)));
        });
        accountSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
        accountSession.setDevicePermissionHandler(() => false);
        accountSession.on('will-download', event => event.preventDefault());
        accountSession.webRequest.onBeforeRequest(webFilters, (details, callback) => {
          const activeSpace = this.entries.get(id)?.space;
          if (isMailboxSpace(id) && isClaudeSite(details.url)) {
            const contentsId = details.webContentsId ?? details.webContents?.id;
            const frame = contentsId === undefined ? undefined : this.mainFrames.get(contentsId);
            const registeredMainFrame = details.resourceType === 'mainFrame' && frame && frame.space === activeSpace &&
              !frame.contents.isDestroyed() ? frame : undefined;
            const target = registeredMainFrame && activeSpace?.relay.online && details.method === 'GET' &&
              !details.uploadData?.length && transferableClaudeURL(details.url);
            // Cancel the navigation in Chromium before rejecting the request to preserve the source document.
            try { registeredMainFrame?.contents.stop(); }
            catch { /* The frame can close while the request is being intercepted. */ }
            finally { callback({ cancel: true }); }
            if (target) registeredMainFrame?.requestLink?.(target);
            return;
          }
          if (!activeSpace?.relay.online) {
            callback({ cancel: true });
            return;
          }
          if (details.resourceType !== 'mainFrame') {
            callback({});
            return;
          }
          const contentsId = details.webContentsId ?? details.webContents?.id;
          const frame = contentsId === undefined ? undefined : this.mainFrames.get(contentsId);
          if (frame?.space !== activeSpace) {
            callback({ cancel: true });
            return;
          }
          if (!frame.ready) {
            callback({});
            return;
          }
          void frame.ready.then(ok => callback({ cancel: !ok || this.entries.get(id)?.space !== activeSpace ||
            !activeSpace.relay.online || this.mainFrames.get(contentsId!) !== frame }));
        });
        this.sessions.set(id, accountSession);
      }
      if (limitClientHints) {
        accountSession.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
          callback({ responseHeaders: restrictDetailedClientHints(details.responseHeaders ?? {}) });
        });
      } else {
        accountSession.webRequest.onHeadersReceived(null);
      }
      await accountSession.setProxy({
        mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + relay.port, proxyBypassRules: '<-loopback>'
      });
      await accountSession.closeAllConnections();
      await this.applyNativeClientHints(id, profile);
      return { accountId: id, session: accountSession, relay, profile, languages, deviceFingerprint };
    } catch (error) {
      relay.close();
      throw error;
    }
  }

  webPreferences(space: Space): WebPreferences {
    const explicit = space.profile.language;
    const additionalArguments = explicit === 'system' ? [] : ['--lang=' + explicit];
    let preload: string | undefined;
    if (space.deviceFingerprint) {
      const candidate = path.join(__dirname, 'page-preload.cjs');
      if (existsSync(candidate)) {
        preload = candidate;
        additionalArguments.push(
          '--cb-device-fp=' + Buffer.from(JSON.stringify(space.deviceFingerprint), 'utf8').toString('base64'),
          '--cb-device-lang=' + (space.languages[0] || 'en-US')
        );
      }
    }
    return {
      ...securePreferences, session: space.session,
      ...(preload ? { preload } : {}),
      additionalArguments
    };
  }

  private registerFrame(contents: WebContents, space: Space, ready?: Promise<boolean>, requestLink?: LinkRequest): void {
    const id = contents.id;
    this.mainFrames.set(id, { contents, space, ready, requestLink });
    contents.once('destroyed', () => this.mainFrames.delete(id));
  }

  prepare(contents: WebContents, space: Space, bootstrap: string, requestLink?: LinkRequest): Promise<boolean> {
    if (contents.session !== space.session) {
      contents.stop();
      return Promise.resolve(false);
    }
    const ready = this.applyEnvironment(contents, space, bootstrap).then(failure => !failure);
    this.registerFrame(contents, space, ready, requestLink);
    return ready;
  }

  preparePopup(contents: WebContents, space: Space, requestLink?: LinkRequest): Promise<string | undefined> {
    if (contents.session !== space.session) {
      contents.stop();
      return Promise.resolve('账号会话不匹配');
    }
    try {
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    } catch {
      contents.stop();
      return Promise.resolve('应用网络策略失败');
    }
    // Native navigation can be required for the renderer to acknowledge CDP commands.
    // Register the account's proxy route synchronously, then start CDP after handing back the guest.
    this.registerFrame(contents, space, undefined, requestLink);
    return nextTurn().then(() => this.applyEnvironment(contents, space));
  }

  private async applyEnvironment(contents: WebContents, space: Space, bootstrap?: string): Promise<string | undefined> {
    let step = bootstrap ? '启动网页进程' : '连接网页进程';
    const nativeClientHints = typeof space.session.setRestrictHighEntropyUserAgentHints === 'function';
    async function configure(): Promise<void> {
      if (bootstrap) {
        await contents.loadFile(bootstrap);
        if (!nativeClientHints) {
          space.agent ??= await contents.executeJavaScript(
            'navigator.userAgentData?.getHighEntropyValues([' +
            '"architecture","bitness","model","platformVersion","uaFullVersion","fullVersionList","wow64"])'
          ) as AgentMetadata | undefined;
        }
        contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      }
      step = '连接网页进程';
      if (contents.isDestroyed()) throw new Error('Web contents closed');
      contents.debugger.attach('1.3');
      step = '应用网页语言';
      const { uaFullVersion, ...metadata } = space.agent ?? {};
      await contents.debugger.sendCommand('Emulation.setUserAgentOverride', {
        // An empty override keeps the native User-Agent and client hints while setting the language.
        userAgent: nativeClientHints ? '' : contents.getUserAgent(),
        acceptLanguage: space.languages.join(','),
        ...(space.agent ? { userAgentMetadata: { ...metadata, fullVersion: uaFullVersion } } : {})
      });
      if (space.profile.zone !== 'system') {
        step = '应用网页时区';
        await contents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId: space.profile.zone });
      }
      if (space.deviceFingerprint) {
        step = '应用设备指纹';
        // Native popups navigate before setup completes. Keep Chromium's CPU value
        // throughout their lifetime, including documents created after a redirect.
        const nativePopup = bootstrap === undefined;
        if (!nativePopup) {
          await contents.debugger.sendCommand('Emulation.setHardwareConcurrencyOverride', {
            hardwareConcurrency: space.deviceFingerprint.hardwareConcurrency
          }).catch(() => {});
        }
        await contents.debugger.sendCommand('Page.enable').catch(() => {});
        await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
          source: buildFingerprintInitScript(space.deviceFingerprint, {
            nativeCpu: nativePopup,
            language: space.languages[0] || 'en-US'
          })
        });
      }
      // Register child locales after the parent preferences, without interleaving
      // a cross-process round trip with a native popup's initial navigation.
      step = '应用子页面语言和时区';
      await localizeChildren(contents, space, bootstrap === undefined);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        configure().then(() => undefined, () => step + '失败'),
        new Promise<string>(resolve => {
          timer = setTimeout(() => resolve(step + '超时'), 8000);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  checkExit(id: Account): void {
    const space = this.entries.get(id)?.space;
    if (!space?.relay.online) throw new Error('本地代理连通后才能检测出口。');
    void this.exits.check(id, signal => probeExit(space.session, space.relay.port, signal));
  }

  async disconnect(id: Account): Promise<void> {
    this.exits.invalidate(id);
    const entry = this.entries.get(id);
    this.entries.delete(id);
    if (!entry) return;
    const space = await entry.pending.catch(() => undefined);
    space?.relay.close();
    await space?.session.closeAllConnections().catch(() => undefined);
  }

  async applyNativeClientHints(id: Account, profile: Profile): Promise<void> {
    const configured = this.sessions.get(id);
    if (isMailboxSpace(id) || !configured?.setRestrictHighEntropyUserAgentHints) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native client hints update timed out')), 5000);
      });
      await Promise.race([configured.setRestrictHighEntropyUserAgentHints(restrictClientHints(id, profile)), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async clearAccountData(id: Account, profile: Profile): Promise<void> {
    await this.disconnect(id);
    const accountSession = this.sessions.get(id) ?? openAccountSession(id, profile, this.partition(id));
    await accountSession.closeAllConnections();
    await accountSession.clearData();
    await accountSession.clearAuthCache();
  }

  async flushStorage(): Promise<void> {
    await Promise.all([...this.sessions.values()].map(async accountSession => {
      accountSession.flushStorageData();
      await accountSession.cookies.flushStore();
    }));
  }

  close(): void {
    for (const [id, entry] of this.entries) {
      this.exits.invalidate(id);
      entry.space?.relay.close();
      if (!entry.space) void entry.pending.then(space => space.relay.close(), () => {});
    }
    this.entries.clear();
  }
}
