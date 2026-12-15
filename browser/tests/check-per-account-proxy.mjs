// Dual-kernel real-process E2E: per-account dedicated proxy ports (P1 for A, P2 for B),
// isolated browser main processes via dist-app/main.cjs, proxy fault isolation (stopping P1 leaves B online),
// and per-account environment verification.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { build } from 'esbuild';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../../', import.meta.url));
const electronArg = process.argv.find(arg => arg.startsWith('--electron='));
const executable = electronArg ? electronArg.slice('--electron='.length) : electron;

const parent = path.join(root, '.prototype');
await mkdir(parent, { recursive: true });
const temp = await mkdtemp(path.join(parent, 'per-account-proxy-'));
const bundleDir = path.join(temp, 'bundle');
const dataRoot = path.join(temp, 'data');
await mkdir(bundleDir, { recursive: true });
await mkdir(dataRoot, { recursive: true });

const siteHost = 'proxy-iso.test';
const passphrase = 'ephemeral-proxy-iso';

const hostEntry = path.join(bundleDir, 'host-main.cjs');
const workerEntry = path.join(root, 'dist-app', 'main.cjs');
await build({
  bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22',
  entryPoints: [path.join(root, 'browser/instances/host-main.ts')], outfile: hostEntry
});
assert.ok((await stat(workerEntry)).size > 0);
assert.ok((await stat(path.join(root, 'dist-app', 'instance-worker.cjs'))).size > 0);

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

const httpsServer = https.createServer({ pfx: await readFile(pfx), passphrase }, (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Accept-CH': 'Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Platform-Version',
    'Permissions-Policy': 'ch-ua-high-entropy-values=*'
  });
  res.end(`<!doctype html><title>Proxy Isolation</title><script>window.ping = () => fetch('/ping').then(r => r.status);</script>`);
});
await new Promise(resolve => httpsServer.listen(0, '127.0.0.1', resolve));
const sitePort = httpsServer.address().port;

function makeProxy() {
  const hits = [];
  const sockets = new Set();
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connect', (req, client, head) => {
    if (req.url !== `${siteHost}:443`) { client.destroy(); return; }
    hits.push(req.url);
    const upstream = net.connect(sitePort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    sockets.add(client);
    sockets.add(upstream);
    const drop = () => { sockets.delete(client); sockets.delete(upstream); client.destroy(); upstream.destroy(); };
    client.on('error', drop); upstream.on('error', drop); client.on('close', drop); upstream.on('close', drop);
  });
  return {
    server,
    hits,
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    async stopAll() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

const p1 = makeProxy();
const p2 = makeProxy();
const port1 = await p1.listen();
const port2 = await p2.listen();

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

async function waitForControl() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try { return await control('/state'); } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('Control server timeout');
}

const hostConfig = {
  dataRoot,
  proxyPort: port1,
  workerEntryPath: workerEntry,
  dispatchViaMain: true,
  trustedCertPemPath: certPemPath,
  trustedHosts: [siteHost],
  controlPort,
  accounts: [
    {
      accountId: 'A',
      profile: {
        name: '账号 A', language: 'en-US', zone: 'America/Los_Angeles', mail: '', proxyPort: port1,
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: false }
      },
      initialUrl: `https://${siteHost}/`
    },
    {
      accountId: 'B',
      profile: {
        name: '账号 B', language: 'ja-JP', zone: 'Asia/Tokyo', mail: '', proxyPort: port2,
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true }
      },
      initialUrl: `https://${siteHost}/`
    }
  ]
};

const hostChild = spawn(executable, [hostEntry], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, CLAUDE_HOST_CONFIG_B64: Buffer.from(JSON.stringify(hostConfig), 'utf8').toString('base64') }
});

try {
  await waitForControl();
  const snapA = await control('/activate', { accountId: 'A' });
  assert.ok(p1.hits.length >= 1, 'Account A routes through dedicated proxy P1');
  assert.equal(p2.hits.length, 0, 'Proxy P2 receives 0 traffic while only A runs');

  const snapB = await control('/activate', { accountId: 'B' });
  assert.ok(p2.hits.length >= 1, 'Account B routes through dedicated proxy P2');
  assert.notEqual(snapA.pid, snapB.pid);

  // Verify isolated-world environment readings on A and B.
  const envA = (await control('/read-env', { accountId: 'A' })).reading;
  const envB = (await control('/read-env', { accountId: 'B' })).reading;
  assert.equal(envA.language, 'en-US');
  assert.equal(envA.zone, 'America/Los_Angeles');
  assert.equal(envA.clientHints, 'available');
  assert.equal(envB.language, 'ja-JP');
  assert.equal(envB.zone, 'Asia/Tokyo');
  assert.equal(envB.clientHints, 'limited');

  // Stop P1 -> B must remain completely online through P2!
  await p1.stopAll();
  const pingB = (await control('/eval', { accountId: 'B', code: 'window.ping()' })).value;
  assert.equal(pingB, 200, 'Account B remains online through P2 after P1 stops');

  await control('/shutdown');
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 5000);
    hostChild.once('exit', () => { clearTimeout(timer); resolve(); });
  });

  console.log(JSON.stringify({
    engine: electronArg ? 'experimental-electron' : 'official-electron',
    pids: { accountA: snapA.pid, accountB: snapB.pid },
    proxyHits: { p1: p1.hits.length, p2: p2.hits.length },
    verified: {
      dedicatedProxyPerAccount: true,
      proxyFaultIsolatedBOnline: true,
      isolatedEnvironmentsVerified: true
    }
  }, null, 2));
} finally {
  try { hostChild.kill(); } catch { /* exited */ }
  await p1.stopAll().catch(() => {});
  await p2.stopAll().catch(() => {});
  await new Promise(resolve => httpsServer.close(resolve));
  await rm(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {});
}
