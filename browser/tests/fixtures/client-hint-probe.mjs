import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { app, BrowserWindow, session, WebContentsView } from 'electron';
import { loadSettings, saveSettings } from '../../settings.mjs';
import { AccountNetwork } from '../../shell/network';

const [root, shellRoot, input] = process.argv.slice(-3);
const { origin, certificatePin, round } = JSON.parse(input);
const hostname = new URL(origin).hostname;
const network = new AccountNetwork(() => {});
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-quic');
app.commandLine.appendSwitch('no-pings');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.enableSandbox();
app.setPath('userData', root);
app.on('window-all-closed', () => {});

function trustFixtureCertificate(space) {
  space.session.setCertificateVerifyProc((request, callback) => {
    if (request.hostname !== hostname) {
      callback(-3);
      return;
    }
    try {
      const actual = new X509Certificate(request.certificate.data).fingerprint256;
      callback(actual === certificatePin ? 0 : -2);
    } catch {
      callback(-2);
    }
  });
}

const readers = {
  page: 'hintEvidence().then(result => ({ request: JSON.parse(document.getElementById("request").textContent), result }))',
  frame: '(async () => {' +
    'const frame = document.createElement("iframe");' +
    'await new Promise(resolve => {frame.onload = resolve; frame.src = "/frame"; document.body.append(frame);});' +
    'try {return {request: JSON.parse(frame.contentDocument.getElementById("request").textContent),' +
    'result: await frame.contentWindow.hintEvidence()};} finally {frame.remove();}' +
    '})()',
  worker: 'new Promise((resolve, reject) => {' +
    'const worker = new Worker("/worker.js"); worker.onmessage = ({data}) => {worker.terminate();' +
    'if (data.error) reject(new Error(data.error)); else resolve(data);};' +
    'worker.onerror = event => {worker.terminate(); reject(new Error(event.message));};})'
};

function loaded(contents) {
  return new Promise((resolve, reject) => {
    function success() { contents.removeListener('did-fail-load', failure); resolve(); }
    function failure(_event, code, description, _url, isMainFrame) {
      if (!isMainFrame) return;
      contents.removeListener('did-finish-load', success);
      contents.removeListener('did-fail-load', failure);
      reject(new Error('Synthetic popup load failed: ' + code + ' ' + description));
    }
    contents.once('did-finish-load', success);
    contents.on('did-fail-load', failure);
  });
}

async function readPopup(contents, space) {
  let popup;
  try {
    const started = new Promise((resolve, reject) => {
      contents.setWindowOpenHandler(details => {
        if (details.url !== origin + '/popup') {
          reject(new Error('Unexpected synthetic popup target'));
          return { action: 'deny' };
        }
        return {
          action: 'allow',
          overrideBrowserWindowOptions: { show: false, webPreferences: network.webPreferences(space) },
          createWindow(options) {
            popup = new BrowserWindow(options);
            const guest = popup.webContents;
            resolve({ ready: network.preparePopup(guest, space), navigated: loaded(guest) });
            return guest;
          }
        };
      });
    });
    await contents.executeJavaScript('window.open("/popup", "_blank", "popup"); void 0', true);
    const { ready, navigated } = await started;
    const [failed] = await Promise.all([ready, navigated]);
    assert.equal(failed, undefined);
    assert.equal(popup.webContents.session, space.session);
    const first = await popup.webContents.executeJavaScript(readers.page);
    await popup.webContents.loadURL(origin + '/after-popup');
    const next = await popup.webContents.executeJavaScript(readers.page);
    return { first, next };
  } finally {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    popup?.destroy();
  }
}

function verifyScriptScope(results) {
  const detailed = ['architecture', 'bitness', 'platformVersion'];
  const basic = ['brands', 'mobile', 'platform'];
  for (const row of results) {
    const expected = row.mode === 'standard' ? detailed : [];
    const scopes = {
      page: row.page, frame: row.frame, worker: row.worker,
      popupFirst: row.popup?.first, popupNext: row.popup?.next
    };
    for (const [scope, evidence] of Object.entries(scopes)) {
      if (!evidence) continue;
      const label = row.id + '/' + row.mode + '/' + scope;
      const { result } = evidence;
      assert.ok(result.secure && result.api && result.initial.api, label);
      assert.ok(result.accepted && result.http.hasUserAgent, label);
      if (scope !== 'worker') assert.equal(result.geolocationAllowed, false, label + ' site geolocation policy');
      assert.deepEqual(result.initial.jsPresent, expected, label + ' initial keys');
      assert.deepEqual(result.initial.js, expected, label + ' initial values');
      assert.deepEqual(result.jsPresent, expected, label + ' current keys');
      assert.deepEqual(result.js, expected, label + ' current values');
      assert.deepEqual(result.initial.basic, basic, label + ' basic fields before the read');
      assert.deepEqual(result.basic, basic, label + ' basic fields after the read');
    }
  }
}

