import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { reference } from './fixtures/media-reference.mjs';
import { runInNewContext } from 'node:vm';
import {
  buildFingerprintInitScript, buildWorkerFingerprintScript, deriveHardwareProfile, generateDeviceFingerprint
} from '../fingerprint.mjs';
import {
  checkIdleHibernateMinutes, checkProfile, checkProxyUrl, defaults, loadSettings, saveSettings
} from '../settings.mjs';
import { parseProxyTarget, startRelay } from '../relay.mjs';
import { choosePortableDirectory, readInstalledChoice, saveInstalledChoice } from '../shell/windows-edition.ts';
import { redactProxyUrl } from '../shell/model.ts';
import { EventEmitter as LinkEmitter } from 'node:events';
import { buildDiagnosticsReport, buildSanitizedBackup, LinkHistory, observeLinks } from '../shell/diagnostics.ts';

test('settings.json 写入保留 .bak 备份，主文件损坏时自动从备份恢复并隔离坏文件', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-settings-bak-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = {
    port: 7890,
    idleHibernateMinutes: 15,
    profiles: {
      A: checkProfile({ name: '工作一', group: '工作', language: 'en-US', zone: 'America/Los_Angeles', mail: '' }),
      B: checkProfile({ name: '个人二', group: '个人', language: 'ja-JP', zone: 'Asia/Tokyo', mail: '', proxyUrl: 'socks5://u1:p1@127.0.0.1:1080' })
    },
    mailboxes: {}
  };
  await saveSettings(root, first);
  const second = { ...first, port: 8899, idleHibernateMinutes: 60 };
  await saveSettings(root, second);

  // Corrupt primary settings.json -> loadSettings recovers from .bak and quarantines corrupt file.
  await writeFile(path.join(root, 'settings.json'), '{broken-json', 'utf8');
  const recovered = await loadSettings(root);
  assert.equal(recovered.port, 7890);
  assert.equal(recovered.idleHibernateMinutes, 15);
  assert.equal(recovered.profiles.A.group, '工作');
  assert.equal(recovered.profiles.B.proxyUrl, 'socks5://u1:p1@127.0.0.1:1080');
  assert.equal(await readFile(path.join(root, 'settings.json.corrupt'), 'utf8'), '{broken-json');

  const file = path.join(root, 'settings.json');
  const originalBackup = await readFile(file + '.bak', 'utf8');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), recovered);
  for (let i = 0; i < 2; ++i) assert.deepEqual(await loadSettings(root), recovered);
  await mkdir(path.join(root, 'electron'));
  const local = path.join(root, 'install');
  saveInstalledChoice(local, { kind: 'portable', root });
  await rm(file);
  assert.equal(choosePortableDirectory(root).toLowerCase(), root.toLowerCase());
  const chosen = readInstalledChoice(local);
  assert.deepEqual(await loadSettings(chosen.root, { repair: false }), recovered);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.deepEqual(await loadSettings(chosen.root), recovered);
  assert.deepEqual(await loadSettings(readInstalledChoice(local).root), recovered);
  assert.equal(await readFile(file + '.bak', 'utf8'), originalBackup);

  // If both primary and backup are invalid, error is surfaced rather than silently resetting user config.
  await writeFile(path.join(root, 'settings.json'), '{broken', 'utf8');
  await writeFile(path.join(root, 'settings.json.bak'), '{also-broken', 'utf8');
  await assert.rejects(() => loadSettings(root));
});

