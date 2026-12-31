import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { defaults, loadSettings } from '../settings.mjs';
import { maxTabs } from '../shell/model.ts';
import { loadState } from '../shell/state.ts';
import { installedMarker, readInstalledChoice, saveInstalledChoice, windowsAppId } from '../shell/windows-edition.ts';
import { signReleaseManifest, sha256 } from '../update/release-manifest.mjs';

const feed = 'https://manifest.example.test/win32-x64.json';
const base = 'https://downloads.example.test/claude/';
const product = 'com.claudestudio.browser';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const policy = {
  schema: 1, product, channel: 'stable', publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  targets: { 'win32-x64': { feed, assets: [base], minSequence: 10, signerPins: ['1'.repeat(64)] } }
};
const envelope = signReleaseManifest({
  schema: 1, product, channel: 'stable', platform: 'win32', arch: 'x64',
  version: '0.5.1', sequence: 10, expiresAt: Date.now() + 600_000,
  size: 1, sha256: sha256(Buffer.from([1])), url: base + 'ClaudeBrowser.exe'
}, privateKey);

const setupFeed = 'https://manifest.example.test/win32-x64-setup.json';
const setupBase = 'https://downloads.example.test/claude-setup/';
const setupPolicy = { ...policy, targets: {
  'win32-x64-setup': { feed: setupFeed, assets: [setupBase], minSequence: 10, signerPins: ['1'.repeat(64)] }
} };
const setupEnvelope = signReleaseManifest({
  schema: 1, product, channel: 'stable', platform: 'win32', arch: 'x64', edition: 'setup',
  version: '0.5.2', sequence: 10, expiresAt: Date.now() + 600_000,
  size: 1, sha256: sha256(Buffer.from([1])), url: setupBase + 'ClaudeBrowser-Setup.exe'
}, privateKey);

async function until(condition) {
  for (let pass = 0; pass < 100; pass++) {
    if (condition()) return;
    await setTimeout(10);
  }
  assert.fail('main process did not publish the expected state');
}

