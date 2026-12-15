// Explicit Windows runtime probe. The proxy only forwards the two synthetic HTTPS origins to loopback.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { build } from 'esbuild';
import { checkAccountContexts, serveContext } from './fixtures/account-contexts.mjs';
import { loadSettings, saveSettings } from '../settings.mjs';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../../', import.meta.url));
const nativePrivacy = process.argv.includes('--native-privacy');
const executableOption = process.argv.find(argument => argument.startsWith('--electron='));
assert.equal(Boolean(executableOption), nativePrivacy, 'Native privacy requires the explicit prototype binary');
const executable = nativePrivacy ? executableOption.slice('--electron='.length) : electron;
assert.ok(path.isAbsolute(executable) && executable.toLowerCase().endsWith('.exe'));
const parent = path.join(root, '.prototype');
await mkdir(parent, { recursive: true });
const temp = await mkdtemp(path.join(parent, 'client-hints-'));
const originHost = 'hints.test';
const crossHost = 'hints-other.test';
const fields = {
  architecture: 'sec-ch-ua-arch',
  bitness: 'sec-ch-ua-bitness',
  platformVersion: 'sec-ch-ua-platform-version'
};
const hintHeaders = ['Sec-CH-UA-Arch', 'Sec-CH-UA-Bitness', 'Sec-CH-UA-Platform-Version'];
const acceptCH = hintHeaders.join(', ');
const passphrase = 'ephemeral-lab-only';
const hops = new Set();
const requestedHosts = new Set();

function requestEvidence(headers) {
  return {
    fields: Object.keys(fields).filter(name => {
      const value = headers[fields[name]];
      return typeof value === 'string' && !!value && value !== '""';
    }),
    present: Object.keys(fields).filter(name => Object.hasOwn(headers, fields[name])),
    basic: ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'].filter(name => Object.hasOwn(headers, name)),
    hasUserAgent: Boolean(headers['user-agent']),
    language: headers['accept-language'] ?? null,
    sentinel: headers['x-lab-egress-control'] === 'fixture'
  };
}

const readScript = [
  'const data = globalThis.navigator.userAgentData;',
  'async function readClientHints() {',
  '  const keys = ' + JSON.stringify(Object.keys(fields)) + ';',
  '  const hints = data ? await data.getHighEntropyValues(keys) : {};',
  '  return { api: !!data,',
  '    js: keys.filter(key => typeof hints[key] === "string" && hints[key].length > 0),',
  '    jsPresent: keys.filter(key => Object.hasOwn(hints, key)),',
  '    basic: ["brands", "mobile", "platform"].filter(key => Object.hasOwn(hints, key)) };',
  '}',
  'const firstRead = readClientHints();',
  'const instanceToken = crypto.randomUUID();',
  'const preloadBeforeSiteScript = globalThis.labWorkerPreloadMarker === true;',
  'globalThis.hintEvidence = async function () {',
  '  const initial = await firstRead;',
  '  const current = await readClientHints();',
  '  const echo = await fetch("/echo", {cache:"no-store"});',
  '  if (!echo.ok) throw new Error("The local evidence endpoint failed");',
  '  return { secure: isSecureContext, ...current, initial, preloadBeforeSiteScript, instanceToken,',
  '    language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,',
  '    geolocationAllowed: globalThis.document?.featurePolicy?.allowsFeature("geolocation") ?? null,',
  '    accepted: echo.headers.get("accept-ch") === ' + JSON.stringify(acceptCH) + ',',
  '    http: await echo.json() };',
  '};'
].join('\n');

function pageMarkup(request, source = 'network') {
  return '<!doctype html><title>Synthetic client hints probe</title><script>' + readScript + '</script>' +
    '<script type="application/json" id="request" data-source="' + source + '">' + request + '</script>';
}

