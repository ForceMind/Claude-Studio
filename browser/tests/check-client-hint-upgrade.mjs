// Run both bundled desktop shells with disposable data and a loopback-only HTTPS fixture.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { extractAll } from '@electron/asar';

const candidateOption = process.argv.slice(2).find(arg => arg.startsWith('--native-electron='));
const candidateEngine = candidateOption?.slice('--native-electron='.length);
if (candidateOption) assert.ok(path.isAbsolute(candidateEngine), 'Pass the absolute prototype Electron executable path');
const versions = process.argv.slice(2).filter(arg => arg !== candidateOption);
assert.equal(versions.length, 2, 'Pass the old and candidate Windows check bundle versions');
for (const version of versions) assert.match(version, /^\d+\.\d+\.\d+$/);
const [previous, candidate] = versions;

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const parent = path.join(workspace, '.prototype');
await mkdir(parent, { recursive: true });
const root = await mkdtemp(path.join(parent, 'hints-upgrade-'));
const a = randomUUID();
const b = randomUUID();
const mail = randomUUID();
const origin = 'https://migration-fixture.test';
const proxy = http.createServer((_req, res) => res.writeHead(403).end());
const sockets = new Set();
proxy.on('connection', socket => {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  socket.on('error', () => socket.destroy());
});
const shared = { name: 'Synthetic', address: 'example@migration-fixture.test', url: origin + '/mail' };
const profile = { language: 'en-US', zone: 'UTC', mail: '' };
// A driver in Electron's main process inspects the real shell without a debugging port.
const driver = [
  "const assert = require('node:assert/strict');",
  "const { app, BrowserWindow, session } = require('electron');",
  "const [entry, origin, a, b, mail, phase, port, expectNative, initial, pin] = JSON.parse(process.argv.at(-1));",
  "console.log('Starting bundled shell ' + phase);",
  "let loaded = false;",
  "app.on('certificate-error', (event, _wc, url, _error, cert, callback) => {",
  "  if (new URL(url).origin !== origin || new (require('node:crypto').X509Certificate)(cert.data).fingerprint256 !== pin) return;",
  "  event.preventDefault(); callback(true);",
  "});",
  "app.on('web-contents-created', (_event, wc) => wc.on('did-finish-load', async () => {",
  "  if (wc.getURL() === origin + '/a') loaded = await wc.executeJavaScript('document.title').catch(() => '') === 'migration-ok';",
  "}));",
  "require(entry);",
  "(async () => {",
  "  let win;",
  "  const deadline = Date.now() + 12000;",
  "  while (!win && Date.now() < deadline) {",
  "    const item = BrowserWindow.getAllWindows()[0];",
  "    if (item && await item.webContents.executeJavaScript('!!document.querySelector(\".chrome\")').catch(() => false)) win = item;",
  "    else await new Promise(resolve => setTimeout(resolve, 40));",
  "  }",
  "  assert.ok(win, 'the bundled shell must render');",
  "  if (expectNative) assert.equal(typeof session.defaultSession.setRestrictHighEntropyUserAgentHints, 'function');",
  "  if (phase === 'restart') {",
  "    while (!loaded && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40));",
  "    assert.ok(loaded, 'restored migration page must load via the synthetic HTTPS proxy');",
  "    console.log('PASS migration HTTPS navigation');",
  "  }",
  "  const shell = code => win.webContents.executeJavaScript(code);",
  "  assert.equal((await shell('window.claudeBrowser.read()')).active, a);",
  "  assert.equal(await shell('window.claudeBrowser.send({type:\"account\",id:\"B\"})'), undefined);",
  "  const state = await shell('window.claudeBrowser.read()');",
  "  assert.equal(state.active, b);",
  "  assert.equal(state.tabs[0].mailboxId, mail);",
  "  assert.equal(state.settings.port, phase === 'restart' ? port : null);",
  "  assert.equal(state.settings.profiles.A.fingerprint, undefined);",
  "  const expected = {version:1,localFontsOrigin:null,limitClientHints:true};",
  "  assert.deepEqual(state.settings.profiles.B.fingerprint, phase === 'restart' ? expected : initial ?? undefined);",
  "  assert.deepEqual(Object.keys(state.settings.mailboxes), [mail]);",
  "  for (const [partition, value] of [['persist:account-A','account-a'], ['persist:account-B','account-b'], ['persist:mailbox-'+mail,'mail']]) {",
  "    const {cookies} = session.fromPartition(partition);",
  "    if (phase === 'seed') {",
  "      await cookies.set({url:origin,name:'fixture',value,secure:true,expirationDate:Math.floor(Date.now()/1000)+3600});",
  "      if (initial) await cookies.set({url:'http://isolated-upgrade.test',name:'legacy',value,expirationDate:Math.floor(Date.now()/1000)+3600});",
  "      await cookies.flushStore();",
  "    } else {",
  "      assert.deepEqual((await cookies.get({url:origin,name:'fixture'})).map(entry=>entry.value), [value]);",
  "    }",
  "  }",
  "  assert.equal(await shell('window.claudeBrowser.send({type:\"settings\",open:true})'), undefined);",
  "  const deadlineUi = Date.now() + 4000;",
  "  while (Date.now() < deadlineUi && !await shell('!!document.querySelector(\"form.settings-card\")')) {",
  "    await new Promise(resolve => setTimeout(resolve, 30));",
  "  }",
  "  assert.ok(await shell('!!document.querySelector(\"form.settings-card\")'));",
  "  const select = await shell('document.querySelector(\"form.settings-card option[value=limited]\")?.parentElement.value');",
  "  assert.equal(select, phase === 'seed' && !initial ? undefined : phase === 'restart' ? 'limited' : 'standard');",
  "  if (phase !== 'seed') assert.ok(await shell('document.querySelector(\".font-access-settings legend\").textContent.includes(\"账号环境\")'));",
  "  if (phase === 'verify') {",
  "    const command = {type:'save',id:'B',port,profile:{...state.settings.profiles.B,fingerprint:expected}};",
  "    assert.equal(await shell('window.claudeBrowser.send(' + JSON.stringify(command) + ')'), undefined);",
  "    const saved = await shell('window.claudeBrowser.read()');",
  "    assert.deepEqual(saved.settings.profiles.B.fingerprint, expected);",
  "    assert.equal(saved.settings.profiles.A.fingerprint, undefined);",
  "    assert.equal(saved.active, b);",
  "  }",
  "  console.log('Bundled shell ' + phase + ' passed');",
  "  app.quit();",
  "})().catch(error => { console.error(error); app.exit(1); });"
].join('\n');

