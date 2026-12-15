// Phase 2 real-process Windows verification:
// 1. Legacy single-process userData (<root>/electron) seeded with DPAPI-encrypted Cookies & LocalStorage for A, B, and shared mailbox.
// 2. Lossless auto-migration into isolated instance roots (<root>/instances/A, B, mailbox-work) with legacy data preserved untouched.
// 3. Multi-tab isolation within an account instance + isolated-world environment readings.
// 4. Shared mailbox independent instance + cross-process Claude link arbitration (0 requests before confirm, cancel preserves draft, route to B delivers once to B).
// 5. Crash isolation (SIGKILL A and mailbox) with B intact + independent recovery + zero-orphan shutdown.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { build } from 'esbuild';

assert.equal(process.platform, 'win32', 'Phase 2 dual-instance verification targets Windows.');

const root = fileURLToPath(new URL('../../', import.meta.url));
const electronArg = process.argv.find(arg => arg.startsWith('--electron='));
const executable = electronArg ? electronArg.slice('--electron='.length) : electron;
assert.ok(path.isAbsolute(executable) && executable.toLowerCase().endsWith('.exe'));

const prototypeRoot = path.join(root, '.prototype');
await mkdir(prototypeRoot, { recursive: true });
const temp = await mkdtemp(path.join(prototypeRoot, 'dual-instance-p2-'));
const bundleDir = path.join(temp, 'bundle');
const dataRoot = path.join(temp, 'data');
await mkdir(bundleDir, { recursive: true });
await mkdir(dataRoot, { recursive: true });

const siteHost = 'claude.ai';
const mailHost = 'mail.dual-lab.test';
const passphrase = 'ephemeral-dual-instance-p2';

// Build host bundle and verify the real dist-app/main.cjs -> dist-app/instance-worker.cjs dispatch path.
const esbuildBase = { bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' };
const hostEntry = path.join(bundleDir, 'host-main.cjs');
const workerEntry = path.join(root, 'dist-app', 'main.cjs');
const legacySeederEntry = path.join(bundleDir, 'legacy-seeder.cjs');
await Promise.all([
  build({ ...esbuildBase, entryPoints: [path.join(root, 'browser/instances/host-main.ts')], outfile: hostEntry }),
  copyFile(path.join(root, 'browser/shell/profile-empty.html'), path.join(bundleDir, 'profile-empty.html'))
]);
assert.ok((await stat(workerEntry)).size > 0, 'dist-app/main.cjs must be built first');
assert.ok((await stat(path.join(root, 'dist-app', 'instance-worker.cjs'))).size > 0, 'dist-app/instance-worker.cjs must be built first');

// Generate ephemeral self-signed TLS cert covering both claude.ai (synthetic loopback) and mail.dual-lab.test.
const pfx = path.join(temp, 'site.pfx');
const certPemPath = path.join(temp, 'site.pem');
execFileSync('powershell.exe', ['-NoProfile', '-Command', `
  $ErrorActionPreference = 'Stop'
  $cert = New-SelfSignedCertificate -DnsName '${siteHost}','${mailHost}' -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddHours(1)
  try {
    $secret = ConvertTo-SecureString -String '${passphrase}' -Force -AsPlainText
    Export-PfxCertificate -Cert $cert -FilePath '${pfx.replace(/'/g, "''")}' -Password $secret | Out-Null
    $base64 = [Convert]::ToBase64String($cert.RawData, 'InsertLineBreaks')
    Set-Content -LiteralPath '${certPemPath.replace(/'/g, "''")}' -Value ("-----BEGIN CERTIFICATE-----\`n$base64\`n-----END CERTIFICATE-----\`n") -Encoding ascii
  } finally {
    Remove-Item -LiteralPath $cert.PSPath -Force
  }
`], { windowsHide: true });

const claudeHandoffHits = [];
const popupHits = [];
const pageHtml = (host, pathName) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"/><title>${host}${pathName}</title></head>
<body>
  <input id="draft" type="text" value="" />
  <a id="handoff-link" href="https://${siteHost}/login?token=synthetic-magic" target="_blank">Open Claude</a>
  <script>
    window.labWrite = (tag) => {
      document.cookie = 'lab_session=' + encodeURIComponent(tag) + '; path=/; Max-Age=3600; SameSite=Lax';
      localStorage.setItem('lab_storage', tag);
      document.getElementById('draft').value = 'mem-' + tag;
      return true;
    };
    window.labRead = () => ({
      url: location.href,
      cookie: document.cookie,
      storage: localStorage.getItem('lab_storage'),
      draft: document.getElementById('draft').value
    });
  </script>
</body>
</html>`;

const httpsServer = https.createServer({ pfx: await readFile(pfx), passphrase }, (req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const url = new URL(req.url || '/', `https://${req.headers.host}`);
  if (host === siteHost && url.pathname === '/login') {
    claudeHandoffHits.push({ path: url.pathname + url.search, cookie: req.headers.cookie || '' });
  } else if (host === siteHost && url.pathname === '/popup-auth') {
    popupHits.push({ path: url.pathname, cookie: req.headers.cookie || '' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Accept-CH': 'Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Platform-Version',
    'Permissions-Policy': 'ch-ua-high-entropy-values=*'
  });
  res.end(pageHtml(host, url.pathname));
});
await new Promise(resolve => httpsServer.listen(0, '127.0.0.1', resolve));
const sitePort = httpsServer.address().port;