async function start(t, release, {
  beforeStart, regionFetch, updateFetch, port = 30202, decisions = [], isolated = false, failClear, fakePages = false, installed, savedSettings = defaults, failSettingsSave, failStateSave, afterSelectionWrite, applyNativeHints
} = {}) {
  const parent = path.resolve(tmpdir());
  const root = await mkdtemp(path.join(parent, 'claude-production-shell-'));
  let dispose = async () => {};
  t.after(async () => {
    await dispose();
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^claude-production-shell-/);
    await rm(root, { recursive: true, force: true });
  });
  const user = path.join(root, '.browser-local');
  await mkdir(path.join(user, 'electron'), { recursive: true });
  await writeFile(path.join(user, 'settings.json'), JSON.stringify({ ...savedSettings, port }));
  const resources = path.join(root, 'resources');
  const installedRoot = path.join(root, 'Claude Browser');
  if (installed) {
    await mkdir(resources);
    await writeFile(path.join(resources, installedMarker), 'installed\n');
    if (installed === 'reuse') saveInstalledChoice(installedRoot, { kind: 'portable', root: user });
  }
  await beforeStart?.(user);
  let currentWindow;
  let quit = false;
  let menu;
  let proxy;
  const checks = [];
  const requests = [];
  const handlers = new Map();
  const events = new Map();
  const dataPaths = new Map();
  const clear = [];
  const prompts = [];
  const pages = [];
  let stateWrites = 0;
  const attached = new Set();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, commandLine: { appendSwitch() {} }, enableSandbox() {}, requestSingleInstanceLock: () => true,
    getVersion: () => '0.5.0', whenReady: async () => {}, setPath: (key, value) => dataPaths.set(key, value),
    getPath: () => root, getPreferredSystemLanguages: () => ['en-US'],
    setAppUserModelId(id) { this.appId = id; },
    relaunch() { this.relaunched = true; },
    quit() { quit = true; }
  });
  const session = {
    defaultSession: { webRequest: { onBeforeRequest() {} } },
    fromPartition(name, options) {
      if (name.startsWith('persist:account-')) return {
        async closeAllConnections() {},
        async clearData() {
          clear.push(name);
          if (failClear === name) throw new Error('synthetic partition failure');
        },
        async clearAuthCache() {}
      };
      checks.push({ name, options });
      return {
        webRequest: { onBeforeSendHeaders() {} }, async setProxy(config) { proxy = config; },
        async closeAllConnections() {}, async resolveProxy() { return 'PROXY 127.0.0.1:43210'; },
        async fetch(url, options) { requests.push(url);
          if (name === 'claude-release-updates' && updateFetch) return updateFetch(url);
          if (name.startsWith('locale-') && regionFetch) return regionFetch(name, url, options);
          return new Response(url === setupFeed ? setupEnvelope : envelope); }
      };
    }
  };
  class Window extends EventEmitter {
    constructor() {
      super();
      currentWindow = this;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, send() {}, focus() {} });
      this.contentView = { addChildView: view => attached.add(view), removeChildView: view => attached.delete(view) };
    }
    getContentSize() { return [900, 650]; }
    getContentBounds() { return this.getNormalBounds(); }
    getNormalBounds() { return { width: 900, height: 650 }; }
    isFullScreen() { return false; }
    isMaximized() { return false; }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault() { prevented = true; } });
      if (prevented) return false;
      this.destroyed = true;
      this.emit('closed');
      return true;
    }
    setProgressBar(value) { this.progress = value; }
    setTitle() {}
    setAppDetails(details) { this.details = details; }
    setMenuBarVisibility() {}
    isDestroyed() { return Boolean(this.destroyed); }
    isVisible() { return true; }
    isMinimized() { return false; }
    show() {}
    focus() { this.emit('focus'); }
    async loadURL(url) { this.webContents.mainFrame = { url }; }
  }
  class View {
    constructor({ webPreferences }) {
      const contents = Object.assign(new EventEmitter(), {
        id: pages.length + 1, session: webPreferences.session, url: '',
        destroyed: false, loads: 0, muted: false,
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        setWindowOpenHandler(handler) { this.open = handler; },
        isDestroyed() { return this.destroyed; },
        isLoadingMainFrame: () => false, getURL() { return this.url; },
        isAudioMuted() { return this.muted; }, setAudioMuted(value) { this.muted = value; },
        focus() {},
        async executeJavaScriptInIsolatedWorld() { return { language: 'en-US', zone: 'UTC', localFonts: 'denied' }; },
        async loadURL(url) { this.url = url; this.loads++; this.emit('did-navigate', {}, url); this.emit('did-stop-loading'); },
        close() { this.destroyed = true; this.emit('destroyed'); }
      });
      this.webContents = contents;
      this.visibleCalls = 0;
      this.boundsCalls = 0;
      pages.push(this);
    }
    setBackgroundColor() {}
    setVisible() { this.visibleCalls++; }
    setBounds() { this.boundsCalls++; }
  }
  const electron = {
    app, session, powerMonitor: new EventEmitter(), BrowserWindow: Window, WebContentsView: View,
    screen: { getAllDisplays: () => [] },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => events.set(name, fn) },
    Menu: {
      buildFromTemplate: entries => Object.assign(entries, {
        popup: () => { currentWindow.popup = entries; }
      }),
      setApplicationMenu: entries => { menu = entries; },
      getApplicationMenu: () => ({ getMenuItemById: id => menu.flatMap(item => item.submenu).find(item => item.id === id) })
    },
    dialog: {
      showErrorBox: (_, message) => assert.fail(message),
      async showMessageBox(parent, options) {
        prompts.push(options ?? parent);
        return { response: decisions.shift() ?? 0 };
      },
      async showSaveDialog() { return { canceled: false, filePath: path.join(user, 'diagnostics.json') }; },
      async showOpenDialog() { return { canceled: false, filePaths: [root] }; }
    }
  };
  const source = fileURLToPath(new URL('../shell/main.ts', import.meta.url));
  const { outputFiles } = await build({
    entryPoints: [source], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
    external: ['electron', 'native-hints-fixture'],
    define: { __DESKTOP_RELEASE__: JSON.stringify(release), __WINDOWS_UPDATE_PREVIEW__: 'false' },
    plugins: [{ name: 'loopback-relay-fixture', setup(builder) {
      builder.onResolve({ filter: /^\.\.\/relay\.mjs$/ }, () => ({ path: 'relay', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: 'export async function startRelay() { return { port: 43210, online: true, close() {} }; }'
      }));
      if (fakePages) {
        builder.onResolve({ filter: /^\.\/network$/ }, () => ({ path: 'page-network', namespace: 'page-fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'page-fixture' }, () => ({ contents: [
          'export const securePreferences = {};',
          'export class AccountNetwork {',
          ' constructor(){this.spaces = new Map();}',
          ' status(){return "online";}',
          ' exits={read:id=>this.lastExit===id?{state:"checked",checkedAt:1,address:id.startsWith("mailbox:")?"192.0.2.2":"192.0.2.1"}:{state:"unmeasured"}};',
          ' checkExit(id){this.lastExit=id;}',
          ' async connect(id, port, profile){if (!this.spaces.has(id)) this.spaces.set(id, {session:{id}, profile}); return this.spaces.get(id);}',
          ' canReuse(id,space){return this.spaces.get(id) === space;}',
          ' webPreferences(space){return {session:space.session};}',
          ' async prepare(contents, _space, _bootstrap, requestLink){contents.requestLink = requestLink; return true;}',
          ' async clearAccountData(id){this.spaces.delete(id);}',
          ' async applyNativeClientHints(id, profile){await require("native-hints-fixture")(id, profile);}',
          ' async disconnect(id){this.spaces.delete(id);}',
          ' close(){this.spaces.clear();}',
          '}'
        ].join('\n') }));
      }
    } }]
  });
  const previousResources = process.resourcesPath;
  if (installed) process.resourcesPath = resources;
  const previous = process.env.PORTABLE_EXECUTABLE_DIR;
  const previousOverride = process.env.CLAUDE_BROWSER_DATA_DIR;
  const previousIsolated = process.env.CLAUDE_BROWSER_ISOLATED_INSTANCES;
  process.env.PORTABLE_EXECUTABLE_DIR = root;
  process.env.CLAUDE_BROWSER_ISOLATED_INSTANCES = isolated ? '1' : '0';
  if (release) process.env.CLAUDE_BROWSER_DATA_DIR = path.join(root, 'should-not-be-used');
  else delete process.env.CLAUDE_BROWSER_DATA_DIR;
  dispose = async () => {
    if (app.listenerCount('will-quit')) {
      app.emit('will-quit', { preventDefault() {} });
      await until(() => quit);
    }
    if (installed) {
      if (previousResources === undefined) delete process.resourcesPath;
      else process.resourcesPath = previousResources;
    }
    if (previous === undefined) delete process.env.PORTABLE_EXECUTABLE_DIR;
    else process.env.PORTABLE_EXECUTABLE_DIR = previous;
    if (previousOverride === undefined) delete process.env.CLAUDE_BROWSER_DATA_DIR;
    else process.env.CLAUDE_BROWSER_DATA_DIR = previousOverride;
    if (previousIsolated === undefined) delete process.env.CLAUDE_BROWSER_ISOLATED_INSTANCES;
    else process.env.CLAUDE_BROWSER_ISOLATED_INSTANCES = previousIsolated;
  };
  const nativeRequire = createRequire(import.meta.url);
  const module = { exports: {} };
  const requireFixture = id => {
    if (id === 'electron') return electron;
    if (id === 'native-hints-fixture') return applyNativeHints ?? (() => {});
    const native = nativeRequire(id);
    if (id === 'node:fs') return {
      ...native,
      renameSync(from, to) {
        if (to === path.join(user, 'window-state.json') && failStateSave?.()) throw new Error('synthetic write failure');
        native.renameSync(from, to);
        if (to === path.join(user, 'window-state.json')) stateWrites++;
      }
    };
    if (id !== 'node:fs/promises' || (!failSettingsSave && !afterSelectionWrite)) return native;
    return {
      ...native,
      async writeFile(file, ...args) {
        await native.writeFile(file, ...args);
        if (path.dirname(file) === user && file.endsWith('.tmp')) await afterSelectionWrite?.();
      },
      async rename(from, to) {
        if (to === path.join(user, 'settings.json') && failSettingsSave?.()) {
          throw Object.assign(new Error('synthetic settings save failure'), { code: 'EACCES' });
        }
        return native.rename(from, to);
      }
    };
  };
  new Function('require', 'module', 'exports', '__dirname', outputFiles[0].text)(
    requireFixture, module, module.exports, path.dirname(source)
  );
  await until(() => installed === 'choose' ? quit : currentWindow?.webContents.mainFrame);
  const trusted = () => ({ sender: currentWindow.webContents, senderFrame: currentWindow.webContents.mainFrame });
  return {
    app, power: electron.powerMonitor, checks, requests, dataPaths, user, handlers, events,
    installedRoot, window: currentWindow, menu: () => menu.find(item => item.label === '更新').submenu, proxy: () => proxy,
    send: command => handlers.get('shell:command')(trusted(), command),
    state: () => handlers.get('shell:read')(trusted()),
    accountItems: () => menu.find(item => item.label === '账户').submenu.filter(item => item.type === 'radio'),
    clear, prompts, pages, attached, stateWrites: () => stateWrites
  };
}

const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' };

test('真实主入口在无内置信任策略时不创建更新会话', windows, async t => {
  const shell = await start(t, null);
  assert.deepEqual(shell.checks, []);
  assert.deepEqual(shell.requests, []);
  assert.equal(shell.menu()[0].label, '未配置生产更新源');
});

test('真实主入口在启动和显式再打开时检查，普通恢复不重复；拒绝不可信 renderer', windows, async t => {
  const shell = await start(t, { config: policy });
  await until(() => shell.menu()[0].label === '发现更新 0.5.1');
  assert.equal(shell.dataPaths.get('userData'), path.join(shell.user, 'electron'));
  assert.deepEqual(shell.checks, [{ name: 'claude-release-updates', options: { cache: false } }]);
  assert.deepEqual(shell.requests, [feed]);
  assert.equal(shell.proxy().proxyRules, 'http://127.0.0.1:43210');
  assert.ok(!shell.menu().some(item => /下载|安装/.test(item.label)));
  assert.throws(() => shell.handlers.get('shell:command')({
    sender: shell.window.webContents, senderFrame: { url: 'https://web.example.test/' }
  }, { type: 'menu', menu: 'app', x: 0, y: 0 }), /未知/);
  shell.power.emit('resume');
  assert.deepEqual(shell.requests, [feed]);
  shell.app.emit('second-instance');
  await until(() => shell.requests.length === 2);
  await until(() => shell.menu()[0].label === '发现更新 0.5.1');
  assert.deepEqual(shell.requests, [feed, feed]);
});

