import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { DesktopUpdates, ReleaseDataError, downloadLabel } from '../update/desktop-updates.mjs';
import { desktopTarget, normalizeDesktopPolicy } from '../update/desktop-policy.mjs';
import { sha256, signReleaseManifest } from '../update/release-manifest.mjs';
import { createUpdateTransport } from '../update/proxy-transport.mjs';

const now = Date.parse('2026-11-23T04:00:00Z');
const fileBytes = Buffer.from('synthetic signed application');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const feed = 'https://manifest.example.test/win32-x64.json';
const base = 'https://downloads.example.test/windows/';
const location = base + 'ClaudeBrowser.exe';
const raw = {
  schema: 1, product: 'com.claudestudio.browser', channel: 'stable',
  publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  targets: { 'win32-x64': { feed, assets: [base], minSequence: 7, signerPins: ['b'.repeat(64)] } }
};
const target = desktopTarget(raw, 'win32', 'x64', '0.5.0');
const signal = AbortSignal.timeout(30_000);

function manifest(overrides = {}) {
  return signReleaseManifest({
    schema: 1, product: target.product, channel: target.channel, platform: 'win32', arch: 'x64',
    size: fileBytes.byteLength, sha256: sha256(fileBytes), url: location,
    version: '0.5.1', sequence: 7, expiresAt: now + 10_000, ...overrides
  }, privateKey);
}

async function sandbox(t, options = {}) {
  const parent = path.resolve(tmpdir());
  const root = await mkdtemp(path.join(parent, 'claude-desktop-update-'));
  const requests = [];
  const instances = [];
  let source = manifest();
  let content = fileBytes;
  const request = async (url, control) => {
    requests.push(url);
    if (options.request) return options.request(url, control);
    return new Response(url === feed ? source : content);
  };
  const create = overrides => {
    const updater = new DesktopUpdates({ root, target, request, now: () => now, ...options, ...overrides });
    instances.push(updater);
    return updater;
  };
  const updater = create();
  t.after(async () => {
    await Promise.all(instances.map(instance => instance.close()));
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^claude-desktop-update-/);
    await rm(root, { recursive: true, force: true });
  });
  return { root, updater, create, requests, manifest(value) { source = value; }, replace(bytes) { content = bytes; } };
}

