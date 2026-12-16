import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  bundle: true, platform: 'node', format: 'cjs', write: false,
  entryPoints: [fileURLToPath(new URL('../shell/network.ts', import.meta.url))],
  external: ['electron', '../relay.mjs']
});
const loadNetwork = new Function('require', 'module', outputFiles[0].text);
const profile = { language: 'en-US', zone: 'America/Los_Angeles', mail: '' };

function makeNetwork({ native = false, collide = false } = {}) {
  const sessions = new Map();
  const electron = {
    app: { getPreferredSystemLanguages: () => ['en-US'] },
    session: {
      defaultSession: native ? { setRestrictHighEntropyUserAgentHints() {} } : undefined,
      fromPartition(partition, options) {
        if (collide && sessions.size) return sessions.values().next().value;
        const state = {
          options,
          nativeUpdates: [],
          webRequest: {
            onBeforeSendHeaders(_filter, callback) { state.headers = callback; },
            onHeadersReceived(_filter, callback) { state.responseHeaders = callback; },
            onBeforeRequest(_filter, callback) { state.request = callback; }
          },
          getUserAgent() { return 'Chromium test'; },
          setUserAgent() {},
          flushStorageData() { state.storageFlushed = true; },
          cookies: { async flushStore() { state.cookiesFlushed = true; } },
          setPermissionCheckHandler(callback) { state.checkPermission = callback; },
          setPermissionRequestHandler(callback) { state.requestPermission = callback; },
          setDisplayMediaRequestHandler() {},
          setDevicePermissionHandler() {},
          on() {},
          async setProxy(proxy) { state.proxy = proxy; },
          async closeAllConnections() {}
        };
        if (native) {
          state.setRestrictHighEntropyUserAgentHints = async restricted => { state.nativeUpdates.push(restricted); };
        }
        assert.ok(!sessions.has(partition));
        sessions.set(partition, state);
        return state;
      }
    }
  };
  const module = { exports: {} };
  loadNetwork(id => {
    if (id === 'electron') return electron;
    if (id === '../relay.mjs') return {
      startRelay: async port => ({ port, online: true, close() { this.online = false; } })
    };
    return require(id);
  }, module);
  return { network: new module.exports.AccountNetwork(() => {}), sessions };
}

test('原生提示策略在创建时绑定账号，已存在会话更新时排除邮箱和其他账号', async () => {
  const { network, sessions } = makeNetwork({ native: true });
  const restricted = { ...profile, fingerprint: { version: 1, localFontsOrigin: null, limitClientHints: true } };
  await network.applyNativeClientHints('A', restricted);
  assert.equal(sessions.size, 0, '保存未打开的账号不会提前启动 Chromium 会话');

  const a = await network.connect('A', 42873, restricted);
  const b = await network.connect('B', 42873, profile);
  const mailbox = await network.connect('mailbox:synthetic', 42873, restricted);
  assert.deepEqual(a.session.options, { restrictHighEntropyUserAgentHints: true });
  assert.deepEqual(b.session.options, { restrictHighEntropyUserAgentHints: false });
  assert.deepEqual(mailbox.session.options, { restrictHighEntropyUserAgentHints: false });
  assert.deepEqual(a.session.nativeUpdates, [true]);
  assert.deepEqual(b.session.nativeUpdates, [false]);
  assert.deepEqual(mailbox.session.nativeUpdates, []);

  await network.disconnect('A');
  await network.applyNativeClientHints('A', profile);
  assert.deepEqual(a.session.nativeUpdates, [true, false]);
  assert.deepEqual(b.session.nativeUpdates, [false]);
  assert.deepEqual(mailbox.session.nativeUpdates, []);

  a.session.setRestrictHighEntropyUserAgentHints = async () => { throw new Error('native acknowledgement failed'); };
  await assert.rejects(network.connect('A', 42873, profile), /native acknowledgement failed/);
  assert.equal(network.status('A', 42873), 'offline');
  assert.equal(network.status('B', 42873), 'online');
});

function makeContents(id, session, sendCommand) {
  const events = new EventEmitter();
  return Object.assign(events, {
    id, session,
    setWebRTCIPHandlingPolicy(policy) { this.webRTC = policy; },
    stop() { this.stopped = true; },
    isDestroyed() { return false; },
    getUserAgent() { return 'Chromium test'; },
    debugger: Object.assign(new EventEmitter(), { attach() {}, isAttached: () => true, sendCommand })
  });
}