test('主进程确认后只清理指定账号，设置和其他账号保留', windows, async t => {
  const shell = await start(t, null, { port: null, decisions: [0, 1] });
  const legacy = path.join(shell.user, 'profiles', 'A');
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, 'edge.txt'), 'legacy');
  assert.equal(await shell.send({ type: 'account-order', id: 'B', direction: -1 }), undefined);
  assert.deepEqual(Object.keys(shell.state().settings.profiles), ['B', 'A']);
  await shell.send({ type: 'account-clear', id: 'A' });
  assert.deepEqual(shell.clear, []);
  assert.equal(shell.prompts[0].defaultId, 0);
  assert.match(shell.prompts[0].message, /账户 A/);
  assert.equal(await shell.send({ type: 'account-clear', id: 'A' }), undefined);
  assert.deepEqual(shell.clear, ['persist:account-A']);
  assert.deepEqual(Object.keys(shell.state().settings.profiles), ['B', 'A']);
  assert.equal(shell.state().account, 'A');
  assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(shell.user, 'settings.json'), 'utf8')).profiles), ['B', 'A']);
  assert.equal(await readFile(path.join(legacy, 'edge.txt'), 'utf8'), 'legacy');
});

test('独立模式清除或移除未启动的账号时绝不清理旧分区', windows, async t => {
  const shell = await start(t, null, { isolated: true, port: null, decisions: [1, 1] });
  const legacy = path.join(shell.user, 'electron', 'Partitions', 'account-a');
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, 'Cookies'), 'synthetic-before-migration');
  assert.equal(await shell.send({ type: 'account-clear', id: 'A' }), undefined);
  assert.equal(await shell.send({ type: 'account-remove', id: 'B' }), undefined);
  assert.deepEqual(shell.clear, []);
  assert.deepEqual(Object.keys(shell.state().settings.profiles), ['A']);
  assert.equal(await readFile(path.join(legacy, 'Cookies'), 'utf8'), 'synthetic-before-migration');
});

test('清理失败时保留账号配置，网页帧无权发送清理命令', windows, async t => {
  const shell = await start(t, null, { port: null, decisions: [1], failClear: 'persist:account-A' });
  assert.throws(() => shell.handlers.get('shell:command')({
    sender: shell.window.webContents, senderFrame: { url: 'https://web.example.test/' }
  }, { type: 'account-clear', id: 'A' }), /未知/);
  assert.deepEqual(shell.clear, []);
  assert.match(await shell.send({ type: 'account-clear', id: 'A' }), /账号配置已保留/);
  assert.deepEqual(shell.clear, ['persist:account-A']);
  assert.deepEqual(Object.keys(shell.state().settings.profiles), ['A', 'B']);
});

test('撤销关闭重新挂载同一个网页，后台导航进认证页时丢弃缓存', windows, async t => {
  const shell = await start(t, null, { fakePages: true });
  const first = shell.state().active;
  await shell.send({ type: 'navigate', url: 'https://example.test/thread' });
  await until(() => shell.pages[0]?.webContents.loads === 1);
  const view = shell.pages[0];
  await shell.send({ type: 'close', id: first });
  assert.equal(shell.attached.has(view), false);
  assert.equal(view.webContents.isAudioMuted(), true);
  assert.equal(view.webContents.destroyed, false);
  assert.deepEqual(view.webContents.open({ url: 'https://example.test/popup' }), { action: 'deny' });
  await shell.send({ type: 'restore' });
  await until(() => shell.attached.has(view));
  assert.equal(shell.state().active, first);
  assert.equal(view.webContents.loads, 1);
  assert.equal(view.webContents.isAudioMuted(), false);
  await shell.send({ type: 'close', id: first });
  let blocked = false;
  view.webContents.emit('will-navigate', { url: 'https://example.test/login', preventDefault() { blocked = true; } });
  assert.equal(blocked, true);
  assert.equal(view.webContents.destroyed, true);
  await shell.send({ type: 'restore' });
  await until(() => shell.pages.some(next => next !== view && next.webContents.getURL() === 'https://example.test/thread'));
});

test('A 的隐私设置先落盘再等待内核，写入或内核失败可重试且 B 保持原样', windows, async t => {
  let failSave = false;
  let failNative = false;
  const applied = [];
  const blocked = { version: 1, localFontsOrigin: null };
  const profiles = {
    A: defaults.profiles.A,
    B: { ...defaults.profiles.A, fingerprint: blocked }
  };
  const shell = await start(t, null, {
    fakePages: true, savedSettings: { ...defaults, profiles }, failSettingsSave: () => failSave,
    async applyNativeHints(id, profile) {
      const persisted = await loadSettings(shell.user);
      assert.deepEqual(persisted.profiles[id], profile);
      applied.push([id, profile.fingerprint.limitClientHints === true]);
      if (failNative) throw new Error('synthetic native policy acknowledgement failure');
    }
  });
  const origin = 'https://example.test';
  const backgroundUrl = origin + '/background';
  const activeUrl = origin + '/active';
  const otherUrl = origin + '/other';
  const viewFor = url => shell.pages.find(view => view.webContents.url === url && !view.webContents.destroyed);
  const aBackgroundTab = shell.state().active;
  await shell.send({ type: 'navigate', url: backgroundUrl });
  await until(() => viewFor(backgroundUrl));
  const aBackgroundView = viewFor(backgroundUrl);
  await shell.send({ type: 'new' });
  const aActiveTab = shell.state().active;
  await shell.send({ type: 'navigate', url: activeUrl });
  await until(() => viewFor(activeUrl));
  const aActiveView = viewFor(activeUrl);
  await shell.send({ type: 'account', id: 'B' });
  const bTab = shell.state().active;
  await shell.send({ type: 'navigate', url: otherUrl });
  await until(() => viewFor(otherUrl));
  const bView = viewFor(otherUrl);
  await shell.send({ type: 'account', id: 'A' });

  const blockedProfile = { ...profiles.A, fingerprint: blocked };
  const save = { type: 'save', id: 'A', port: shell.state().settings.port, profile: blockedProfile };
  await shell.send({ type: 'settings', open: true });
  assert.equal(await shell.send(save), undefined);
  assert.deepEqual((await loadSettings(shell.user)).profiles, { A: blockedProfile, B: profiles.B });
  assert.equal(viewFor(activeUrl), aActiveView);
  assert.equal(viewFor(backgroundUrl), aBackgroundView);

  failSave = true;
  const profile = { ...profiles.A, fingerprint: { version: 1, localFontsOrigin: origin, limitClientHints: true } };
  const allow = { ...save, profile };
  await shell.send({ type: 'settings', open: true });
  assert.match(await shell.send(allow), /无法保存账户设置.*重试/);
  assert.equal(shell.state().panel, 'settings');
  assert.deepEqual(shell.state().settings.profiles, { A: blockedProfile, B: profiles.B });
  assert.deepEqual((await loadSettings(shell.user)).profiles, { A: blockedProfile, B: profiles.B });
  assert.equal(viewFor(activeUrl), aActiveView);
  assert.equal(viewFor(backgroundUrl), aBackgroundView);
  assert.equal(viewFor(otherUrl), bView);
  assert.deepEqual(applied, [['A', false]]);

  failSave = false;
  failNative = true;
  assert.match(await shell.send(allow), /设置已保存.*内核尚未确认/);
  assert.equal(shell.state().panel, 'settings');
  assert.deepEqual((await loadSettings(shell.user)).profiles, { A: profile, B: profiles.B });
  assert.equal(viewFor(activeUrl), undefined);
  assert.equal(viewFor(otherUrl), bView);

  failNative = false;
  assert.equal(await shell.send(allow), undefined);
  assert.deepEqual(applied, [['A', false], ['A', true], ['A', true]]);
  assert.equal(shell.state().panel, null);
  assert.deepEqual(shell.state().settings.profiles, { A: profile, B: profiles.B });
  assert.deepEqual((await loadSettings(shell.user)).profiles, { A: profile, B: profiles.B });
  assert.equal(shell.state().active, aActiveTab);
  assert.equal(shell.state().tabs.find(tab => tab.id === aBackgroundTab).url, backgroundUrl);
  await until(() => viewFor(activeUrl) && viewFor(activeUrl) !== aActiveView);
  assert.equal(viewFor(activeUrl).webContents.session.id, 'A');
  assert.equal(aActiveView.webContents.destroyed, true);
  assert.equal(aBackgroundView.webContents.destroyed, true);
  assert.equal(viewFor(backgroundUrl), undefined);
  assert.equal(viewFor(otherUrl), bView);
  assert.equal(bView.webContents.loads, 1);

  await shell.send({ type: 'select', id: aBackgroundTab });
  await until(() => viewFor(backgroundUrl));
  assert.equal(viewFor(backgroundUrl).webContents.session, viewFor(activeUrl).webContents.session);
  await shell.send({ type: 'account', id: 'B' });
  assert.equal(shell.state().active, bTab);
  assert.equal(viewFor(otherUrl), bView);
  assert.equal(bView.webContents.loads, 1);
});