test('生产策略固定 Ed25519、最低序号、HTTPS 路径前缀和平台身份', () => {
  assert.equal(normalizeDesktopPolicy(raw).targets['win32-x64'].minSequence, 7);
  assert.equal(target.allowAssetURL(new URL(location)), true);
  for (const url of [base + 'file.zip', base + '../file.exe', base + 'folder%2fescape.exe', base + 'file.exe?x=1',
    'https://downloads.example.test/windowsextra/file.exe', 'http://downloads.example.test/windows/file.exe']) {
    assert.equal(target.allowAssetURL(new URL(url)), false, url);
  }
  assert.throws(() => normalizeDesktopPolicy({ ...raw, publicKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  assert.throws(() => desktopTarget(raw, 'win32', 'x64', '0.5.0-preview.1'));
  assert.throws(() => desktopTarget(raw, 'darwin', 'arm64', '0.5.0'));
  assert.throws(() => normalizeDesktopPolicy({ ...raw, targets: { 'win32-x64': {
    ...raw.targets['win32-x64'], feed: 'https://127.0.0.1/feed.json'
  } } }));
});

test('检查同版本表示最新，生产最低序号和版本互相独立，默认只读取清单', async t => {
  const demo = await sandbox(t);
  demo.manifest(manifest({ version: '0.5.0' }));
  assert.equal(await demo.updater.check(signal), undefined);
  assert.deepEqual(demo.requests, [feed]);
  assert.equal(demo.updater.offer, undefined);
  demo.manifest(manifest({ version: '0.5.1', sequence: 6 }));
  await assert.rejects(demo.updater.check(signal), ReleaseDataError);
  demo.manifest(manifest({ version: '0.4.9', sequence: 20 }));
  await assert.rejects(demo.updater.check(signal), ReleaseDataError);
});

test('先接受较新响应，再到达的旧响应和同序异内容均被拒绝，重启也保持序号', async t => {
  const responses = [];
  const demo = await sandbox(t, { request: () => new Promise(resolve => responses.push(resolve)) });
  const waitForRequest = async index => {
    for (let attempt = 0; !responses[index] && attempt < 100; attempt++) await setTimeout(5);
    assert.ok(responses[index]);
  };
  const older = demo.updater.check(signal);
  const newer = demo.updater.check(signal);
  await waitForRequest(1);
  responses[1](new Response(manifest({ version: '0.6.0', sequence: 11 })));
  assert.equal(await newer, '0.6.0');
  responses[0](new Response(manifest({ version: '0.5.1', sequence: 9 })));
  await assert.rejects(older, ReleaseDataError);
  const next = demo.create();
  const incompatible = next.check(signal);
  await waitForRequest(2);
  responses[2](new Response(manifest({ version: '0.6.1', sequence: 11 })));
  await assert.rejects(incompatible, ReleaseDataError);
  const downgraded = next.check(signal);
  await waitForRequest(3);
  responses[3](new Response(manifest({ version: '0.5.9', sequence: 12 })));
  await assert.rejects(downgraded, ReleaseDataError);
  assert.equal(JSON.parse(await readFile(path.join(demo.root, 'update-state', 'win32-x64-stable.json'), 'utf8')).sequence, 11);
});

test('序号文件损坏或无法写入时不提供下载', async t => {
  const demo = await sandbox(t, { verifyPlatform: async () => {} });
  const root = path.join(demo.root, 'update-state');
  await writeFile(root, 'block state directory');
  await assert.rejects(demo.updater.check(signal));
  assert.equal(demo.updater.offer, undefined);
  await rm(root);
  await mkdir(root);
  await writeFile(path.join(root, 'win32-x64-stable.json'), '{"sequence":7}');
  await assert.rejects(demo.updater.check(signal), ReleaseDataError);
  assert.equal(demo.updater.offer, undefined);
});

test('显式下载两次校验，可重新验证并保存，保存不会覆盖现有文件', async t => {
  let checks = 0;
  const demo = await sandbox(t, { verifyPlatform: async (file, asset) => {
    assert.equal(sha256(await readFile(file)), asset.sha256);
    checks += 1;
  } });
  assert.equal(await demo.updater.check(signal), '0.5.1');
  assert.deepEqual(demo.requests, [feed]);
  const { token } = demo.updater.offer;
  assert.deepEqual(await demo.updater.download(token), { version: '0.5.1', token });
  assert.deepEqual(demo.requests, [feed, location]);
  const exported = path.join(demo.root, 'verified.exe');
  await demo.updater.saveVerified(token, exported);
  assert.equal(checks, 2);
  assert.deepEqual(await readFile(exported), fileBytes);
  await assert.rejects(demo.updater.saveVerified(token, exported), { code: 'EEXIST' });
  assert.deepEqual(await readFile(exported), fileBytes);
});

function interrupted(count, stalled = false) {
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(fileBytes.subarray(0, count)); },
    pull(controller) { if (!stalled) controller.error(new Error('connection reset')); }
  }), { headers: { 'content-length': String(fileBytes.length) } });
}

function remainder(offset, start = offset, bytes = fileBytes) {
  return new Response(bytes.subarray(offset), { status: 206, headers: {
    'content-range': 'bytes ' + start + '-' + (fileBytes.length - 1) + '/' + fileBytes.length,
    'content-length': String(fileBytes.length - offset)
  } });
}

test('安装版和便携版在断流与空闲超时后按实际落盘字节续传，签名检查仍执行', async t => {
  const demo = await sandbox(t);
  for (const setup of [false, true]) {
    const setupFeed = 'https://manifest.example.test/setup.json';
    const setupBase = 'https://downloads.example.test/setup/';
    const policy = setup ? desktopTarget({ ...raw, targets: { ...raw.targets,
      'win32-x64-setup': { ...raw.targets['win32-x64'], feed: setupFeed, assets: [setupBase] }
    } }, 'win32', 'x64', '0.5.0', 'setup') : target;
    const envelope = manifest(setup ? { edition: 'setup', url: setupBase + 'ClaudeBrowser-Setup.exe' } : {});
    const offsets = [];
    let verified = 0;
    const updater = demo.create({
      target: policy, retryDelays: [5], downloadIdleMs: 250,
      request: async (url, control, options) => {
        if (url === policy.feed) return new Response(envelope);
        offsets.push(options.offset);
        return offsets.length === 1 ? interrupted(9, setup) : remainder(options.offset);
      },
      verifyPlatform: async file => { assert.deepEqual(await readFile(file), fileBytes); verified++; }
    });
    await updater.check(signal);
    const progress = [];
    await updater.download(updater.offer.token, size => progress.push(size));
    assert.deepEqual(offsets, [0, 9]);
    assert.deepEqual(progress, [0, 9, fileBytes.length, fileBytes.length]);
    assert.equal(verified, 1);
  }
});