function serve(req, res) {
  const authority = req.headers.host;
  const target = new URL(req.url, 'https://' + authority);
  const path = target.pathname;
  requestedHosts.add(target.hostname);
  const sitePort = target.port;
  const crossOrigin = 'https://' + crossHost + ':' + sitePort;
  if (path.startsWith('/account-lab/')) return serveContext(req, res, path, 'https://' + originHost + ':' + sitePort);
  const policy = path === '/delegated'
    ? ['ch-ua-high-entropy-values=(self "' + crossOrigin + '")', ...hintHeaders.map(name =>
        name.toLowerCase().replace(/^sec-/, '') + '=(self "' + crossOrigin + '")')].join(', ')
    : path === '/page' ? 'ch-ua-high-entropy-values=(self)' : 'ch-ua-high-entropy-values=*';
  const headers = {
    'Cache-Control': 'no-store',
    'Accept-CH': acceptCH,
    'Permissions-Policy': 'geolocation=(), ' + policy
  };
  const evidence = () => JSON.stringify(requestEvidence(req.headers));
  if (req.method !== 'GET') {
    res.writeHead(405).end();
  } else if (path === '/echo') {
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end(evidence());
  } else if (path === '/shared.js') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
    res.end(readScript + '\n' + 'self.onconnect = ({ ports }) => firstRead.then(result => ports[0].postMessage(result));');
  } else if (path === '/worker.js') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
    res.end(readScript + '\n' + 'hintEvidence().then(result => postMessage({ request: ' + evidence() +
      ', result }), error => postMessage({ error: String(error) }));');
  } else if (path === '/service.js') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript', 'Service-Worker-Allowed': '/service/' });
    res.end(readScript + '\n' + `
      firstRead.then(({ js }) => console.log('LAB worker first script ' + js.length));
      addEventListener('install', event => event.waitUntil((async () => {
        const cache = await caches.open('privacy-fixture');
        await cache.put('/service/cached', new Response(${JSON.stringify(pageMarkup('null', 'service-worker-cache'))}, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        }));
        await skipWaiting();
      })()));
      addEventListener('activate', event => event.waitUntil(clients.claim()));
      addEventListener('fetch', event => {
        if (event.request.mode !== 'navigate') return;
        const target = new URL(event.request.url).pathname;
        if (target === '/service/cached') {
          event.respondWith(caches.match(event.request, { cacheName: 'privacy-fixture' }));
          return;
        }
        if (target !== '/service/virtual') return;
        event.respondWith(new Response(${JSON.stringify(pageMarkup('null', 'service-worker'))}, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        }));
      });
      addEventListener('message', event => {
        if (event.data !== 'read-hints' || !event.ports[0]) return;
        event.waitUntil(hintEvidence().then(result => event.ports[0].postMessage({
          request: ${evidence()}, result, scope: registration.scope
        }), error => event.ports[0].postMessage({ error: String(error) })));
      });
    `);
  } else if (['/page', '/warm', '/egress', '/delegated', '/frame', '/cross-frame', '/popup', '/after-popup', '/service/page'].includes(path)) {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageMarkup(evidence()) +
      (path === '/cross-frame' ? '<script>hintEvidence().then(result => parent.postMessage({ request: ' +
        evidence() + ', result }, ' + JSON.stringify('https://' + originHost + ':' + sitePort) +
        '));</script>' : ''));
  } else {
    res.writeHead(404).end();
  }
}

function generateFixtureCertificate(directory) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$rsa = [Security.Cryptography.RSA]::Create(2048)',
    "$request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=hints.test', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)",
    '$san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()',
    "$san.AddDnsName('hints.test')",
    "$san.AddDnsName('hints-other.test')",
    '$request.CertificateExtensions.Add($san.Build())',
    '$cert = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5), [DateTimeOffset]::UtcNow.AddHours(1))',
    "$tempRoot = $env:CLAUDE_HINTS_CERT_TEMP",
    "[IO.File]::WriteAllBytes((Join-Path $tempRoot 'fixture.pfx'), $cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx, 'ephemeral-lab-only'))",
    "[IO.File]::WriteAllBytes((Join-Path $tempRoot 'fixture.cer'), $cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))",
    '$cert.Dispose()',
    '$rsa.Dispose()'
  ].join('\n');
  execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, CLAUDE_HINTS_CERT_TEMP: directory }, windowsHide: true, timeout: 15000
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