test('关闭设置和切换账号前确认未保存修改，忽略网页帧伪造的草稿状态', windows, async t => {
  const shell = await start(t, null, { port: null, decisions: [0, 0, 0, 1] });
  const sender = shell.window.webContents;
  const trusted = { sender, senderFrame: sender.mainFrame };
  const untrusted = { sender, senderFrame: { url: 'https://example.test/' } };
  const markDirty = shell.events.get('shell:settings-dirty');
  const discard = shell.handlers.get('shell:discard-settings');
  await shell.send({ type: 'settings', open: true });
  markDirty(untrusted, true);
  assert.throws(() => discard(untrusted), /未知/);
  assert.equal(await discard(trusted), true);
  assert.equal(await shell.send({ type: 'settings', open: false }), undefined);
  assert.equal(shell.state().panel, null);
  assert.deepEqual(shell.prompts, []);

  await shell.send({ type: 'settings', open: true });
  markDirty(trusted, true);
  assert.equal(await discard(trusted), false);
  assert.equal(await shell.send({ type: 'settings', open: false }), undefined);
  assert.equal(shell.state().panel, 'settings');
  assert.equal(await shell.send({ type: 'account', id: 'B' }), undefined);
  assert.equal(shell.state().account, 'A');
  assert.equal(shell.state().panel, 'settings');
  assert.equal(await shell.send({ type: 'account', id: 'B' }), undefined);
  assert.equal(shell.state().account, 'B');
  assert.equal(shell.state().panel, null);
  assert.equal(shell.prompts.length, 4);
});

test('连续取消关闭窗口保留草稿和当前页，确认后才清理会话视图', windows, async t => {
  const shell = await start(t, null, { fakePages: true, decisions: [0, 0, 1] });
  await shell.send({ type: 'navigate', url: 'https://example.test/thread' });
  await until(() => shell.pages[0]?.webContents.loads === 1);
  await shell.send({ type: 'settings', open: true });
  const { window } = shell;
  const sender = window.webContents;
  shell.events.get('shell:settings-dirty')({ sender, senderFrame: sender.mainFrame }, true);
  for (const count of [1, 2]) {
    assert.equal(window.close(), false);
    await until(() => shell.prompts.length === count);
    await setTimeout(0);
    assert.equal(window.isDestroyed(), false);
    assert.equal(shell.state().panel, 'settings');
    assert.equal(shell.pages[0].webContents.isDestroyed(), false);
  }
  assert.equal(window.close(), false);
  await until(() => window.isDestroyed());
  assert.equal(shell.prompts.length, 3);
  assert.equal(shell.pages[0].webContents.isDestroyed(), true);
});

test('同一网页读取失败后原页重试，旧读数和迟到的刷新不能落到其他标签', windows, async t => {
  const shell = await start(t, null, { fakePages: true });
  await shell.send({ type: 'navigate', url: 'https://example.test/thread' });
  await until(() => shell.pages[0]?.webContents.loads === 1);
  const contents = shell.pages[0].webContents;
  const refresh = { type: 'check-exit', id: 'A', tabId: shell.state().active };
  let calls = 0;
  let finish;
  contents.executeJavaScriptInIsolatedWorld = async () => {
    if (++calls === 1) throw new Error('synthetic read failure');
    return new Promise(resolve => { finish = resolve; });
  };

  await shell.send({ type: 'environment', open: true });
  await until(() => shell.state().environment.page.state === 'failed');
  assert.ok(shell.state().environment.page.checkedAt > 0);
  assert.equal(shell.state().environment.application, 'applied');
  assert.equal(shell.state().environment.clientHintsScope, 'page');
  contents.session.setRestrictHighEntropyUserAgentHints = async () => {};
  await shell.send({ type: 'environment', open: false });
  await shell.send({ type: 'environment', open: true });
  assert.equal(shell.state().environment.clientHintsScope, 'native');
  assert.ok(shell.state().environment.configured.language);
  assert.equal(shell.state().environment.pageOrigin, 'https://example.test');
  await shell.send(refresh);
  assert.equal(shell.state().environment.page.state, 'checking');
  await shell.send(refresh);
  assert.equal(calls, 2);
  finish({ language: 'en-CA', zone: 'America/Toronto', localFonts: 'granted' });
  await until(() => shell.state().environment.page.state === 'checked');
  assert.equal(shell.state().environment.page.reading.language, 'en-CA');
  assert.equal(shell.state().environment.page.reading.localFonts, 'granted');
  assert.equal(contents.loads, 1);

  await shell.send(refresh);
  const old = finish;
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  await contents.loadURL('https://next.example.test/thread');
  finish({ language: 'fr-CA', zone: 'America/Montreal', localFonts: 'denied' });
  await until(() => shell.state().environment.page.state === 'checked');
  old({ language: 'ja-JP', zone: 'Asia/Tokyo', localFonts: 'prompt' });
  await setTimeout(0);
  assert.equal(shell.state().environment.pageOrigin, 'https://next.example.test');
  assert.equal(shell.state().environment.page.reading.language, 'fr-CA');
  assert.equal(shell.state().environment.page.reading.localFonts, 'denied');

  await shell.send({ type: 'new' });
  assert.notEqual(shell.state().active, refresh.tabId);
  assert.match(await shell.send(refresh), /环境卡已切换/);
});