test('慢速下载持续收到数据时重置空闲计时，不因总用时超过空闲上限重传', async t => {
  let attempts = 0;
  const demo = await sandbox(t, {
    retryDelays: [1], downloadIdleMs: 400,
    request: async url => {
      if (url === feed) return new Response(manifest());
      attempts++;
      let offset = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          await setTimeout(85);
          controller.enqueue(fileBytes.subarray(offset, offset + 4));
          offset += 4;
          if (offset >= fileBytes.length) controller.close();
        }
      }));
    },
    verifyPlatform: async file => assert.deepEqual(await readFile(file), fileBytes)
  });
  await demo.updater.check(signal);
  await demo.updater.download(demo.updater.offer.token);
  assert.equal(attempts, 1);
});

test('重启后两种发行形式按签名清单续传，再次断流仍保留，安装前再次验签', async t => {
  for (const setup of [false, true]) {
    const demo = await sandbox(t);
    const setupBase = 'https://downloads.example.test/setup/';
    const policy = setup ? desktopTarget({ ...raw, targets: { ...raw.targets,
      'win32-x64-setup': { ...raw.targets['win32-x64'], feed: 'https://manifest.example.test/setup.json', assets: [setupBase] }
    } }, 'win32', 'x64', '0.5.0', 'setup') : target;
    const envelope = manifest(setup ? { edition: 'setup', url: setupBase + 'ClaudeBrowser-Setup.exe' } : {});
    const offsets = [];
    let verified = 0;
    for (let phase = 0; phase < 3; ++phase) {
      const updater = demo.create({
        target: policy, retryDelays: [],
        request: async (url, _control, options) => {
          if (url === policy.feed) return new Response(envelope);
          offsets.push(options.offset);
          if (!phase) return interrupted(6);
          if (phase === 1) return new Response(new ReadableStream({
            start(controller) { controller.enqueue(fileBytes.subarray(6, 11)); },
            pull(controller) { controller.error(new Error('reset')); }
          }), { status: 206, headers: remainder(6).headers });
          return remainder(options.offset);
        },
        verifyPlatform: async file => { assert.deepEqual(await readFile(file), fileBytes); verified++; }
      });
      await updater.check(signal);
      const token = updater.offer.token;
      if (phase < 2) await assert.rejects(updater.download(token));
      else {
        await updater.download(token);
        await updater.verifyReady(token);
      }
      await updater.close();
    }
    assert.deepEqual(offsets, [0, 6, 11]);
    assert.equal(verified, 2);
  }
});

test('跨重启清单变化或忽略范围则重下，损坏前缀与错位响应不交给安装器', async t => {
  for (const mode of ['changed', 'ignored', 'corrupt', 'wrong-range', 'exit']) {
    const demo = await sandbox(t);
    const started = Promise.withResolvers();
    const first = demo.create({ retryDelays: [], verifyPlatform: async () => assert.fail(),
      request: async url => url === feed ? new Response(manifest()) : interrupted(6, mode === 'exit') });
    await first.check(signal);
    const pending = assert.rejects(first.download(first.offer.token, n => { if (n) started.resolve(); }));
    await started.promise;
    if (mode !== 'exit') await pending;
    await first.close();
    await pending;
    const dir = path.join(demo.root, 'update-staging', 'win32-x64-stable');
    const [name] = await readdir(dir);
    assert.match(name, /^[0-9a-f]{64}\.part$/);
    if (mode === 'corrupt') await writeFile(path.join(dir, name), 'broken');
    const next = demo.create({ request: async (url, _control, options) => {
      if (url === feed) return new Response(manifest(mode === 'changed' ? { sequence: 8 } : {}));
      assert.equal(options.offset, mode === 'changed' ? 0 : 6);
      return ['changed','ignored'].includes(mode) ? new Response(fileBytes) :
        remainder(options.offset, mode === 'wrong-range' ? 2 : 6);
    }, verifyPlatform: async file => assert.deepEqual(await readFile(file), fileBytes) });
    await next.check(signal);
    const download = next.download(next.offer.token);
    if (['corrupt','wrong-range'].includes(mode)) {
      await assert.rejects(download, ReleaseDataError);
      assert.equal(next.ready, undefined);
    } else await download;
    await next.close();
    assert.deepEqual(await readdir(dir), []);
  }
});