test('上游代理 URL 严格要求数字 IPv4（杜绝宿主 DNS 泄漏），并校验休眠时长与脱敏输出', () => {
  assert.equal(checkProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(checkProxyUrl('socks5h://alice:s3cr3t@127.0.0.1:1080'), 'socks5://alice:s3cr3t@127.0.0.1:1080');
  assert.equal(checkProxyUrl('http://user:pass@10.0.0.2:8080/'), 'http://user:pass@10.0.0.2:8080');
  assert.equal(redactProxyUrl('socks5://alice:s3cr3t@127.0.0.1:1080'), 'socks5://***@127.0.0.1:1080');
  assert.equal(redactProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');

  for (const bad of [
    'socks5://proxy.example.com:1080',
    'http://localhost:7890',
    'https://127.0.0.1:443',
    'socks5://999.0.0.1:1080',
    'http://127.0.0.1:7890/path',
    'http://127.0.0.1'
  ]) {
    assert.throws(() => checkProxyUrl(bad), 'rejects ' + bad);
  }

  assert.equal(checkIdleHibernateMinutes(0), 0);
  assert.equal(checkIdleHibernateMinutes(30), 30);
  assert.throws(() => checkIdleHibernateMinutes(3));
  assert.throws(() => checkIdleHibernateMinutes(2000));
  assert.deepEqual(parseProxyTarget('socks5://a:b@127.0.0.1:1080'), {
    protocol: 'socks5', host: '127.0.0.1', port: 1080, username: 'a', password: 'b'
  });
});

test('relay.mjs 支持带认证 HTTP 上游与带认证 SOCKS5 上游（ATYP=0x03 远程域名解析）', async t => {
  // 1. Target echo HTTP server representing an isolated virtual web origin.
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ host: req.headers.host, url: req.url, ok: true }));
  });
  await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve));
  t.after(() => targetServer.close());
  const targetPort = targetServer.address().port;

  // 2. Upstream authenticated HTTP proxy verifying Proxy-Authorization header.
  let seenHttpAuth = '';
  const authHttpProxy = http.createServer((req, res) => {
    seenHttpAuth = req.headers['proxy-authorization'] || '';
    const expected = 'Basic ' + Buffer.from('userH:passH').toString('base64');
    if (seenHttpAuth !== expected) {
      res.writeHead(407);
      res.end('Proxy Auth Required');
      return;
    }
    const forward = http.request({ host: '127.0.0.1', port: targetPort, path: new URL(req.url).pathname, headers: { host: new URL(req.url).host } }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    req.pipe(forward);
  });
  await new Promise(resolve => authHttpProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => authHttpProxy.close());
  const httpProxyPort = authHttpProxy.address().port;

  const httpRelay = await startRelay(`http://userH:passH@127.0.0.1:${httpProxyPort}`);
  t.after(() => httpRelay.close());
  const httpReply = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: httpRelay.port, path: 'http://virtual-http.test/hello', headers: { Host: 'virtual-http.test' } }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(httpReply.status, 200);
  assert.equal(httpReply.body.host, 'virtual-http.test');
  assert.equal(seenHttpAuth, 'Basic ' + Buffer.from('userH:passH').toString('base64'));

  // 3. Upstream authenticated SOCKS5 server verifying RFC 1929 auth & ATYP=0x03 remote domain.
  const socksEvents = [];
  const socksServer = net.createServer(sock => {
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting' && buf.length >= 2) {
        const n = buf[1];
        if (buf.length < 2 + n) return;
        const methods = buf.subarray(2, 2 + n);
        buf = buf.subarray(2 + n);
        assert.ok(methods.includes(0x02), 'SOCKS5 client offers username/password auth');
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
        const ok = user === 'userS' && pass === 'passS';
        sock.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) { sock.end(); return; }
        stage = 'connect';
      }
      if (stage === 'connect' && buf.length >= 5) {
        const atyp = buf[3];
        if (atyp !== 0x03) { sock.end(); return; }
        const hlen = buf[4];
        if (buf.length < 5 + hlen + 2) return;
        const destHost = buf.subarray(5, 5 + hlen).toString('utf8');
        const destPort = buf.readUInt16BE(5 + hlen);
        const rest = buf.subarray(7 + hlen);
        socksEvents.push({ atyp, destHost, destPort });
        stage = 'pipe';
        const up = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) up.write(rest);
          sock.pipe(up).pipe(sock);
        });
        up.on('error', () => sock.destroy());
      }
    });
  });
  await new Promise(resolve => socksServer.listen(0, '127.0.0.1', resolve));
  t.after(() => socksServer.close());
  const socksPort = socksServer.address().port;

  const socksRelay = await startRelay(`socks5://userS:passS@127.0.0.1:${socksPort}`);
  t.after(() => socksRelay.close());
  const socksReply = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: socksRelay.port, path: 'http://remote-socks.test/check', headers: { Host: 'remote-socks.test' } }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(socksReply.status, 200);
  assert.equal(socksReply.body.host, 'remote-socks.test');
  assert.equal(socksReply.body.url, '/check');
  assert.deepEqual(socksEvents, [{ atyp: 0x03, destHost: 'remote-socks.test', destPort: 80 }]);
});