try {
  const key = path.join(root, 'fixture.key'), cert = path.join(root, 'fixture.crt');
  const conf = path.join(root, 'fixture.cnf');
  await writeFile(conf, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=migration-fixture.test\n[ext]\nsubjectAltName=DNS:migration-fixture.test\n');
  execFileSync('C:/Program Files/Git/usr/bin/openssl.exe', ['req', '-x509', '-newkey', 'rsa:2048',
    '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-config', conf], { windowsHide: true, timeout: 15000, stdio: 'ignore' });
  const pem = await readFile(cert);
  const pin = new X509Certificate(pem).fingerprint256;
  const site = https.createServer({ key: await readFile(key), cert: pem }, (req, res) => {
    if (!['/a', '/mail'].includes(req.url)) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>migration-ok</title><link rel="icon" href="data:,">');
  });
  proxy.on('connect', (req, socket, head) => {
    if (req.url !== 'migration-fixture.test:443') return socket.destroy();
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    site.emit('connection', socket);
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const port = proxy.address().port;
  const sources = process.env.GITHUB_ACTIONS && previous === '0.8.2' ? [previous, '0.8.6'] : [previous];
  for (const source of sources) {
    console.log('Migration from ' + source + ' to ' + candidate);
    const data = path.join(root, source);
    const modern = source === '0.8.6';
    const initial = modern ? { version: 1, localFontsOrigin: origin, limitClientHints: false } : null;
    await mkdir(path.join(data, 'electron'), { recursive: true });
    await writeFile(path.join(data, 'settings.json'), JSON.stringify({
      port: null, profiles: { A: profile, B: modern ? { ...profile, fingerprint: initial } : profile }, mailboxes: { [mail]: shared }
    }));
    await writeFile(path.join(data, 'window-state.json'), JSON.stringify({ version: 1, workspaces: {
      A: { active: a, tabs: [{ id: a, url: origin + '/a' }], closed: [] },
      B: { active: b, tabs: [{ id: b, url: shared.url, destination: 'mail', mailboxId: mail }], closed: [] }
    }}));
    const script = path.join(root, 'driver.cjs');
    await writeFile(script, driver);
    for (const [version, phase] of [[source, 'seed'], [candidate, 'verify'], [candidate, 'restart']]) {
      const prototype = Boolean(candidateEngine && phase !== 'seed');
      const archive = path.join(workspace, 'release', 'windows', prototype ? 'native-checks' : 'checks',
        version, 'portable', 'win-unpacked',
        'resources', 'app.asar');
      const unpacked = path.join(root, 'shell-' + source + '-' + phase);
      extractAll(archive, unpacked);
      const entry = path.join(unpacked, 'dist-app', 'main.cjs');
      const env = { ...process.env, CLAUDE_BROWSER_DATA_DIR: data, CLAUDE_BROWSER_ISOLATED_INSTANCES: '0' };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.PORTABLE_EXECUTABLE_DIR;
      // Pass one JSON argument so Electron's launcher does not parse a positional URL as its target.
      const child = spawn(prototype ? candidateEngine : electron, ['--user-data-dir=' + path.join(data, 'electron'), script,
        JSON.stringify([entry, origin, a, b, mail, phase, port, prototype, initial, pin])], {
        env, stdio: ['ignore', 'pipe', 'inherit'], cwd: workspace, windowsHide: false, timeout: 35000
      });
      child.stdout.pipe(process.stdout, { end: false });
      const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      assert.equal(code, 0, source + ' to ' + version + ' ' + phase);
      if (modern && phase === 'seed' && process.env.GITHUB_ACTIONS === 'true') {
        const { checkIsolatedPackages } = await import('./check-isolated-packages.mjs');
        const packages = path.join(workspace, 'release/windows', candidateEngine ? 'native-checks' : 'checks', candidate);
        await checkIsolatedPackages({ packages, root, seed: data, a, b, mail });
      }
    }
  }
} finally {
  for (const socket of sockets) socket.destroy();
  if (proxy.listening) await new Promise(resolve => proxy.close(resolve));
  assert.equal(path.dirname(path.resolve(root)), path.resolve(parent));
  assert.match(path.basename(root), /^hints-upgrade-/);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