test('服务端忽略 Range 时从零重下，不拼接旧前缀；中断次数有上限', async t => {
  for (const success of [true, false]) {
    let attempts = 0;
    const demo = await sandbox(t, {
      retryDelays: [1, 1], request: async url => {
        if (url === feed) return new Response(manifest());
        if (++attempts === 1) return interrupted(6);
        return success ? new Response(fileBytes) : new Response(null, { status: 503 });
      },
      verifyPlatform: async file => assert.deepEqual(await readFile(file), fileBytes)
    });
    await demo.updater.check(signal);
    const progress = [];
    const download = demo.updater.download(demo.updater.offer.token, size => progress.push(size));
    if (success) {
      await download;
      assert.deepEqual(progress.slice(0, 3), [0, 6, 0]);
      assert.equal(attempts, 2);
    } else {
      await assert.rejects(download);
      assert.equal(attempts, 3);
      assert.equal(demo.updater.ready, undefined);
    }
  }
});

test('错位续传、错误总长或哈希不重试，退避期清单过期不再取包', async t => {
  for (const mode of ['range', 'size', 'digest', 'expired']) {
    let attempts = 0;
    const demo = await sandbox(t, {
      now: () => now + (mode === 'expired' && attempts ? 11000 : 0),
      retryDelays: [1, 1], request: async url => {
        if (url === feed) return new Response(manifest());
        if (++attempts === 1) return interrupted(5);
        const reply = remainder(5, mode === 'range' ? 4 : 5, mode === 'digest' ? Buffer.alloc(fileBytes.length) : fileBytes);
        if (mode === 'size') reply.headers.set('content-range', 'bytes 5-27/900');
        return reply;
      },
      verifyPlatform: async () => assert.fail('no verification of invalid bytes')
    });
    await demo.updater.check(signal);
    await assert.rejects(demo.updater.download(demo.updater.offer.token), ReleaseDataError);
    assert.equal(attempts, mode === 'expired' ? 1 : 2);
    assert.equal(demo.updater.ready, undefined);
    assert.deepEqual(await readdir(path.join(demo.root, 'update-staging', 'win32-x64-stable')), []);
  }
});

test('更新代理的 GitHub 首跳和获准 CDN 都保留续传范围，直返 206 不改写成 200', async t => {
  const asset = 'https://github.com/example/project/releases/download/v0.5.1/ClaudeBrowser.exe';
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/abc-def';
  let direct = false;
  const ranges = [];
  const transport = createUpdateTransport({
    readPort: () => 1080,
    session: { webRequest: { onBeforeSendHeaders() {} }, async setProxy() {}, async closeAllConnections() {},
      async resolveProxy() { return 'PROXY 127.0.0.1:43123'; },
      async fetch(url, options) {
        assert.equal(url, cdn);
        ranges.push(options.headers.Range);
        assert.equal(options.redirect, 'error');
        return remainder(4);
      } },
    openRequest() {
      const request = new EventEmitter();
      request.setHeader = (name, value) => { assert.equal(name, 'Range'); ranges.push(value); };
      request.abort = () => {};
      request.end = () => {
        if (!direct) return request.emit('redirect', 302, 'GET', cdn);
        const response = Readable.from([fileBytes.subarray(4)]);
        response.statusCode = 206;
        response.headers = { 'content-range': [remainder(4).headers.get('content-range')] };
        request.emit('response', response);
      };
      return request;
    },
    async connect() { return { port: 43123, online: true, close() {} }; }
  });
  t.after(() => transport.close());
  for (direct of [false, true]) {
    const response = await transport.request(asset, signal, { githubRelease: true, offset: 4 });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), remainder(4).headers.get('content-range'));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fileBytes.subarray(4));
  }
  assert.deepEqual(ranges, ['bytes=4-', 'bytes=4-', 'bytes=4-']);
});

