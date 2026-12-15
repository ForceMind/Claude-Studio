import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { app, BrowserWindow, session, WebContentsView } from 'electron';
import { loadSettings, saveSettings } from '../../settings.mjs';
import { AccountNetwork, openAccountSession } from '../../shell/network';
import { mailboxSpaceKey, partitionForSpace } from '../../shell/mailbox-route';

const [root, shellRoot, input] = process.argv.slice(-3);
const { origin, crossOrigin, certificatePin, round, servicePreload, nativePrivacy } = JSON.parse(input);
const fixtureHosts = new Set([origin, crossOrigin].map(url => new URL(url).hostname));
const mailbox = mailboxSpaceKey('1c3177a4-19fa-4cd4-80b8-24cd55556502');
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
    if (!fixtureHosts.has(request.hostname)) {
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
  page: 'hintEvidence().then(result => {const request = document.getElementById("request"); ' +
    'return {request: JSON.parse(request.textContent), source: request.dataset.source, result};})',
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

function readCrossFrame(origin, delegate) {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    const timeout = setTimeout(() => finish(new Error('The cross-origin frame did not respond')), 5000);
    function finish(error, evidence) {
      clearTimeout(timeout);
      window.removeEventListener('message', receive);
      frame.remove();
      if (error) reject(error);
      else resolve(evidence);
    }
    function receive(event) {
      if (event.origin === origin && event.source === frame.contentWindow) finish(null, event.data);
    }
    window.addEventListener('message', receive);
    if (delegate) frame.allow = 'ch-ua-high-entropy-values ' + origin;
    frame.src = origin + '/cross-frame';
    document.body.append(frame);
  });
}

async function readServiceWorker(expectExisting) {
  const workers = navigator.serviceWorker;
  const existing = await workers.getRegistration();
  if (Boolean(existing) !== expectExisting) throw new Error('Unexpected existing service worker registration');
  const registration = existing ?? await workers.register('/service.js', { scope: '/service/' });
  const controller = workers.controller ?? await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      workers.removeEventListener('controllerchange', onChange);
      reject(new Error('The service worker did not take control'));
    }, 5000);
    function onChange() {
      if (!workers.controller) return;
      clearTimeout(timeout);
      workers.removeEventListener('controllerchange', onChange);
      resolve(workers.controller);
    }
    workers.addEventListener('controllerchange', onChange);
    onChange();
  });
  if (registration.active?.scriptURL !== controller.scriptURL ||
      controller.scriptURL !== location.origin + '/service.js') {
    throw new Error('Unexpected service worker controller');
  }
  const evidence = await new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => {
      channel.port1.close();
      reject(new Error('The service worker did not return evidence'));
    }, 5000);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timeout);
      channel.port1.close();
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    controller.postMessage('read-hints', [channel.port2]);
  });
  if (evidence.scope !== location.origin + '/service/') throw new Error('Unexpected service worker scope');
  return { ...evidence, existing: Boolean(existing) };
}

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

async function readEgress(contents) {
  const attachments = contents.debugger;
  await attachments.sendCommand('Network.enable');
  await attachments.sendCommand('Network.setExtraHTTPHeaders', { headers: {
    'Sec-CH-UA-Arch': '"fixture"', 'sec-ch-ua-bitness': '"fixture"',
    'SEC-CH-UA-PLATFORM-VERSION': '"fixture"', 'X-Lab-Egress-Control': 'fixture'
  } });
  try {
    await contents.loadURL(origin + '/egress');
    return await contents.executeJavaScript(readers.page);
  } finally {
    await attachments.sendCommand('Network.setExtraHTTPHeaders', { headers: {} });
  }
}

const detailed = ['architecture', 'bitness', 'platformVersion'];

function verifyEgress(evidence, expected) {
  for (const request of [evidence.request, evidence.result.http]) {
    assert.ok(request.sentinel && request.hasUserAgent, 'synthetic request reached the server with ordinary headers');
    assert.match(request.language, /^en-US(?:,|$)/);
    assert.deepEqual(request.present, expected, 'synthetic HTTP egress headers');
    assert.deepEqual(request.fields, expected, 'nonempty synthetic HTTP egress headers');
  }
}

function expectedDetails(mode) {
  return mode === 'standard' ? detailed : [];
}

