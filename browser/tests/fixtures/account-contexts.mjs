// Run only behind the existing two-host HTTPS loopback fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { createElectronWorkerSpawner, InstanceManager } from '../../instances/manager.ts';
import { loadSettings, saveSettings } from '../../settings.mjs';
import { resolveDeviceFingerprint } from '../../fingerprint.mjs';
import { probeCode } from './page-readings.mjs';

const prefix = '/account-lab/';
const workerBody = `
  async function report(port) {
    try {
      const entry = await (await caches.open('account-lab')).match('/owner');
      port.postMessage({ owner: entry ? await entry.text() : null,
        language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        hardwareConcurrency: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory });
    } catch (err) { port.postMessage({ error: String(err) }); }
  }
`;

export function serveContext(req, res, pathname, origin) {
  const route = pathname.slice(prefix.length);
  const scripts = {
    'dedicated.js': 'onmessage = event => report(event.ports[0]);',
    'shared.js': 'onconnect = event => report(event.ports[0]);',
    'service.js': 'onmessage = event => event.waitUntil(report(event.ports[0]));'
  };
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.writeHead(405).end();
  if (Object.hasOwn(scripts, route)) {
    return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(workerBody + scripts[route]);
  }
  if (!['main', 'frame', 'popup', 'next'].includes(route)) return res.writeHead(404).end();
  const headers = { 'Content-Type': 'text/html; charset=utf-8' };
  const language = JSON.stringify(req.headers['accept-language']?.split(',')[0] ?? '').replaceAll('<', '\\u003c');
  const reply = route === 'main' ? `<script>window.fixtureLanguage = ${language}</script>` : `<script>
    const target = window.opener || parent;
    const report = { route: ${JSON.stringify(route)}, reading: ${probeCode},
      language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      http: ${language},
      owner: localStorage.getItem('owner'), cookie: document.cookie };
    target.postMessage(report, ${JSON.stringify(origin)});
    if (report.route === 'popup') location.replace('./next');
    if (report.route === 'next') window.close();
  </script>`;
  res.writeHead(200, headers).end('<!doctype html><title>Account fixture</title><body>' + reply);
}

// Executed by the synthetic top-level document, never by the UI process.
async function collect(id, restart, crossOrigin) {
  const owner = localStorage.getItem('owner');
  const cache = await caches.open('account-lab');
  const entry = await cache.match('/owner');
  const previous = [owner, entry ? await entry.text() : null, document.cookie];
  if (!restart) {
    localStorage.setItem('owner', id);
    document.cookie = 'owner=' + id + '; Path=/; Secure; Max-Age=3600';
    await cache.put('/owner', new Response(id));
  }
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) await navigator.serviceWorker.register('./service.js');
  const registration = await navigator.serviceWorker.ready;
  const service = registration.active;
  if (service.scriptURL !== new URL('./service.js', location.href).href) throw Error('Wrong service worker');
  const dedicated = new Worker('./dedicated.js');
  const shared = new SharedWorker('./shared.js', 'account-lab');
  function workerReport(target) {
    return new Promise((resolve, reject) => {
      const channel = target && new MessageChannel();
      const port = channel ? channel.port1 : shared.port;
      const timer = setTimeout(() => { port.close(); reject(Error('Worker timeout')); }, 5000);
      port.onmessage = ({ data }) => {
        clearTimeout(timer);
        port.close();
        if (data.error) reject(Error(data.error));
        else resolve(data);
      };
      if (channel) target.postMessage('read', [channel.port2]);
    });
  }
  const [dedicatedWorker, sharedWorker, serviceWorker] = await Promise.all([
    workerReport(dedicated), workerReport(null), workerReport(service)
  ]).finally(() => dedicated.terminate());

  function childReports(popup) {
    return new Promise((resolve, reject) => {
      const results = {};
      let child, frame;
      const timer = setTimeout(() => finish(Error((popup ? 'Popup' : 'Frame') + ' timeout')), 6500);
      function finish(error) {
        clearTimeout(timer);
        window.removeEventListener('message', receive);
        frame?.remove();
        if (error) reject(error);
        else resolve(results);
      }
      function receive({ source, origin, data }) {
        if (source !== child || origin !== (popup ? location.origin : crossOrigin)) return;
        if (popup ? !['popup', 'next'].includes(data.route) : data.route !== 'frame') return;
        results[data.route] = data;
        if (!popup || (results.popup && results.next)) finish();
      }
      window.addEventListener('message', receive);
      if (popup) {
        child = window.open('./popup', '_blank', 'popup');
        if (!child) finish(Error('No popup window'));
      } else {
        frame = document.createElement('iframe');
        frame.src = crossOrigin + '/account-lab/frame';
        document.body.append(frame);
        child = frame.contentWindow;
      }
    });
  }
  const frame = await childReports(false);
  const popup = await childReports(true);
  return { language: navigator.language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    previous, existing: !!existing, dedicatedWorker, sharedWorker, serviceWorker, ...frame, ...popup };
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function verifyPage(read, device, label) {
  for (const field of ['hardwareConcurrency', 'deviceMemory', 'screenWidth', 'screenHeight']) {
    assert.ok(read[field] === device[field], label + ' ' + field);
  }
  assert.ok(read.dpr === device.devicePixelRatio, label + ' screen scale');
  assert.ok(read.canvasStable && read.canvasDataUrl.startsWith('data:image/png'), label + ' canvas');
  assert.ok(read.audioStable && Number.isFinite(read.audioSum), label + ' audio');
  if (read.webglRenderer != null) {
    assert.ok(read.webglRenderer === device.webglRenderer && read.webglVendor === device.webglVendor, label + ' GPU');
  }
  return digest(read);
}

