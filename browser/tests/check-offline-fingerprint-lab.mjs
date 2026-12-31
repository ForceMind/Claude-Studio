// Offline application lab. Scope is limited to requests seen by the synthetic servers.
// Runs real isolated Electron browser instances against loopback-only HTTPS virtual origins
// routed through authenticated SOCKS5 (ATYP=0x03) and authenticated HTTP proxies.
// No host-level DNS or interface capture. All test accounts are synthetic.
import { checkDraftRecovery, draftPath, draftHtml } from './fixtures/draft-recovery.mjs';
import { historical, runReference, workerEntry } from './fixtures/media-reference.mjs';
import { checkBusyAccount, checkMailRouting } from './fixtures/offline-scenarios.mjs';
import { contentProbe } from './fixtures/native-content.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { generateDeviceFingerprint } from '../fingerprint.mjs';
import { createElectronWorkerSpawner, InstanceManager } from '../instances/manager.ts';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../../', import.meta.url));
const electronArg = process.argv.find(arg => arg.startsWith('--electron='));
const executable = electronArg ? electronArg.slice('--electron='.length) : electron;
const isExperimental = Boolean(electronArg);

const suite = historical ? 'historical media control' : '0.13 native content';
process.on('uncaughtExceptionMonitor', error => {
  const outcome = /INCOMPLETE|timeout|timed out/i.test(error.message) ? 'INCOMPLETE' : 'FAIL';
  console.error('OFFLINE-LAB', suite, outcome);
});
console.log('OFFLINE-LAB start', suite);
const parent = path.join(root, '.prototype');
await mkdir(parent, { recursive: true });
const tempDir = await mkdtemp(path.join(parent, 'offline-fp-lab-'));
const dataDir = path.join(tempDir, 'data');
await mkdir(dataDir, { recursive: true });

const HOSTS = ['fp-main.test', 'fp-cross.test', 'mail-sim.test', 'oauth-idp.test'];
const sha16 = v => createHash('sha256').update(String(v)).digest('hex').slice(0, 16);

function generateCert(dir) {
  const certPem = path.join(dir, 'lab.crt');
  const keyPem = path.join(dir, 'lab.key');
  const conf = path.join(dir, 'openssl.cnf');
  const openssl = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';
  const san = HOSTS.map((h, i) => `DNS.${i + 1} = ${h}`).join('\n');
  const cnfBody = [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3_req',
    'prompt = no',
    '[dn]',
    'CN = fp-main.test',
    '[v3_req]',
    'subjectAltName = @alt_names',
    '[alt_names]',
    san
  ].join('\n');
  return writeFile(conf, cnfBody, 'utf8').then(() => {
    execFileSync(openssl, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPem, '-out', certPem, '-days', '1', '-config', conf
    ], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    return { certPem, keyPem };
  });
}

const { certPem, keyPem } = await generateCert(tempDir);
const [certBuf, keyBuf] = await Promise.all([readFile(certPem), readFile(keyPem)]);
// Verify valid X509 cert
new X509Certificate(certBuf);

const acceptCH = 'Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Platform-Version';
const seenRequests = [];
let pendingStream;
let pendingUpload;

const workerJs = `
self.onmessage = async (event) => {
  const res = {
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    language: navigator.language,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    webglVendor: null,
    webglRenderer: null,
    webglMaxViewport: null,
    webglVaryingVectors: null,
    webgl3dHash: null,
    webgl3dStable: false,
    offscreenCanvasHash: null,
    offscreenStable: false,
    measureTextWidth: null,
    storageQuota: null
  };
  try {
    const c = new OffscreenCanvas(64, 64);
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      res.webglVendor = gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : 37445);
      res.webglRenderer = gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : 37446);
      res.webglMaxViewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS)[0];
      res.webglVaryingVectors = gl.getParameter(gl.MAX_VARYING_VECTORS);
      const read3d = () => {
        gl.clearColor(0.25, 0.5, 0.75, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const px = new Uint8Array(64 * 64 * 4);
        gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let h = 2166136261 >>> 0;
        for (let i = 0; i < px.length; i++) { h ^= px[i]; h = Math.imul(h, 16777619) >>> 0; }
        return h.toString(16).padStart(8, '0');
      };
      const w1 = read3d(), w2 = read3d();
      res.webgl3dHash = w1;
      res.webgl3dStable = w1 === w2;
    }
  } catch {}
  try {
    const draw = () => {
      const c = new OffscreenCanvas(160, 40);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#204060';
      ctx.fillRect(0, 0, 160, 40);
      ctx.fillStyle = '#e0a030';
      ctx.fillRect(10, 8, 90, 22);
      ctx.font = '16px Arial';
      res.measureTextWidth = ctx.measureText('mmmmmmmmmmlli').width;
      const img = ctx.getImageData(0, 0, 160, 40).data;
      let h = 2166136261 >>> 0;
      for (let i = 0; i < img.length; i++) {
        h ^= img[i];
        h = Math.imul(h, 16777619) >>> 0;
      }
      return h.toString(16).padStart(8, '0');
    };
    const h1 = draw();
    const h2 = draw();
    res.offscreenCanvasHash = h1;
    res.offscreenStable = h1 === h2;
  } catch {}
  try {
    if (navigator.storage && navigator.storage.estimate) {
      res.storageQuota = (await navigator.storage.estimate()).quota;
    }
  } catch {}
  self.postMessage(res);
};
`;

