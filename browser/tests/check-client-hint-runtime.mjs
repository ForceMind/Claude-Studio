// Explicit Windows runtime probe. All traffic goes to a synthetic HTTPS origin through a loopback proxy.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { build } from 'esbuild';
import { loadSettings, saveSettings } from '../settings.mjs';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../../', import.meta.url));
const parent = path.join(root, '.prototype');
await mkdir(parent, { recursive: true });
const temp = await mkdtemp(path.join(parent, 'client-hints-'));
const originHost = 'hints.test';
const fields = {
  architecture: 'sec-ch-ua-arch',
  bitness: 'sec-ch-ua-bitness',
  platformVersion: 'sec-ch-ua-platform-version'
};
const hintHeaders = ['Sec-CH-UA-Arch', 'Sec-CH-UA-Bitness', 'Sec-CH-UA-Platform-Version'];
const acceptCH = hintHeaders.join(', ');
const passphrase = 'ephemeral-lab-only';
const hops = new Set();

function requestEvidence(headers) {
  return {
    fields: Object.keys(fields).filter(name => {
      const value = headers[fields[name]];
      return typeof value === 'string' && !!value && value !== '""';
    }),
    present: Object.keys(fields).filter(name => Object.hasOwn(headers, fields[name])),
    basic: ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'].filter(name => Object.hasOwn(headers, name)),
    hasUserAgent: Boolean(headers['user-agent']),
    language: headers['accept-language'] ?? null
  };
}

const readScript = [
  'async function readClientHints() {',
  '  const data = globalThis.navigator.userAgentData;',
  '  const keys = ' + JSON.stringify(Object.keys(fields)) + ';',
  '  const hints = data ? await data.getHighEntropyValues(keys) : {};',
  '  return { api: !!data,',
  '    js: keys.filter(key => typeof hints[key] === "string" && hints[key].length > 0),',
  '    jsPresent: keys.filter(key => Object.hasOwn(hints, key)),',
  '    basic: ["brands", "mobile", "platform"].filter(key => Object.hasOwn(hints, key)) };',
  '}',
  'const firstRead = readClientHints();',
  'globalThis.hintEvidence = async function () {',
  '  const initial = await firstRead;',
  '  const current = await readClientHints();',
  '  const echo = await fetch("/echo", {cache:"no-store"});',
  '  if (!echo.ok) throw new Error("The local evidence endpoint failed");',
  '  return { secure: isSecureContext, ...current, initial,',
  '    language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,',
  '    geolocationAllowed: globalThis.document?.featurePolicy?.allowsFeature("geolocation") ?? null,',
  '    accepted: echo.headers.get("accept-ch") === ' + JSON.stringify(acceptCH) + ',',
  '    http: await echo.json() };',
  '};'
].join('\n');

function serve(req, res) {
  const target = new URL(req.url, 'https://' + originHost);
  const path = target.pathname;
  const headers = {
    'Cache-Control': 'no-store',
    'Accept-CH': acceptCH,
    'Permissions-Policy': 'geolocation=(), ch-ua-high-entropy-values=*'
  };
  const evidence = () => JSON.stringify(requestEvidence(req.headers));
  if (req.method !== 'GET') {
    res.writeHead(405).end();
  } else if (path === '/echo') {
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end(evidence());
  } else if (path === '/worker.js') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
    res.end(readScript + '\n' + 'hintEvidence().then(result => postMessage({ request: ' + evidence() +
      ', result }), error => postMessage({ error: String(error) }));');
  } else if (['/page', '/frame', '/popup', '/after-popup'].includes(path)) {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Synthetic client hints probe</title><script>' + readScript + '</script>' +
      '<script type="application/json" id="request">' + evidence() + '</script>');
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
  const certificatePin = new X509Certificate(await readFile(path.join(temp, 'fixture.cer'))).fingerprint256;
  target = https.createServer({ pfx: await readFile(path.join(temp, 'fixture.pfx')), passphrase }, serve);
  const sitePort = await listen(target);
  const authority = originHost + ':' + sitePort;
  const origin = 'https://' + authority;
  let proxyCount = 0;
  proxy = http.createServer((_req, res) => res.writeHead(403).end());
  proxy.on('connect', (request, client, head) => {
    client.on('error', () => client.destroy());
    if (request.url !== authority) {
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
  const data = path.join(temp, 'user-data');
  const settings = await loadSettings(data);
  settings.port = proxyPort;
  for (const id of ['A', 'B']) settings.profiles[id] = { language: 'en-US', zone: 'UTC', mail: '' };
  settings.profiles.B.fingerprint = { version: 1, localFontsOrigin: null, limitClientHints: true };
  await saveSettings(data, settings);
  const rounds = process.argv.includes('--once') ? 1 : 3;
  for (let round = 1; round <= rounds; round++) {
    const before = proxyCount;
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const options = { origin, certificatePin, round };
    const child = spawn(electron, ['--user-data-dir=' + data, entry, data, path.join(root, 'browser/shell'), JSON.stringify(options)], {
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
    const connections = proxyCount - before;
    assert.ok(connections >= 2, 'both sessions must reach the same fixture proxy');
    console.log(JSON.stringify({ ...JSON.parse(evidence.slice('LAB-EVIDENCE '.length)), connections }));
  }
} finally {
  for (const socket of hops) socket.destroy();
  await Promise.all([close(proxy), close(target)]);
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(parent));
  assert.match(path.basename(temp), /^client-hints-/);
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
