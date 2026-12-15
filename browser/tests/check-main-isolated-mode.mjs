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
let resolveReq;
let resolveNav;
const gotReq = new Promise(resolve => { resolveReq = resolve; });
const gotNav = new Promise(resolve => { resolveNav = resolve; });

const proxy = http.createServer((req, res) => {
  if (!receivedReq && req.url?.includes('isolated-shell.test/start')) {
    receivedReq = {
      url: req.url,
      acceptLanguage: req.headers['accept-language'] || '',
      elapsedMs: +(performance.now() - t0).toFixed(1)
    };
    resolveReq();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Start</title><script>location.href = "/after-nav";</script>');
    return;
  }
  if (!navigatedReq && req.url?.includes('isolated-shell.test/after-nav')) {
    navigatedReq = true;
    resolveNav();
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Formal Shell Isolated Mode</title><h1>OK</h1>');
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

try {
  await Promise.race([
    Promise.all([gotReq, gotNav]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Formal shell isolated mode timed out')), 20_000))
  ]);
  assert.match(receivedReq.acceptLanguage, /^ja-JP/i, 'Account A isolated instance applies ja-JP Accept-Language');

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

  console.log(JSON.stringify({
    engine: electronArg ? 'experimental-electron' : 'official-electron',
    formalShellPid: child.pid,
    firstRequestMs: receivedReq.elapsedMs,
    acceptLanguage: receivedReq.acceptLanguage,
    persistedUrl,
    instanceAPartitions: partsA,
    migrationKind: receipt.kind
  }, null, 2));
} catch (error) {
  if (stderr) console.error('Formal shell stderr:\n' + stderr);
  throw error;
} finally {
  try { child.kill(); } catch { /* exited */ }
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  await new Promise(resolve => proxy.close(resolve));
  await rm(dataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {});
}