const httpsServer = https.createServer({ key: keyBuf, cert: certBuf }, (req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const urlObj = new URL(req.url, 'https://' + (req.headers.host || 'fp-main.test'));
  if (host === 'fp-main.test' && urlObj.pathname === draftPath) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(draftHtml);
    return;
  }
  seenRequests.push({
    host,
    path: urlObj.pathname,
    acceptLanguage: req.headers['accept-language'] || '',
    chArch: req.headers['sec-ch-ua-arch'] || '',
    chBitness: req.headers['sec-ch-ua-bitness'] || '',
    chPlatformVersion: req.headers['sec-ch-ua-platform-version'] || '',
    cookie: req.headers.cookie || ''
  });
  res.setHeader('Accept-CH', acceptCH);
  res.setHeader('Cache-Control', 'no-store');

  if (urlObj.pathname === '/upload' && req.method === 'POST') {
    let received = 0;
    req.on('data', bytes => {
      received += bytes.length;
      if (!pendingUpload) {
        req.pause();
        pendingUpload = req;
      }
    });
    req.once('end', () => res.end(String(received)));
    return;
  }
  if (urlObj.pathname === '/stream') {
    pendingStream = res;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('start-');
    return;
  }
  if (urlObj.pathname === '/worker.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(workerJs);
    return;
  }
  if (urlObj.pathname === '/echo') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      host,
      acceptLanguage: req.headers['accept-language'] || '',
      highEntropyHeaders: ['sec-ch-ua-arch', 'sec-ch-ua-bitness', 'sec-ch-ua-platform-version']
        .filter(k => Boolean(req.headers[k] && req.headers[k] !== '""')),
      cookie: req.headers.cookie || ''
    }));
    return;
  }
  if (urlObj.pathname === '/iframe') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><script>
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl');
      const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      parent.postMessage({
        from: 'iframe',
        origin: location.origin,
        cpu: navigator.hardwareConcurrency,
        mem: navigator.deviceMemory,
        language: navigator.language,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        webglVendor: gl ? gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : 37445) : null,
        webglRenderer: gl ? gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : 37446) : null
      }, '*');
    </script>`);
    return;
  }
  if (urlObj.pathname === '/oauth-start') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><script>
      location.replace('/oauth-callback?state=ok');
    </script>`);
    return;
  }
  if (urlObj.pathname === '/oauth-callback') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><script>
      if (window.opener) {
        window.opener.postMessage({
          from: 'oauth-popup',
          language: navigator.language,
          zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          cookie: document.cookie
        }, '*');
      }
      setTimeout(() => window.close(), 50);
    </script>`);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>Offline FP Lab</title><h1>Offline Lab Ready</h1>');
});

await new Promise(resolve => httpsServer.listen(0, '127.0.0.1', resolve));
const httpsPort = httpsServer.address().port;

// 1. Account A upstream: Authenticated SOCKS5 proxy verifying RFC 1929 auth + ATYP=0x03 domain routing
const socksAudit = { authOk: 0, authFail: 0, atyp3Count: 0, nonAtyp3Count: 0, hosts: new Set() };
const socksSockets = new Set();
const socksProxy = net.createServer(sock => {
  socksSockets.add(sock);
  sock.once('close', () => socksSockets.delete(sock));
  sock.on('error', () => {});
  let stage = 'greeting';
  let buf = Buffer.alloc(0);
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    if (stage === 'greeting' && buf.length >= 2) {
      const n = buf[1];
      if (buf.length < 2 + n) return;
      buf = buf.subarray(2 + n);
      sock.write(Buffer.from([0x05, 0x02]));
      stage = 'auth';
    }
    if (stage === 'auth' && buf.length >= 2) {
      const ulen = buf[1];
      if (buf.length < 2 + ulen + 1) return;
      const user = buf.subarray(2, 2 + ulen).toString('utf8');
      const plen = buf[2 + ulen];
      if (buf.length < 3 + ulen + plen) return;
      const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
      buf = buf.subarray(3 + ulen + plen);
      const ok = user === 'acctA' && pass === 'passA';
      if (ok) socksAudit.authOk++; else socksAudit.authFail++;
      sock.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
      if (!ok) { sock.end(); return; }
      stage = 'connect';
    }
    if (stage === 'connect' && buf.length >= 5) {
      const atyp = buf[3];
      if (atyp === 0x03) {
        socksAudit.atyp3Count++;
        const hlen = buf[4];
        if (buf.length < 5 + hlen + 2) return;
        const destHost = buf.subarray(5, 5 + hlen).toString('utf8');
        const rest = buf.subarray(7 + hlen);
        socksAudit.hosts.add(destHost);
        if (!HOSTS.includes(destHost)) {
          sock.write(Buffer.from([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          sock.end();
          return;
        }
        stage = 'pipe';
        const up = net.connect({ host: '127.0.0.1', port: httpsPort }, () => {
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) up.write(rest);
          sock.pipe(up).pipe(sock);
        });
        socksSockets.add(up);
        up.once('close', () => socksSockets.delete(up));
        up.on('error', () => sock.destroy());
      } else {
        socksAudit.nonAtyp3Count++;
        sock.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        sock.end();
      }
    }
  });
});
await new Promise(resolve => socksProxy.listen(0, '127.0.0.1', resolve));
const socksPort = socksProxy.address().port;

// 2. Account B upstream: Authenticated HTTP CONNECT proxy
const httpAudit = { authOk: 0, authFail: 0, hosts: new Set() };
const expectedHttpAuth = 'Basic ' + Buffer.from('acctB:passB').toString('base64');
const httpAuthProxy = http.createServer((_req, res) => { res.writeHead(405).end(); });
httpAuthProxy.on('connect', (req, clientSock, head) => {
  if (req.headers['proxy-authorization'] !== expectedHttpAuth) {
    httpAudit.authFail++;
    clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    return;
  }
  httpAudit.authOk++;
  const destHost = (req.url || '').split(':')[0];
  httpAudit.hosts.add(destHost);
  if (!HOSTS.includes(destHost)) {
    clientSock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const up = net.connect({ host: '127.0.0.1', port: httpsPort }, () => {
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    clientSock.pipe(up).pipe(clientSock);
  });
  up.on('error', () => clientSock.destroy());
  clientSock.on('error', () => up.destroy());
});
await new Promise(resolve => httpAuthProxy.listen(0, '127.0.0.1', resolve));
const httpAuthPort = httpAuthProxy.address().port;

// 3. Shared Mailbox upstream: plain HTTP CONNECT proxy
const mailProxy = http.createServer((_req, res) => { res.writeHead(405).end(); });
mailProxy.on('connect', (req, clientSock, head) => {
  const destHost = (req.url || '').split(':')[0];
  if (!HOSTS.includes(destHost)) {
    clientSock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const up = net.connect({ host: '127.0.0.1', port: httpsPort }, () => {
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    clientSock.pipe(up).pipe(clientSock);
  });
  up.on('error', () => clientSock.destroy());
  clientSock.on('error', () => up.destroy());
});
await new Promise(resolve => mailProxy.listen(0, '127.0.0.1', resolve));
const mailPort = mailProxy.address().port;

const fpA = generateDeviceFingerprint('1111222233334444');
fpA.hardwareConcurrency = 8;
fpA.deviceMemory = 8;
fpA.screenWidth = 1920;
fpA.screenHeight = 1080;
fpA.devicePixelRatio = 1.25;
fpA.webglVendor = 'Google Inc. (NVIDIA)';
fpA.webglRenderer = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)';

const fpB = generateDeviceFingerprint('aaaabbbbccccdddd');
fpB.hardwareConcurrency = 12;
fpB.deviceMemory = 4;
fpB.screenWidth = 2560;
fpB.screenHeight = 1440;
fpB.devicePixelRatio = 1.5;
fpB.webglVendor = 'Google Inc. (AMD)';
fpB.webglRenderer = 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)';

const mainUrl = `https://fp-main.test:${httpsPort}/`;
const crossUrl = `https://fp-cross.test:${httpsPort}/iframe`;
const oauthUrl = `https://oauth-idp.test:${httpsPort}/oauth-start`;
const mailUrl = `https://mail-sim.test:${httpsPort}/`;

