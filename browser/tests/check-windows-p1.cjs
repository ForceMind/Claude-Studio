// Synthetic Windows P1. Run after the production bundles have been built.
// This file is also the entry wrapper for the real shell and its two account processes.
// No test API is added to the application, its preload or the guest pages.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const site = 'http://windows-p1.test';
const main = path.resolve('dist-app/main.cjs');

const soak = process.env.P1_SOAK === '1';
function durationMs(scale) {
  if (scale !== 1.5 || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') return 15000;
  return soak ? 120 * 60000 : 600000;
}

async function suite() {
  if (soak) {
    assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
    assert.ok(process.env.NATIVE_EXE, 'P1 soak requires the verified prebuilt experimental engine');
  }
  assert.equal(process.platform, 'win32');
  const parent = path.resolve('.prototype');
  await fs.mkdir(parent, { recursive: true });
  const { defaults } = await import('../settings.mjs');
  // Retain a bounded trace of fixture traffic, including requests that never
  // finish. Never log request headers, the network configuration or payloads.
  const requests = [];
  const proxy = require('node:http').createServer((req, res) => {
    const route = /^http:\/\/windows-p1\.test\/(A|B)(\/popup|\/next)?$/.exec(req.url);
    if (!route) return res.writeHead(404).end();
    const id = route[1];
    const entry = { time: Date.now(), path: id + (route[2] || ''), finished: false };
    requests.push(entry);
    if (requests.length > 8) requests.shift();
    res.once('finish', () => { entry.finished = true; });
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>' + id + (route[2] || '') + '</title><link rel="icon" href="data:,">' +
      (route[2] === '/popup' ? '<script>location.replace("/' + id + '/next")</script>' : '<p>Fixture</p>'));
  });
  proxy.on('connect', (_, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const failed = [];
  try {
    for (const scale of [1, 1.5]) {
      const data = await fs.mkdtemp(path.join(parent, 'p1-'));
      try {
        const workspaces = {};
        for (const account of ['A', 'B']) {
          const id = randomUUID();
          workspaces[account] = { active: id, closed: [], tabs: [{ id, url: site + '/' + account }] };
        }
        await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ ...defaults, port: proxy.address().port }));
        await fs.writeFile(path.join(data, 'window-state.json'), JSON.stringify({ version: 1, workspaces }));
        const child = cp.spawn(process.env.NATIVE_EXE || require('electron'),
          ['--user-data-dir=' + path.join(data, 'electron'), '--force-device-scale-factor=' + scale, __filename], {
            env: { ...process.env, CLAUDE_BROWSER_DATA_DIR: data, CLAUDE_BROWSER_ISOLATED_INSTANCES: '1',
              P1_SCALE: String(scale) }, stdio: 'inherit', timeout: Math.max(850000, durationMs(scale) + 250000)
          });
        const code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        if (code !== 0) console.log('P1-last-requests', JSON.stringify(requests));
        assert.equal(code, 0, 'P1 scale ' + scale);
        const { pids, finalProcesses, failures } = JSON.parse(await fs.readFile(path.join(data, 'result.json'), 'utf8'));
        for (const pid of pids) {
          assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'orphaned account ' + pid);
        }
        await until('processes still running after close', () => finalProcesses.filter(pid => {
          try { process.kill(pid, 0); return true; }
          catch (e) { if (e.code === 'ESRCH') return false; throw e; }
        }), alive => alive.length === 0);
        console.log('P1-exit', scale, 'clean account exits', pids.length, 'final processes exited', finalProcesses.length);
        failed.push(...failures.map(label => scale + ': ' + label));
      } finally {
        assert.equal(path.dirname(data), parent);
        await fs.rm(data, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
      }
    }
    assert.deepEqual(failed, []);
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
}