async function readOtherSite(manager, id, crossOrigin, restart) {
  const tab = 'other-site';
  await manager.openTab(id, tab, crossOrigin + prefix + 'main', false);
  try {
    const row = await manager.evalInPage(id, `(() => {
      const previous = localStorage.getItem('other-owner');
      if (!${restart}) localStorage.setItem('other-owner', ${JSON.stringify(id)});
      return { reading: ${probeCode}, language: navigator.language, http: window.fixtureLanguage,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone, origin: location.origin,
        previous, owner: localStorage.getItem('other-owner'), primary: localStorage.getItem('owner'), cookie: document.cookie };
    })()`, tab);
    assert.equal(row.origin, crossOrigin);
    assert.equal(row.primary, null, 'primary site storage must not reach other site');
    assert.equal(row.previous, restart ? id : null, id + ' other site persisted owner');
    assert.equal(row.cookie, '', 'primary site cookie must not reach other site');
    delete row.previous;
    return row;
  } finally {
    manager.closeTab(id, tab);
  }
}

function verifyContexts(id, profile, page, result, restart, summary, failures) {
  const label = id + (restart ? '/restart' : '/first');
  assert.deepEqual(result.previous, restart ? [id, id, 'owner=' + id] : [null, null, ''], label + ' persisted stores');
  assert.equal(result.existing, restart, label + ' service registration');
  assert.equal(result.language, profile.language);
  assert.equal(result.zone, profile.zone);
  if (result.popup.reading.hardwareConcurrency !== result.next.reading.hardwareConcurrency) {
    failures.push(label + ' popup CPU changed during navigation');
  }
  const comparison = {};
  const snapshots = {};
  for (const key of ['dedicatedWorker', 'sharedWorker', 'serviceWorker', 'otherSite', 'frame', 'popup', 'next']) {
    const row = result[key];
    const reading = row.reading ?? row;
    assert.ok(row.language && row.zone && Number.isInteger(reading.hardwareConcurrency), label + '/' + key);
    if (key === 'frame') {
      assert.equal(row.owner, null, 'cross-origin frame must not inherit primary storage');
      assert.equal(row.cookie, '', 'cross-origin frame must not inherit primary cookie');
    } else {
      assert.equal(row.owner, id, label + '/' + key + ' storage');
      if (key === 'popup' || key === 'next') assert.equal(row.cookie, 'owner=' + id, label + '/' + key + ' cookie');
    }
    const checks = {
      language: row.language === profile.language, timezone: row.zone === profile.zone,
      cpu: reading.hardwareConcurrency === page.hardwareConcurrency, memory: reading.deviceMemory === page.deviceMemory
    };
    if (row.reading) Object.assign(checks, {
      requestLanguage: row.http === profile.language,
      screen: ['screenWidth', 'screenHeight', 'dpr'].every(k => reading[k] === page[k]),
      gpu: !!page.webglRenderer && reading.webglRenderer === page.webglRenderer && reading.webglVendor === page.webglVendor,
      canvas: reading.canvasStable && reading.canvasDataUrl === page.canvasDataUrl,
      audio: reading.audioStable && reading.audioSum === page.audioSum
    });
    comparison[key] = Object.keys(checks).filter(field => !checks[field]);
    const missingGPU = row.reading && (!page.webglRenderer || !reading.webglRenderer);
    if (missingGPU) comparison[key] = comparison[key].map(k => k === 'gpu' ? 'gpu-unavailable' : k);
    for (const field of ['language', 'timezone', 'requestLanguage']) {
      if (checks[field] === false) failures.push(label + '/' + key + ' ' + field + ' differs from profile');
    }
    const verdict = comparison[key].length ? 'INCOMPLETE: ' + comparison[key].join(', ') : 'MATCH';
    summary.push('| ' + label + ' | ' + key + ' | ' + verdict + ' |');
    snapshots[key] = digest(row);
  }
  console.log('LAB-CONTEXT', label, 'storage OK; differing or unavailable fields', JSON.stringify(comparison));
  return snapshots;
}

