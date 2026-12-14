// Real-process Windows dual-instance prototype E2E verification.
// Proves: separate browser main processes, separate userData roots, single-window docked switching,
// live window move/resize tracking, crash isolation, independent recovery, and clean shutdown.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { build } from 'esbuild';

assert.equal(process.platform, 'win32', 'Dual-instance prototype verification targets Windows.');

const root = fileURLToPath(new URL('../../', import.meta.url));
const electronArg = process.argv.find(arg => arg.startsWith('--electron='));
const executable = electronArg ? electronArg.slice('--electron='.length) : electron;
assert.ok(path.isAbsolute(executable) && executable.toLowerCase().endsWith('.exe'), 'Expected absolute Electron executable path.');

const prototypeRoot = path.join(root, '.prototype');
await mkdir(prototypeRoot, { recursive: true });
const temp = await mkdtemp(path.join(prototypeRoot, 'dual-instance-lab-'));
const bundleDir = path.join(temp, 'bundle');
const dataRoot = path.join(temp, 'data');
await mkdir(bundleDir, { recursive: true });
await mkdir(dataRoot, { recursive: true });

const siteHost = 'dual-lab.test';
const passphrase = 'ephemeral-dual-instance-lab';

// Build self-contained CJS entries for host and worker processes.
const esbuildBase = { bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' };
const hostEntry = path.join(bundleDir, 'host-main.cjs');
const workerEntry = path.join(bundleDir, 'worker-main.cjs');
await Promise.all([
  build({ ...esbuildBase, entryPoints: [path.join(root, 'browser/instances/host-main.ts')], outfile: hostEntry }),
  build({ ...esbuildBase, entryPoints: [path.join(root, 'browser/instances/worker-main.ts')], outfile: workerEntry }),
  copyFile(path.join(root, 'browser/shell/profile-empty.html'), path.join(bundleDir, 'profile-empty.html'))
]);

// Generate an ephemeral self-signed TLS cert trusted only by the test worker sessions.
const pfx = path.join(temp, 'site.pfx');
const certPemPath = path.join(temp, 'site.pem');
execFileSync('powershell.exe', ['-NoProfile', '-Command', `
  $ErrorActionPreference = 'Stop'
  $cert = New-SelfSignedCertificate -DnsName '${siteHost}' -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddHours(1)
  try {
    $secret = ConvertTo-SecureString -String '${passphrase}' -Force -AsPlainText
    Export-PfxCertificate -Cert $cert -FilePath '${pfx.replace(/'/g, "''")}' -Password $secret | Out-Null
    $base64 = [Convert]::ToBase64String($cert.RawData, 'InsertLineBreaks')
    Set-Content -LiteralPath '${certPemPath.replace(/'/g, "''")}' -Value ("-----BEGIN CERTIFICATE-----\`n$base64\`n-----END CERTIFICATE-----\`n") -Encoding ascii
  } finally {
    Remove-Item -LiteralPath $cert.PSPath -Force
  }
`], { windowsHide: true });

// Synthetic HTTPS test site with Cookie, LocalStorage, live in-memory <input>, and environment probe.
const pageHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"/><title>Dual-Instance Synthetic Page</title></head>
<body>
  <h1 id="heading">Synthetic Account Page</h1>
  <input id="draft" type="text" value="" />
  <script>
    window.labWrite = (tag) => {
      document.cookie = 'lab_account=' + encodeURIComponent(tag) + '; path=/; Max-Age=3600; SameSite=Lax';
      localStorage.setItem('lab_storage', tag);
      document.getElementById('draft').value = 'mem-' + tag;
      return true;
    };
    window.labRead = async () => {
      let highEntropy = [];
      if (navigator.userAgentData) {
        const keys = ['architecture', 'bitness', 'platformVersion'];
        const d = await navigator.userAgentData.getHighEntropyValues(keys);
        highEntropy = keys.filter(k => typeof d[k] === 'string' && d[k].length > 0);
      }
      return {
        cookie: document.cookie,
        storage: localStorage.getItem('lab_storage'),
        draft: document.getElementById('draft').value,
        language: navigator.language,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        highEntropyCount: highEntropy.length
      };
    };
  </script>
</body>
</html>`;

const httpsServer = https.createServer({ pfx: await import('node:fs/promises').then(m => m.readFile(pfx)), passphrase }, (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Accept-CH': 'Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Platform-Version',
    'Permissions-Policy': 'ch-ua-high-entropy-values=*'
  });
  res.end(pageHtml);
});
await new Promise(resolve => httpsServer.listen(0, '127.0.0.1', resolve));
const sitePort = httpsServer.address().port;

// Loopback HTTP CONNECT proxy forwarding only our synthetic host.
let proxyConnections = 0;
const proxyServer = http.createServer((_req, res) => res.writeHead(405).end());
proxyServer.on('connect', (req, client, head) => {
  if (req.url !== `${siteHost}:${sitePort}`) {
    client.destroy();
    return;
  }
  proxyConnections += 1;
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

// Find a free loopback port for the host control server.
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
    try {
      return await control('/state');
    } catch {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  throw new Error('Host Shell control server did not start in time.');
}

async function waitUntil(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Condition timed out.');
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function measureProcessTreeWorkingSetMB(rootPids) {
  const script = `
    $roots = @(${rootPids.join(',')})
    $procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, WorkingSetSize
    $byParent = @{}
    foreach ($p in $procs) {
      if (-not $byParent.ContainsKey([int]$p.ParentProcessId)) { $byParent[[int]$p.ParentProcessId] = @() }
      $byParent[[int]$p.ParentProcessId] += $p
    }
    $byId = @{}
    foreach ($p in $procs) { $byId[[int]$p.ProcessId] = $p }
    $out = @{}
    foreach ($r in $roots) {
      $seen = New-Object System.Collections.Generic.HashSet[int]
      $q = New-Object System.Collections.Generic.Queue[int]
      $q.Enqueue([int]$r)
      $bytes = [int64]0
      while ($q.Count -gt 0) {
        $cur = $q.Dequeue()
        if (-not $seen.Add($cur)) { continue }
        if ($byId.ContainsKey($cur)) { $bytes += [int64]$byId[$cur].WorkingSetSize }
        if ($byParent.ContainsKey($cur)) {
          foreach ($child in $byParent[$cur]) { $q.Enqueue([int]$child.ProcessId) }
        }
      }
      $out["$r"] = @{ processes = $seen.Count; workingSetMB = [math]::Round($bytes / 1MB, 1) }
    }
    $out | ConvertTo-Json -Compress
  `;
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true }).trim();
  return JSON.parse(raw);
}

const initialUrl = `https://${siteHost}:${sitePort}/`;
const hostConfig = {
  dataRoot,
  proxyPort,
  workerEntryPath: workerEntry,
  trustedCertPemPath: certPemPath,
  trustedHosts: [siteHost],
  controlPort,
  accounts: [
    {
      accountId: 'A',
      profile: {
        name: '账号 A',
        language: 'en-US',
        zone: 'America/Los_Angeles',
        mail: '',
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: false }
      },
      initialUrl
    },
    {
      accountId: 'B',
      profile: {
        name: '账号 B',
        language: 'ja-JP',
        zone: 'Asia/Tokyo',
        mail: '',
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true }
      },
      initialUrl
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

const allObservedPids = new Set();

try {
  const tHost0 = performance.now();
  const initialState = await waitForControl();
  const hostReadyMs = +(performance.now() - tHost0).toFixed(1);
  const hostPid = initialState.hostPid;
  allObservedPids.add(hostPid);

  // 1. Launch Account A independent browser process.
  const tA0 = performance.now();
  const snapA = await control('/activate', { accountId: 'A' });
  const launchAMs = +(performance.now() - tA0).toFixed(1);
  assert.equal(snapA.status, 'running');
  assert.ok(snapA.pid && snapA.pid !== hostPid, 'Account A must run in its own browser main process');
  allObservedPids.add(snapA.pid);

  // Write Account A cookie, localStorage, and volatile in-memory input value.
  await control('/eval', { accountId: 'A', code: 'window.labWrite("account-A-token")' });
  const readA1 = (await control('/eval', { accountId: 'A', code: 'window.labRead()' })).value;
  assert.equal(readA1.storage, 'account-A-token');
  assert.equal(readA1.draft, 'mem-account-A-token');
  assert.equal(readA1.language, 'en-US');
  assert.equal(readA1.zone, 'America/Los_Angeles');
  assert.equal(readA1.highEntropyCount, 3);

  // 2. Switch to Account B in the same Host Shell window -> launches Account B browser process.
  const tB0 = performance.now();
  const snapB = await control('/activate', { accountId: 'B' });
  const launchBMs = +(performance.now() - tB0).toFixed(1);
  assert.equal(snapB.status, 'running');
  assert.ok(snapB.pid && snapB.pid !== hostPid && snapB.pid !== snapA.pid, 'Account B must have a distinct browser main process PID');
  allObservedPids.add(snapB.pid);

  await control('/eval', { accountId: 'B', code: 'window.labWrite("account-B-token")' });
  const readB1 = (await control('/eval', { accountId: 'B', code: 'window.labRead()' })).value;
  assert.equal(readB1.storage, 'account-B-token');
  assert.equal(readB1.draft, 'mem-account-B-token');
  assert.equal(readB1.language, 'ja-JP');
  assert.equal(readB1.zone, 'Asia/Tokyo');
  assert.equal(readB1.highEntropyCount, 0);

  // Verify separate on-disk userData roots and non-overlapping partition trees.
  const dirA = path.join(dataRoot, 'instances', 'A');
  const dirB = path.join(dataRoot, 'instances', 'B');
  const [entriesA, entriesB, partsA, partsB] = await Promise.all([
    readdir(dirA), readdir(dirB),
    readdir(path.join(dirA, 'Partitions')),
    readdir(path.join(dirB, 'Partitions'))
  ]);
  assert.ok(entriesA.includes('Partitions') && entriesB.includes('Partitions'), 'Each instance owns its own Chromium userData tree');
  assert.deepEqual(partsA, ['account-a'], 'Instance A userData root only contains account-a partition');
  assert.deepEqual(partsB, ['account-b'], 'Instance B userData root only contains account-b partition');

  // 3. Window move & resize synchronization + warm switching.
  const moved = await control('/set-host-bounds', { bounds: { x: 140, y: 90, width: 920, height: 640 } });
  await waitUntil(async () => {
    const st = await control('/state');
    const instB = st.instances.find(i => i.accountId === 'B');
    return instB.bounds && instB.bounds.width === moved.contentBounds.width && instB.bounds.height === moved.contentBounds.height;
  });

  const tSwitch0 = performance.now();
  await control('/activate', { accountId: 'A' });
  const warmSwitchBtoAMs = +(performance.now() - tSwitch0).toFixed(1);
  const readA2 = (await control('/eval', { accountId: 'A', code: 'window.labRead()' })).value;
  assert.equal(readA2.draft, 'mem-account-A-token', 'Switching back to A preserves live in-memory DOM without reload');

  const tSwitch1 = performance.now();
  await control('/activate', { accountId: 'B' });
  const warmSwitchAtoBMs = +(performance.now() - tSwitch1).toFixed(1);

  // Measure memory while Host + A + B are all live.
  const memoryBeforeCrash = measureProcessTreeWorkingSetMB([hostPid, snapA.pid, snapB.pid]);

  // 4. Crash isolation: SIGKILL Account A while B is active.
  const { killedPid } = await control('/kill', { accountId: 'A' });
  assert.equal(killedPid, snapA.pid);
  await waitUntil(async () => {
    const st = await control('/state');
    return st.instances.find(i => i.accountId === 'A').status === 'crashed';
  });

  // Verify Host Shell and Account B are completely unaffected.
  const stateAfterCrash = await control('/state');
  const bAfterCrash = stateAfterCrash.instances.find(i => i.accountId === 'B');
  assert.equal(bAfterCrash.status, 'running');
  assert.equal(bAfterCrash.pid, snapB.pid, 'Account B main process PID unchanged after A crash');
  assert.equal(bAfterCrash.rendererPid, snapB.rendererPid, 'Account B renderer PID unchanged after A crash');
  const readBAfterCrash = (await control('/eval', { accountId: 'B', code: 'window.labRead()' })).value;
  assert.equal(readBAfterCrash.draft, 'mem-account-B-token', 'Account B volatile DOM intact after A crash');
  assert.equal(readBAfterCrash.storage, 'account-B-token', 'Account B storage intact after A crash');
  assert.match(readBAfterCrash.cookie, /lab_account=account-B-token/);

  // 5. Independent crash recovery of Account A.
  const tRecover0 = performance.now();
  const recoveredA = await control('/restart', { accountId: 'A' });
  const recoverAMs = +(performance.now() - tRecover0).toFixed(1);
  assert.equal(recoveredA.status, 'running');
  assert.ok(recoveredA.pid && recoveredA.pid !== snapA.pid && recoveredA.pid !== snapB.pid && recoveredA.pid !== hostPid,
    'Recovered Account A must launch with a brand-new browser main process PID');
  allObservedPids.add(recoveredA.pid);

  const readARecovered = (await control('/eval', { accountId: 'A', code: 'window.labRead()' })).value;
  assert.equal(readARecovered.storage, 'account-A-token', 'Recovered A restores persisted LocalStorage from its own userData root');
  assert.match(readARecovered.cookie, /lab_account=account-A-token/, 'Recovered A restores persisted Cookie from its own userData root');
  assert.equal(readARecovered.draft, '', 'Fresh process after crash starts with clean in-memory DOM');
  assert.equal(readARecovered.language, 'en-US');
  assert.equal(readARecovered.zone, 'America/Los_Angeles');

  // Verify B remained completely untouched during A's restart.
  const readBAfterARecovery = (await control('/eval', { accountId: 'B', code: 'window.labRead()' })).value;
  assert.equal(readBAfterARecovery.draft, 'mem-account-B-token');

  // 6. Clean shutdown of Host Shell must terminate all child browser instances.
  await control('/shutdown');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host Shell did not exit cleanly')), 10_000);
    hostChild.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  await waitUntil(() => [...allObservedPids].every(pid => !isPidAlive(pid)), 8000);

  const summary = {
    engine: electronArg ? 'experimental-electron' : 'official-electron',
    pids: { host: hostPid, accountAInitial: snapA.pid, accountARecovered: recoveredA.pid, accountB: snapB.pid },
    proxyConnections,
    timingsMs: { hostReadyMs, launchAMs, launchBMs, warmSwitchBtoAMs, warmSwitchAtoBMs, recoverAMs },
    memoryTrees: {
      host: memoryBeforeCrash[String(hostPid)],
      accountA: memoryBeforeCrash[String(snapA.pid)],
      accountB: memoryBeforeCrash[String(snapB.pid)]
    },
    isolationVerified: {
      distinctBrowserMainPids: true,
      distinctUserDataRoots: true,
      windowBoundsTracked: true,
      crashIsolatedBIntact: true,
      independentRecoveryRestoredStorage: true,
      cleanZeroOrphanShutdown: true
    }
  };
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error('Dual-instance E2E failed:', error);
  if (hostStderr) console.error('Host stderr:\n' + hostStderr);
  throw error;
} finally {
  try { hostChild.kill(); } catch { /* exited */ }
  for (const pid of allObservedPids) {
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
  await new Promise(resolve => proxyServer.close(resolve));
  await new Promise(resolve => httpsServer.close(resolve));
  await rm(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {});
}
