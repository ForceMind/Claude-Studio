// Real-process smoke test for the formal `dist-app/main.cjs` running in isolated-instance mode
// (CLAUDE_BROWSER_ISOLATED_INSTANCES=1). Verifies formal shell launches an isolated Account A
// browser main process via unified `main.cjs -> instance-worker.cjs` dispatch with its own userData root.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../../', import.meta.url));
const electronArg = process.argv.find(arg => arg.startsWith('--electron='));
const executable = electronArg ? electronArg.slice('--electron='.length) : electron;

const parent = path.join(root, '.prototype');
await mkdir(parent, { recursive: true });
const dataDir = await mkdtemp(path.join(parent, 'main-isolated-smoke-'));

let receivedReq = null;
let navigatedReq = false;
let popupReq = null;
let restartReq = null;
let resolveReq;
let resolveNav;
let resolvePopup;
let resolveRestart;
const gotReq = new Promise(resolve => { resolveReq = resolve; });
const gotNav = new Promise(resolve => { resolveNav = resolve; });
const gotPopup = new Promise(resolve => { resolvePopup = resolve; });
const gotRestart = new Promise(resolve => { resolveRestart = resolve; });
let phase = 'first';

const proxy = http.createServer((req, res) => {
  if (!receivedReq && req.url?.includes('isolated-shell.test/start')) {
    receivedReq = {
      url: req.url,
      acceptLanguage: req.headers['accept-language'] || '',
      elapsedMs: +(performance.now() - t0).toFixed(1)
    };
    resolveReq();
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': 'iso_a=persisted-val; Path=/; Max-Age=3600'
    });
    res.end('<!doctype html><title>Start</title><script>location.href = "/after-nav";</script>');
    return;
  }
  if (req.url?.includes('isolated-shell.test/after-nav')) {
    if (phase === 'first' && !navigatedReq) {
      navigatedReq = true;
      resolveNav();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Formal Shell Isolated Mode</title><h1>OK</h1><script>window.open("/popup", "_blank");</script>');
      return;
    }
    if (phase === 'restart' && !restartReq) {
      restartReq = {
        url: req.url,
        cookie: req.headers.cookie || '',
        acceptLanguage: req.headers['accept-language'] || ''
      };
      resolveRestart();
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Formal Shell Isolated Mode</title><h1>OK</h1>');
    return;
  }
  if (!popupReq && req.url?.includes('isolated-shell.test/popup')) {
    popupReq = {
      url: req.url,
      cookie: req.headers.cookie || '',
      acceptLanguage: req.headers['accept-language'] || ''
    };
    resolvePopup();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Popup OK</title><script>window.close();</script>');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Other</title>');
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const port = proxy.address().port;

const tabId = randomUUID();
await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({
  version: 3,
  port,
  profiles: {
    A: { name: '账号 A', language: 'ja-JP', zone: 'Asia/Tokyo', mail: '' },
    B: { name: '账号 B', language: 'en-US', zone: 'America/Los_Angeles', mail: '' }
  },
  mailboxes: {}
}));
await writeFile(path.join(dataDir, 'window-state.json'), JSON.stringify({
  version: 1,
  workspaces: {
    A: { tabs: [{ id: tabId, url: 'http://isolated-shell.test/start', pinned: false }], active: tabId, closed: [] },
    B: { tabs: [{ id: randomUUID(), url: 'http://isolated-shell.test/b', pinned: false }], active: '', closed: [] }
  },
  bounds: { width: 1080, height: 740, maximized: false }
}));

const t0 = performance.now();
const child = spawn(executable, [path.join(root, 'dist-app', 'main.cjs')], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    CLAUDE_BROWSER_DATA_DIR: dataDir,
    CLAUDE_BROWSER_ISOLATED_INSTANCES: '1'
  }
});

let stderr = '';
child.stderr.on('data', chunk => { stderr += chunk.toString(); });

let child2;
try {
  await Promise.race([
    Promise.all([gotReq, gotNav, gotPopup]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Formal shell isolated mode timed out')), 20_000))
  ]);
  assert.match(receivedReq.acceptLanguage, /^ja-JP/i, 'Account A isolated instance applies ja-JP Accept-Language');
  assert.match(popupReq.cookie, /iso_a=persisted-val/, 'Isolated native popup inherits Account A cookie');
  assert.match(popupReq.acceptLanguage, /^ja-JP/i, 'Isolated native popup inherits Account A Accept-Language');

  // Verify navigated URL is persisted back into window-state.json for restart recovery.
  let persistedUrl = '';
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const stateJson = JSON.parse(await readFile(path.join(dataDir, 'window-state.json'), 'utf8'));
      const savedTab = stateJson.workspaces?.A?.tabs?.find(t => t.id === tabId);
      if (savedTab?.url === 'http://isolated-shell.test/after-nav') {
        persistedUrl = savedTab.url;
        break;
      }
    } catch { /* wait for atomic rename */ }
    await new Promise(r => setTimeout(r, 80));
  }
  assert.equal(persistedUrl, 'http://isolated-shell.test/after-nav', 'Navigated URL in isolated instance is persisted to window-state.json');

  const receipt = JSON.parse(await readFile(path.join(dataDir, 'instances', 'A', 'migration-v1.json'), 'utf8'));
  assert.equal(receipt.version, 1);
  assert.equal(receipt.spaceKey, 'A');
  const partsA = await readdir(path.join(dataDir, 'instances', 'A', 'Partitions'));
  assert.deepEqual(partsA, ['account-a'], 'Formal shell created isolated userData root for Account A');

  // Wait briefly for Chromium's isolated worker to flush cookie store on disconnect, then restart.
  // First trigger a graceful window close via WM_CLOSE (taskkill without /F) so main.ts awaits shutdownAll().
  const killer = spawn('taskkill.exe', ['/PID', String(child.pid)], { stdio: 'ignore' });
  await new Promise(resolve => killer.once('exit', resolve));
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* exited */ }
      resolve();
    }, 6000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  await new Promise(r => setTimeout(r, 300));
  phase = 'restart';
  child2 = spawn(executable, [path.join(root, 'dist-app', 'main.cjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLAUDE_BROWSER_DATA_DIR: dataDir,
      CLAUDE_BROWSER_ISOLATED_INSTANCES: '1'
    }
  });
  child2.stderr.on('data', chunk => { stderr += chunk.toString(); });
  await Promise.race([
    gotRestart,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Formal shell isolated restart timed out')), 20_000))
  ]);
  assert.match(restartReq.cookie, /iso_a=persisted-val/, 'Restarted isolated instance retains Account A cookie');
  assert.match(restartReq.acceptLanguage, /^ja-JP/i, 'Restarted isolated instance retains Account A Accept-Language');

  console.log(JSON.stringify({
    engine: electronArg ? 'experimental-electron' : 'official-electron',
    formalShellPid: child.pid,
    restartedShellPid: child2.pid,
    firstRequestMs: receivedReq.elapsedMs,
    acceptLanguage: receivedReq.acceptLanguage,
    persistedUrl,
    popupCookieVerified: true,
    restartRestoredAfterNav: true,
    instanceAPartitions: partsA,
    migrationKind: receipt.kind
  }, null, 2));
} catch (error) {
  if (stderr) console.error('Formal shell stderr:\n' + stderr);
  throw error;
} finally {
  for (const proc of [child, child2]) {
    if (!proc) continue;
    try { proc.kill(); } catch { /* exited */ }
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 3000);
      proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  await new Promise(resolve => proxy.close(resolve));
  await rm(dataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {});
}
