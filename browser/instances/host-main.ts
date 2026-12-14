import http from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createElectronWorkerSpawner, InstanceManager } from './manager.ts';
import type { Account, Profile } from '../shell/model.ts';
import type { Rect } from './protocol.ts';

type HostLaunchConfig = {
  dataRoot: string;
  proxyPort: number;
  workerEntryPath?: string;
  dispatchViaMain?: boolean;
  trustedCertPemPath?: string;
  trustedHosts?: string[];
  accounts: { accountId: Account; profile: Profile; initialUrl: string }[];
  controlPort?: number;
};

const rawConfig = process.env.CLAUDE_HOST_CONFIG_B64;
if (!rawConfig) {
  process.stderr.write('Missing CLAUDE_HOST_CONFIG_B64\n');
  process.exit(2);
}

const config = JSON.parse(Buffer.from(rawConfig, 'base64').toString('utf8')) as HostLaunchConfig;
const hostUserData = path.resolve(config.dataRoot, 'host-shell');
mkdirSync(hostUserData, { recursive: true });
app.setPath('userData', hostUserData);
app.setPath('sessionData', hostUserData);
app.enableSandbox();

const topBarHeight = 52;
let win: BrowserWindow | undefined;
let manager: InstanceManager | undefined;
let controlServer: http.Server | undefined;
let shuttingDown = false;

function computeContentBounds(): Rect | null {
  if (!win || win.isDestroyed()) return null;
  const b = win.getContentBounds();
  return {
    x: b.x,
    y: b.y + topBarHeight,
    width: Math.max(b.width, 200),
    height: Math.max(b.height - topBarHeight, 120)
  };
}

function hostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>Claude Browser · 双实例原型</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: "Segoe UI", system-ui, sans-serif; }
  body { background: #f7f4ef; color: #2b241f; height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  header { height: ${topBarHeight}px; background: #eee8df; border-bottom: 1px solid #d9d0c3; display: flex; align-items: center; gap: 10px; padding: 0 14px; }
  .brand { font-weight: 700; font-size: 13px; color: #a85532; margin-right: 6px; }
  button { border: 1px solid #cfc4b4; background: #fff; color: #2b241f; padding: 5px 12px; border-radius: 6px; cursor: pointer; font-size: 13px; }
  button.active { background: #b85c38; color: #fff; border-color: #b85c38; }
  button.danger { color: #9c2b23; border-color: #dfada9; }
  .meta { margin-left: auto; font-size: 12px; color: #675c53; }
  main { flex: 1; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 12px; padding: 24px; }
  .card { background: #fff; border: 1px solid #dfd6c8; border-radius: 10px; padding: 20px 24px; max-width: 520px; text-align: center; }
  .card h2 { font-size: 16px; margin-bottom: 8px; }
  .card p { font-size: 13px; color: #62584f; margin-bottom: 14px; }
</style>
</head>
<body>
  <header id="bar"></header>
  <main id="stage"></main>
  <script>
    const { ipcRenderer } = require('electron');
    function render(state) {
      const bar = document.getElementById('bar');
      const stage = document.getElementById('stage');
      bar.innerHTML = '<span class="brand">Dual-Instance Prototype</span>';
      for (const inst of state.instances) {
        const btn = document.createElement('button');
        btn.textContent = '账号 ' + inst.accountId + ' (' + inst.status + (inst.pid ? ' · PID ' + inst.pid : '') + ')';
        if (inst.accountId === state.active) btn.className = 'active';
        btn.onclick = () => ipcRenderer.invoke('host:activate', inst.accountId);
        bar.appendChild(btn);
      }
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = 'Host PID ' + state.hostPid;
      bar.appendChild(meta);

      const cur = state.instances.find(i => i.accountId === state.active);
      if (!cur) { stage.innerHTML = ''; return; }
      if (cur.status === 'crashed') {
        stage.innerHTML = '<div class="card"><h2>账号 ' + cur.accountId + ' 浏览器主进程已异常退出</h2>' +
          '<p>其他账号实例与协调壳不受影响。可从独立资料目录恢复该账号。</p>' +
          '<button id="restart-btn" class="active">重新启动账号 ' + cur.accountId + '</button></div>';
        document.getElementById('restart-btn').onclick = () => ipcRenderer.invoke('host:restart', cur.accountId);
      } else if (cur.status !== 'running') {
        stage.innerHTML = '<div class="card"><h2>正在启动账号 ' + cur.accountId + ' 独立实例…</h2>' +
          '<p>资料根目录：' + cur.userDataDir + '</p></div>';
      } else {
        stage.innerHTML = '';
      }
    }
    ipcRenderer.on('host:state', (_e, state) => render(state));
    ipcRenderer.invoke('host:state').then(render);
  </script>
</body>
</html>`;
}

function getHostState() {
  return {
    hostPid: process.pid,
    hostUserData,
    active: manager?.active ?? null,
    claudeLink: manager?.claudeLink ?? null,
    hostContentBounds: computeContentBounds(),
    instances: manager?.snapshots() ?? []
  };
}

function publishHostState(): void {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('host:state', getHostState());
}

async function startControlServer(port: number): Promise<void> {
  controlServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const respond = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/state') {
        respond(200, getHostState());
      } else if (url.pathname === '/activate') {
        const snap = await manager!.activate(body.accountId, { focus: body.focus !== false });
        respond(200, snap);
      } else if (url.pathname === '/restart') {
        const snap = await manager!.restart(body.accountId);
        respond(200, snap);
      } else if (url.pathname === '/stop') {
        await manager!.stop(body.accountId);
        respond(200, { ok: true });
      } else if (url.pathname === '/kill') {
        const killedPid = manager!.killForCrashTest(body.accountId);
        respond(200, { killedPid });
      } else if (url.pathname === '/eval') {
        const value = await manager!.evalInPage(body.accountId, body.code, body.tabId);
        respond(200, { value });
      } else if (url.pathname === '/open-tab') {
        const result = await manager!.openTab(body.accountId, body.tabId, body.url, body.activate);
        respond(200, result);
      } else if (url.pathname === '/select-tab') {
        manager!.selectTab(body.accountId, body.tabId);
        respond(200, { ok: true });
      } else if (url.pathname === '/close-tab') {
        manager!.closeTab(body.accountId, body.tabId);
        respond(200, { ok: true });
      } else if (url.pathname === '/read-env') {
        const reading = await manager!.readPageEnvironment(body.accountId, body.tabId);
        respond(200, { reading });
      } else if (url.pathname === '/resolve-claude-link') {
        const result = await manager!.resolveClaudeLink(body.id, body.targetAccount);
        respond(200, result);
      } else if (url.pathname === '/set-host-bounds') {
        win!.setBounds(body.bounds, false);
        const content = computeContentBounds();
        if (content) manager!.setContentBounds(content);
        respond(200, { hostBounds: win!.getBounds(), contentBounds: content });
      } else if (url.pathname === '/shutdown') {
        respond(200, { ok: true });
        void shutdownAll();
      } else {
        respond(404, { error: 'not found' });
      }
    } catch (err) {
      respond(500, { error: String(err) });
    }
  });
  await new Promise<void>(resolve => controlServer!.listen(port, '127.0.0.1', resolve));
}

async function shutdownAll(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  controlServer?.close();
  await manager?.shutdownAll();
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(0);
}

async function start(): Promise<void> {
  await app.whenReady();

  manager = new InstanceManager({
    dataRoot: config.dataRoot,
    proxyPort: config.proxyPort,
    accounts: config.accounts,
    spawnWorker: createElectronWorkerSpawner({
      electronExecutable: process.execPath,
      workerEntryPath: config.workerEntryPath,
      dispatchViaMain: config.dispatchViaMain,
      trustedCertPemPath: config.trustedCertPemPath,
      trustedHosts: config.trustedHosts
    }),
    onChange: publishHostState
  });

  win = new BrowserWindow({
    width: 1080,
    height: 740,
    minWidth: 640,
    minHeight: 420,
    show: true,
    backgroundColor: '#f7f4ef',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  ipcMain.handle('host:state', () => getHostState());
  ipcMain.handle('host:activate', (_e, id: Account) => manager!.activate(id));
  ipcMain.handle('host:restart', (_e, id: Account) => manager!.restart(id));

  const syncBounds = () => {
    const bounds = computeContentBounds();
    if (bounds) manager!.setContentBounds(bounds);
  };
  win.on('move', syncBounds);
  win.on('resize', syncBounds);
  win.on('minimize', () => manager!.setHostVisible(false));
  win.on('restore', () => {
    manager!.setHostVisible(true);
    syncBounds();
  });
  win.on('focus', () => manager!.syncVisibility(false));
  win.on('close', event => {
    if (shuttingDown) return;
    event.preventDefault();
    void shutdownAll();
  });

  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(hostHtml()));
  syncBounds();

  if (config.controlPort) {
    await startControlServer(config.controlPort);
  }
}

void start().catch(err => {
  process.stderr.write(String(err) + '\n');
  app.exit(1);
});