test('移除当前账号后切到剩余账号，取消与最后一个账号规则均有效', windows, async t => {
  const shell = await start(t, null, { port: null, decisions: [0, 1, 1] });
  await shell.send({ type: 'add-account' });
  assert.equal(await shell.send({ type: 'create-account',
    profile: { name: '测试账号', language: 'en-US', zone: 'system', mail: '' } }), undefined);
  const generated = shell.state().account;
  assert.deepEqual(shell.accountItems().map(item => item.label), ['账户 A', '账户 B', '测试账号']);
  assert.equal(shell.accountItems().find(item => item.checked).id, 'switch-account-' + generated);
  await shell.send({ type: 'account', id: 'A' });
  await shell.send({ type: 'account-remove', id: 'A' });
  assert.deepEqual(shell.clear, []);
  assert.equal(await shell.send({ type: 'account-remove', id: 'A' }), undefined);
  assert.equal(shell.state().account, 'B');
  assert.deepEqual(shell.clear, ['persist:account-A']);
  assert.equal(await shell.send({ type: 'account-remove', id: generated }), undefined);
  assert.deepEqual(shell.clear, ['persist:account-A', 'persist:account-' + generated]);
  assert.deepEqual(shell.accountItems().map(item => [item.label, item.checked]), [['账户 B', true]]);
  assert.match(await shell.send({ type: 'account-remove', id: 'B' }), /至少/);
  assert.equal(shell.prompts.length, 3);
  assert.deepEqual(Object.keys((await loadSettings(shell.user)).profiles), ['B']);
  const stateFile = JSON.parse(await readFile(path.join(shell.user, 'window-state.json'), 'utf8'));
  assert.deepEqual(Object.keys(stateFile.workspaces), ['B']);
});

test('安装版沿用损坏的便携设置时从备份恢复，不提前清除草稿', windows, async t => {
  let file;
  const shell = await start(t, null, { port: null, installed: 'reuse', async beforeStart(user) {
    const dir = path.join(user, 'session-recovery', sha256('A'));
    await mkdir(dir, { recursive: true });
    file = path.join(dir, sha256('unlisted-tab') + '.bin');
    await writeFile(file, 'opaque-test-draft');
    const settingsFile = path.join(user, 'settings.json');
    await writeFile(settingsFile + '.bak', await readFile(settingsFile));
    await writeFile(settingsFile, '{');
  } });
  assert.equal(shell.dataPaths.get('userData'), path.join(shell.user, 'electron'));
  const repaired = JSON.parse(await readFile(path.join(shell.user, 'settings.json'), 'utf8'));
  assert.equal(repaired.profiles.A.name, defaults.profiles.A.name);
  assert.equal((await loadSettings(shell.user)).port, null);
  assert.equal(await readFile(file, 'utf8'), 'opaque-test-draft');
});

test('安装版用与快捷方式一致的标识，沿用便携资料时支持原分区且关闭便携更新入口', windows, async t => {
  const shell = await start(t, { config: policy }, { port: null, installed: 'reuse' });
  assert.equal(shell.app.appId, windowsAppId);
  assert.equal(shell.window.details.appId, windowsAppId);
  assert.equal(shell.dataPaths.get('userData'), path.join(shell.user, 'electron'));
  assert.equal(shell.dataPaths.get('sessionData'), path.join(shell.user, 'electron'));
  assert.deepEqual(shell.checks, []);
  assert.equal(shell.menu()[0].label, '更新策略无效，检查已暂停');
});

test('安装版使用自己的签名更新源及状态目录，沿用账号资料时也不会进入便携源', windows, async t => {
  const shell = await start(t, { config: setupPolicy }, { installed: 'reuse' });
  await until(() => shell.menu()[0].label === '发现更新 0.5.2');
  assert.deepEqual(shell.requests, [setupFeed]);
  const stateFile = path.join(shell.installedRoot, 'update-state', 'win32-x64-stable-setup.json');
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).version, '0.5.2');
  await assert.rejects(readFile(path.join(shell.user, 'update-state', 'win32-x64-stable.json')), { code: 'ENOENT' });
  shell.app.emit('second-instance');
  await until(() => shell.requests.length === 2);
  assert.deepEqual(shell.requests, [setupFeed, setupFeed]);
});

test('安装版首次选择现有资料后保存位置并等待重启，不启动网页窗口', windows, async t => {
  const shell = await start(t, null, { port: null, installed: 'choose', decisions: [1] });
  assert.equal(shell.app.relaunched, true);
  assert.equal(shell.window, undefined);
  assert.deepEqual(readInstalledChoice(shell.installedRoot), { kind: 'portable', root: shell.user });
});

test('A 和 B 分别打开共享邮箱标签，第二个邮箱拥有独立分区，旧邮箱继续用原分区', windows, async t => {
  const shell = await start(t, null, { fakePages: true, decisions: [1] });
  const first = { name: '工作邮箱', address: 'work@example.test', url: 'https://mail.example.test/' };
  await shell.send({ type: 'open', destination: 'mail' });
  const legacyTab = shell.state().active;
  await until(() => shell.pages.some(view => view.webContents.session.id === 'A'));
  await shell.send({ type: 'mailboxes', open: true });
  assert.equal(await shell.send({ type: 'mailbox-add', owner: 'A', mailbox: first }), undefined);
  const [firstId] = Object.keys(shell.state().settings.mailboxes);
  const aTab = shell.state().active;
  assert.notEqual(aTab, legacyTab);
  await until(() => shell.pages.some(view => view.webContents.url === first.url));
  const aView = shell.pages.find(view => view.webContents.url === first.url);
  await shell.send({ type: 'navigate', url: 'https://mail.example.test/message-a' });
  await until(() => aView.webContents.url.endsWith('/message-a'));
  await shell.send({ type: 'account', id: 'B' });
  assert.match(await shell.send({ type: 'mailbox-open', owner: 'A', id: firstId }), /失效/);
  await shell.send({ type: 'mailbox-open', owner: 'B', id: firstId });
  const bTab = shell.state().active;
  await until(() => shell.pages.some(view => view !== aView && view.webContents.url === first.url));
  const bView = shell.pages.find(view => view !== aView && view.webContents.url === first.url);
  assert.notEqual(aTab, bTab);
  assert.equal(aView.webContents.session, bView.webContents.session);
  assert.equal(bView.webContents.session.id, 'mailbox:' + firstId);
  assert.match(aView.webContents.url, /message-a$/);
  await shell.send({ type: 'mailbox-open', owner: 'B', id: firstId });
  assert.equal(shell.state().active, bTab);
  assert.equal(shell.state().tabs.filter(tab => tab.mailboxId === firstId).length, 1);
  await shell.send({ type: 'mailboxes', open: true });
  const second = { name: '个人邮箱', address: 'personal@example.test', url: 'https://mail.example.test/' };
  await shell.send({ type: 'mailbox-add', owner: 'B', mailbox: second });
  const secondId = shell.state().tabs.find(tab => tab.id === shell.state().active).mailboxId;
  await until(() => shell.pages.some(view => view.webContents.session.id === 'mailbox:' + secondId));
  assert.notEqual(firstId, secondId);
  assert.equal(await shell.send({ type: 'account-clear', id: 'A' }), undefined);
  assert.equal(bView.webContents.destroyed, false);
  await shell.send({ type: 'account', id: 'A' });
  await shell.send({ type: 'close', id: aTab });
  await shell.send({ type: 'restore' });
  assert.equal(shell.state().active, aTab);
  const restored = loadState(shell.user, ['A','B'], (await loadSettings(shell.user)).mailboxes);
  assert.equal(restored.workspaces.A.tabs.find(tab => tab.id === legacyTab).mailboxId, undefined);
  assert.equal(restored.workspaces.A.tabs.find(tab => tab.id === aTab).mailboxId, firstId);
  assert.equal(restored.workspaces.B.tabs.find(tab => tab.id === bTab).mailboxId, firstId);
  assert.notEqual(aView.webContents.session, shell.pages.find(view => view.webContents.session.id === 'A').webContents.session);
});