export async function checkAccountContexts({ root, temp, executable, origin, crossOrigin, proxyPort }) {
  const workerEntryPath = path.join(temp, 'instance-worker.cjs');
  await Promise.all([
    build({ entryPoints: [path.join(root, 'browser/instances/worker-main.ts')], outfile: workerEntryPath,
      bundle: true, platform: 'node', external: ['electron'], format: 'cjs', target: 'node22' }),
    build({ entryPoints: [path.join(root, 'browser/shell/page-preload.ts')], outfile: path.join(temp, 'page-preload.cjs'),
      bundle: true, platform: 'node', external: ['electron'], format: 'cjs', target: 'node22' })
  ]);
  await copyFile(path.join(root, 'browser/shell/profile-empty.html'), path.join(temp, 'profile-empty.html'));
  const dataRoot = path.join(temp, 'account-lab');
  const config = await loadSettings(dataRoot);
  config.port = proxyPort;
  config.profiles.A = { language: 'ja-JP', zone: 'Asia/Tokyo', mail: '' };
  config.profiles.B = { language: 'en-US', zone: 'America/Los_Angeles', mail: '', fingerprint: {
    version: 1, limitClientHints: true, localFontsOrigin: null,
    device: { ...resolveDeviceFingerprint('B'), hardwareConcurrency: 10 }
  } };
  await saveSettings(dataRoot, config);
  const baseline = {};
  const contexts = {};
  const failures = [];
  const summary = ['### Account context comparisons', '',
    'Restart stability and storage isolation are enforced separately. INCOMPLETE means the context did not pass full parity.',
    '', '| Account / launch | Context | Compared with main document |', '|---|---|---|'];
  for (const restart of [false, true]) {
    const { profiles, port } = await loadSettings(dataRoot);
    assert.deepEqual(profiles, config.profiles);
    const spawnWorker = createElectronWorkerSpawner({ workerEntryPath, electronExecutable: executable,
      trustedHosts: [origin, crossOrigin].map(url => new URL(url).hostname),
      trustedCertPemPath: path.join(temp, 'fixture.pem') });
    const children = [];
    const manager = new InstanceManager({
      dataRoot, proxyPort: port, spawnWorker(config) {
        const child = spawnWorker(config);
        children.push(child);
        return child;
      },
      accounts: ['A', 'B'].map(accountId => ({ accountId, profile: profiles[accountId],
        initialUrl: origin + prefix + 'main' }))
    });
    try {
      for (const id of (restart ? ['B', 'A'] : ['A', 'B'])) {
        await manager.activate(id);
        const page = await manager.evalInPage(id, probeCode);
        const actual = verifyPage(page, resolveDeviceFingerprint(id, profiles[id]), id);
        const result = await manager.evalInPage(id, '(' + collect + ')(...' + JSON.stringify([id, restart, crossOrigin]) + ')');
        result.otherSite = await readOtherSite(manager, id, crossOrigin, restart);
        const current = verifyContexts(id, profiles[id], page, result, restart, summary, failures);
        if (restart) {
          if (actual !== baseline[id]) failures.push(id + ' primary reading changed after restart');
          for (const key of Object.keys(current)) {
            if (current[key] !== contexts[id][key]) failures.push(id + ' ' + key + ' changed after restart');
          }
        } else {
          baseline[id] = actual;
          contexts[id] = current;
        }
      }
      assert.equal(new Set(children.map(child => child.pid)).size, 2);
      assert.notEqual(baseline.A, baseline.B);
      for (const id of ['A', 'B']) {
        await manager.activate(id);
        assert.ok(digest(await manager.evalInPage(id, probeCode)) === baseline[id], id + ' switched reading');
      }
    } finally {
      await manager.shutdownAll();
    }
    assert.ok(children.every(child => child.exitCode === 0), 'Both account processes must exit cleanly');
  }
  const failed = summary.filter(line => line.includes('| INCOMPLETE:')).length;
  const rows = summary.filter(line => /\| (MATCH|INCOMPLETE: .*?) \|$/.test(line));
  console.log('LAB-CONTEXT rows=%d MATCH=%d INCOMPLETE=%d', rows.length, rows.length - failed, failed);
  if (rows.length !== 28 || failed) failures.push('Required context parity incomplete: ' + (rows.length - failed) + '/28');
  if (failures.length) summary.push('', '### Required checks failed', ...failures.map(message => '- ' + message));
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
  }
  // Complete both accounts before failing CI. Never skip a restart comparison.
  assert.deepEqual(failures, [], 'Account locale or restart consistency failed');
  console.log('LAB-CONTEXT A/B switch, cold restart, locale and storage isolation passed');
}