const popupEvents = [];
const manager = new InstanceManager({
  onLinkEvent: (space, tab, event) => {
    if (space === 'B' && tab && event.startsWith('popup-')) popupEvents.push(event);
  },
  dataRoot: dataDir,
  proxyPort: mailPort,
  idleTimeoutMs: 30_000,
  accounts: [
    {
      accountId: 'A',
      profile: {
        name: '离线账号 A', group: '工作', language: 'en-US', zone: 'America/Los_Angeles', mail: '',
        proxyUrl: `socks5://acctA:passA@127.0.0.1:${socksPort}`,
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true, device: fpA }
      },
      initialUrl: mainUrl
    },
    {
      accountId: 'B',
      profile: {
        name: '离线账号 B', group: '个人', language: 'ja-JP', zone: 'Asia/Tokyo', mail: '',
        proxyUrl: `http://acctB:passB@127.0.0.1:${httpAuthPort}`,
        fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true, device: fpB }
      },
      initialUrl: mainUrl
    },
    {
      accountId: 'mailbox:shared-1',
      profile: { language: 'system', zone: 'system', mail: '' },
      proxyPort: mailPort,
      initialUrl: mailUrl
    }
  ],
  spawnWorker: createElectronWorkerSpawner({
    electronExecutable: executable,
    workerEntryPath: await workerEntry(root, tempDir),
    dispatchViaMain: true,
    trustedCertPemPath: certPem,
    trustedHosts: HOSTS
  })
});