const handle = win => win.getNativeWindowHandle().readUInt32LE();
// Simulate an unavailable relay for just the first synthetic popup connection.
// This only touches the temporary account session, never system proxy settings.
async function failFirstConnection(guest) {
  const session = guest.session;
  const original = await session.resolveProxy(site);
  const relay = /^PROXY (127\.0\.0\.1:\d+)$/.exec(original);
  assert.ok(relay);
  const server = require('node:net').createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const endpoint = '127.0.0.1:' + server.address().port;
  await new Promise(resolve => server.close(resolve));
  const set = addr => session.setProxy({
    mode: 'fixed_servers', proxyRules: 'http://' + addr, proxyBypassRules: '<-loopback>'
  });
  await set(endpoint);
  await session.closeAllConnections();
  const failed = new Promise((resolve, reject) => {
    require('electron').app.once('browser-window-created', (_, popup) => {
      popup.webContents.once('did-fail-load', (_, code) => resolve(code));
    });
    setTimeout(() => reject(Error('missing forced proxy error')), 8000).unref();
  });
  try {
    await guest.executeJavaScript('void window.open(location.pathname + "/popup", "_blank", "width=420,height=520")', true);
    assert.equal(await failed, -130);
  } finally {
    await set(relay[1]);
  }
  assert.equal(await session.resolveProxy(site), original);
}

function observeWorker() {
  const { BrowserWindow, webContents, app } = require('electron');
  const traces = new WeakMap();
  const fixturePath = url => url.startsWith(site + '/') ? url.slice(site.length) : 'other';
  app.on('web-contents-created', (_, contents) => {
    const events = [];
    traces.set(contents, events);
    const note = (...details) => {
      events.push([Date.now(), ...details]);
      if (events.length > 12) events.shift();
    };
    contents.on('did-start-navigation', (_, url) => note('start', fixturePath(url)));
    contents.on('did-navigate', (_, url, code) => note('commit', fixturePath(url), code));
    contents.on('did-fail-load', (_, code, _description, url) => note('error', code, fixturePath(url)));
    contents.on('did-fail-provisional-load', (_, code, _description, url) => note('provisional', code, fixturePath(url)));
    contents.on('render-process-gone', (_, details) => note('renderer', details.reason));
    contents.on('did-finish-load', () => note('finish'));
  });
  process.on('message', async ({ probe, action }) => {
    if (!probe) return;
    try {
      const windows = BrowserWindow.getAllWindows();
      const page = windows.find(w => !w.getParentWindow());
      const popups = windows.filter(w => w.getParentWindow());
      const guest = webContents.getAllWebContents().find(w => /^http:\/\/windows-p1\.test\/[AB]$/.test(w.getURL()));
      if (action === 'force-proxy-error') await failFirstConnection(guest);
      if (action === 'open') await guest.executeJavaScript('void window.open(location.pathname + "/popup", "_blank", "width=420,height=520")', true);
      if (action === 'close') await popups[0].webContents.executeJavaScript('window.close()').catch(() => {});
      process.send({ probe, state: {
        page: page && { visible: page.isVisible(), hwnd: handle(page), bounds: page.getBounds() },
        title: guest?.getTitle(), count: webContents.getAllWebContents().length,
        popups: popups.map(w => w.isDestroyed() ? null : {
          visible: w.isVisible(), parent: w.getParentWindow() === page, title: w.webContents.getTitle(), hwnd: handle(w),
          path: fixturePath(w.webContents.getURL()), loading: w.webContents.isLoadingMainFrame(),
          crashed: w.webContents.isCrashed(), events: traces.get(w.webContents)
        }).filter(Boolean),
        metrics: action === 'metrics' ? metrics(app, guest) : undefined
      } });
    } catch (e) { process.send({ probe, error: String(e) }); }
  });
  require(main);
}

function metrics(app, contents) {
  const group = app.getAppMetrics();
  const privateFor = pid => {
    const kb = group.find(p => p.pid === pid)?.memory.privateBytes;
    return Number.isFinite(kb) ? Math.round(kb / 1024) : null;
  };
  const mib = key => Math.round(group.reduce((sum, p) => sum + p.memory[key], 0) / 1024);
  return {
    mainMiB: privateFor(process.pid), rendererMiB: privateFor(contents.getOSProcessId()),
    heapMiB: Math.round(process.memoryUsage().heapUsed / 1048576),
    handles: process.getActiveResourcesInfo().length,
    listeners: app.eventNames().reduce((sum, name) => sum + app.listenerCount(name), 0),
    main: process.pid, renderer: contents.getOSProcessId(),
    pids: group.map(p => p.pid), workingSetMiB: mib('workingSetSize'),
    privateMiB: group.every(p => Number.isFinite(p.memory.privateBytes)) ? mib('privateBytes') : null
  };
}