test('Worker 指纹脚本覆盖 WebGL 与 OffscreenCanvas，且主文档与 Worker 种子一致', () => {
  const fpA = generateDeviceFingerprint('1111222233334444');
  const fpB = generateDeviceFingerprint('aaaabbbbccccdddd');
  const runWorker = (fp, makeScript = buildWorkerFingerprintScript) => {
    class WorkerNavigator {}
    class WebGLRenderingContext {}
    WebGLRenderingContext.prototype.getParameter = () => 'REAL_HOST_GPU';
    class OffscreenCanvasRenderingContext2D {}
    OffscreenCanvasRenderingContext2D.prototype.getImageData = (_x, _y, w, h) => ({
      width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(120)
    });
    const ctx = { WorkerNavigator, WebGLRenderingContext, OffscreenCanvasRenderingContext2D, globalThis: null };
    ctx.globalThis = ctx;
    runInNewContext(makeScript(fp), ctx);
    const nav = new WorkerNavigator();
    const gl = new WebGLRenderingContext();
    const c2d = new OffscreenCanvasRenderingContext2D();
    return {
      cpu: nav.hardwareConcurrency,
      mem: nav.deviceMemory,
      vendor: gl.getParameter(37445),
      renderer: gl.getParameter(37446),
      pixels: [...c2d.getImageData(0, 0, 16, 16).data]
    };
  };
  const a1 = runWorker(fpA);
  const a2 = runWorker(fpA);
  const b = runWorker(fpB);
  assert.equal(a1.vendor, fpA.webglVendor);
  assert.equal(a1.renderer, fpA.webglRenderer);
  for (const { pixels } of [a1, a2, b]) assert.deepEqual(pixels, Array(1024).fill(120));
  const oldWorker = fp => runWorker(fp, reference.buildWorkerFingerprintScript);
  assert.deepEqual(oldWorker(fpA).pixels, oldWorker(fpA).pixels, 'Worker OffscreenCanvas perturbation is deterministic');
  assert.notDeepEqual(oldWorker(fpA).pixels, oldWorker(fpB).pixels, 'Account A and B Worker OffscreenCanvas hashes differ');
  assert.ok(reference.buildFingerprintInitScript(fpA).includes('copyFromChannel'));
  assert.ok(!buildFingerprintInitScript(fpA).includes('copyFromChannel'));
  assert.ok(buildFingerprintInitScript(fpA).includes('enumerateDevices'));
  assert.ok(reference.buildFingerprintInitScript(fpA).includes('readPixels'));
  assert.ok(!buildFingerprintInitScript(fpA).includes('readPixels'));
  assert.ok(buildFingerprintInitScript(fpA).includes('getBattery'));
  assert.ok(reference.buildFingerprintInitScript(fpA).includes('getVoices'));
  assert.ok(!buildFingerprintInitScript(fpA).includes('getVoices'));

  // Verify deriveHardwareProfile distinguishes NVIDIA vs AMD/Intel hardware tables, voices, disk quotas & batteries.
  fpA.webglRenderer = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)';
  fpB.webglRenderer = 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11)';
  const hwA = deriveHardwareProfile(fpA, 'en-US');
  const hwB = deriveHardwareProfile(fpB, 'ja-JP');
  assert.equal(hwA.gpuCaps.maxViewportDim, 32767);
  assert.equal(hwB.gpuCaps.maxViewportDim, 16384);
  assert.equal(hwA.gpuCaps.maxVaryingVectors, 30);
  assert.equal(hwB.gpuCaps.maxVaryingVectors, 32);
  assert.equal(hwA.voices[0].lang, 'en-US');
  assert.equal(hwB.voices[0].lang, 'ja-JP');
  assert.equal(hwA.battery.charging, true);
  assert.notEqual(hwA.storageQuota, hwB.storageQuota);
});

test('脱敏配置备份与诊断报告严格隐藏代理密码、邮箱地址与凭据', () => {
  const settings = {
    port: 7890,
    idleHibernateMinutes: 30,
    profiles: {
      A: checkProfile({ name: '工作一', group: '工作', language: 'en-US', zone: 'America/Los_Angeles', mail: '', proxyUrl: 'socks5://secretUser:secretPass@127.0.0.1:1080' }),
      B: checkProfile({ ...defaults.profiles.B, name: '个人二' })
    },
    mailboxes: {
      '11111111-2222-4333-8444-555555555555': { name: '工作邮箱', address: 'private-user@example.com', url: 'https://mail.google.com/' }
    }
  };
  const backupJson = JSON.stringify(buildSanitizedBackup(settings));
  const diagJson = JSON.stringify(buildDiagnosticsReport({
    appVersion: '0.12.2', electronVersion: '45.4.1', chromiumVersion: '156.0',
    platform: 'win32', arch: 'x64', isolatedInstances: true, settings
  }));
  for (const secret of ['secretUser', 'secretPass', 'private-user@example.com']) {
    assert.ok(!backupJson.includes(secret), 'backup must not leak ' + secret);
    assert.ok(!diagJson.includes(secret), 'diagnostics must not leak ' + secret);
  }
  assert.equal(redactProxyUrl(settings.profiles.A.proxyUrl), 'socks5://***@127.0.0.1:1080');
  for (const report of [backupJson, diagJson]) {
    assert.ok(report.includes('"proxyMode":"socks5"'));
    assert.ok(!report.includes('127.0.0.1') && !report.includes('1080'));
  }
});

