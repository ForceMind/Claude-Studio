// Run only on disposable GitHub-hosted Windows runners. No real sites, profiles or system proxy.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { probeCode } from './fixtures/page-readings.mjs';
import { verifyPage } from './fixtures/account-contexts.mjs';
import { resolveDeviceFingerprint } from '../fingerprint.mjs';

const execute = promisify(execFile);
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const origin = 'http://isolated-upgrade.test';
const loopback = '127.0.0.1';

async function waitFor(label, read, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

// Only the local packaged shell is instrumented. Account processes do not inherit command-line flags.
async function shellClient(port, child) {
  const page = await waitFor('packaged shell', async () => {
    assert.equal(child.exitCode, null, 'launcher exited before shell opened');
    const response = await fetch('http://' + loopback + ':' + port + '/json/list',
      { signal: AbortSignal.timeout(1200) }).catch(() => null);
    if (!response?.ok) return;
    return (await response.json()).find(p => p.type === 'page' && p.url.startsWith('file:///') &&
      p.url.endsWith('/resources/app.asar/dist-app/index.html'));
  }, 60000);
  console.log('Packaged shell path uses short Windows name:', /(?:~|%7e)\d/i.test(page.url));
  const endpoint = new URL(page.webSocketDebuggerUrl);
  assert.equal(endpoint.host, loopback + ':' + port);
  const ws = new WebSocket(endpoint);
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  let id = 0;
  function rpc(method, params) {
    const request = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(method + ' timed out')), 20000);
      function finish(error, result) {
        clearTimeout(timer);
        ws.removeEventListener('message', receive);
        if (error) reject(error);
        else resolve(result);
      }
      function receive(event) {
        const message = JSON.parse(event.data);
        if (message.id !== request) return;
        finish(message.error && new Error(message.error.message), message.result);
      }
      ws.addEventListener('message', receive);
      ws.send(JSON.stringify({ id: request, method, params }));
    });
  }
  async function evaluate(expression) {
    const value = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!value.exceptionDetails, value.exceptionDetails?.exception?.description);
    return value.result.value;
  }
  await waitFor('shell bridge', () => evaluate('!!window.claudeBrowser && !!document.querySelector(".chrome")'));
  return {
    read: () => evaluate('window.claudeBrowser.read()'),
    send: async command => assert.equal(await evaluate('window.claudeBrowser.send(' + JSON.stringify(command) + ')'), undefined),
    close: () => ws.send(JSON.stringify({ id: ++id, method: 'Page.close' })),
    disconnect: () => ws.close()
  };
}