test('邮箱 Claude 链接只在明确确认的账号打开一次，取消和切号作废旧选择，地址不进入壳和恢复文件', windows, async t => {
  const mailboxId = 'eeef9159-99f8-4fc5-aa8d-4562419419a1';
  const mailbox = { name: '工作邮箱', address: 'example@example.test', url: 'https://mail.example.test/' };
  const shell = await start(t, null, { fakePages: true, savedSettings: { ...defaults, mailboxes: { [mailboxId]: mailbox } } });
  await shell.send({ type: 'mailbox-open', owner: 'A', id: mailboxId });
  const aMail = shell.state().active;
  await until(() => shell.pages.some(view => view.webContents.url === mailbox.url));
  const mail = shell.pages.find(view => view.webContents.url === mailbox.url).webContents;
  await shell.send({ type: 'environment', open: true });
  assert.equal(shell.state().environment.page.state, 'mailbox');
  assert.equal(shell.state().environment.application, 'mailbox');
  assert.equal(shell.state().environment.clientHintsScope, undefined);
  await shell.send({ type: 'check-exit', id: 'A', tabId: aMail });
  assert.equal(shell.state().environment.exit.address, '192.0.2.2');
  assert.equal(shell.state().environment.page.state, 'mailbox');
  await shell.send({ type: 'environment', open: false });
  const url = 'https://claude.ai/synthetic-private-path?token=synthetic-private-value#test';
  const open = (link, options = {}) => mail.open({ url: link, disposition: 'foreground-tab', ...options });
  assert.equal(open('https://accounts.google.com/signin', { disposition: 'new-window' }).overrideBrowserWindowOptions.webPreferences.session, mail.session);
  assert.deepEqual(open(url, { postBody: { data: [] } }), { action: 'deny' });
  assert.equal(shell.state().claudeLink, undefined);
  assert.deepEqual(open(url), { action: 'deny' });
  await until(() => shell.state().claudeLink);
  const first = shell.state().claudeLink;
  assert.deepEqual(Object.keys(first).sort(), ['id', 'source']);
  assert.equal(first.source, 'A');
  assert.equal(mail.url, mailbox.url);
  await shell.send({ type: 'claude-link', id: first.id });
  assert.equal(shell.state().claudeLink, undefined);
  assert.equal(shell.state().active, aMail);
  assert.equal(shell.pages.some(view => view.webContents.url === url), false);
  mail.requestLink(url);
  await until(() => shell.state().claudeLink);
  const stale = shell.state().claudeLink.id;
  await shell.send({ type: 'account', id: 'B' });
  await shell.send({ type: 'claude-link', id: stale, target: 'B' });
  assert.equal(shell.pages.some(view => view.webContents.url === url), false);
  await shell.send({ type: 'account', id: 'A' });
  mail.requestLink(url);
  await until(() => shell.state().claudeLink);
  const current = shell.state().claudeLink.id;
  await shell.send({ type: 'claude-link', id: current, target: 'B' });
  await shell.send({ type: 'claude-link', id: current, target: 'A' });
  await until(() => shell.pages.some(view => view.webContents.url === url));
  assert.equal(shell.state().account, 'B');
  assert.deepEqual(shell.pages.filter(view => view.webContents.url === url).map(view => view.webContents.session.id), ['B']);
  assert.doesNotMatch(JSON.stringify(shell.state()), /synthetic-private/);
  const file = path.join(shell.user, 'window-state.json');
  assert.doesNotMatch(await readFile(file, 'utf8'), /synthetic-private/);
  await shell.send({ type: 'export-diagnostics' });
  const report = await readFile(path.join(shell.user, 'diagnostics.json'), 'utf8');
  assert.doesNotMatch(report, /synthetic-private|mail\.example|@example|https?:/);
  assert.deepEqual(JSON.parse(report).linkEvents.filter(row => row.event.startsWith('mail-')), [
    { event: 'mail-offered', source: 1 }, { event: 'mail-cancelled', source: 1 },
    { event: 'mail-offered', source: 1 }, { event: 'mail-cancelled', source: 1 },
    { event: 'mail-offered', source: 1 }, { event: 'mail-routed', source: 1, target: 2 }
  ]);
  await shell.send({ type: 'account', id: 'A' });
  assert.equal(shell.state().active, aMail);
  assert.equal(mail.url, mailbox.url);
  mail.requestLink(url + '-a');
  await until(() => shell.state().claudeLink);
  await shell.send({ type: 'claude-link', id: shell.state().claudeLink.id, target: 'A' });
  await until(() => shell.pages.some(view => view.webContents.url === url + '-a'));
  assert.equal(shell.state().account, 'A');
  assert.deepEqual(shell.pages.filter(view => view.webContents.url === url + '-a').map(view => view.webContents.session.id), ['A']);
  // With B full, the unconsumed request can still be cancelled from A.
  await shell.send({ type: 'account', id: 'B' });
  for (let count = shell.state().tabs.length; count < maxTabs; count++) await shell.send({ type: 'new' });
  assert.equal(shell.state().tabs.length, maxTabs);
  await shell.send({ type: 'account', id: 'A' });
  await shell.send({ type: 'mailbox-open', owner: 'A', id: mailboxId });
  mail.requestLink(url + '-full');
  await until(() => shell.state().claudeLink);
  const full = shell.state().claudeLink.id;
  assert.match(await shell.send({ type: 'claude-link', id: full, target: 'B' }), /标签已达上限/);
  assert.equal(shell.state().claudeLink.id, full);
  assert.equal(shell.state().account, 'A');
  await shell.send({ type: 'claude-link', id: full });
  assert.equal(shell.state().active, aMail);
  assert.equal(shell.pages.some(view => view.webContents.url === url + '-full'), false);
});

test('冷启动预挂载首标签但不提前导航，高频页面更新不重复调用视图布局', windows, async t => {
  const shell = await start(t, null, { fakePages: true });
  await until(() => shell.pages.length === 1);
  const view = shell.pages[0];
  assert.equal(view.webContents.loads, 0, '窗口就绪前仅预挂载会话与渲染器，不提前发起外部导航');
  await shell.send({ type: 'navigate', url: 'https://example.test/page' });
  await until(() => view.webContents.loads === 1);
  const visibleBefore = view.visibleCalls;
  const boundsBefore = view.boundsCalls;
  view.webContents.emit('page-title-updated', {}, 'Title 1');
  view.webContents.emit('page-title-updated', {}, 'Title 2');
  view.webContents.emit('did-start-loading');
  view.webContents.emit('did-stop-loading');
  assert.equal(view.visibleCalls, visibleBefore, '可见性未变化时不重复 setVisible');
  assert.equal(view.boundsCalls, boundsBefore, '尺寸未变化时不重复 setBounds');
  await shell.send({ type: 'environment', open: true });
  assert.equal(view.boundsCalls, boundsBefore + 1, '打开环境卡宽度变化时重新布局');
  await shell.send({ type: 'environment', open: false });
  assert.equal(view.boundsCalls, boundsBefore + 2, '关闭环境卡宽度恢复时重新布局');
});