test('拒绝超限、截断、损坏和平台验签失败，清理暂存内容', async t => {
  let checks = 0;
  const demo = await sandbox(t, { retryDelays: [1, 1, 1], verifyPlatform: async () => {
    checks += 1;
    throw new Error('untrusted release signer');
  } });
  await demo.updater.check(signal);
  const { token } = demo.updater.offer;
  for (const bad of [Buffer.concat([fileBytes, Buffer.from('extra')]), fileBytes.subarray(1), Buffer.alloc(fileBytes.byteLength)]) {
    demo.replace(bad);
    await assert.rejects(demo.updater.download(token), ReleaseDataError);
  }
  assert.equal(checks, 0);
  demo.replace(fileBytes);
  await assert.rejects(demo.updater.download(token), /untrusted release signer/);
  assert.equal(checks, 1);
  assert.equal(demo.updater.ready, undefined);
  assert.deepEqual(await readdir(path.join(demo.root, 'update-state')), ['win32-x64-stable.json']);
  assert.deepEqual(await readdir(path.join(demo.root, 'update-staging', 'win32-x64-stable')), []);
});

test('旧确认令牌与过期清单无法保存或下载', async t => {
  let time = now;
  const demo = await sandbox(t, { verifyPlatform: async () => {}, now: () => time });
  await demo.updater.check(signal);
  const first = demo.updater.offer.token;
  await demo.updater.download(first);
  demo.manifest(manifest({ version: '0.6.0', sequence: 10 }));
  await demo.updater.check(signal);
  await assert.rejects(demo.updater.saveVerified(first, path.join(demo.root, 'old.exe')));
  await assert.rejects(demo.updater.download(first));
  const second = demo.updater.offer.token;
  time = now + 10_000;
  await assert.rejects(demo.updater.download(second), ReleaseDataError);
  assert.equal(demo.updater.ready, undefined);
});

test('安装交接绑定已验证的原包，准备时清单到期则禁止提交', async t => {
  let time = now;
  const demo = await sandbox(t, { verifyPlatform: async () => {}, now: () => time });
  await demo.updater.check(signal);
  const token = demo.updater.offer.token;
  await demo.updater.download(token);
  let reached = false;
  await assert.rejects(demo.updater.installVerified(token, async ({ file, candidate }, revalidate) => {
    assert.deepEqual(await readFile(file), fileBytes);
    assert.equal(candidate.state.digest, token);
    assert.equal(candidate.expiresAt, now + 10_000);
    reached = true;
    time = candidate.expiresAt;
    await revalidate();
    assert.fail('expired update reached commit');
  }), ReleaseDataError);
  assert.equal(reached, true);
});

test('退出时取消停滞的下载流并移除自有临时文件', async t => {
  let started;
  const received = new Promise(resolve => { started = resolve; });
  let canceled = false;
  const demo = await sandbox(t, {
    verifyPlatform: async () => {},
    async request(url) {
      if (url === feed) return new Response(manifest());
      return new Response(new ReadableStream({
        pull() { started(); }, cancel() { canceled = true; }
      }));
    }
  });
  await demo.updater.check(signal);
  const pending = assert.rejects(demo.updater.download(demo.updater.offer.token));
  await received;
  await demo.updater.close();
  await pending;
  assert.equal(canceled, true);
  assert.deepEqual(await readdir(path.join(demo.root, 'update-state')), ['win32-x64-stable.json']);
  assert.deepEqual(await readdir(path.join(demo.root, 'update-staging', 'win32-x64-stable')), []);
});

