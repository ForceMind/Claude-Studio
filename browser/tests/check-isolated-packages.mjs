// Run only on disposable GitHub-hosted Windows runners. No real sites, profiles or system proxy.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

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
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName UIAutomationTypes,UIAutomationClient',
    '$ui = [System.Windows.Automation.AutomationElement]',
    '$scope = [System.Windows.Automation.TreeScope]',
    '$name = [System.Windows.Automation.PropertyCondition]::new($ui::NameProperty, "清除本机登录")',
    'for ($i = 0; $i -lt 80; $i++) {',
    '  foreach ($p in Get-Process -Name ClaudeBrowser -ErrorAction SilentlyContinue) {',
    '    $owned = [System.Windows.Automation.PropertyCondition]::new($ui::ProcessIdProperty, $p.Id)',
    '    foreach ($w in $ui::RootElement.FindAll($scope::Children, $owned)) {',
    '      if ($w.Current.ClassName -ne "#32770") { continue }',
    '      $button = $w.FindFirst($scope::Descendants, $name)',
    '      if ($button) { $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); exit 0 }',
    '    }',
    '  }',
    '  Start-Sleep -Milliseconds 120',
    '}',
    'throw "Missing account-clear confirmation"'
  ].join('\n');
  await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { timeout: 16000 });
}

async function exercise({ exe, data, edition, phase, observed, a, b, mail, accountBTab }) {
  const probe = http.createServer();
  probe.listen(0, loopback);
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  observed.length = 0;
  const start = performance.now();
  const child = spawn(exe, ['--remote-debugging-address=' + loopback, '--remote-debugging-port=' + port], {
    env: { ...process.env, CLAUDE_BROWSER_ISOLATED_INSTANCES: '1' }, stdio: 'ignore', timeout: 120000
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
    await expectTab('A', a, 'a', phase === 'cleared' ? '' : 'legacy=account-a');
    const firstMs = Math.round(performance.now() - start);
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
  const proxy = http.createServer((req, res) => {
    const target = new URL(req.url, origin);
    const route = target.pathname.slice(1);
    if (target.origin !== origin || !['a', 'mail', 'b'].includes(route)) {
      res.writeHead(404).end();
      return;
    }
    observed.push({ route, cookie: req.headers.cookie ?? '' });
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>' + route + '</title>');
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
      let receipts;
      for (const phase of ['upgrade', 'restart', 'cleared']) {
        const result = await exercise({ exe, data, edition, phase, observed, a, b, mail, accountBTab });
        if (receipts) assert.deepEqual(result, receipts, 'migration must not repeat');
        receipts = result;
      }
    }
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
}
