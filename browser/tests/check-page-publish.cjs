// Run with Node after building dist-app. The upstream proxy only serves local fixture HTML.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const origin = 'http://publish.test';

async function runParent() {
  const fs = require('node:fs/promises');
  const { randomUUID } = require('node:crypto');
  const { spawn } = require('node:child_process');
  const proxy = require('node:http').createServer((req, res) => {
    const match = /^http:\/\/publish\.test\/page\/(\d+)$/.exec(req.url);
    if (!match) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>Page ' + match[1] + '</title><link rel="icon" href="data:,"><p>Fixture</p>');
  });
  proxy.on('connect', (_req, socket) => socket.destroy());
  const parent = path.resolve('.prototype');
  await fs.mkdir(parent, { recursive: true });
  const data = await fs.mkdtemp(path.join(parent, 'page-publish-'));
  try {
    await new Promise((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', resolve);
    });
    const { defaults } = await import('../settings.mjs');
    await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ ...defaults, port: proxy.address().port }));
    const id = randomUUID();
    const second = randomUUID();
    await fs.writeFile(path.join(data, 'window-state.json'), JSON.stringify({ version: 1, workspaces: {
      A: { tabs: [{ id, url: origin + '/page/0' }], active: id, closed: [] },
      B: { tabs: [{ id: second, url: origin + '/page/0' }], active: second, closed: [] }
    } }));
    const child = spawn(process.env.NATIVE_EXE || require('electron'),
      ['--user-data-dir=' + path.join(data, 'electron'), __filename], {
        env: { ...process.env, CLAUDE_BROWSER_DATA_DIR: data, CLAUDE_BROWSER_ISOLATED_INSTANCES: '0' }, stdio: 'inherit', timeout: 60000
      });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0, 'page publish probe');
  } finally {
    proxy.closeAllConnections();
    proxy.close();
    assert.equal(path.dirname(data), parent);
    await fs.rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}

// Runs in the trusted shell renderer. Count messages delivered by the preload bridge.
async function measureLoad(url, title) {
  const api = window.claudeBrowser;
  const started = performance.now();
  let count = 0;
  let loadingSeen = false;
  let ready;
  const done = new Promise(resolve => { ready = resolve; });
  let completedMs;
  const unsubscribe = api.subscribe(state => {
    const page = state.tabs.find(item => item.id === state.active);
    count++;
    if (page.loading) loadingSeen = true;
    if (page.url === url && page.title === title && page.loading === false && completedMs === undefined) {
      completedMs = performance.now() - started;
      ready();
    }
  });
  try {
    const error = await api.send({ type: 'navigate', url });
    if (error) throw new Error(error);
    await done;
    await new Promise(resolve => setTimeout(resolve, 50)); // Include trailing messages outside the completion time.
    return { count, loadingSeen, completedMs };
  } finally {
    unsubscribe();
  }
}