test('下一次启动只清理由中断留下的应用自有暂存目录和文件', async t => {
  const demo = await sandbox(t);
  const staging = path.join(demo.root, 'update-staging', 'win32-x64-stable');
  await mkdir(path.join(staging, 'package-Ab123c'), { recursive: true });
  await mkdir(path.join(staging, 'package-5896Ac'), { recursive: true });
  await writeFile(path.join(staging, 'package-Ab123c', 'ClaudeBrowser-0.5.1.exe'), 'partial');
  await writeFile(path.join(staging, 'package-5896Ac', 'user-file.txt'), 'preserve');
  await demo.updater.check(signal);
  assert.deepEqual(await readdir(staging), ['package-5896Ac']);
});

test('专用更新会话在代理设置完成前不发请求，拒绝 DIRECT，代理切换取消旧请求', async () => {
  let port = null;
  let route = 'DIRECT';
  let beforeSend;
  const calls = [];
  let lastSignal;
  const transport = createUpdateTransport({
    readPort: () => port,
    session: {
      webRequest: { onBeforeSendHeaders(_filter, handler) { beforeSend = handler; } },
      async setProxy(config) { calls.push(config); },
      async closeAllConnections() { calls.push('closeAllConnections'); },
      async resolveProxy() { calls.push('resolve'); return route; },
      async fetch(url, options) { calls.push(url); lastSignal = options.signal; return options; }
    },
    async connect(upstream) { calls.push(['connect', upstream]); return { port: 43123, online: true, close() { calls.push('close'); } }; }
  });
  await assert.rejects(transport.request(feed, signal));
  assert.deepEqual(calls, []);
  port = 32109;
  await assert.rejects(transport.request(feed, signal));
  assert.deepEqual(calls, [['connect', port], { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:43123',
    proxyBypassRules: '<-loopback>' }, 'closeAllConnections', 'resolve']);
  route = 'PROXY 127.0.0.1:43123';
  const request = await transport.request(feed, signal);
  assert.equal(request.redirect, 'error');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.referrerPolicy, 'no-referrer');
  beforeSend({ requestHeaders: { Cookie: 'secret', authorization: 'secret', Referer: 'secret', Accept: 'application/json' } },
    result => assert.deepEqual(result.requestHeaders, { Accept: 'application/json' }));
  transport.invalidate();
  assert.equal(lastSignal.aborted, true);
  assert.ok(calls.includes('close'));
  transport.close();
});


test('安装版和便携版各自接受签名清单和独立序号，拒绝交叉工件', async t => {
  const setupFeed = 'https://manifest.example.test/windows-setup.json';
  const setupBase = 'https://downloads.example.test/setup/';
  const setupURL = setupBase + 'ClaudeBrowser-Setup.exe';
  const config = { ...raw, targets: { ...raw.targets,
    'win32-x64-setup': { ...raw.targets['win32-x64'], feed: setupFeed, assets: [setupBase] }
  } };
  const setup = desktopTarget(config, 'win32', 'x64', '0.5.0', 'setup');
  const portable = desktopTarget(config, 'win32', 'x64', '0.5.0');
  assert.throws(() => normalizeDesktopPolicy({ ...config, targets: { ...config.targets,
    'win32-x64-setup': { ...config.targets['win32-x64-setup'], feed }
  } }), /各自/);
  const demo = await sandbox(t);
  const installed = demo.create({ target: setup, request: async () => new Response(manifest({
    edition: 'setup', sequence: 8, version: '0.5.6', url: setupURL
  })) });
  assert.equal(await installed.check(signal), '0.5.6');
  assert.equal(await demo.updater.check(signal), '0.5.1');
  assert.equal(portable.allowAssetURL(new URL(base + 'ClaudeBrowser-Setup.exe')), false);
  assert.equal(setup.allowAssetURL(new URL(setupBase + 'ClaudeBrowser.exe')), false);
  for (const wrong of [manifest({ url: setupURL }), manifest({ edition: 'setup', url: location })]) {
    const reject = demo.create({ target: setup, request: async () => new Response(wrong) });
    await assert.rejects(reject.check(signal), ReleaseDataError);
  }
  demo.manifest(manifest({ edition: 'setup', url: location }));
  await assert.rejects(demo.updater.check(signal), ReleaseDataError);
  assert.deepEqual((await readdir(path.join(demo.root, 'update-state'))).sort(),
    ['win32-x64-stable-setup.json', 'win32-x64-stable.json']);
});