const proxyServer = http.createServer((_req, res) => res.writeHead(405).end());
proxyServer.on('connect', (req, client, head) => {
  if (req.url !== `${siteHost}:443` && req.url !== `${mailHost}:443`) {
    client.destroy();
    return;
  }
  const upstream = net.connect(sitePort, '127.0.0.1', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
});
await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
const proxyPort = proxyServer.address().port;

// Step 1: Seed legacy single-process userData (<dataRoot>/electron) with encrypted Cookies & LocalStorage.
const trustedFingerprint = new X509Certificate(await readFile(certPemPath, 'utf8')).fingerprint256;
await writeFile(legacySeederEntry, `
const { app, BrowserWindow, session } = require('electron');
const { X509Certificate } = require('node:crypto');
const path = require('node:path');
const dataDir = path.join(${JSON.stringify(dataRoot)}, 'electron');
app.setPath('userData', dataDir);
app.setPath('sessionData', dataDir);
app.commandLine.appendSwitch('disable-quic');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.enableSandbox();
app.on('window-all-closed', () => {});
(async () => {
  await app.whenReady();
  const seeds = [
    ['persist:account-A', 'https://${siteHost}/', 'legacy-A'],
    ['persist:account-B', 'https://${siteHost}/', 'legacy-B'],
    ['persist:mailbox-work', 'https://${mailHost}/', 'legacy-mail']
  ];
  for (const [partition, url, tag] of seeds) {
    const ses = session.fromPartition(partition);
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:${proxyPort}', proxyBypassRules: '<-loopback>' });
    await ses.closeAllConnections();
    ses.setCertificateVerifyProc((req, cb) => {
      try {
        const fp = new X509Certificate(req.certificate.data).fingerprint256;
        cb(fp === ${JSON.stringify(trustedFingerprint)} ? 0 : -2);
      } catch { cb(-2); }
    });
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: ses } });
    await w.loadFile(${JSON.stringify(path.join(bundleDir, 'profile-empty.html'))});
    await w.loadURL(url);
    await w.webContents.executeJavaScript('window.labWrite(' + JSON.stringify(tag) + ')', true);
    for (let i = 0; i < 20; i++) {
      const list = await ses.cookies.get({ url });
      if (list.some(c => c.name === 'lab_session')) break;
      await new Promise(r => setTimeout(r, 25));
    }
    ses.flushStorageData();
    await ses.cookies.flushStore();
    w.destroy();
  }
  app.quit();
})().catch(err => { console.error(err); app.exit(1); });
`);

await new Promise((resolve, reject) => {
  const seeder = spawn(executable, [legacySeederEntry], { stdio: 'inherit' });
  seeder.once('exit', code => code === 0 ? resolve() : reject(new Error(`Legacy seeder failed: ${code}`)));
});

// Verify legacy Local State exists before migration.
const legacyLocalStateSize = (await stat(path.join(dataRoot, 'electron', 'Local State'))).size;
assert.ok(legacyLocalStateSize > 0, 'Legacy single-process Local State must exist');

// Find free control port.
const controlProbe = net.createServer();
await new Promise(resolve => controlProbe.listen(0, '127.0.0.1', resolve));
const controlPort = controlProbe.address().port;
await new Promise(resolve => controlProbe.close(resolve));

async function control(pathname, body) {
  const res = await fetch(`http://127.0.0.1:${controlPort}${pathname}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function waitForControl(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { return await control('/state'); } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('Host Shell control server timeout');
}

async function waitUntil(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Condition timed out');
}

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const hostConfig = {
  dataRoot,
  proxyPort,
  workerEntryPath: workerEntry,
  dispatchViaMain: true,
  trustedCertPemPath: certPemPath,
  trustedHosts: [siteHost, mailHost],
  controlPort,
  accounts: [
    {
      accountId: 'A',
      profile: {
        name: '账号 A', language: 'en-US', zone: 'America/Los_Angeles', mail: '',
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: false }
      },
      initialUrl: `https://${siteHost}/`
    },
    {
      accountId: 'B',
      profile: {
        name: '账号 B', language: 'ja-JP', zone: 'Asia/Tokyo', mail: '',
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true }
      },
      initialUrl: `https://${siteHost}/`
    },
    {
      accountId: 'mailbox:work',
      profile: { name: '共享邮箱', language: 'system', zone: 'system', mail: '' },
      initialUrl: `https://${mailHost}/`
    }
  ]
};