function verifyScriptScope(results) {
  const basic = ['brands', 'mobile', 'platform'];
  for (const row of results) {
    const expected = expectedDetails(row.mode);
    const scopes = {
      page: row.page, frame: row.frame, worker: row.worker,
      warm: row.warm, crossTop: row.crossTop, crossDenied: row.crossDenied, crossDelegated: row.crossDelegated,
      popupFirst: row.popup?.first, popupNext: row.popup?.next
    };
    for (const [scope, evidence] of Object.entries(scopes)) {
      if (!evidence) continue;
      const label = row.id + '/' + row.mode + '/' + scope;
      const { result } = evidence;
      assert.ok(result.secure && result.api && result.initial.api, label);
      assert.ok(result.accepted && result.http.hasUserAgent, label);
      assert.ok(evidence.request.hasUserAgent, label + ' initial HTTP request');
      if (scope !== 'worker') assert.equal(result.geolocationAllowed, false, label + ' site geolocation policy');
      const allowed = scope === 'crossDenied' ? [] : expected;
      assert.deepEqual(result.initial.jsPresent, allowed, label + ' initial keys');
      assert.deepEqual(result.initial.js, allowed, label + ' initial values');
      assert.deepEqual(result.jsPresent, allowed, label + ' current keys');
      assert.deepEqual(result.js, allowed, label + ' current values');
      assert.deepEqual(result.initial.basic, basic, label + ' basic fields before the read');
      assert.deepEqual(result.basic, basic, label + ' basic fields after the read');
    }
    if (row.egress) {
      verifyEgress(row.egress, expected);
      assert.equal(row.egress.result.http.basic.length, row.page.result.http.basic.length,
        'the filter preserves low entropy hints');
    }
    if (row.service) {
      for (const evidence of [row.controlledPage, row.virtualPage, row.cachedPage]) {
        const result = evidence.result;
        assert.ok(result.secure && result.api && result.initial.api, 'controlled document script and secure origin');
        assert.ok(result.accepted && result.http.hasUserAgent, 'controlled document HTTP echo');
      }
      assert.equal(row.controlledPage.source, 'network');
      assert.ok(row.controlledPage.request.hasUserAgent, 'the controlled network document reached the server');
      assert.equal(row.virtualPage.source, 'service-worker');
      assert.equal(row.virtualPage.request, null, 'the service worker virtual document has no network request');
      assert.equal(row.cachedPage.source, 'service-worker-cache');
      assert.equal(row.cachedPage.request, null, 'the cached document has no network request');
      const result = row.service.result;
      assert.ok(result.secure && result.api && result.initial.api, 'service worker JS positive control');
      assert.ok(row.service.request.hasUserAgent && result.accepted && result.http.hasUserAgent, 'service worker HTTP controls');
      assert.deepEqual(result.initial.basic, basic, 'service worker basic fields');
      assert.deepEqual(result.basic, basic, 'service worker subsequent basic fields');
      if (nativePrivacy) {
        const scopes = [
          ['worker', result], ['virtual document', row.virtualPage.result], ['cached document', row.cachedPage.result]
        ];
        for (const [scope, observed] of scopes) {
          assert.deepEqual(observed.initial.jsPresent, expected, row.id + ' ' + scope + ' first read');
          assert.deepEqual(observed.jsPresent, expected, row.id + ' ' + scope + ' later read');
          assert.deepEqual(observed.js, expected, row.id + ' ' + scope + ' later values');
        }
      }
    }
  }
}

function summarize(row) {
  function counts(evidence) {
    return {
      js: [evidence.result.initial.js.length, evidence.result.js.length],
      http: [evidence.request?.present.length ?? null, evidence.result.http.present.length],
      httpNonempty: [evidence.request?.fields.length ?? null, evidence.result.http.fields.length],
      lowHTTP: [evidence.request?.basic.length ?? null, evidence.result.http.basic.length]
    };
  }
  const { id, mode, fonts, page, frame, worker, warm, crossTop, crossDenied, crossDelegated, service,
    controlledPage, virtualPage, cachedPage, popup } = row;
  const summary = { id, mode, fonts, ...Object.fromEntries(Object.entries({
    page, frame, worker, warm, crossTop, crossDenied, crossDelegated, service,
    controlledPage, virtualPage, cachedPage, popupFirst: popup?.first, popupNext: popup?.next
  }).filter(([, evidence]) => evidence).map(([scope, evidence]) => [scope, counts(evidence)])) };
  if (row.egress) summary.egress = counts(row.egress);
  if (service) {
    summary.service.existing = service.existing;
    if (servicePreload) summary.service.preloadBeforeSiteScript = service.result.preloadBeforeSiteScript;
  }
  return summary;
}