test('脱敏记录默认不写盘，开启后重启、重排、清除、停用及加密故障', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'link-history.bin');
  const owner = 'user@private.test', ids = [owner, 'B'];
  const settings = { profiles: { B: {}, [owner]: {} } };
  let warnings = 0;
  const vault = {
    isEncryptionAvailable: () => true,
    encryptString: s => {
      assert.doesNotMatch(s, /@|private|https|cookie|sensitive/i);
      return Buffer.from(s).reverse();
    },
    decryptString: b => b.reverse().toString()
  };
  const start = () => {
    const h = new LinkHistory();
    h.connect(root, vault, ids, () => warnings++);
    return h;
  };
  let h = start();
  h.record('link-tab', owner);
  h.flush();
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  h.setPersistent(true);
  for (let i = 0; i < 110; ++i) h.record('auth-start', owner);
  h.record('mail-routed', owner, 'B');
  h.record('https://private.test/?cookie=sensitive', owner);
  h.record('popup-open', 'B');
  h.flush();
  assert.doesNotMatch((await readFile(file)).toString(), /private|popup-open/);
  h = start();
  assert.equal(h.persistent, true);
  assert.equal(h.export(settings).length, 100);
  assert.deepEqual(h.export(settings).at(-2), { event: 'mail-routed', source: 2, target: 1 });
  h.forget(owner);
  h = start();
  assert.deepEqual(h.export(settings), [{ event: 'popup-open', source: 1 }]);
  h.setPersistent(false);
  assert.equal(start().persistent, false);
  assert.deepEqual(h.export(settings), []);
  assert.equal(warnings, 0);
  vault.isEncryptionAvailable = () => false;
  h.setPersistent(true);
  assert.equal(warnings, 1);
  assert.equal(h.persistent, false);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('诊断事件仅保留类型与动态序号，过滤链接内容、子框架和外部字段，按账号清理', () => {
  const history = new LinkHistory();
  const owner = 'user@private.test';
  const url = 'https://login.private.test/login?code=sensitive';
  const settings = { profiles: { B: {}, [owner]: {} } };
  const record = event => history.record(event, owner);
  const guest = new LinkEmitter();
  observeLinks(guest, false, record);
  guest.emit('did-start-navigation', { isMainFrame: false, url });
  guest.emit('did-navigate', {}, 'https://private.test/regular');
  guest.emit('did-start-navigation', { isMainFrame: true, url });
  guest.emit('will-redirect', { isMainFrame: true, url });
  guest.emit('did-navigate', {}, url);
  const popup = new LinkEmitter();
  observeLinks(popup, true, record);
  popup.emit('will-redirect', { isMainFrame: true, url });
  popup.emit('did-fail-load', {}, -7, 'sensitive', url, true);
  popup.emit('destroyed');
  record(url);
  history.record('mail-routed', owner, 'B');
  const rows = history.export(settings);
  assert.deepEqual(rows.map(row => row.event), ['auth-start','auth-redirect','auth-loaded',
    'popup-open','popup-redirect','popup-failed','popup-closed','mail-routed']);
  assert.deepEqual(rows.at(-1), { event: 'mail-routed', source: 2, target: 1 });
  assert.doesNotMatch(JSON.stringify(rows), /private|sensitive|@/);
  history.forget('B');
  assert.equal(history.export(settings).length, 7);
  for (let i = 0; i < 101; i++) record('popup-loaded');
  assert.equal(history.export(settings).length, 100);
  assert.equal(history.export({ profiles: { B: {} } }).length, 0);
  history.forget(owner);
  assert.deepEqual(history.export(settings), []);
});

test('匿名导出仅使用序号及选项，排除自由文本、网址、稳定标识与线路', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const user = 'hidden@example.test';
  const profile = checkProfile({ name: user, group: user, zone: 'Asia/Tokyo', language: 'en-US-x-hidden',
    mail: 'https://mail.test/' + user, fingerprint: { version: 1, localFontsOrigin: 'https://hidden.test',
      device: generateDeviceFingerprint('fabcde1234567890') }, proxyUrl: 'http://login:pass@192.0.2.5:6512' });
  const settings = { port: 4543, profiles: { [id]: profile, A: profile },
    mailboxes: { [id]: { name: user, address: user, url: profile.mail } } };
  const summary = buildSanitizedBackup(settings);
  assert.equal(summary.profiles[0].group, summary.profiles[1].group);
  const diag = buildDiagnosticsReport({ settings, snapshots: [] });
  for (const json of [JSON.stringify(summary), JSON.stringify(diag)]) {
    for (const marker of [id.slice(0, 8), 'hidden', 'mail.test', '192.0.2.5', '6512', '4543', 'login', 'pass', 'fabcde12'])
      assert.ok(!json.includes(marker), marker);
  }
});