test('同文档连续导航合并保存，新建标签和关窗立即保存最新恢复地址', windows, async t => {
  const shell = await start(t, null, { fakePages: true });
  await until(() => shell.pages.length === 1);
  const firstId = shell.state().active;
  const page = shell.pages[0].webContents;
  const navigate = index => {
    page.url = 'https://example.test/read/' + index + '?token=synthetic-secret#part';
    page.emit('did-navigate-in-page', {}, page.url, true);
  };
  const file = path.join(shell.user, 'window-state.json');
  async function checkSaved(index) {
    const raw = await readFile(file, 'utf8');
    assert.doesNotMatch(raw, /synthetic-secret|#part/);
    const a = JSON.parse(raw).workspaces.A;
    assert.equal(a.tabs.find(tab => tab.id === firstId).url, 'https://example.test/read/' + index);
    return a;
  }

  const before = shell.stateWrites();
  const started = performance.now();
  for (let i = 1; i <= 40; i++) navigate(i);
  const elapsed = performance.now() - started;
  await until(() => shell.stateWrites() > before);
  t.diagnostic('40 same-document navigations: ' + elapsed.toFixed(2) + ' ms in event handlers, ' +
    (shell.stateWrites() - before) + ' durable writes');
  await checkSaved(40);
  assert.equal(shell.stateWrites() - before, 1);

  navigate(41);
  await shell.send({ type: 'new' });
  assert.equal((await checkSaved(41)).active, shell.state().active);
  navigate(42); // The source tab is now in the background.
  await shell.send({ type: 'select', id: firstId });
  assert.equal((await checkSaved(42)).active, firstId);
  navigate(43);
  assert.equal(shell.window.close(), true);
  await checkSaved(43);
  const writesAtClose = shell.stateWrites();
  await setTimeout(200);
  assert.equal(shell.stateWrites(), writesAtClose);
});

test('延迟保存失败保留上次可恢复状态，下一次导航可重试', windows, async t => {
  let fail = false;
  const shell = await start(t, null, { fakePages: true, failStateSave: () => fail });
  await until(() => shell.pages.length === 1);
  await shell.send({ type: 'navigate', url: 'https://example.test/original' });
  const page = shell.pages[0].webContents;
  const savedURL = () => loadState(shell.user).workspaces.A.tabs[0].url;
  assert.equal(savedURL(), 'https://example.test/original');
  fail = true;
  page.url = 'https://example.test/changed';
  page.emit('did-navigate-in-page', {}, page.url, true);
  await until(() => shell.state().notice?.includes('无法保存标签'));
  assert.equal(savedURL(), 'https://example.test/original');
  fail = false;
  const before = shell.stateWrites();
  page.url = 'https://example.test/recovered';
  page.emit('did-navigate-in-page', {}, page.url, true);
  await until(() => shell.stateWrites() > before);
  assert.equal(savedURL(), page.url);
});

test('切标签与重复选择的显示耗时和原子写盘次数', windows, async t => {
  const shell = await start(t, null, { fakePages: true });
  const first = shell.state().active;
  await shell.send({ type: 'new' });
  const second = shell.state().active;
  await until(() => shell.pages.length === 2);
  for (const repeated of [false, true]) {
    const writes = shell.stateWrites();
    const shown = [];
    const completed = [];
    for (let i = 0; i < 40; i++) {
      const id = repeated || i % 2 ? second : first;
      let firstPublish;
      const start = performance.now();
      shell.window.webContents.send = (channel, state) => {
        if (channel === 'shell:state' && state.active === id) firstPublish ??= performance.now();
      };
      await shell.send({ type: 'select', id });
      const end = performance.now();
      assert.ok(firstPublish !== undefined);
      shown.push(firstPublish - start);
      completed.push(end - start);
      assert.equal(loadState(shell.user).workspaces.A.active, id);
    }
    const median = times => {
      times.sort((a, b) => a - b);
      return (times[19] + times[20]) / 2;
    };
    const count = shell.stateWrites() - writes;
    t.diagnostic((repeated ? 'repeat' : 'switch') + ' x40: writes=' + count +
      ', publish p50=' + median(shown).toFixed(3) + ' ms, command p50=' + median(completed).toFixed(3) + ' ms');
    assert.equal(count, repeated ? 0 : 40);
  }
});

test('选中标签写盘挂起时导航与关窗可立即保存，旧写不能覆盖', windows, async t => {
  const gate = Promise.withResolvers();
  let staged = false;
  const shell = await start(t, null, { fakePages: true, afterSelectionWrite: () => {
    staged = true;
    return gate.promise;
  } });
  const first = shell.state().active;
  await shell.send({ type: 'new' });
  await until(() => shell.pages.length === 2);
  const old = loadState(shell.user);
  let completed = false;
  const switching = shell.send({ type: 'select', id: first }).then(result => {
    completed = true;
    return result;
  });
  try {
    await until(() => staged);
    assert.equal(shell.state().active, first);
    assert.equal(completed, false);
    assert.equal(loadState(shell.user).workspaces.A.active, old.workspaces.A.active);
    const page = shell.pages[0].webContents;
    page.url = 'https://example.test/newer-path';
    page.emit('did-navigate', {}, page.url);
    assert.equal(loadState(shell.user).workspaces.A.tabs[0].url, page.url);
    assert.equal(shell.window.close(), true);
  } finally {
    gate.resolve();
  }
  assert.equal(await switching, undefined);
  const restored = loadState(shell.user);
  assert.equal(restored.workspaces.A.active, first);
  assert.equal(restored.workspaces.A.tabs[0].url, 'https://example.test/newer-path');
  assert.equal(restored.bounds.width, 900);
  assert.deepEqual(restored.workspaces.B, old.workspaces.B);
  assert.ok(!(await readdir(shell.user)).some(name => name.endsWith('.tmp')));
});

test('切标签保存失败后重选可重试，连续选择按 IPC 顺序恢复', windows, async t => {
  let fail = false;
  const shell = await start(t, null, { fakePages: true, failStateSave: () => fail });
  const first = shell.state().active;
  await shell.send({ type: 'new' });
  const second = shell.state().active;
  fail = true;
  assert.match(await shell.send({ type: 'select', id: first }), /无法保存标签/);
  assert.equal(loadState(shell.user).workspaces.A.active, second);
  assert.ok(!(await readdir(shell.user)).some(name => name.endsWith('.tmp')));
  fail = false;
  const before = shell.stateWrites();
  const select = id => shell.send({ type: 'select', id });
  assert.deepEqual(await Promise.all([select(first), select(first), select(second)]), [undefined, undefined, undefined]);
  assert.equal(shell.stateWrites() - before, 2);
  assert.equal(loadState(shell.user).workspaces.A.active, second);
});

test('已挂载页面加载时省去旧地址和重复状态，仍即时发布标题、完成和错误', windows, async t => {
  const shell = await start(t, null, { fakePages: true });
  const oldURL = 'https://example.test/first';
  const target = 'https://example.test/next';
  await shell.send({ type: 'navigate', url: oldURL });
  await until(() => shell.pages.some(view => view.webContents.url === oldURL));
  const page = shell.pages.find(view => view.webContents.url === oldURL).webContents;
  const sent = [];
  shell.window.webContents.send = (channel, state) => {
    if (channel === 'shell:state') sent.push(state.tabs.find(tab => tab.id === state.active));
  };
  page.loadURL = async url => {
    page.emit('did-start-loading'); // getURL() still returns the previous document.
    page.url = url;
    page.emit('did-navigate', {}, url);
    page.emit('page-title-updated', {}, 'Next');
    page.emit('page-title-updated', {}, 'Next');
    page.emit('did-stop-loading');
  };
  await shell.send({ type: 'navigate', url: target });
  assert.deepEqual(sent.map(({ url, loading, title }) => [url, loading, title]), [
    [target, true, undefined], [target, true, 'Next'], [target, false, 'Next']
  ]);
  page.emit('did-fail-load', {}, -105, 'synthetic failure', target, true);
  assert.match(sent.at(-1).error, /synthetic failure/);
  page.navigationHistory.canGoBack = () => true;
  page.emit('did-navigate', {}, target);
  assert.equal(sent.at(-1).back, true);
  assert.equal(sent.at(-1).error, undefined);
});

test('自动出口匹配在创建网页前完成，手动更改须确认，查询失败不丢失上次值', windows, async t => {
  const regions = [
    { country: 'Japan', timezone: 'Asia/Tokyo' },
    { country: 'France', timezone: 'Europe/Paris' },
    { country: 'France', timezone: 'Europe/Paris' }, {}
  ];
  const shell = await start(t, null, { fakePages: true, decisions: [0, 1],
    savedSettings: { ...defaults, profiles: { ...defaults.profiles, A: { ...defaults.profiles.A, autoLocale: true } } },
    regionFetch(name, url, options) {
      assert.equal(name, 'locale-A');
      assert.equal(url, 'https://api.ipapi.is/');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      return Response.json({ ip: '203.0.113.24', ...regions.shift() });
    }
  });
  shell.window.emit('ready-to-show');
  await until(() => shell.pages[0]?.webContents.loads);
  await shell.send({ type: 'environment', open: true });
  assert.equal(shell.state().environment.configured.language, 'ja-JP');
  const refresh = async () => {
    await shell.send({ type: 'check-exit', id: 'A', tabId: shell.state().active });
    await until(() => shell.state().environment?.exit.state !== 'checking');
  };
  await refresh();
  assert(shell.state().environment.localePending);
  assert.equal(shell.state().environment.configured.zone, 'Asia/Tokyo');
  await refresh();
  await until(() => shell.pages.length === 2);
  assert.equal(shell.state().environment.configured.language, 'fr-FR');
  await refresh();
  assert.equal(shell.state().environment.exit.state, 'failed');
  assert.deepEqual((await loadSettings(shell.user)).profiles.A.matchedLocale, { language: 'fr-FR', zone: 'Europe/Paris' });
  assert(!shell.state().settings.profiles.B.autoLocale);
});

test('在 A 中为 B 设置 URL 代理并自动匹配，成功后能切回 B 打开页面', windows, async t => {
  const shell = await start(t, null, { fakePages: true, regionFetch(name) {
    assert.equal(name, 'locale-B');
    return Response.json({ ip: '203.0.113.24', country: 'Japan', timezone: 'Asia/Tokyo' });
  } });
  shell.window.emit('ready-to-show');
  await until(() => shell.pages[0]?.webContents.loads);
  await shell.send({ type: 'settings', open: true });
  const profile = { ...defaults.profiles.B, autoLocale: true, proxyUrl: 'socks5://127.0.0.1:39101' };
  assert.equal(await shell.send({ type: 'save', id: 'B', port: 30202, profile }), undefined);
  await until(() => shell.state().settings.profiles.B.matchedLocale?.zone === 'Asia/Tokyo');
  assert.equal(shell.proxy().proxyRules, 'http://127.0.0.1:43210');
  await shell.send({ type: 'account', id: 'B' });
  await until(() => shell.pages[1]?.webContents.loads);
  assert.equal(shell.state().account, 'B');
  assert.equal(shell.state().settings.profiles.A.matchedLocale, undefined);
});

test('账号 A 的出口查询迟到时，切换账号和更换代理都不应用旧响应', windows, async t => {
  let finish;
  const shell = await start(t, null, { fakePages: true,
    savedSettings: { ...defaults, profiles: { ...defaults.profiles, A: { ...defaults.profiles.A, autoLocale: true } } },
    regionFetch() { return new Promise(resolve => { finish = resolve; }); }
  });
  shell.window.emit('ready-to-show');
  await until(() => finish);
  assert.equal(shell.pages.length, 0);
  await shell.send({ type: 'account', id: 'B' });
  await until(() => shell.pages.length);
  await shell.send({ type: 'settings', open: true });
  await shell.send({ type: 'save', id: 'A', port: 30202, profile: { ...defaults.profiles.A, proxyPort: 30203 } });
  finish(Response.json({ ip: '203.0.113.1', country: 'Japan', timezone: 'Asia/Tokyo' }));
  await setTimeout(30);
  assert.equal(shell.state().account, 'B');
  assert.equal(shell.state().settings.profiles.A.proxyPort, 30203);
  assert.equal(shell.state().settings.profiles.A.matchedLocale, undefined);
  assert.equal(shell.state().settings.profiles.B.matchedLocale, undefined);
});

for (const setup of [false, true]) test((setup ? '安装' : '便携') + '版重新打开菜单读取真实流进度，损坏包不可安装', windows, async t => {
  let body;
  const payload = Buffer.alloc(1024 * 1024, 1);
  const source = signReleaseManifest({
    schema: 1, product, channel: 'stable', platform: 'win32', arch: 'x64', edition: setup ? 'setup' : undefined,
    version: '0.5.1', sequence: 10, expiresAt: Date.now() + 600_000,
    size: payload.length, sha256: sha256(payload),
    url: setup ? setupBase + 'ClaudeBrowser-Setup.exe' : base + 'ClaudeBrowser.exe'
  }, privateKey);
  const shell = await start(t, { config: setup ? setupPolicy : policy, verifierHash: '1'.repeat(64) }, {
    installed: setup ? 'reuse' : undefined, decisions: [1],
    updateFetch(url) {
      if (url === (setup ? setupFeed : feed)) return new Response(source);
      return new Response(new ReadableStream({ start(controller) { body = controller; } }));
    }
  });
  await until(() => shell.menu().some(item => item.label.startsWith('下载并验包')));
  shell.menu().find(item => item.label.startsWith('下载并验包')).click();
  await until(() => body);
  body.enqueue(payload.subarray(0, payload.length / 2));
  await until(() => shell.window.progress === 0.5);
  for (let n = 0; n < 2; n++) {
    await shell.send({ type: 'menu', menu: 'app' });
    const updates = shell.window.popup.find(item => item.label === '更新').submenu;
    assert.match(updates[0].label, /50%.*0.5 MB \/ 1.0 MB/);
    assert.equal(updates.find(item => item.label === '检查更新').enabled, false);
  }
  body.enqueue(Buffer.alloc(payload.length / 2));
  body.close();
  await until(() => shell.window.progress === -1);
  assert.match(shell.menu()[0].label, /失败/);
  assert(!shell.menu().some(item => item.label.startsWith('退出并安装')));
  assert.equal(shell.menu().find(item => item.label === '检查更新').enabled, true);
});