test('签名的 GitHub Setup 经同一代理跳转到 CDN，下载后仍执行包校验', async t => {
  const setupFeed = 'https://raw.githubusercontent.com/example/project/windows-updates/win32-x64-setup.json';
  const setupBase = 'https://github.com/example/project/releases/download/';
  const setupURL = setupBase + 'windows-setup-v0.5.1/ClaudeBrowser-Setup.exe';
  const cdnURL = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/abcd-1234?sig=fixture';
  const config = { ...raw, targets: {
    'win32-x64-setup': { ...raw.targets['win32-x64'], feed: setupFeed, assets: [setupBase] }
  } };
  const setup = desktopTarget(config, 'win32', 'x64', '0.5.0', 'setup');
  assert.equal(setup.isGitHubReleaseAsset({ url: setupURL, version: '0.5.1' }), true);
  assert.equal(setup.isGitHubReleaseAsset({ url: setupURL, version: '0.5.2' }), false);
  assert.equal(setup.isGitHubReleaseAsset({ url: setupURL.replace('/example/', '/other/'), version: '0.5.1' }), false);
  assert.equal(setup.allowAssetURL(new URL(cdnURL)), false);

  const calls = [];
  let aborted = false;
  let verified = false;
  const transport = createUpdateTransport({
    readPort: () => 10810,
    session: {
      webRequest: { onBeforeSendHeaders() {} },
      async setProxy() {},
      async closeAllConnections() {},
      async resolveProxy(url) { calls.push(['route', url]); return 'PROXY 127.0.0.1:43123'; },
      async fetch(url, options) {
        calls.push(['fetch', url, options.redirect, options.credentials, options.referrerPolicy]);
        return new Response(url === setupFeed ? manifest({ edition: 'setup', url: setupURL }) : fileBytes);
      }
    },
    openRequest(options) {
      calls.push(['open', options.url, options.redirect, options.credentials, options.referrerPolicy]);
      const request = new EventEmitter();
      request.end = () => request.emit('redirect', 302, 'GET', cdnURL);
      request.abort = () => { aborted = true; };
      return request;
    },
    async connect() { return { port: 43123, online: true, close() {} }; }
  });
  t.after(() => transport.close());
  const demo = await sandbox(t);
  const updater = demo.create({ target: setup, request: transport.request, async verifyPlatform(file, candidate) {
    assert.equal(candidate.sha256, sha256(await readFile(file)));
    verified = true;
  } });
  assert.equal(await updater.check(signal), '0.5.1');
  assert.equal((await updater.download(updater.offer.token)).version, '0.5.1');
  assert.equal(aborted, true);
  assert.equal(verified, true);
  assert.deepEqual(calls, [
    ['route', setupFeed], ['fetch', setupFeed, 'error', 'omit', 'no-referrer'],
    ['route', setupURL], ['open', setupURL, 'manual', 'omit', 'no-referrer'],
    ['route', cdnURL], ['fetch', cdnURL, 'error', 'omit', 'no-referrer']
  ]);
});