// Confirm only the native account-clear action in this disposable Windows job.
async function confirmClear() {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ClearDialog {
  public delegate bool Visitor(IntPtr window, IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visit, IntPtr arg);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Visitor visit, IntPtr arg);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint msg, IntPtr size, StringBuilder text);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint msg, IntPtr w, IntPtr l);
  static string ClassName(IntPtr window) {
    var name = new StringBuilder(128);
    GetClassName(window, name, name.Capacity);
    return name.ToString();
  }
  public static bool Confirm(int[] processes) {
    bool clicked = false;
    EnumWindows((dialog, arg) => {
      uint pid;
      GetWindowThreadProcessId(dialog, out pid);
      if (Array.IndexOf(processes, (int)pid) < 0 || ClassName(dialog) != "#32770") return true;
      EnumChildWindows(dialog, (button, ignored) => {
        if (ClassName(button) != "Button") return true;
        var name = new StringBuilder(128);
        SendMessage(button, 0x000D, (IntPtr)name.Capacity, name); // WM_GETTEXT
        if (name.ToString() == "清除本机登录")
          clicked = PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero); // BM_CLICK
        return !clicked;
      }, IntPtr.Zero);
      return !clicked;
    }, IntPtr.Zero);
    return clicked;
  }
}
'@
$ids = @(Get-Process -Name ClaudeBrowser | Select-Object -ExpandProperty Id)
for ($i = 0; $i -lt 80; $i++) {
  if ([ClearDialog]::Confirm($ids)) { exit 0 }
  Start-Sleep -Milliseconds 100
}
throw "Missing native account-clear confirmation"
`;
  await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { timeout: 16000 });
}

async function legacyDigest(data) {
  const root = path.join(data, 'electron', 'Partitions');
  const hash = createHash('sha256');
  for (const item of (await readdir(root, { recursive: true, withFileTypes: true }))
    .map(d => ({ name: path.relative(root, path.join(d.parentPath, d.name)), file: d.isFile() }))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(JSON.stringify(item));
    if (item.file) hash.update(createHash('sha256').update(await readFile(path.join(root, item.name))).digest());
  }
  return hash.digest('hex');
}

async function exercise({ exe, data, edition, phase, observed, a, b, mail, accountBTab }) {
  const probe = http.createServer();
  probe.listen(0, loopback);
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  observed.length = 0;
  const start = performance.now();
  const env = { ...process.env };
  delete env.CLAUDE_BROWSER_ISOLATED_INSTANCES;
  if (phase === 'rollback') env.CLAUDE_BROWSER_ISOLATED_INSTANCES = '0';
  const child = spawn(exe, ['--remote-debugging-address=' + loopback, '--remote-debugging-port=' + port], {
    env, stdio: 'ignore', timeout: 120000
  });
  const exit = once(child, 'exit');
  exit.catch(() => {});
  let shell;
  try {
    shell = await shellClient(port, child);
    const expectTab = async (account, id, route, cookie) => {
      await waitFor(edition + ' ' + phase + ' ' + route, async () => {
        const state = await shell.read();
        assert.equal(state.account, account);
        assert.equal(state.active, id);
        const tab = state.tabs.find(t => t.id === id);
        assert.ok(tab && !tab.error, tab?.error);
        assert.equal(tab.mailboxId, id === b ? mail : undefined);
        return state.status === 'online' && !tab.loading && tab.title === route;
      });
      assert.deepEqual(observed.filter(hit => hit.route === route).map(hit => hit.cookie), [cookie], route);
    };
    await expectTab('A', a, 'a', ['cleared', 'rollback'].includes(phase) ? '' : 'legacy=account-a');
    const firstMs = Math.round(performance.now() - start);
    if (phase === 'rollback') {
      await shell.send({ type: 'environment', open: true });
      assert.equal((await shell.read()).environment?.processIsolation, 'shared-browser');
      shell.close();
      assert.equal((await exit)[0], 0);
      console.log(edition, 'shared rollback A has no legacy cookie');
      return;
    }
    await shell.send({ type: 'account', id: 'B' });
    await expectTab('B', b, 'mail', 'legacy=mail');
    await shell.send({ type: 'select', id: accountBTab });
    await expectTab('B', accountBTab, 'b', 'legacy=account-b');
    await shell.send({ type: 'select', id: b });
    assert.deepEqual(observed.map(hit => hit.route), ['a', 'mail', 'b']);
    if (phase === 'restart') {
      await Promise.all([shell.send({ type: 'account-clear', id: 'A' }), confirmClear()]);
      assert.equal((await shell.read()).account, 'B');
    }
    shell.close();
    const [code] = await exit;
    assert.equal(code, 0, 'packaged exit');
    console.log(edition, phase, 'A ready ms', firstMs, 'total ms', Math.round(performance.now() - start));
    const receipts = [];
    for (const space of ['A', 'B', 'mailbox:' + mail]) {
      const receipt = await json(path.join(data, 'instances', space.replace(':', '-'), 'migration-v1.json'));
      assert.equal(receipt.spaceKey, space);
      assert.equal(receipt.kind, 'migrated');
      assert.ok(receipt.copiedFiles > 0);
      receipts.push(receipt);
    }
    return receipts;
  } finally {
    shell?.disconnect();
    if (child.exitCode === null && !child.signalCode && child.pid) {
      await execute('taskkill.exe', ['/pid', String(child.pid), '/t', '/f']).catch(() => {});
    }
  }
}

export async function checkIsolatedPackages({ packages, root, seed, a, b, mail }) {
  assert.equal(process.env.GITHUB_WORKFLOW, 'Windows checks and packages');
  assert.match(process.env.ImageOS ?? '', /^win/i, 'Windows runner image required');
  assert.ok(process.env.ImageVersion, 'Hosted image version required');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.platform, 'win32');
  const observed = [];
  const readings = new Map();
  const proxy = http.createServer((req, res) => {
    const target = new URL(req.url, origin);
    const route = target.pathname.slice(1);
    if (target.origin === origin && req.method === 'POST' && ['/check/a', '/check/b'].includes(target.pathname)) {
      let text = '';
      req.setEncoding('utf8');
      req.on('data', chunk => {
        text += chunk;
        if (text.length > 128 * 1024) req.destroy();
      });
      req.on('end', () => {
        readings.set(route.slice(-1).toUpperCase(), text);
        res.writeHead(204).end();
      });
      return;
    }
    if (target.origin !== origin || !['a', 'mail', 'b'].includes(route)) {
      res.writeHead(404).end();
      return;
    }
    observed.push({ route, cookie: req.headers.cookie ?? '' });
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    // Publish the title only after the synthetic origin has received the reading.
    if (route === 'mail') return res.end('<!doctype html><title>mail</title>');
    res.end('<!doctype html><body><script>fetch("/check/' + route +
      '",{method:"POST",body:JSON.stringify(' + probeCode + ')}).then(r=>{if(r.ok)document.title="' +
      route + '"})</script>');
  });
  proxy.on('connect', (_, socket) => socket.destroy());
  proxy.listen(0, loopback);
  await once(proxy, 'listening');
  try {
    const portable = path.join(packages, 'portable');
    const installed = path.join(root, 'Installed');
    const accountBTab = randomUUID();
    for (const edition of ['portable', 'installer']) {
      const isSetup = edition === 'installer';
      const data = isSetup ? path.join(process.env.APPDATA, 'Claude Browser') : path.join(portable, '.browser-local');
      await mkdir(data); // Refuse an existing profile, even on a hosted runner.
      await cp(path.join(seed, 'electron'), path.join(data, 'electron'), { recursive: true });
      const settings = await json(path.join(seed, 'settings.json'));
      settings.port = proxy.address().port;
      await writeFile(path.join(data, 'settings.json'), JSON.stringify(settings));
      const saved = await json(path.join(seed, 'window-state.json'));
      saved.workspaces.A.tabs[0].url = origin + '/a';
      saved.workspaces.B.tabs[0].url = origin + '/mail';
      saved.workspaces.B.tabs.push({ id: accountBTab, url: origin + '/b' });
      await writeFile(path.join(data, 'window-state.json'), JSON.stringify(saved));
      if (isSetup) {
        await writeFile(path.join(data, 'data-location.json'), JSON.stringify({ version: 1, kind: 'local' }));
        await execute(path.join(packages, 'installer', 'ClaudeBrowser-Setup.exe'),
          ['/S', '/D=' + installed], { timeout: 90000 });
      }
      const exe = path.join(isSetup ? installed : portable, 'ClaudeBrowser.exe');
      const before = await legacyDigest(data);
      let receipts;
      const baseline = {};
      for (const phase of ['upgrade', 'restart', 'cleared']) {
        readings.clear();
        const result = await exercise({ exe, data, edition, phase, observed, a, b, mail, accountBTab });
        for (const id of ['A', 'B']) {
          assert.ok(readings.has(id), edition + ' ' + id + ' missing page evidence');
          const snapshot = verifyPage(JSON.parse(readings.get(id)), resolveDeviceFingerprint(id, settings.profiles[id]), id);
          if (phase === 'upgrade') baseline[id] = snapshot;
          else assert.ok(snapshot === baseline[id], edition + ' ' + id + ' ' + phase + ' changed page reading');
        }
        assert.notEqual(baseline.A, baseline.B);
        console.log(edition, phase, 'A/B page readings match profiles and remain distinct');
        if (receipts) assert.deepEqual(result, receipts, 'migration must not repeat');
        receipts = result;
        assert.equal(await legacyDigest(data), before, edition + ' ' + phase + ': legacy partitions changed');
      }
      console.log(edition, 'legacy partitions unchanged across migration, clear and restart');
      await exercise({ exe, data, edition, phase: 'rollback', observed, a, b, mail, accountBTab });
    }
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
}