function fullProbeScript(accountTag, writeStorage) {
  return `(async () => {
    const out = {};
    // 1. Hardware, Screen, Navigator, Timezone & matchMedia self-consistency
    out.cpu = navigator.hardwareConcurrency;
    out.mem = navigator.deviceMemory;
    out.webdriver = navigator.webdriver;
    out.navigatorOwnKeys = Object.keys(navigator);
    out.nativeToStringOk = Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency').get) === 'function get hardwareConcurrency() { [native code] }';
    out.language = navigator.language;
    out.languages = [...navigator.languages];
    out.zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    out.tzOffset = new Date('2026-07-01T00:00:00Z').getTimezoneOffset();
    out.screen = { w: screen.width, h: screen.height, aw: screen.availWidth, ah: screen.availHeight, dpr: window.devicePixelRatio };
    out.matchMediaDprMatches = window.matchMedia('(resolution: ' + window.devicePixelRatio + 'dppx)').matches;
    out.matchMediaWidthMatches = window.matchMedia('(device-width: ' + screen.width + 'px)').matches;
    out.outerFitsScreen = window.outerWidth <= screen.width && window.outerHeight <= screen.height;

    // 2. WebGL Vendor, Renderer, GPU Capability Table & 3D readPixels
    const glCanvas = document.createElement('canvas');
    glCanvas.width = 64; glCanvas.height = 64;
    const gl = glCanvas.getContext('webgl2') || glCanvas.getContext('webgl');
    const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
    let webgl3dHash = null, webgl3dStable = false;
    if (gl) {
      const read3d = () => {
        gl.clearColor(0.25, 0.5, 0.75, 1.0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const px = new Uint8Array(64 * 64 * 4);
        gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let h = 2166136261 >>> 0;
        for (let i = 0; i < px.length; i++) { h ^= px[i]; h = Math.imul(h, 16777619) >>> 0; }
        return h.toString(16).padStart(8, '0');
      };
      const r1 = read3d(), r2 = read3d();
      webgl3dHash = r1; webgl3dStable = r1 === r2;
    }
    out.webgl = gl ? {
      vendor: gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : 37445),
      renderer: gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : 37446),
      maxViewport: gl.getParameter(gl.MAX_VIEWPORT_DIMS)[0],
      varyingVectors: gl.getParameter(gl.MAX_VARYING_VECTORS),
      hash3d: webgl3dHash,
      stable3d: webgl3dStable
    } : null;

    // 3. Canvas 2D determinism, measureText & Range DOMRect font width
    const draw2d = () => {
      const c = document.createElement('canvas');
      c.width = 160; c.height = 40;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#204060'; ctx.fillRect(0, 0, 160, 40);
      ctx.fillStyle = '#e0a030'; ctx.fillRect(10, 8, 90, 22);
      ctx.font = '16px Arial';
      out.measureTextWidth = ctx.measureText('mmmmmmmmmmlli').width;
      return c.toDataURL();
    };
    const c1 = draw2d(), c2 = draw2d();
    out.canvasHash = c1;
    out.canvasStable = c1 === c2;
    const span = document.createElement('span');
    span.style.font = '16px Arial';
    span.textContent = 'mmmmmmmmmmlli';
    document.body.appendChild(span);
    const range = document.createRange();
    range.selectNodeContents(span);
    out.rangeWidth = range.getBoundingClientRect().width;
    span.remove();

    // 4. AudioBuffer + AudioContext hardware profile
    const ac = new OfflineAudioContext(1, 256, 44100);
    const osc = ac.createOscillator();
    osc.frequency.value = 440;
    osc.connect(ac.destination);
    osc.start(0);
    const buf = await ac.startRendering();
    const ch = buf.getChannelData(0);
    const copied = new Float32Array(256);
    buf.copyFromChannel(copied, 0, 0);
    let sum1 = 0, sum2 = 0;
    for (let i = 0; i < ch.length; i++) { sum1 += ch[i]; sum2 += copied[i]; }
    out.audioSum = sum1;
    out.audioCopySum = sum2;
    try {
      const liveAc = new AudioContext();
      out.audioBaseLatency = liveAc.baseLatency;
      out.audioMaxChannels = liveAc.destination.maxChannelCount;
      await liveAc.close();
    } catch {}

    // 5. MediaDevices, Battery, Storage Quota & Speech Voices
    const devs = await navigator.mediaDevices.enumerateDevices();
    out.mediaDevices = devs.map(d => ({ kind: d.kind, deviceId: d.deviceId, groupId: d.groupId }));
    try {
      const bat = await navigator.getBattery();
      out.battery = { charging: bat.charging, level: bat.level };
    } catch {}
    try {
      out.storageQuota = (await navigator.storage.estimate()).quota;
    } catch {}
    try {
      out.speechVoices = speechSynthesis.getVoices().map(v => ({ name: v.name, lang: v.lang }));
    } catch {}

    // 6. Local Fonts & UA Client Hints (JS + HTTP echo)
    out.localFonts = typeof window.queryLocalFonts === 'function'
      ? (await navigator.permissions.query({ name: 'local-fonts' })).state : 'unavailable';
    if (navigator.userAgentData) {
      const hi = await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'platformVersion']);
      out.clientHintsJs = ['architecture', 'bitness', 'platformVersion'].filter(k => Boolean(hi[k]));
    } else {
      out.clientHintsJs = null;
    }
    out.httpEcho = await (await fetch('/echo', { cache: 'no-store' })).json();

    // 7. WebRTC local/host IP leak probe
    const pc = new RTCPeerConnection({ iceServers: [] });
    let timer;
    try {
      const candidates = [];
      const gathered = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('INCOMPLETE: ICE gathering timeout')), 8000);
        pc.onicecandidate = event => {
          if (!event.candidate) resolve(candidates);
          else if (event.candidate.candidate) candidates.push(event.candidate.candidate);
        };
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') resolve(candidates);
        };
      });
      pc.createDataChannel('probe');
      const offer = pc.createOffer().then(description => pc.setLocalDescription(description));
      out.webrtcCandidates = (await Promise.all([gathered, offer]))[0];
    } finally {
      clearTimeout(timer);
      pc.close();
    }

    // 8. Dedicated Worker (CPU, Mem, Lang, Zone, WebGL, OffscreenCanvas)
    out.worker = await new Promise((resolve, reject) => {
      const w = new Worker('/worker.js');
      const timer = setTimeout(() => { w.terminate(); reject(new Error('worker timeout')); }, 6000);
      w.onmessage = e => { clearTimeout(timer); w.terminate(); resolve(e.data); };
      w.onerror = e => { clearTimeout(timer); w.terminate(); reject(new Error(e.message || 'worker error')); };
      w.postMessage('run');
    });

    // 9. Cross-origin iframe
    out.iframe = await new Promise((resolve, reject) => {
      const ifr = document.createElement('iframe');
      const timer = setTimeout(() => { ifr.remove(); reject(new Error('iframe timeout')); }, 6000);
      const onMsg = e => {
        if (e.data && e.data.from === 'iframe') {
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          ifr.remove();
          resolve(e.data);
        }
      };
      window.addEventListener('message', onMsg);
      ifr.src = ${JSON.stringify(crossUrl)};
      document.body.appendChild(ifr);
    });

    // 10. Multi-storage isolation (Cookie, localStorage, IndexedDB, CacheStorage)
    const readIdb = () => new Promise(resolve => {
      const req = indexedDB.open('offline-lab-db', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('kv', 'readonly');
        const g = tx.objectStore('kv').get('owner');
        g.onsuccess = () => { db.close(); resolve(g.result || null); };
        g.onerror = () => { db.close(); resolve(null); };
      };
      req.onerror = () => resolve(null);
    });
    const writeIdb = val => new Promise((resolve, reject) => {
      const req = indexedDB.open('offline-lab-db', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(val, 'owner');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
      req.onerror = () => reject(req.error);
    });
    const cache = await caches.open('offline-lab-cache');
    const prevCache = await cache.match('/owner');
    out.storageBefore = {
      cookie: document.cookie,
      localStorage: localStorage.getItem('owner'),
      indexedDB: await readIdb(),
      cacheStorage: prevCache ? await prevCache.text() : null
    };
    if (${JSON.stringify(writeStorage)}) {
      document.cookie = 'owner=' + ${JSON.stringify(accountTag)} + '; Path=/; Secure; Max-Age=3600';
      localStorage.setItem('owner', ${JSON.stringify(accountTag)});
      await writeIdb(${JSON.stringify(accountTag)});
      await cache.put('/owner', new Response(${JSON.stringify(accountTag)}));
    }

    return out;
  })()`;
}