function probe(child, action) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => { child.off('message', receive); reject(Error('P1 worker timeout')); },
      action === 'force-proxy-error' ? 10000 : 5000);
    function receive(msg) {
      if (msg.probe !== id) return;
      clearTimeout(timer);
      child.off('message', receive);
      if (msg.error) reject(Error(msg.error));
      else resolve(msg.state);
    }
    child.on('message', receive);
    child.send({ probe: id, action });
  });
}

async function until(label, read, ok) {
  const deadline = performance.now() + 12000;
  let value;
  do {
    value = await read();
    if (ok(value)) return value;
    await delay(50);
  } while (performance.now() < deadline);
  throw Error(label + ' timed out: ' + JSON.stringify(value));
}

// Compare only fixture HWNDs. IsVisible alone cannot detect a page behind its own shell.
async function above(front, back) {
  assert.ok(front && back && front !== back);
  const command = [
    '$ErrorActionPreference="Stop"',
    'Add-Type -Name Order -Namespace Fixture -MemberDefinition \'[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetWindow(System.IntPtr h, uint cmd);\'',
    '$h=[IntPtr]' + back,
    'for($i=0;$i -lt 4096;$i++){ $h=[Fixture.Order]::GetWindow($h,3); if($h -eq [IntPtr]::Zero){break}; if($h.ToInt64() -eq ' + front + '){ "yes"; exit 0 } }'
  ].join('\n');
  const { stdout } = await require('node:util').promisify(cp.execFile)('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15000 });
  return stdout.trim() === 'yes';
}

async function drive() {
  const { app, BrowserWindow, screen } = require('electron');
  const scale = Number(process.env.P1_SCALE);
  const workers = new Map();
  const commands = new Map();
  const spawn = cp.spawn;
  cp.spawn = (exe, args, options) => {
    if (options?.env?.CLAUDE_INSTANCE_WORKER !== '1') return spawn(exe, args, options);
    assert.equal(args.at(-1), main);
    const { accountId } = JSON.parse(Buffer.from(options.env.CLAUDE_INSTANCE_CONFIG_B64, 'base64').toString());
    assert.ok(['A', 'B'].includes(accountId) && !workers.has(accountId), 'unexpected worker start ' + accountId);
    const child = spawn(exe, ['--force-device-scale-factor=' + scale, ...args.slice(0, -1), __filename], options);
    workers.set(accountId, child);
    const send = child.send.bind(child);
    child.send = (msg, ...rest) => {
      if (msg.bounds) commands.set(accountId, msg.bounds);
      return send(msg, ...rest);
    };
    return child;
  };
  require(main);
  await app.whenReady();
  const win = await until('shell', () => BrowserWindow.getAllWindows()[0], w => w?.isVisible());
  console.log('P1-screen', scale, screen.getAllDisplays().map(d => [d.bounds, d.scaleFactor]));
  assert.equal(screen.getPrimaryDisplay().scaleFactor, scale);
  const send = async command => {
    const error = await win.webContents.executeJavaScript('window.claudeBrowser.send(' + JSON.stringify(command) + ')');
    if (error) throw Error(error);
  };
  const read = (id, action) => workers.has(id) ? probe(workers.get(id), action) : null;
  const active = (id, popup = false) => until(id + ' active, popup=' + popup, () => read(id), s =>
    s?.title === id && s.page?.visible && s.popups.length === Number(popup) &&
    (!popup || (s.popups[0].parent && s.popups[0].visible && s.popups[0].title === id + '/next')));
  const hidden = (id, count) => until(id + ' hidden', () => read(id), s =>
    !s.page.visible && s.popups.length === count && s.popups.every(p => !p.visible));
  const select = id => send({ type: 'account', id });
  const failures = [];
  const check = (label, passed) => {
    console.log('P1-check', scale, label, passed ? 'PASS' : 'FAIL');
    if (!passed) failures.push(label);
  };
  const near = (a, b) => Object.keys(b).every(k => Math.abs(a[k] - b[k]) <= 1);
  const expected = ({ x, y, width, height }) => ({ x, y: y + 92, width, height: height - 92 });
  async function aligned(id) {
    await until('alignment ' + JSON.stringify(expected(win.getContentBounds())), () => read(id),
      s => s.page.visible && near(s.page.bounds, expected(win.getContentBounds())));
  }
  await active('A');
  if (win.isMaximized()) win.unmaximize();
  const move = i => win.setBounds({ x: 12 + i % 59, y: 6 + i % 35, width: 800 + i % 65, height: 554 + i % 51 });
  for (let i = 0; i < 30; i++) { move(i); await delay(18); }
  await aligned('A');
  win.maximize();
  await until('maximize', () => win.isMaximized(), Boolean);
  await aligned('A');
  win.unmaximize();
  await until('unmaximize', () => win.isMaximized(), v => !v);
  await aligned('A');
  // Hosted runners normally expose one display. Feed virtual DIP coordinates into
  // the real display listener and verify outbound IPC before OS work-area clamping.
  const getContent = win.getContentBounds;
  try {
    for (const x of [-1265, -780, -310, 0, 745, 1437]) {
      const rect = { x, y: x < 0 ? -240 : 110, width: 861, height: 571 };
      win.getContentBounds = () => rect;
      screen.emit('display-metrics-changed', {}, screen.getPrimaryDisplay(), ['bounds', 'scaleFactor']);
      assert.deepEqual(commands.get('A'), expected(rect));
    }
  } finally {
    win.getContentBounds = getContent;
    win.emit('move');
  }
  await aligned('A');
  console.log('P1-layout', scale, '30 moves + maximize/restore + 6 virtual display offsets PASS');

  const cover = new BrowserWindow({ show: false, width: 400, height: 300, skipTaskbar: true });
  cover.show();
  cover.focus();
  await delay(300);
  const page = (await active('A')).page.hwnd;
  check('cover above inactive page', await above(handle(cover), page));
  win.focus();
  await until('shell focus', () => win.isFocused(), Boolean);
  await delay(300);
  check('page above refocused shell', await above(page, handle(win)));
  check('address bar retains shell focus', win.isFocused());
  cover.destroy();
  await read('A', 'open');
  const popup = (await active('A', true)).popups[0];
  check('popup above owner', await above(popup.hwnd, page));
  await select('B');
  await active('B');
  await hidden('A', 1);
  await select('A');
  assert.equal((await active('A', true)).popups[0].hwnd, popup.hwnd);
  await hidden('B', 0);
  await send({ type: 'settings', open: true });
  await hidden('A', 1);
  await send({ type: 'settings', open: false });
  await active('A', true);
  win.minimize();
  await until('minimize', () => win.isMinimized(), Boolean);
  await hidden('A', 1);
  win.restore();
  await active('A', true);
  win.hide();
  move(37); // A layout request while hidden must not bring the account back.
  await delay(500);
  const concealed = await read('A');
  check('hidden shell hides both page and popup', !concealed.page.visible && !concealed.popups[0].visible);
  win.show();
  await active('A', true);
  await aligned('A');
  await read('A', 'close');
  await active('A');
  console.log('P1-popup', scale, 'redirect, account, settings, minimize, close PASS');

  await read('A', 'force-proxy-error');
  const recovered = (await active('A', true)).popups[0];
  assert.equal(recovered.events.filter(e => e[1] === 'error' && e[2] === -130).length, 1);
  assert.equal(recovered.events.filter(e => e[1] === 'start' && e[2] === '/A/popup').length, 2);
  await hidden('B', 0);
  await read('A', 'close');
  await active('A');
  console.log('P1-recovery', scale, 'forced proxy failure, one retry and redirect PASS');

  const duration = durationMs(scale);
  const started = performance.now();
  const latency = [];
  let rounds = 0, nextSample = 0, opened = 0, samples = 0, recoveries = 0;
  let identities, finalProcesses;
  async function sample(cooled = false) {
    const a = await read('A', 'metrics'), b = await read('B', 'metrics');
    const groups = [metrics(app, win.webContents), a.metrics, b.metrics];
    const current = groups.flatMap(g => [g.main, g.renderer]);
    identities ??= current;
    assert.deepEqual(current, identities, 'shell or account process/renderer restarted');
    assert.equal(new Set(current).size, 6);
    assert.equal(a.count, 2);
    assert.equal(b.count, 2);
    finalProcesses = [...new Set(groups.flatMap(g => g.pids))];
    const row = {
      ms: Math.round(performance.now() - started), rounds, opened,
      workingSetMiB: groups.map(g => g.workingSetMiB), privateMiB: groups.map(g => g.privateMiB),
      mainMiB: groups.map(g => g.mainMiB), rendererMiB: groups.map(g => g.rendererMiB),
      heapMiB: groups.map(g => g.heapMiB), handles: groups.map(g => g.handles), listeners: groups.map(g => g.listeners),
      processes: groups.map(g => g.pids.length), contents: [a.count, b.count]
    };
    console.log(cooled ? 'P1-cooled' : 'P1-sample', scale, JSON.stringify(row));
    samples++;
  }
  console.log('P1-start', scale, 'durationMs', duration, 'metrics order: shell A B');
  do {
    const id = rounds % 2 ? 'A' : 'B';
    const begin = performance.now();
    await select(id);
    await active(id);
    const other = id === 'A' ? 'B' : 'A';
    await hidden(other, 0);
    latency.push(performance.now() - begin);
    const selected = await win.webContents.executeJavaScript('window.claudeBrowser.read().then(s => s.account)');
    assert.equal(selected, id, 'shell disagrees with the visible account');
    move(rounds);
    await aligned(id);
    if (rounds % 9 === 0) {
      await read(id, 'open');
      const popup = (await active(id, true)).popups[0];
      if (popup.events.some(e => e[1] === 'error' && e[2] === -130)) recoveries++;
      await hidden(other, 0);
      await read(id, 'close');
      await active(id);
      opened++;
    }
    if (rounds % 5 === 0) {
      await send({ type: 'settings', open: true });
      await hidden(id, 0);
      await send({ type: 'settings', open: false });
      await active(id);
    }
    rounds++;
    if (performance.now() - started >= nextSample) {
      await sample();
      nextSample += 60000;
    }
    await delay(450);
  } while (performance.now() - started < duration);
  await sample();
  assert.equal(opened, Math.ceil(rounds / 9));
  assert.ok(samples >= Math.ceil(duration / 60000) + 1, 'missing periodic samples');
  latency.sort((a, b) => a - b);
  const quantile = p => +latency[Math.ceil(rounds * p) - 1].toFixed(2);
  console.log('P1-switchMs', scale, 'p50', quantile(0.5), 'p95', quantile(0.95), 'max', quantile(1), 'samples', samples);
  console.log('P1-stable', scale, 'elapsedMs', Math.round(performance.now() - started), 'switches', rounds, 'popups', opened, 'proxyRecoveries', recoveries);
  if (soak && scale === 1.5) {
    await delay(30000);
    await sample(true);
  }
  assert.equal(workers.size, 2);
  const pids = [...workers.values()].map(child => { assert.equal(child.exitCode, null); return child.pid; });
  await fs.writeFile(path.join(process.env.CLAUDE_BROWSER_DATA_DIR, 'result.json'), JSON.stringify({ pids, finalProcesses, failures }));
  win.close();
}

module.exports = suite;
if (process.versions.electron || require.main === module) {
  if (process.env.CLAUDE_INSTANCE_WORKER === '1' && process.versions.electron) observeWorker();
  else (process.versions.electron ? drive() : suite()).catch(e => {
    console.error('P1-error', e);
    if (process.versions.electron) require('electron').app.exit(1);
    else process.exitCode = 1;
  });
}