test('同代理会话分别处理字体访问，只授予目标主框架并在断开后失效', async () => {
  const { network } = makeNetwork();
  const origin = 'https://fonts.example.test';
  const allowed = { ...profile, fingerprint: { version: 1, localFontsOrigin: origin } };
  const a = await network.connect('A', 42873, allowed);
  const b = await network.connect('B', 42873, profile);
  const mailbox = await network.connect('mailbox:synthetic', 42873, allowed);
  function verify(session, contents, expected, url = origin, main = true, permission = 'local-fonts') {
    const details = { isMainFrame: main, requestingUrl: url + '/document' };
    assert.equal(session.checkPermission(contents, permission, url, details), expected);
    let requested;
    session.requestPermission(contents, permission, result => { requested = result; }, details);
    assert.equal(requested, expected);
  }
  const pages = [];
  for (const [id, space] of [a, b, mailbox].entries()) {
    const contents = makeContents(id + 1, space.session, async () => {});
    await network.preparePopup(contents, space);
    pages.push(contents);
  }
  verify(a.session, pages[0], true);
  verify(a.session, pages[0], false, 'https://another.example.test');
  verify(a.session, pages[0], false, origin, false);
  verify(a.session, pages[0], false, origin, true, 'media');
  verify(a.session, pages[1], false);
  verify(b.session, pages[1], false);
  verify(mailbox.session, pages[2], false);
  await network.disconnect('A');
  verify(a.session, pages[0], false);
  const next = await network.connect('A', 42873, profile);
  const current = makeContents(42, next.session, async () => {});
  await network.preparePopup(current, next);
  verify(next.session, current, false);
});

test('跨分区意外返回同一会话时禁止配置或清除原账号数据', async () => {
  const { network } = makeNetwork({ collide: true });
  const a = await network.connect('A', 42873, profile);
  const headers = a.session.headers;
  a.session.clearData = () => assert.fail('must not clear A');
  await assert.rejects(network.connect('B', 42873, profile), /归属冲突/);
  await assert.rejects(network.clearAccountData('B', profile), /归属冲突/);
  await assert.rejects(network.connect('mailbox:shared', 42873, profile), /归属冲突/);
  assert.equal(a.session.headers, headers);
  assert.equal(network.canReuse('A', a), true);
});

function navigation(session, details) {
  return new Promise(resolve => session.request({resourceType: 'mainFrame', ...details}, resolve));
}

test('安装退出前刷新已配置账号的存储和 Cookie，失败时向调用方报错', async () => {
  const { network, sessions } = makeNetwork();
  await network.connect('A', 42873, profile);
  await network.connect('B', 42873, profile);
  await network.flushStorage();
  assert.equal(sessions.size, 2);
  for (const account of sessions.values()) {
    assert.equal(account.storageFlushed, true);
    assert.equal(account.cookiesFlushed, true);
  }
  sessions.get('persist:account-B').cookies.flushStore = async () => { throw new Error('profile write failed'); };
  await assert.rejects(network.flushStorage(), /profile write failed/);
});

test('原生弹窗首请求先走发起账号代理，网页初始化可等导航开始后完成', async () => {
  const { network, sessions } = makeNetwork();
  const space = await network.connect('A', 42873, profile);
  const session = sessions.get('persist:account-A');
  assert.equal(session.proxy.proxyRules, 'http://127.0.0.1:42873');
  const calls = [];
  let beginNavigation;
  const requestStarted = new Promise(resolve => { beginNavigation = resolve; });
  const popup = makeContents(10, session, async (command, options) => {
    calls.push([command, options]);
    await requestStarted;
  });
  const preferences = network.preparePopup(popup, space);
  assert.equal(popup.webRTC, 'disable_non_proxied_udp');
  let reply;
  session.request({ resourceType: 'mainFrame', webContents: popup }, result => { reply = result; });
  assert.deepEqual(reply, {}, '弹窗首请求必须立即放行，网页环境可以等导航开始');
  const headers = await new Promise(resolve => session.headers({ requestHeaders: {} }, resolve));
  assert.equal(headers.requestHeaders['Accept-Language'], 'en-US,en;q=0.9');
  beginNavigation();
  assert.equal(await preferences, undefined);
  assert.equal(calls[0][1].acceptLanguage, 'en-US,en');
  assert.deepEqual(calls[1], ['Emulation.setTimezoneOverride', { timezoneId: profile.zone }]);
  popup.emit('destroyed');
  assert.deepEqual(await navigation(session, { webContentsId: popup.id }), { cancel: true });
});