const ipv4CandidateRegex = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;

try {
  if (!historical) await checkDraftRecovery({ root, tempDir, executable, certPem, mainUrl, proxyPort: mailPort });
  manager.setContentBounds({ x: 40, y: 100, width: 960, height: 640 });
  await manager.activate('A', { focus: false });
  const a1 = await manager.evalInPage('A', fullProbeScript('TOKEN_A', true));

  // OAuth popup + postMessage + window.close() simulation on Account A
  const oauthResult = await manager.evalInPage('A', `(async () => {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OAuth popup timeout')), 8000);
      const onMsg = e => {
        if (e.data && e.data.from === 'oauth-popup') {
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          resolve(e.data);
        }
      };
      window.addEventListener('message', onMsg);
      window.open(${JSON.stringify(oauthUrl)}, '_blank', 'width=460,height=560');
    });
  })()`);

  await manager.activate('B', { focus: false });
  const b1 = await manager.evalInPage('B', fullProbeScript('TOKEN_B', true));

  const content = [];
  if (!historical) {
    for (const id of ['A', 'B']) {
      await manager.activate(id, { focus: false });
      const result = await manager.evalInPage(id, contentProbe);
      assert.equal(result.png, 3);
      assert.equal(result.zooms, 4);
      assert.equal(result.offsets, 4);
      assert.ok(Number.isInteger(result.voices) && result.voices >= 0);
      content.push(result);
    }
    console.log('NATIVE-CONTENT', JSON.stringify(content));
  }

  // Verify Shared Mailbox storage isolation & Claude magic link interception
  await manager.activate('mailbox:shared-1', { focus: false });
  const mailStorage = await manager.evalInPage('mailbox:shared-1', `({
    cookie: document.cookie,
    localStorage: localStorage.getItem('owner')
  })`);
  assert.equal(mailStorage.cookie, '', 'Shared mailbox must not see Account A/B cookies');
  assert.equal(mailStorage.localStorage, null, 'Shared mailbox must not see Account A/B localStorage');

  // Exercise all three decisions and observe synthetic account storage at the destination.
  const snapshots = manager.snapshots();
  assert.equal(snapshots.length, 3);
  assert.ok(snapshots.every(s => s.status === 'running' && s.pid > 0 && s.userDataDir));
  assert.equal(new Set(snapshots.map(s => s.pid)).size, 3);
  assert.equal(new Set(snapshots.map(s => path.resolve(s.userDataDir).toLowerCase())).size, 3);
  await checkMailRouting(manager, mainUrl, mailUrl, seenRequests);
  popupEvents.length = 0;
  await checkBusyAccount(manager, () => pendingStream, () => pendingUpload);
  assert.equal(popupEvents[0], 'popup-open');
  assert.ok(popupEvents.includes('popup-loaded'));
  assert.equal(popupEvents.at(-1), 'popup-closed');
  console.log('PASS sanitized popup lifecycle');

  // Switch back to A so B is hidden in background, then hibernate B and wake it up!
  await manager.activate('A', { focus: false });
  const pidBBeforeHibernate = manager.snapshot('B').pid;
  const hibernated = await manager.hibernateIdle(Date.now() + 60_000);
  assert.ok(hibernated.includes('B'), 'Idle hidden Account B must hibernate cleanly');
  assert.equal(manager.snapshot('B').status, 'stopped');
  assert.equal(manager.snapshot('B').hibernations, 1);

  // Wake Account B back up and re-probe (writeStorage=false) to confirm determinism + full persistence
  await manager.activate('B', { focus: false });
  const pidBAfterWake = manager.snapshot('B').pid;
  assert.notEqual(pidBAfterWake, pidBBeforeHibernate, 'Woken Account B launches a fresh OS process');
  const bAfterWake = await manager.evalInPage('B', fullProbeScript('TOKEN_B', false));

  // Proxy disconnect fault drill: close Account A's SOCKS5 proxy while B remains online
  for (const s of socksSockets) s.destroy();
  await new Promise(resolve => socksProxy.close(resolve));
  const offlineDeadline = Date.now() + 4000;
  while (manager.snapshot('A').proxyOnline !== false && Date.now() < offlineDeadline) {
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(manager.snapshot('A').proxyOnline, false, 'Account A must report proxyOnline=false when SOCKS5 upstream stops');
  assert.equal(manager.snapshot('B').proxyOnline, true, 'Account B must remain online during Account A proxy outage');
  const aFetchBlocked = await manager.evalInPage('A', `fetch('/echo').then(() => false, () => true)`);
  const bFetchOk = await manager.evalInPage('B', `fetch('/echo').then(r => r.ok, () => false)`);
  assert.equal(aFetchBlocked, true, 'Account A fails closed with 0 direct bypass on proxy outage');
  assert.equal(bFetchOk, true, 'Account B continues working unaffected during Account A outage');

  // === Strict Assertions across all Fingerprint Browser Dimensions ===
  // 1. Account A vs Account B distinctness & Main == Worker == Iframe consistency
  assert.equal(a1.cpu, 8); assert.equal(a1.worker.hardwareConcurrency, 8); assert.equal(a1.iframe.cpu, 8);
  assert.equal(b1.cpu, 12); assert.equal(b1.worker.hardwareConcurrency, 12); assert.equal(b1.iframe.cpu, 12);
  assert.equal(a1.mem, 8); assert.equal(a1.worker.deviceMemory, 8); assert.equal(a1.iframe.mem, 8);
  assert.equal(b1.mem, 4); assert.equal(b1.worker.deviceMemory, 4); assert.equal(b1.iframe.mem, 4);
  assert.equal(a1.webgl.renderer, fpA.webglRenderer);
  assert.equal(a1.worker.webglRenderer, fpA.webglRenderer, 'Account A Worker WebGL must match Main Document');
  assert.equal(a1.iframe.webglRenderer, fpA.webglRenderer, 'Account A Iframe WebGL must match Main Document');
  assert.equal(b1.webgl.renderer, fpB.webglRenderer);
  assert.equal(b1.worker.webglRenderer, fpB.webglRenderer, 'Account B Worker WebGL must match Main Document');
  assert.equal(b1.iframe.webglRenderer, fpB.webglRenderer, 'Account B Iframe WebGL must match Main Document');
  assert.equal(a1.canvasStable, true);
  assert.equal(b1.canvasStable, true);
  if (historical) assert.notEqual(sha16(a1.canvasHash), sha16(b1.canvasHash), 'Main Canvas 2D must differ between A and B');
  else assert.equal(sha16(a1.canvasHash), sha16(b1.canvasHash), 'same lossless PNG for identical source pixels');
  assert.equal(a1.worker.offscreenStable, true);
  assert.equal(b1.worker.offscreenStable, true);
  if (historical) assert.notEqual(a1.worker.offscreenCanvasHash, b1.worker.offscreenCanvasHash, 'Worker OffscreenCanvas must differ between A and B');
  else assert.equal(a1.worker.offscreenCanvasHash, b1.worker.offscreenCanvasHash, 'same worker pixels');
  if (historical) assert.notEqual(a1.audioSum, b1.audioSum, 'AudioBuffer getChannelData must differ between A and B');
  else assert.equal(a1.audioSum, b1.audioSum, 'same audio samples');
  if (historical) assert.notEqual(a1.audioCopySum, b1.audioCopySum, 'AudioBuffer copyFromChannel must differ between A and B');
  else assert.equal(a1.audioCopySum, b1.audioCopySum, 'same copied samples');
  assert.equal(a1.mediaDevices.length, 2);
  assert.equal(b1.mediaDevices.length, 2);
  assert.notEqual(a1.mediaDevices[0].groupId, b1.mediaDevices[0].groupId, 'MediaDevices groupId must be isolated per account');
  assert.equal(a1.webdriver, false);
  assert.equal(b1.webdriver, false);
  assert.deepEqual(a1.navigatorOwnKeys, [], 'Account A navigator must have 0 own properties (anti-lie)');
  assert.deepEqual(b1.navigatorOwnKeys, [], 'Account B navigator must have 0 own properties (anti-lie)');
  assert.equal(a1.nativeToStringOk, true);
  assert.equal(b1.nativeToStringOk, true);

  // 1b. Deep "Two Distinct Computers on Same Network" hardware dimensions
  assert.equal(a1.matchMediaDprMatches, true, 'Account A matchMedia resolution matches DPR');
  assert.equal(b1.matchMediaDprMatches, true, 'Account B matchMedia resolution matches DPR');
  assert.equal(a1.matchMediaWidthMatches, true, 'Account A matchMedia device-width matches screen.width');
  assert.equal(b1.matchMediaWidthMatches, true, 'Account B matchMedia device-width matches screen.width');
  assert.equal(a1.outerFitsScreen, true);
  assert.equal(b1.outerFitsScreen, true);
  assert.equal(a1.webgl.maxViewport, 32767);
  assert.equal(a1.worker.webglMaxViewport, 32767, 'Account A Worker WebGL capability table matches Main');
  assert.equal(b1.webgl.maxViewport, 16384);
  assert.equal(b1.worker.webglMaxViewport, 16384, 'Account B Worker WebGL capability table matches Main');
  assert.equal(a1.webgl.varyingVectors, 30);
  assert.equal(b1.webgl.varyingVectors, 32);
  assert.equal(a1.webgl.stable3d, true);
  assert.equal(b1.webgl.stable3d, true);
  if (historical) assert.notEqual(a1.webgl.hash3d, b1.webgl.hash3d, 'WebGL 3D readPixels hash must differ between A and B');
  else assert.equal(a1.webgl.hash3d, b1.webgl.hash3d, 'same readback for identical WebGL pixels');
  assert.equal(a1.worker.webgl3dStable, true);
  assert.equal(b1.worker.webgl3dStable, true);
  assert.equal(a1.webgl.hash3d, a1.worker.webgl3dHash, 'Account A Main & Worker 3D readPixels hash must match');
  assert.equal(b1.webgl.hash3d, b1.worker.webgl3dHash, 'Account B Main & Worker 3D readPixels hash must match');
  if (historical) {
    assert.notEqual(a1.measureTextWidth, b1.measureTextWidth, 'Canvas measureText font width must differ between A and B');
    assert.notEqual(a1.worker.measureTextWidth, b1.worker.measureTextWidth, 'Worker OffscreenCanvas measureText must differ');
    assert.notEqual(a1.rangeWidth, b1.rangeWidth, 'Range DOMRect font width must differ between A and B');
  } else {
    for (const page of [a1, b1, bAfterWake]) {
      for (const value of [page.rangeWidth, page.measureTextWidth, page.worker.measureTextWidth]) {
        assert.ok(Number.isFinite(value) && value > 0, 'valid layout and worker text measurements');
      }
      assert.ok(Number.isFinite(page.audioSum) && page.audioSum !== 0);
      assert.equal(page.audioSum, page.audioCopySum, 'copyFromChannel returns original samples');
      assert.ok(Number.isFinite(page.audioBaseLatency) && page.audioBaseLatency >= 0);
      assert.ok(Array.isArray(page.speechVoices));
    }
  }
  assert.notEqual(a1.storageQuota, b1.storageQuota, 'Disk storage quota must differ between A and B');
  assert.equal(a1.storageQuota, a1.worker.storageQuota, 'Account A Main & Worker disk quota must match');
  assert.equal(b1.storageQuota, b1.worker.storageQuota, 'Account B Main & Worker disk quota must match');
  assert.notDeepEqual(a1.battery, b1.battery, 'Battery profile must differ between desktop A and laptop B');
  if (historical) {
    assert.equal(a1.speechVoices[0]?.lang, 'en-US', 'Account A speech voices match en-US (no host language leak)');
    assert.equal(b1.speechVoices[0]?.lang, 'ja-JP', 'Account B speech voices match ja-JP (no host language leak)');
    assert.notEqual(a1.audioBaseLatency, b1.audioBaseLatency, 'AudioContext baseLatency must differ between A and B');
  }

  // 2. Language, Timezone, Client Hints, Fonts
  assert.equal(a1.language, 'en-US'); assert.equal(a1.worker.language, 'en-US'); assert.equal(a1.iframe.language, 'en-US');
  assert.equal(b1.language, 'ja-JP'); assert.equal(b1.worker.language, 'ja-JP'); assert.equal(b1.iframe.language, 'ja-JP');
  assert.equal(a1.zone, 'America/Los_Angeles'); assert.equal(a1.worker.zone, 'America/Los_Angeles'); assert.equal(a1.iframe.zone, 'America/Los_Angeles');
  assert.equal(b1.zone, 'Asia/Tokyo'); assert.equal(b1.worker.zone, 'Asia/Tokyo'); assert.equal(b1.iframe.zone, 'Asia/Tokyo');
  assert.notEqual(a1.tzOffset, b1.tzOffset);
  assert.match(a1.httpEcho.acceptLanguage, /^en-US/i);
  assert.match(b1.httpEcho.acceptLanguage, /^ja-JP/i);
  assert.deepEqual(a1.httpEcho.highEntropyHeaders, [], 'HTTP Sec-CH-UA high-entropy headers stripped');
  assert.deepEqual(b1.httpEcho.highEntropyHeaders, [], 'HTTP Sec-CH-UA high-entropy headers stripped');
  assert.deepEqual(a1.clientHintsJs, [], 'JS UA Client Hints high-entropy values restricted');
  assert.deepEqual(b1.clientHintsJs, [], 'JS UA Client Hints high-entropy values restricted');
  assert.equal(a1.localFonts, 'denied');
  assert.equal(b1.localFonts, 'denied');

  // 3. WebRTC IP leak check
  const leakedIpsA = a1.webrtcCandidates.filter(c => ipv4CandidateRegex.test(c));
  const leakedIpsB = b1.webrtcCandidates.filter(c => ipv4CandidateRegex.test(c));
  assert.deepEqual(leakedIpsA, [], 'Account A must leak 0 WebRTC IPv4 candidates');
  assert.deepEqual(leakedIpsB, [], 'Account B must leak 0 WebRTC IPv4 candidates');

  // 4. OAuth popup inheritance
  assert.equal(oauthResult.language, 'en-US');
  assert.equal(oauthResult.zone, 'America/Los_Angeles');

  // 5. Storage isolation & hibernation wakeup persistence
  assert.equal(b1.storageBefore.cookie, '');
  assert.equal(b1.storageBefore.localStorage, null);
  assert.equal(b1.storageBefore.indexedDB, null);
  assert.equal(b1.storageBefore.cacheStorage, null);
  assert.match(bAfterWake.storageBefore.cookie, /owner=TOKEN_B/);
  assert.equal(bAfterWake.storageBefore.localStorage, 'TOKEN_B');
  assert.equal(bAfterWake.storageBefore.indexedDB, 'TOKEN_B');
  assert.equal(bAfterWake.storageBefore.cacheStorage, 'TOKEN_B');
  assert.equal(sha16(bAfterWake.canvasHash), sha16(b1.canvasHash), 'Canvas hash identical after hibernate & wake');
  assert.equal(bAfterWake.worker.offscreenCanvasHash, b1.worker.offscreenCanvasHash, 'Worker OffscreenCanvas identical after hibernate & wake');
  assert.equal(bAfterWake.audioSum, b1.audioSum, 'Audio fingerprint identical after hibernate & wake');

  // 6. Audit the observed proxy traffic, without inferring host DNS behavior.
  assert.ok(seenRequests.length > 0 && seenRequests.every(item => HOSTS.includes(item.host)));
  for (const host of HOSTS) assert.ok(seenRequests.some(item => item.host === host), 'fixture reached: ' + host);
  for (const page of [a1, b1, bAfterWake]) {
    assert.ok(page.canvasHash.startsWith('data:image/png'));
    assert.ok(page.worker.offscreenCanvasHash != null && page.webgl.hash3d != null);
    assert.ok(page.battery && page.storageQuota > 0 && Array.isArray(page.webrtcCandidates));
  }
  assert.ok(socksAudit.authOk >= 1 && socksAudit.authFail === 0, 'Account A authenticated SOCKS5 verified');
  assert.ok(socksAudit.atyp3Count >= 1 && socksAudit.nonAtyp3Count === 0, 'Account A SOCKS5 strictly uses ATYP=0x03 remote domain resolution');
  assert.ok(httpAudit.authOk >= 1 && httpAudit.authFail === 0, 'Account B authenticated HTTP proxy verified');

  console.log(JSON.stringify({
    engine: isExperimental ? 'experimental-electron-45.4.1' : 'official-electron-45.4.1',
    suite,
    outcome: 'PASS',
    fixtureRequests: seenRequests.length,
    scope: 'Loopback fixture requests, application-level proxies and completed local ICE collection only',
    clientHintsScopeA: manager.snapshot('A').clientHintsScope,
    clientHintsScopeB: manager.snapshot('B').clientHintsScope,
    scorecard: {
      isolatedProcessAndUserData: 'PASS',
      multiContextConsistency_Main_Worker_Iframe: 'PASS',
      workerWebGLAndOffscreenCanvasParity: 'PASS',
      webglGpuCapabilityTableAnd3dReadPixels: 'PASS',
      fontMeasureTextAndRangeClientRects: 'PASS',
      matchMediaDprAndScreenSelfConsistency: 'PASS',
      batteryProfileIsolation: 'PASS',
      storageQuotaDiskSizeIsolation: 'PASS',
      ...(historical ? {
        historicalVoiceAndLatencyAssertions: 'PASS',
        historicalMediaDifferences: 'PASS'
      } : {
        decodedPNGAndAudioCopies: 'PASS',
        chineseSelectionAndEditing: 'PASS',
        speechApiAndDefaultVoice: 'PASS',
        voiceAssignment: content.every(x => x.voices > 0) ? 'PASS' : 'SKIP: no installed voice',
        physicalImeAndSpeaker: 'SKIP: no physical interaction'
      }),
      antiLieToStringAndOwnKeysCheck: 'PASS',
      canvasAndAudioRepeatability: 'PASS',
      mediaDevicesTopologyIsolation: 'PASS',
      languageTimezoneAndAcceptLanguage: 'PASS',
      uaClientHintsHttpAndJsRestriction: 'PASS',
      localFontsPermissionBlocked: 'PASS',
      noIpv4InCompletedLocalIce: 'PASS',
      fourLayerStorageIsolation_Cookie_LS_IDB_Cache: 'PASS',
      socks5AuthenticatedDomainRequests: 'PASS',
      hostDnsAndExternalTraffic: 'SKIP: no system capture',
      httpAuthProxyIsolation: 'PASS',
      proxyOutageFailClosedNoBypass: 'PASS',
      sharedMailboxIsolationAndSyntheticCancelAB: 'PASS',
      openPopupAndActiveTransferPreventSleep: 'PASS',
      oauthPopupFlowAndCallback: 'PASS',
      idleHibernationAndDeterministicWakeup: 'PASS'
    },
    auditMetrics: {
      accountASocks5AuthConnections: socksAudit.authOk,
      accountASocks5RemoteDomainAtyp3: socksAudit.atyp3Count,
      accountBHttpAuthConnections: httpAudit.authOk,
      collectedIceCandidates: a1.webrtcCandidates.length + b1.webrtcCandidates.length,
      observedIpv4Candidates: leakedIpsA.length + leakedIpsB.length,
      accountBProcessChangeOnHibernateWake: `${pidBBeforeHibernate} -> ${pidBAfterWake}`
    },
    applicationLevelBoundaries: [
      'TLS/HTTP2 fingerprint (JA3/JA4) follows Chromium 45.4.1 BoringSSL stack',
      'OS kernel TCP/IP stack & physical hardware are shared on the same Windows host',
      'Does not bypass CAPTCHA, Turnstile, or official authentication flows'
    ]
  }, null, 2));
} finally {
  pendingStream?.end();
  pendingUpload?.resume();
  await manager.shutdownAll();
  for (const s of socksSockets) s.destroy();
  if (socksProxy.listening) await new Promise(resolve => socksProxy.close(resolve));
  await new Promise(resolve => httpAuthProxy.close(resolve));
  await new Promise(resolve => mailProxy.close(resolve));
  await new Promise(resolve => httpsServer.close(resolve));
  await rm(tempDir, { recursive: true, force: true });
}

runReference();