async function runElectron() {
  const { app, BrowserWindow } = require('electron');
  const { isDeepStrictEqual } = require('node:util');
  const events = ['did-start-loading', 'did-navigate', 'page-title-updated', 'did-stop-loading'];
  let sample;
  app.on('web-contents-created', (_, contents) => {
    for (const event of events) contents.on(event, () => { if (sample) sample.events.push(event); });
  });
  require('../../dist-app/main.cjs');
  let win;
  for (let attempt = 0; attempt < 250; attempt++) {
    win = BrowserWindow.getAllWindows()[0];
    const ready = win && await win.webContents.executeJavaScript(
      'window.claudeBrowser?.read().then(s => s.tabs.some(p => p.title === "Page 0" && p.loading === false))'
    ).catch(() => false);
    if (ready) break;
    await delay(40);
    win = undefined;
  }
  assert.ok(win, 'warm loopback page did not finish');
  const contents = win.webContents;
  const send = contents.send.bind(contents);
  contents.send = (channel, ...args) => {
    const start = performance.now();
    send(channel, ...args);
    const elapsed = performance.now() - start;
    if (channel === 'shell:state' && sample) {
      sample.states.push(args[0]);
      sample.sendMs += elapsed;
    }
  };
  const results = [];
  for (let i = 1; i <= 9; i++) {
    sample = { states: [], events: [], sendMs: 0 };
    const view = await contents.executeJavaScript('(' + measureLoad.toString() + ')(' +
      JSON.stringify(origin + '/page/' + i) + ',' + JSON.stringify('Page ' + i) + ')');
    assert.equal(view.count, sample.states.length);
    assert.ok(view.loadingSeen, 'renderer must see loading');
    const duplicates = sample.states.filter((state, n, list) => n && isDeepStrictEqual(state, list[n - 1])).length;
    results.push({ count: view.count, duplicates, sendMs: sample.sendMs, completedMs: view.completedMs });
    if (i === 1) console.log('Page load events:', sample.events.join(', '));
    sample = undefined;
  }
  const median = key => results.map(row => row[key]).sort((a, b) => a - b)[4];
  console.log('Page publish samples:', JSON.stringify(results));
  console.log('Page publish medians:', JSON.stringify(Object.fromEntries(Object.keys(results[0]).map(key => [key, median(key)]))));
  await require('./check-account-menu.cjs')(win);
  // Verify actual React output against the active account, including incomplete readings on HTTP.
  await contents.executeJavaScript('window.claudeBrowser.send({type:"environment",open:true})');
  for (const id of ['B', 'A']) {
    if (id === 'A') await contents.executeJavaScript('window.claudeBrowser.send({type:"account",id:"A"})');
    let card;
    for (let i = 0; i < 150; i++) {
      card = await contents.executeJavaScript(`window.claudeBrowser.read().then(s => ({
        id:s.account, state:s.environment?.page.state, rows:document.querySelectorAll('.environment-comparison tbody tr').length,
        renderers:s.environment?.renderers,
        observed:document.querySelector('[data-renderers]')?.dataset.renderers,
        verdict:document.querySelector('.environment-verdict')?.textContent,
        name:document.querySelector('.environment-font-access h3')?.textContent
      }))`);
      if (card.id === id && card.state === 'checked' && card.verdict?.includes('读数不全')) break;
      await delay(30);
    }
    assert.equal(card.id, id);
    assert.equal(card.rows, 4);
    assert.equal(card.renderers, 'separate');
    assert.equal(card.observed, 'separate');
    assert.equal(card.state, 'checked');
    assert.match(card.verdict, /已保存已应用读数不全/);
    assert.ok(card.name.includes(id === 'A' ? '账户 A' : 'Menu fixture'));
    console.log('Environment card', card);
  }
  const { dialog } = require('electron');
  const originalMessage = dialog.showMessageBox;
  let discards = 0;
  dialog.showMessageBox = async (_win, opts) => {
    assert.equal(opts.message, '放弃未保存的修改？');
    discards++;
    return { response: 1 };
  };
  try {
    await contents.executeJavaScript('window.claudeBrowser.send({type:"settings",open:true})');
    const result = await contents.executeJavaScript(`(async () => {
      const wait = async fn => {
        for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 25)); }
        throw new Error('Settings control did not settle');
      };
      const account = () => document.querySelector('.profile-picker select');
      const idle = () => [...document.querySelectorAll('.settings-card select')].find(s => s.textContent.includes('分钟后休眠'));
      const change = (el, value) => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      await wait(() => account() && idle());
      const saved = idle().value;
      const next = account().value === 'A' ? 'B' : 'A';
      const draft = saved === '60' ? '10' : '60';
      change(idle(), draft);
      await wait(() => idle().value === draft);
      change(account(), next);
      await wait(() => !account().disabled && account().value === next);
      return { saved, shown: idle().value, active: (await window.claudeBrowser.read()).account };
    })()`);
    assert.equal(discards, 1);
    assert.equal(result.shown, result.saved);
    assert.equal(result.active, 'A');
    console.log('Settings discard restored saved idle timeout', result.shown);
  } finally {
    dialog.showMessageBox = originalMessage;
  }
  app.quit();
}

if (process.versions.electron) {
  runElectron().catch(error => { console.error(error); require('electron').app.exit(1); });
} else {
  runParent().then(() => {
    if (process.env.GITHUB_ACTIONS === 'true' && process.platform === 'win32') return require('./check-windows-p1.cjs')();
  }).catch(error => { console.error(error); process.exitCode = 1; });
}