test('GitHub 安装包拒绝意外跳转和直连，切换代理时中止在途请求', async t => {
  const asset = 'https://github.com/example/project/releases/download/windows-setup-v0.5.1/ClaudeBrowser-Setup.exe';
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/abcd-1234?sig=fixture';
  let status = 302;
  let redirect = cdn;
  let allowCdnProxy = false;
  let directResponse = false;
  let pause = false;
  let aborts = 0;
  let started;
  const transport = createUpdateTransport({
    readPort: () => 10810,
    session: {
      webRequest: { onBeforeSendHeaders() {} },
      async setProxy() {},
      async closeAllConnections() {},
      async resolveProxy(url) { return url === asset || allowCdnProxy ? 'PROXY 127.0.0.1:43123' : 'DIRECT'; },
      async fetch(_url, options) {
        assert.equal(options.redirect, 'error');
        throw new Error('进一步跳转被拒绝');
      }
    },
    openRequest() {
      const request = new EventEmitter();
      request.end = () => {
        if (pause) return started();
        if (!directResponse) return request.emit('redirect', status, 'GET', redirect);
        const response = Readable.from([fileBytes]);
        response.statusCode = 200;
        request.emit('response', response);
      };
      request.abort = () => { aborts++; };
      return request;
    },
    async connect() { return { port: 43123, online: true, close() {} }; }
  });
  t.after(() => transport.close());
  const options = { githubRelease: true };
  for (const bad of [cdn.replace('https:', 'http:'), cdn.replace('.com/', '.com.evil.test/'),
    cdn.replace('.com/', '.com:8443/'), cdn.replace('://', '://user@'),
    cdn.replace('github-production-release-asset', 'elsewhere'), cdn + '#fragment']) {
    redirect = bad;
    await assert.rejects(transport.request(asset, signal, options), /重定向不符合/);
  }
  redirect = cdn;
  status = 301;
  await assert.rejects(transport.request(asset, signal, options), /重定向不符合/);
  status = 302;
  await assert.rejects(transport.request(asset, signal, options), /代理不可用/);
  allowCdnProxy = true;
  await assert.rejects(transport.request(asset, signal, options), /进一步跳转被拒绝/);
  directResponse = true;
  const response = await transport.request(asset, signal, options);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), fileBytes);

  pause = true;
  const began = new Promise(resolve => { started = resolve; });
  const inFlight = transport.request(asset, signal, options);
  await began;
  transport.invalidate();
  await assert.rejects(inFlight, { name: 'AbortError' });
  assert.equal(aborts, 10);
});
test('GitHub v 标签只允许本版型、指定仓库和清单版本的更新包跳转', () => {
  const prefix = 'https://github.com/example/project/releases/download/';
  for (const edition of [undefined, 'setup']) {
    const id = edition ? 'win32-x64-setup' : 'win32-x64';
    const config = { ...raw, targets: { [id]: { ...raw.targets['win32-x64'], assets: [prefix] } } };
    const policy = desktopTarget(config, 'win32', 'x64', '0.11.0', edition);
    const url = prefix + 'v0.11.1/' + (edition ? 'ClaudeBrowser-Setup.exe' : 'ClaudeBrowser.exe');
    const allowed = url => policy.isGitHubReleaseAsset({ version: '0.11.1', url });
    assert.equal(allowed(url), true);
    for (const wrong of [url.replace('v0.11.1', 'v0.11.0'), url.replace('/example/', '/other/'),
      url.replace(/(-Setup)?\.exe$/, edition ? '.exe' : '-Setup.exe'), url + '.exe']) {
      assert.equal(allowed(wrong), false);
    }
  }
});

test('自签策略必须显式启用，缺省走系统信任，错误类型拒绝', () => {
  const config = projectTrust => ({ ...raw, targets: {
    'win32-x64': { ...raw.targets['win32-x64'], projectTrust }
  } });
  assert.equal(target.projectTrust, false);
  assert.equal(desktopTarget(config(true), 'win32', 'x64', '0.11.0').projectTrust, true);
  assert.throws(() => normalizeDesktopPolicy(config('true')), /项目签名/);
});

test('更新下载以签名总量和写入字节计进度，完成后仍须验签，失败可重试', async t => {
  const events = [];
  let fail = true;
  const { updater } = await sandbox(t, {
    request: async url => url === feed ? new Response(manifest()) : new Response(new ReadableStream({
      start(c) { c.enqueue(fileBytes.subarray(0, 5)); c.enqueue(fileBytes.subarray(5)); c.close(); }
    })),
    verifyPlatform: async () => {
      assert.deepEqual(events.at(-1), [fileBytes.length, fileBytes.length, true]);
      if (fail) throw Error('rejected');
    }
  });
  await updater.check(signal);
  const token = updater.offer.token;
  await assert.rejects(updater.download(token, (...event) => events.push(event)), /rejected/);
  assert.equal(updater.ready, undefined);
  const n = fileBytes.length;
  assert.deepEqual(events, [[0,n,false], [5,n,false], [n,n,false], [n,n,true]]);
  fail = false;
  events.length = 0;
  await updater.download(token, (...event) => events.push(event));
  assert.equal(events[0][0], 0);
  assert.equal(updater.ready.token, token);
  assert.match(downloadLabel(64 * 1048576, 100 * 1048576, false), /64%.*64.0 MB \/ 100.0 MB/);
  assert.match(downloadLabel(n, n, true), /验证更新包.*100%/);
});
