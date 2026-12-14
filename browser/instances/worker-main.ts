import { X509Certificate } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import { AccountNetwork } from '../shell/network.ts';
import type { HostToWorkerMessage, InstanceLaunchConfig, Rect, WorkerToHostMessage } from './protocol.ts';

const rawConfig = process.env.CLAUDE_INSTANCE_CONFIG_B64;
if (!rawConfig) {
  process.stderr.write('Missing CLAUDE_INSTANCE_CONFIG_B64\n');
  process.exit(2);
}

const config = JSON.parse(Buffer.from(rawConfig, 'base64').toString('utf8')) as InstanceLaunchConfig;

// Every account instance owns an isolated Chromium userData/sessionData root.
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

function sendToHost(message: WorkerToHostMessage): void {
  if (typeof process.send === 'function' && process.connected) {
    process.send(message);
  }
}

let win: BrowserWindow | undefined;
let network: AccountNetwork | undefined;
let lastBounds: Rect | null = null;
let closing = false;

function currentRendererPid(): number | null {
  if (!win || win.isDestroyed()) return null;
  const pid = win.webContents.getOSProcessId();
  return pid > 0 ? pid : null;
}

function publishState(): void {
  if (!win || win.isDestroyed()) return;
  sendToHost({
    type: 'state',
    url: win.webContents.getURL() || config.initialUrl,
    title: win.webContents.getTitle(),
    rendererPid: currentRendererPid(),
    visible: win.isVisible(),
    bounds: win.isVisible() ? win.getBounds() : lastBounds
  });
}

async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    await network?.flushStorage();
  } catch { /* best-effort flush */ }
  network?.close();
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(0);
}

async function start(): Promise<void> {
  await app.whenReady();

  // Block defaultSession network egress just like the production shell.
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true })
  );

  network = new AccountNetwork(() => {});
  const space = await network.connect(config.accountId, config.proxyPort, config.profile);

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
    webPreferences: network.webPreferences(space)
  });

  const emptyPage = path.join(__dirname, 'profile-empty.html');
  const prepared = await network.prepare(win.webContents, space, emptyPage);
  if (!prepared) {
    throw new Error('无法初始化实例网页环境。');
  }

  win.webContents.on('did-navigate', publishState);
  win.webContents.on('did-navigate-in-page', publishState);
  win.webContents.on('did-finish-load', publishState);
  win.webContents.on('page-title-updated', publishState);
  win.on('focus', () => sendToHost({ type: 'focused' }));

  process.on('message', async (raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !win || win.isDestroyed()) return;
    const msg = raw as HostToWorkerMessage;
    if (msg.type === 'show') {
      lastBounds = { ...msg.bounds };
      win.setBounds(msg.bounds, false);
      if (msg.focus) {
        win.show();
        win.focus();
      } else {
        win.showInactive();
      }
      win.moveTop();
      publishState();
    } else if (msg.type === 'hide') {
      if (win.isVisible()) win.hide();
      void network?.flushStorage().catch(() => {});
      publishState();
    } else if (msg.type === 'set-bounds') {
      lastBounds = { ...msg.bounds };
      win.setBounds(msg.bounds, false);
      publishState();
    } else if (msg.type === 'navigate') {
      await win.loadURL(msg.url).catch(err => sendToHost({ type: 'error', message: String(err) }));
    } else if (msg.type === 'focus') {
      if (win.isVisible()) {
        win.moveTop();
        win.focus();
      }
    } else if (msg.type === 'eval') {
      try {
        const value = await win.webContents.executeJavaScript(msg.code, true);
        sendToHost({ type: 'eval-result', id: msg.id, ok: true, value });
      } catch (err) {
        sendToHost({ type: 'eval-result', id: msg.id, ok: false, error: String(err) });
      }
    } else if (msg.type === 'shutdown') {
      await shutdown();
    }
  });

  process.on('disconnect', () => {
    void shutdown();
  });

  await win.loadURL(config.initialUrl);

  sendToHost({
    type: 'ready',
    accountId: config.accountId,
    browserPid: process.pid,
    rendererPid: currentRendererPid(),
    userDataDir: config.userDataDir,
    url: win.webContents.getURL(),
    title: win.webContents.getTitle(),
    visible: win.isVisible(),
    bounds: lastBounds
  });
}

void start().catch(err => {
  sendToHost({ type: 'error', message: String(err) });
  process.stderr.write(String(err) + '\n');
  app.exit(1);
});