const hostChild = spawn(executable, [hostEntry], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    CLAUDE_HOST_CONFIG_B64: Buffer.from(JSON.stringify(hostConfig), 'utf8').toString('base64')
  }
});
let hostStderr = '';
hostChild.stderr.on('data', chunk => { hostStderr += chunk.toString(); });
const observedPids = new Set();

try {
  const initialState = await waitForControl();
  observedPids.add(initialState.hostPid);

  // Step 2: Launch A, B, and shared mailbox -> auto-migrate from <dataRoot>/electron.
  const tMig0 = performance.now();
  const snapA = await control('/activate', { accountId: 'A' });
  const snapB = await control('/activate', { accountId: 'B' });
  const snapMail = await control('/activate', { accountId: 'mailbox:work' });
  const migrateAndLaunchAllMs = +(performance.now() - tMig0).toFixed(1);

  assert.equal(new Set([initialState.hostPid, snapA.pid, snapB.pid, snapMail.pid]).size, 4,
    'Host, Account A, Account B, and Shared Mailbox must run in 4 distinct OS browser main processes');
  const expectedScope = electronArg ? 'native' : 'page';
  assert.equal(snapA.clientHintsScope, expectedScope, `Account A reports real kernel scope (${expectedScope})`);
  assert.equal(snapB.clientHintsScope, expectedScope, `Account B reports real kernel scope (${expectedScope})`);
  observedPids.add(snapA.pid);
  observedPids.add(snapB.pid);
  observedPids.add(snapMail.pid);

  // Verify encrypted Cookies & LocalStorage migrated cleanly into all 3 isolated instances!
  const migratedA = (await control('/eval', { accountId: 'A', code: 'window.labRead()' })).value;
  const migratedB = (await control('/eval', { accountId: 'B', code: 'window.labRead()' })).value;
  const migratedMail = (await control('/eval', { accountId: 'mailbox:work', code: 'window.labRead()' })).value;
  assert.match(migratedA.cookie, /lab_session=legacy-A/, 'Migrated A reads legacy DPAPI-encrypted Cookie');
  assert.equal(migratedA.storage, 'legacy-A', 'Migrated A reads legacy LocalStorage');
  assert.match(migratedB.cookie, /lab_session=legacy-B/, 'Migrated B reads legacy DPAPI-encrypted Cookie');
  assert.equal(migratedB.storage, 'legacy-B', 'Migrated B reads legacy LocalStorage');
  assert.match(migratedMail.cookie, /lab_session=legacy-mail/, 'Migrated shared mailbox reads legacy Cookie');
  assert.equal(migratedMail.storage, 'legacy-mail', 'Migrated shared mailbox reads legacy LocalStorage');

  // Verify legacy backup directory remains intact.
  assert.equal((await stat(path.join(dataRoot, 'electron', 'Local State'))).size, legacyLocalStateSize);

  // Step 3: Multi-tab inside Account A + isolated-world environment readings on A and B.
  await control('/activate', { accountId: 'A' });
  await control('/eval', { accountId: 'A', tabId: 'tab-1', code: 'document.getElementById("draft").value = "tab1-draft"' });
  await control('/open-tab', { accountId: 'A', tabId: 'tab-2', url: `https://${siteHost}/second`, activate: true });
  await control('/eval', { accountId: 'A', tabId: 'tab-2', code: 'document.getElementById("draft").value = "tab2-draft"' });
  await control('/select-tab', { accountId: 'A', tabId: 'tab-1' });
  assert.equal((await control('/eval', { accountId: 'A', tabId: 'tab-1', code: 'document.getElementById("draft").value' })).value, 'tab1-draft');
  assert.equal((await control('/eval', { accountId: 'A', tabId: 'tab-2', code: 'document.getElementById("draft").value' })).value, 'tab2-draft');

  const envA = (await control('/read-env', { accountId: 'A', tabId: 'tab-1' })).reading;
  const envB = (await control('/read-env', { accountId: 'B', tabId: 'tab-1' })).reading;
  assert.equal(envA.language, 'en-US');
  assert.equal(envA.zone, 'America/Los_Angeles');
  assert.equal(envA.clientHints, 'available');
  assert.equal(envB.language, 'ja-JP');
  assert.equal(envB.zone, 'Asia/Tokyo');
  assert.equal(envB.clientHints, 'limited');

  // Step 4: Shared mailbox Claude link interception -> cancel -> route to B.
  await control('/activate', { accountId: 'mailbox:work' });
  await control('/eval', { accountId: 'mailbox:work', code: 'document.getElementById("draft").value = "mail-compose-draft"' });
  await control('/eval', { accountId: 'mailbox:work', code: 'document.getElementById("handoff-link").click()' });
  const pending1 = await waitUntil(async () => (await control('/state')).claudeLink);
  assert.equal(claudeHandoffHits.length, 0, 'Target claude.ai receives 0 requests before confirmation');
  assert.match(pending1.url, /\/login\?token=synthetic-magic$/);

  // Cancel -> 0 requests and mail draft preserved.
  await control('/resolve-claude-link', { id: pending1.id });
  assert.equal(claudeHandoffHits.length, 0);
  assert.equal((await control('/eval', { accountId: 'mailbox:work', code: 'document.getElementById("draft").value' })).value, 'mail-compose-draft');

  // Trigger again -> confirm route to Account B.
  await control('/eval', { accountId: 'mailbox:work', code: 'document.getElementById("handoff-link").click()' });
  const pending2 = await waitUntil(async () => (await control('/state')).claudeLink);
  const routed = await control('/resolve-claude-link', { id: pending2.id, targetAccount: 'B' });
  assert.equal(routed.cancelled, false);
  assert.equal(claudeHandoffHits.length, 1, 'Target claude.ai receives exactly 1 request after confirmation');
  assert.match(claudeHandoffHits[0].cookie, /lab_session=legacy-B/, 'Handoff request carries Account B cookie, not A or mailbox');
  const stAfterRoute = await control('/state');
  assert.equal(stAfterRoute.active, 'B');
  const instB = stAfterRoute.instances.find(i => i.accountId === 'B');
  assert.equal(instB.tabs.length, 2, 'Account B now has original tab + handoff tab');

  // Step 4b: Native popup window inside Account B's isolated browser process.
  await control('/eval', {
    accountId: 'B',
    tabId: routed.tabId,
    code: 'Boolean(window.open("https://claude.ai/popup-auth", "authPopup", "width=520,height=620"))'
  });
  await waitUntil(() => popupHits.length === 1);
  assert.match(popupHits[0].cookie, /lab_session=legacy-B/, 'Native popup in B carries Account B cookie');

  // Step 5: Crash A and shared mailbox -> B and its handoff tab stay intact.
  await control('/kill', { accountId: 'A' });
  await control('/kill', { accountId: 'mailbox:work' });
  await waitUntil(async () => {
    const st = await control('/state');
    return st.instances.find(i => i.accountId === 'A').status === 'crashed' &&
      st.instances.find(i => i.accountId === 'mailbox:work').status === 'crashed';
  });
  const bIntact = (await control('/eval', { accountId: 'B', tabId: routed.tabId, code: 'window.labRead()' })).value;
  assert.match(bIntact.cookie, /lab_session=legacy-B/);

  // Restart A independently -> new PID and legacy migrated data still intact.
  const recoveredA = await control('/restart', { accountId: 'A' });
  assert.ok(recoveredA.pid && recoveredA.pid !== snapA.pid);
  observedPids.add(recoveredA.pid);
  const aAfterRestart = (await control('/eval', { accountId: 'A', code: 'window.labRead()' })).value;
  assert.match(aAfterRestart.cookie, /lab_session=legacy-A/);
  assert.equal(aAfterRestart.storage, 'legacy-A');

  // Clean shutdown -> zero orphans.
  await control('/shutdown');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host Shell did not exit cleanly')), 10_000);
    hostChild.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  await waitUntil(() => [...observedPids].every(pid => !isPidAlive(pid)), 8000);

  console.log(JSON.stringify({
    engine: electronArg ? 'experimental-electron' : 'official-electron',
    pids: { host: initialState.hostPid, accountA: snapA.pid, accountARecovered: recoveredA.pid, accountB: snapB.pid, mailbox: snapMail.pid },
    migrateAndLaunchAllMs,
    claudeHandoffHits: claudeHandoffHits.length,
    popupHits: popupHits.length,
    verified: {
      unifiedMainWorkerDispatch: true,
      losslessLegacyCookieAndStorageMigration: true,
      legacyBackupUntouched: true,
      multiTabWithinInstance: true,
      isolatedWorldEnvReading: true,
      mailboxCrossProcessHandoffAndCancel: true,
      nativePopupInIsolatedProcess: true,
      multiCrashIsolationAndRecovery: true,
      zeroOrphanShutdown: true
    }
  }, null, 2));
} catch (error) {
  console.error('Phase 2 E2E failed:', error);
  if (hostStderr) console.error('Host stderr:\n' + hostStderr);
  throw error;
} finally {
  try { hostChild.kill(); } catch { /* exited */ }
  for (const pid of observedPids) {
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  await new Promise(resolve => proxyServer.close(resolve));
  await new Promise(resolve => httpsServer.close(resolve));
  await rm(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {});
}
