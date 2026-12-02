// Explicit Windows runtime check. This starts the project's Electron with disposable profiles.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { build } from 'esbuild';
import { loadSettings, saveSettings } from '../settings.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const parent = path.join(root, '.prototype');
await mkdir(parent, { recursive: true });
const temp = await mkdtemp(path.join(parent, 'font-permissions-'));
const origin = 'http://localhost:43219';
const hits = new Set();
const proxy = http.createServer((req, res) => {
  if (![origin + '/A', origin + '/B'].includes(req.url)) {
    res.writeHead(404).end();
    return;
  }
  hits.add(req.url);
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><title>Synthetic font permission check</title>');
});
proxy.on('connect', (_request, socket) => socket.destroy());

try {
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const entry = path.join(temp, 'probe.cjs');
  await build({ entryPoints: [path.join(root, 'browser/tests/fixtures/font-permission-probe.mjs')],
    outfile: entry, bundle: true, platform: 'node', external: ['electron'], format: 'cjs' });
  const data = path.join(temp, 'user-data');
  const settings = await loadSettings(data);
  settings.port = proxy.address().port;
  for (const [id, localFontsOrigin] of Object.entries({ A: origin, B: null })) {
    settings.profiles[id] = { ...settings.profiles[id], zone: 'UTC', fingerprint: { version: 1, localFontsOrigin } };
  }
  await saveSettings(data, settings);
  for (let launch = 1; launch <= 3; launch++) {
    hits.clear();
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, ['--user-data-dir=' + data, entry, data, path.join(root, 'browser/shell')],
      { env, stdio: 'inherit', cwd: root, windowsHide: false, timeout: 45000 });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0, 'Electron launch ' + launch);
    assert.equal(hits.size, 2, 'Both pages must reach the same loopback proxy on each launch');
  }
} finally {
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
  if (path.dirname(path.resolve(temp)) !== path.resolve(parent) || !path.basename(temp).startsWith('font-permissions-')) {
    throw new Error('Unexpected synthetic data directory');
  }
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