async function run() {
  await app.whenReady();
  const config = await loadSettings(root);
  // The production partition names are shared with older Windows builds.
  for (const partition of ['persist:account-A', 'persist:account-B', 'persist:mailbox-1c3177a4-19fa-4cd4-80b8-24cd55556502']) {
    const { cookies } = session.fromPartition(partition);
    if (round === 1) {
      await cookies.set({ url: origin, name: 'migration-fixture', value: partition, secure: true,
        expirationDate: Math.floor(Date.now() / 1000) + 3600 });
      await cookies.flushStore();
    } else {
      assert.deepEqual((await cookies.get({ url: origin, name: 'migration-fixture' })).map(cookie => cookie.value), [partition]);
    }
  }
  const mode = id => config.profiles[id].fingerprint?.limitClientHints ? 'restricted' : 'standard';
  assert.equal(mode('A'), 'standard');
  assert.equal(mode('B'), 'restricted');
  const win = new BrowserWindow({ width: 800, height: 600, show: true, webPreferences: { sandbox: true } });
  const tabs = new Map();
  try {
    async function mount(id) {
      const space = await network.connect(id, config.port, config.profiles[id]);
      trustFixtureCertificate(space);
      const view = new WebContentsView({ webPreferences: network.webPreferences(space) });
      win.contentView.addChildView(view);
      view.setBounds({ x: 0, y: 0, width: 750, height: 500 });
      assert.equal(await network.prepare(view.webContents, space, path.join(shellRoot, 'profile-empty.html')), true);
      await view.webContents.loadURL(origin + '/page');
      tabs.set(id, { view, space });
    }
    await mount('A');
    await mount('B');
    assert.notEqual(tabs.get('A').space.session, tabs.get('B').space.session);
    const results = [];
    async function capture(id, extra = false) {
      const { view, space } = tabs.get(id);
      for (const [key, item] of tabs) item.view.setVisible(key === id);
      win.contentView.addChildView(view);
      const contents = view.webContents;
      const page = await contents.executeJavaScript(readers.page);
      assert.equal(page.result.secure, true, 'the synthetic document must be a secure context');
      const isolated = await contents.executeJavaScriptInIsolatedWorld(1001, [{
        code: "(async () => { const keys = ['architecture', 'bitness', 'platformVersion']; " +
          "const values = await navigator.userAgentData.getHighEntropyValues(keys); " +
          "return keys.filter(key => typeof values[key] === 'string' && values[key]); })()"
      }]);
      assert.deepEqual(isolated, page.result.js, 'environment card must see the current document policy');
      const row = { id, mode: mode(id), page };
      if (extra) {
        row.frame = await contents.executeJavaScript(readers.frame);
        row.worker = await contents.executeJavaScript(readers.worker);
        row.popup = await readPopup(contents, space);
      }
      results.push(row);
    }
    await capture('A', true);
    await capture('B', true);
    await capture('A');
    if (round === 1) {
      const b = tabs.get('B').view.webContents.id;
      for (const limitClientHints of [true, false]) {
        const original = tabs.get('A').view;
        win.contentView.removeChildView(original);
        original.webContents.close();
        tabs.delete('A');
        await network.disconnect('A');
        config.profiles.A.fingerprint = { version: 1, localFontsOrigin: null, limitClientHints };
        await saveSettings(root, config);
        await mount('A');
        assert.equal(tabs.get('B').view.webContents.id, b);
        await capture('A');
        await capture('B');
      }
    }
    verifyScriptScope(results);
    console.log('LAB-EVIDENCE ' + JSON.stringify({
      electron: process.versions.electron, chromium: process.versions.chrome, round, results
    }));
    await network.flushStorage();
  } finally {
    for (const { view } of tabs.values()) view.webContents.close();
    win.destroy();
    network.close();
  }
}

run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