// Each account and the mailbox use identical keys on the same loopback origin.
async function storageEvidence(owner, seed) {
  const key = 'partition-test';
  const cache = await caches.open(key);
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(key, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('markers');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const before = await new Promise((resolve, reject) => {
      const tx = db.transaction('markers', 'readwrite');
      const store = tx.objectStore('markers');
      const get = store.get(key);
      if (seed) store.put(owner, key);
      tx.oncomplete = () => resolve(get.result ?? null);
      tx.onabort = () => reject(tx.error);
    });
    const cached = await cache.match('/partition-test');
    const values = [localStorage.getItem(key), before, cached ? await cached.text() : null];
    if (seed) {
      localStorage.setItem(key, owner);
      await cache.put('/partition-test', new Response(owner));
    }
    return values;
  } finally { db.close(); }
}

function sharedEvidence() {
  return new Promise((resolve, reject) => {
    const worker = new SharedWorker('/shared.js', 'account-environment');
    const timer = setTimeout(() => reject(new Error('SharedWorker timed out')), 5000);
    worker.onerror = () => reject(new Error('SharedWorker failed'));
    worker.port.onmessage = ({ data }) => {
      clearTimeout(timer);
      worker.port.close();
      resolve(data);
    };
  });
}

async function run() {
  await app.whenReady();
  const config = await loadSettings(root);
  // The production partition names are shared with older Windows builds.
  for (const id of ['A', 'B', mailbox]) {
    const partition = partitionForSpace(id);
    const accountSession = nativePrivacy ? openAccountSession(id, config.profiles[id]) : session.fromPartition(partition);
    if (nativePrivacy) {
      assert.equal(typeof accountSession.setRestrictHighEntropyUserAgentHints, 'function',
        'the native probe requires a patched Electron binary');
    }
    const { cookies } = accountSession;
    if (round === 1) {
      await cookies.set({ url: origin, name: 'migration-fixture', value: partition, secure: true,
        expirationDate: Math.floor(Date.now() / 1000) + 3600 });
      await cookies.flushStore();
    } else {
      assert.deepEqual((await cookies.get({ url: origin, name: 'migration-fixture' })).map(cookie => cookie.value), [partition]);
    }
  }
  const mode = id => config.profiles[id].fingerprint?.limitClientHints ? 'restricted' : 'standard';
  assert.equal(mode('A'), round === 1 ? 'standard' : 'restricted');
  assert.equal(mode('B'), round === 1 ? 'restricted' : 'standard');
  assert.equal(config.profiles.A.fingerprint.localFontsOrigin, origin);
  assert.equal(config.profiles.B.fingerprint.localFontsOrigin, null);
  const headlessWorkers = {};
  if (nativePrivacy && round > 1) {
    assert.equal(BrowserWindow.getAllWindows().length, 0);
    for (const id of ['A', 'B']) {
      const space = await network.connect(id, config.port, config.profiles[id]);
      trustFixtureCertificate(space);
      const workers = space.session.serviceWorkers;
      let stopListening;
      try {
        const reading = new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('No first-script response from autonomous worker')), 5000);
          const read = (_event, details) => {
            const match = /^LAB worker first script (\d+)$/.exec(details.message);
            if (match) resolve(Number(match[1]));
          };
          stopListening = () => {
            clearTimeout(timeout);
            workers.removeListener('console-message', read);
          };
          workers.on('console-message', read);
        });
        const [worker, value] = await Promise.all([workers.startWorkerForScope(origin + '/service/'), reading]);
        assert.equal(worker.scope, origin + '/service/');
        assert.equal(worker.scriptURL, origin + '/service.js');
        assert.equal(value, expectedDetails(mode(id)).length, id + ' autonomous worker first script');
        headlessWorkers[id] = value;
      } finally {
        stopListening?.();
      }
    }
  }
  const win = new BrowserWindow({ width: 800, height: 600, show: true, webPreferences: { sandbox: true } });
  const tabs = new Map();
  const workerPreloadMessages = {};
  try {
    async function mount(id, profile = config.profiles[id]) {
      const space = await network.connect(id, config.port, profile);
      trustFixtureCertificate(space);
      if (servicePreload && id !== mailbox && !Object.hasOwn(workerPreloadMessages, id)) {
        const messages = workerPreloadMessages[id] = new Set();
        space.session.serviceWorkers.on('console-message', (_event, details) => {
          if (details.message.startsWith('LAB worker ')) messages.add(details.message);
        });
        space.session.registerPreloadScript({ type: 'service-worker', filePath: servicePreload });
      }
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
    async function verifyStorage(id) {
      const contents = tabs.get(id).view.webContents;
      const read = seed => contents.executeJavaScript('(' + storageEvidence + ')(' + JSON.stringify(id) + ',' + seed + ')');
      const expected = [id, id, id];
      assert.deepEqual(await read(round === 1), round === 1 ? [null, null, null] : expected, id + ' persisted stores');
      assert.deepEqual(await read(false), expected, id + ' own stores');
    }
    for (const id of ['A', 'B']) await verifyStorage(id);
    const sharedWorkers = {};
    const results = [];
    async function capture(id, extra = false) {
      console.log('LAB-STAGE', round, id, extra ? 'contexts' : 'switch');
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
      const fonts = await contents.executeJavaScript(
        'navigator.permissions.query({name: "local-fonts"}).then(permission => permission.state)');
      assert.equal(fonts, id === 'A' ? 'granted' : 'denied');
      const row = { id, mode: mode(id), fonts, page };
      if (extra) {
        // The first page and echo have both received Accept-CH before this distinct navigation.
        await contents.loadURL(origin + '/warm');
        row.warm = await contents.executeJavaScript(readers.page);
        await contents.loadURL(crossOrigin + '/page');
        row.crossTop = await contents.executeJavaScript(readers.page);
        await contents.loadURL(origin + '/page');
        row.frame = await contents.executeJavaScript(readers.frame);
        console.log('LAB-STAGE', round, id, 'worker');
        row.worker = await contents.executeJavaScript(readers.worker);
        const shared = await contents.executeJavaScript('(' + sharedEvidence + ')()');
        assert.ok(shared.api);
        assert.deepEqual(shared.basic, ['brands', 'mobile', 'platform']);
        sharedWorkers[id] = shared.js.length;
        if (nativePrivacy || row.mode === 'standard') {
          assert.deepEqual(shared.js, expectedDetails(row.mode), id + ' SharedWorker');
          assert.deepEqual(shared.jsPresent, expectedDetails(row.mode), id + ' SharedWorker keys');
        }
        assert.equal(page.result.language, space.profile.language);
        assert.equal(page.result.zone, space.profile.zone);
        assert.equal(page.request.language.split(',')[0], space.profile.language);
        console.log('LAB-STAGE', round, id, 'popup');
        row.popup = await readPopup(contents, space);
        console.log('LAB-STAGE', round, id, 'crossDenied');
        row.crossDenied = await contents.executeJavaScript(
          '(' + readCrossFrame + ')(' + JSON.stringify(crossOrigin) + ', false)');
        await contents.loadURL(origin + '/delegated');
        row.crossDelegated = await contents.executeJavaScript(
          '(' + readCrossFrame + ')(' + JSON.stringify(crossOrigin) + ', true)');
        await contents.loadURL(origin + '/service/page');
        console.log('LAB-STAGE', round, id, 'service');
        row.service = await contents.executeJavaScript('(' + readServiceWorker + ')(' + (round > 1) + ')');
        await contents.loadURL(origin + '/service/page');
        assert.equal(await contents.executeJavaScript('!!navigator.serviceWorker.controller'), true);
        row.controlledPage = await contents.executeJavaScript(readers.page);
        await contents.loadURL(origin + '/service/virtual');
        assert.equal(await contents.executeJavaScript('!!navigator.serviceWorker.controller'), true);
        row.virtualPage = await contents.executeJavaScript(readers.page);
        await contents.loadURL(origin + '/service/cached');
        assert.equal(await contents.executeJavaScript('!!navigator.serviceWorker.controller'), true);
        row.cachedPage = await contents.executeJavaScript(readers.page);
        row.egress = await readEgress(contents);
        await contents.loadURL(origin + '/page');
      }
      results.push(row);
    }
    await capture('A', true);
    await capture('B', true);
    await capture('A');
    const liveUpdates = {};
    if (round === 1) {
      for (const [id, other, limitClientHints] of [['A', 'B', true], ['B', 'A', false]]) {
        const otherContents = tabs.get(other).view.webContents;
        const documentLifetime = await otherContents.executeJavaScript(
          'globalThis.labDocumentLifetime = crypto.randomUUID()');
        const { view: original } = tabs.get(id);
        if (nativePrivacy) {
          const contents = original.webContents;
          await contents.loadURL(origin + '/service/page');
          const read = '(' + readServiceWorker + ')(true)';
          const before = await contents.executeJavaScript(read);
          assert.deepEqual(before.result.jsPresent, expectedDetails(mode(id)));
          const originalProfile = config.profiles[id];
          await network.applyNativeClientHints(id, {
            ...originalProfile, fingerprint: { ...originalProfile.fingerprint, limitClientHints }
          });
          const after = await contents.executeJavaScript(read);
          assert.equal(after.result.instanceToken, before.result.instanceToken, 'policy updated on the same live worker');
          assert.deepEqual(after.result.jsPresent, expectedDetails(limitClientHints ? 'restricted' : 'standard'));
          liveUpdates[id] = [before.result.js.length, after.result.js.length];
        }
        win.contentView.removeChildView(original);
        original.webContents.close();
        tabs.delete(id);
        await network.disconnect(id);
        config.profiles[id].fingerprint.limitClientHints = limitClientHints;
        await saveSettings(root, config);
        const saved = await loadSettings(root);
        assert.deepEqual(saved.profiles, config.profiles);
        await mount(id);
        assert.equal(tabs.get(other).view.webContents, otherContents);
        assert.equal(await otherContents.executeJavaScript('globalThis.labDocumentLifetime'), documentLifetime);
        await capture(id);
        await capture(other);
      }
    }
    verifyScriptScope(results);
    const restrictedProfile = config.profiles[round === 1 ? 'B' : 'A'];
    await mount(mailbox, restrictedProfile);
    await verifyStorage(mailbox);
    // Same origin, concurrent top-level documents. Compare renderers, never log OS identifiers.
    const secondA = new WebContentsView({ webPreferences: network.webPreferences(tabs.get('A').space) });
    win.contentView.addChildView(secondA);
    const extra = secondA.webContents;
    try {
      assert.ok(await network.prepare(extra, tabs.get('A').space, path.join(shellRoot, 'profile-empty.html')));
      await extra.loadURL(origin + '/page');
      const [a, b, mail] = ['A', 'B', mailbox].map(id => tabs.get(id).view.webContents);
      assert.equal(a.session, extra.session);
      assert.equal(new Set([a.session, b.session, mail.session]).size, 3);
      const pid = contents => {
        assert.equal(new URL(contents.getURL()).origin, origin);
        const value = contents.getOSProcessId();
        assert.ok(value > 0 && value !== process.pid);
        return value;
      };
      const own = new Set([pid(a), pid(extra)]);
      assert.ok(!own.has(pid(b)) && !own.has(pid(mail)) && pid(b) !== pid(mail));
      const metrics = app.getAppMetrics();
      assert.equal(metrics.filter(item => item.type === 'Browser' && item.pid === process.pid).length, 1);
      console.log('LAB-PROCESS ' + JSON.stringify({ round, tabs: 4, sessions: 3, browser: 1,
        renderers: own.size + 2, overlap: false, gpuProcesses: metrics.filter(item => item.type === 'GPU').length }));
    } finally {
      win.contentView.removeChildView(secondA);
      extra.close();
    }
    for (const id of ['A', 'B']) {
      const stored = await tabs.get(id).view.webContents.executeJavaScript('(' + storageEvidence + ')(' + JSON.stringify(id) + ', false)');
      assert.deepEqual(stored, [id, id, id]);
    }
    const mailboxEgress = await readEgress(tabs.get(mailbox).view.webContents);
    verifyEgress(mailboxEgress, detailed);
    console.log('LAB-EVIDENCE ' + JSON.stringify({
      electron: process.versions.electron, chromium: process.versions.chrome, round, results: results.map(summarize),
      sharedWorkers, storage: 'localStorage/indexedDB/cache isolated',
      mailboxEgress: [mailboxEgress.request.fields.length, mailboxEgress.result.http.fields.length],
      ...(nativePrivacy ? { headlessWorkers, liveUpdates } : {}),
      ...(servicePreload ? { workerPreloadMessages: Object.fromEntries(
        Object.entries(workerPreloadMessages).map(([id, messages]) => [id, [...messages]])) } : {})
    }));
    await network.flushStorage();
  } finally {
    for (const { view } of tabs.values()) view.webContents.close();
    win.destroy();
    network.close();
  }
}

run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