let target;
let proxy;
try {
  generateFixtureCertificate(temp);
  const certificate = new X509Certificate(await readFile(path.join(temp, 'fixture.cer')));
  const certificatePin = certificate.fingerprint256;
  await writeFile(path.join(temp, 'fixture.pem'), certificate.toString(), { flag: 'wx' });
  target = https.createServer({ pfx: await readFile(path.join(temp, 'fixture.pfx')), passphrase }, serve);
  const sitePort = await listen(target);
  const authority = originHost + ':' + sitePort;
  const origin = 'https://' + authority;
  const crossAuthority = crossHost + ':' + sitePort;
  const crossOrigin = 'https://' + crossAuthority;
  let proxyCount = 0;
  proxy = http.createServer((_req, res) => res.writeHead(403).end());
  proxy.on('connect', (request, client, head) => {
    client.on('error', () => client.destroy());
    if (request.url !== authority && request.url !== crossAuthority) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: '127.0.0.1', port: sitePort });
    const dispose = () => { client.destroy(); upstream.destroy(); };
    hops.add(client);
    client.once('close', () => { hops.delete(client); dispose(); });
    upstream.once('error', dispose);
    upstream.once('close', dispose);
    upstream.once('connect', () => {
      proxyCount++;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  const proxyPort = await listen(proxy);
  const entry = path.join(temp, 'probe.cjs');
  await build({ entryPoints: [path.join(root, 'browser/tests/fixtures/client-hint-probe.mjs')],
    outfile: entry, bundle: true, platform: 'node', external: ['electron'], format: 'cjs' });
  const servicePreload = process.argv.includes('--check-service-preload') ? path.join(temp, 'worker-preload.cjs') : null;
  if (servicePreload) {
    await writeFile(servicePreload, `
      console.log('LAB worker preload ran');
      try {
        require('electron').contextBridge.executeInMainWorld({ func: function () {
          globalThis.labWorkerPreloadMarker = true;
        } });
      } catch (error) {
        console.log('LAB worker bridge result: ' + error.message);
      }
    `);
  }
  const data = path.join(temp, 'user-data');
  const settings = await loadSettings(data);
  settings.port = proxyPort;
  for (const id of ['A', 'B']) settings.profiles[id] = { language: 'en-US', zone: 'UTC', mail: '' };
  settings.profiles.A.fingerprint = { version: 1, localFontsOrigin: origin, limitClientHints: false };
  settings.profiles.B.fingerprint = { version: 1, localFontsOrigin: null, limitClientHints: true };
  await saveSettings(data, settings);
  const rounds = process.argv.includes('--once') ? 1 : 3;
  for (let round = 1; round <= rounds; round++) {
    const before = proxyCount;
    requestedHosts.clear();
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const options = { origin, crossOrigin, certificatePin, round, servicePreload, nativePrivacy };
    const child = spawn(executable, ['--user-data-dir=' + data, entry, data, path.join(root, 'browser/shell'), JSON.stringify(options)], {
      env, stdio: ['ignore', 'pipe', 'inherit'], cwd: root, windowsHide: false, timeout: 50000
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', text => { output += text; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    if (code !== 0 && output.trim()) console.error(output.trim());
    assert.equal(code, 0, 'Electron launch ' + round);
    const evidence = output.split(/\r?\n/).find(line => line.startsWith('LAB-EVIDENCE '));
    assert.ok(evidence, 'the renderer must return sanitized evidence');
    const processes = output.split(/\r?\n/).find(line => line.startsWith('LAB-PROCESS '));
    assert.ok(processes, 'missing concurrent renderer comparison');
    console.log(processes);
    const connections = proxyCount - before;
    assert.ok(connections >= 2, 'both sessions must reach the same fixture proxy');
    assert.deepEqual([...requestedHosts].sort(), [originHost, crossHost].sort(), 'the server must see both fixture hosts');
    console.log(JSON.stringify({ ...JSON.parse(evidence.slice('LAB-EVIDENCE '.length)), connections }));
  }
  await checkAccountContexts({ root, temp, executable, origin, crossOrigin, proxyPort });
} finally {
  for (const socket of hops) socket.destroy();
  await Promise.all([close(proxy), close(target)]);
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(parent));
  assert.match(path.basename(temp), /^client-hints-/);
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