test('账号不匹配、代理失效及重新连接后的旧弹窗都保持拦截', async () => {
  const { network, sessions } = makeNetwork();
  const a = await network.connect('A', 42873, profile);
  const b = await network.connect('B', 42874, profile);
  const popup = makeContents(11, a.session, async () => {});
  const wrong = makeContents(12, b.session, () => assert.fail('Wrong session should remain unconfigured'));
  const wrongTab = makeContents(15, b.session, () => assert.fail('must not prepare wrong tab'));
  assert.equal(await network.prepare(wrongTab, a, 'synthetic-empty.html'), false);
  assert.equal(wrongTab.stopped, true);
  assert.equal(await network.preparePopup(wrong, a), '账号会话不匹配');
  assert.equal(wrong.stopped, true);
  assert.deepEqual(await navigation(b.session, { webContentsId: wrong.id }), { cancel: true });
  assert.equal(await network.preparePopup(popup, a), undefined);
  assert.deepEqual(await navigation(b.session, { webContentsId: popup.id }), { cancel: true });
  a.relay.online = false;
  assert.deepEqual(await navigation(a.session, { webContentsId: popup.id }), { cancel: true });
  await network.disconnect('A');
  const next = await network.connect('A', 42875, profile);
  assert.equal(next.session, a.session);
  assert.equal(sessions.get('persist:account-A').proxy.proxyRules, 'http://127.0.0.1:42875');
  assert.deepEqual(await navigation(next.session, { webContentsId: popup.id }), { cancel: true });
});

test('弹窗给出脱敏失败阶段，普通标签仍等待本地引导和时区设置', async () => {
  const { network } = makeNetwork();
  const space = await network.connect('A', 42873, profile);
  const popup = makeContents(13, space.session, async command => {
    if (command === 'Emulation.setTimezoneOverride') throw new Error('private login value');
  });
  assert.equal(await network.preparePopup(popup, space), '应用网页时区失败');

  let finishBootstrap;
  const tab = makeContents(14, space.session, async () => {});
  tab.loadFile = () => new Promise(resolve => { finishBootstrap = resolve; });
  tab.executeJavaScript = async () => undefined;
  const preferences = network.prepare(tab, space, 'synthetic-empty.html');
  let replied = false;
  const request = navigation(space.session, { webContentsId: tab.id }).then(result => {
    replied = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(replied, false);
  finishBootstrap();
  assert.equal(await preferences, true);
  assert.deepEqual(await request, { cancel: false });
});

test('邮箱分区拦截 Claude 请求，只向已登记的顶层 GET 发起选择，邮箱 OAuth 保留原会话', async () => {
  const { network, sessions } = makeNetwork();
  const mailbox = await network.connect('mailbox:synthetic-1', 42873, profile);
  const sameMailbox = await network.connect('mailbox:synthetic-1', 42873, profile);
  const otherMailbox = await network.connect('mailbox:synthetic-2', 42873, profile);
  const accountA = await network.connect('A', 42873, profile);
  assert.equal(mailbox, sameMailbox);
  assert.notEqual(mailbox.session, otherMailbox.session);
  assert.notEqual(mailbox.session, accountA.session);
  assert.equal(sessions.get('persist:mailbox-synthetic-1'), mailbox.session);
  const source = makeContents(22, mailbox.session, async () => {});
  const a = makeContents(23, accountA.session, async () => {});
  const offered = [];
  await network.preparePopup(source, mailbox, url => offered.push(url));
  await network.preparePopup(a, accountA);
  const url = 'https://claude.ai/login?code=synthetic';
  const request = { method: 'GET', webContentsId: source.id, url };
  for (const extra of [
    { method: 'POST' }, { resourceType: 'subFrame' }, { resourceType: 'xhr' },
    { webContentsId: a.id }, { url: 'http://claude.ai/login' },
    { url: 'https://claude.ai:449/login' }, { url: 'https://claude.ai./login' },
    { url: 'https://fake.claude.ai/login' }, { url: 'https://name:pass@claude.ai/login' },
    { uploadData: [{}] }
  ]) assert.deepEqual(await navigation(mailbox.session, { ...request, ...extra }), { cancel: true });
  assert.deepEqual(offered, []);
  source.stopped = false;
  const reply = await new Promise(resolve => mailbox.session.request({ resourceType: 'mainFrame', ...request }, response => {
    assert.equal(source.stopped, true, 'abort the source navigation before rejecting the network request');
    resolve(response);
  }));
  assert.deepEqual(reply, { cancel: true });
  assert.deepEqual(offered, [url]);
  assert.deepEqual(await navigation(mailbox.session, { ...request, url: 'https://claude.ai.example.test/login' }), {});
  assert.deepEqual(offered, [url]);
  assert.deepEqual(await navigation(mailbox.session, { ...request, method: 'POST', url: 'https://accounts.google.com/signin' }), {});
  assert.deepEqual(await navigation(accountA.session, { ...request, webContentsId: a.id }), {});
  await network.flushStorage();
  assert.ok(mailbox.session.storageFlushed && mailbox.session.cookiesFlushed);
  source.emit('destroyed');
  assert.deepEqual(await navigation(mailbox.session, request), { cancel: true });
  assert.deepEqual(offered, [url]);
});

test('dedicated workers receive only language, child frames also receive timezone, navigation stays live', async () => {
  const { network } = makeNetwork();
  const owner = await network.connect('A', 42873, { ...profile, language: 'ja-JP', zone: 'Asia/Tokyo' });
  const sent = [];
  const popup = makeContents(67, owner.session, async (command, params, session) => {
    if (session) sent.push({ command, params, session });
  });
  assert.equal(await network.preparePopup(popup, owner), undefined);
  function emit(type, sessionId) {
    popup.debugger.emit('message', {}, 'Target.attachedToTarget', {
      targetInfo: { type }, sessionId, waitingForDebugger: false
    });
  }
  emit('service_worker', 'unrelated');
  emit('shared_worker', 'unrelated');
  emit('worker', 'dedicated');
  emit('iframe', 'nested');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.filter(item => item.session !== 'nested'), [
    { command: 'Emulation.setUserAgentOverride', params: { userAgent: '', acceptLanguage: 'ja-JP,ja' }, session: 'dedicated' }
  ]);
  assert.equal(sent.find(item => item.command === 'Emulation.setTimezoneOverride').params.timezoneId, 'Asia/Tokyo');
  assert.equal(sent.find(item => item.command === 'Emulation.setUserAgentOverride').params.acceptLanguage, 'ja-JP,ja');
  assert.equal(sent.find(item => item.command === 'Target.setAutoAttach').params.waitForDebuggerOnStart, false);
  popup.emit('destroyed');
  assert.equal(popup.debugger.listenerCount('message'), 0);
});

test('system locale skips child setup and a child error does not block navigation', async () => {
  const { network } = makeNetwork();
  const system = await network.connect('B', 42873, { ...profile, language: 'system', zone: 'system' });
  const local = makeContents(68, system.session, async command => {
    assert.notEqual(command, 'Target.setAutoAttach');
  });
  assert.equal(await network.preparePopup(local, system), undefined);
  assert.equal(local.debugger.listenerCount('message'), 0);
  const owner = await network.connect('A', 42873, profile);
  const options = [];
  const popup = makeContents(69, owner.session, async (command, params, session) => {
    if (session && command === 'Emulation.setTimezoneOverride') throw Error('Frame navigated');
    if (command === 'Target.setAutoAttach') options.push(params.waitForDebuggerOnStart);
  });
  assert.equal(await network.preparePopup(popup, owner), undefined);
  popup.debugger.emit('message', {}, 'Target.attachedToTarget', {
    targetInfo: { type: 'iframe' }, sessionId: 'closing', waitingForDebugger: false
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(options, [false, false]);
});

test('native popup keeps Chromium CPU readings without changing the owner tab', async () => {
  for (const native of [false, true]) {
    const { network } = makeNetwork({ native });
    const space = await network.connect('A', 42873, profile);
    const commands = [];
    const record = async (name, options) => { commands.push({ name, options }); };
    const popup = makeContents(71, space.session, record);
    const cpu = 'Emulation.setHardwareConcurrencyOverride';
    const script = () => commands.find(c => c.name === 'Page.addScriptToEvaluateOnNewDocument').options.source;
    assert.equal(await network.preparePopup(popup, space), undefined);
    assert.equal(commands.some(c => c.name === cpu), false);
    assert.doesNotMatch(script(), /hardwareConcurrency/);
    assert.match(script(), /deviceMemory/);
    commands.length = 0;
    const tab = makeContents(72, space.session, record);
    tab.loadFile = async () => {};
    tab.executeJavaScript = async () => undefined;
    assert.equal(await network.prepare(tab, space, 'synthetic-empty.html'), true);
    assert.equal(commands.find(c => c.name === cpu).options.hardwareConcurrency, space.deviceFingerprint.hardwareConcurrency);
    assert.match(script(), /hardwareConcurrency/);
    network.close();
  }
});

test('normal tab applies non-blocking device fingerprint to cross-origin iframes and workers', async () => {
  const { network } = makeNetwork();
  const space = await network.connect('A', 42873, { ...profile, language: 'ja-JP', zone: 'Asia/Tokyo' });
  const sent = [];
  const tab = makeContents(73, space.session, async (command, params, session) => {
    sent.push({ command, params, session });
    if (command === 'Target.getTargetInfo') return { targetInfo: { browserContextId: 'ctx-A' } };
    if (command === 'Target.attachToTarget') return { sessionId: 'session-' + params.targetId };
  });
  tab.loadFile = async () => {};
  tab.executeJavaScript = async () => undefined;
  assert.equal(await network.prepare(tab, space, 'synthetic-empty.html'), true);
  const rootAttach = sent.find(item => !item.session && item.command === 'Target.setAutoAttach');
  assert.equal(rootAttach.params.waitForDebuggerOnStart, false);
  for (const [type, sessionId] of [['iframe', 'child-frame'], ['worker', 'child-worker'], ['service_worker', 'child-sw']]) {
    tab.debugger.emit('message', {}, 'Target.attachedToTarget', {
      targetInfo: { type }, sessionId, waitingForDebugger: false
    });
  }
  // Same browserContextId shared_worker is attached; another account's browserContextId is ignored.
  tab.debugger.emit('message', {}, 'Target.targetCreated', {
    targetInfo: { type: 'shared_worker', targetId: 'sw-own', browserContextId: 'ctx-A' }
  });
  tab.debugger.emit('message', {}, 'Target.targetCreated', {
    targetInfo: { type: 'shared_worker', targetId: 'sw-other', browserContextId: 'ctx-B' }
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const bySession = id => sent.filter(item => item.session === id);
  const frameCmds = bySession('child-frame');
  assert.equal(frameCmds.find(c => c.command === 'Emulation.setHardwareConcurrencyOverride').params.hardwareConcurrency, space.deviceFingerprint.hardwareConcurrency);
  assert.match(frameCmds.find(c => c.command === 'Page.addScriptToEvaluateOnNewDocument').params.source, /__cb_fp_v1__/);
  assert.equal(frameCmds.find(c => c.command === 'Target.setAutoAttach').params.waitForDebuggerOnStart, false);
  for (const workerId of ['child-worker', 'child-sw', 'session-sw-own']) {
    const cmds = bySession(workerId);
    assert.equal(cmds.find(c => c.command === 'Emulation.setHardwareConcurrencyOverride').params.hardwareConcurrency, space.deviceFingerprint.hardwareConcurrency);
    assert.match(cmds.find(c => c.command === 'Runtime.evaluate').params.expression, /__cb_wfp_v1__/);
  }
  assert.equal(sent.some(c => c.command === 'Target.attachToTarget' && c.params.targetId === 'sw-other'), false);
  tab.emit('destroyed');
  assert.equal(tab.debugger.listenerCount('message'), 0);
  network.close();
});
