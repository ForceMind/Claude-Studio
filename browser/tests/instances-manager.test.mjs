import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureInstanceMigrated, sharedPartition } from '../instances/migration.ts';
import { instanceDataDir, InstanceManager } from '../instances/manager.ts';
import { checkProfile, loadSettings, saveSettings } from '../settings.mjs';

function makeFakeSpawner() {
  let nextPid = 41000;
  const children = [];
  const spawnWorker = config => {
    const pid = nextPid++;
    const child = Object.assign(new EventEmitter(), {
      pid,
      connected: true,
      sent: [],
      stdout: null,
      stderr: null,
      send(msg) {
        this.sent.push(msg);
        if (msg.type === 'prepare-hibernate') {
          const reply = value => this.emit('message', { type: 'command-result', id: msg.id, ok: true, value });
          if (this.prepare) this.prepare(reply);
          else queueMicrotask(() => reply(true));
        } else if (msg.type === 'open-tab') {
          queueMicrotask(() => this.emit('message', {
            type: 'command-result', id: msg.id, ok: true, value: { tabId: msg.tabId, url: msg.url }
          }));
        } else if (msg.type === 'shutdown') {
          this.connected = false;
          queueMicrotask(() => this.emit('exit', 0, null));
        }
        return true;
      },
      kill(signal) {
        this.connected = false;
        queueMicrotask(() => this.emit('exit', null, signal || 'SIGKILL'));
        return true;
      }
    });
    children.push({ config, child });
    queueMicrotask(() => {
      child.emit('message', {
        type: 'ready',
        accountId: config.accountId,
        browserPid: pid,
        rendererPid: pid + 1000,
        userDataDir: config.userDataDir,
        activeTabId: 'tab-1',
        tabs: [{ id: 'tab-1', url: config.initialUrl, title: 'Synthetic ' + config.accountId, rendererPid: pid + 1000 }],
        clientHintsScope: config.accountId === 'A' ? 'page' : 'native',
        url: config.initialUrl,
        title: 'Synthetic ' + config.accountId,
        visible: false,
        bounds: null
      });
    });
    return child;
  };
  return { spawnWorker, children };
}

test('instanceDataDir 为各账号分配独立根目录并拒绝路径穿越', () => {
  const root = path.resolve('C:/synthetic-lab-root');
  const dirA = instanceDataDir(root, 'A');
  const dirB = instanceDataDir(root, 'B');
  const dirMail = instanceDataDir(root, 'mailbox:work-1');
  assert.notEqual(dirA, dirB);
  assert.equal(dirA, path.join(root, 'instances', 'A'));
  assert.equal(dirB, path.join(root, 'instances', 'B'));
  assert.equal(dirMail, path.join(root, 'instances', 'mailbox-work-1'));
  for (const invalid of ['', '..', '../escape', 'A/B', 'A\\B', 'a b', 'a:b', 'mailbox:../x']) {
    assert.throws(() => instanceDataDir(root, invalid), /无效的.*实例标识/);
  }
});

test('ensureInstanceMigrated 无损复制旧分区与 Local State、保持原目录不变且幂等', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacyPartition = path.join(root, 'electron', 'Partitions', 'account-a');
  await mkdir(path.join(legacyPartition, 'Network'), { recursive: true });
  await writeFile(path.join(legacyPartition, 'Network', 'Cookies'), 'synthetic-cookies');
  await writeFile(path.join(root, 'electron', 'Local State'), '{"os_crypt":{"encrypted_key":"demo"}}');

  const targetDir = instanceDataDir(root, 'A');
  const first = await ensureInstanceMigrated(root, 'A', targetDir);
  assert.equal(first.kind, 'migrated');
  assert.equal(first.copiedFiles, 1);
  assert.equal(await readFile(path.join(targetDir, 'Partitions', 'account-a', 'Network', 'Cookies'), 'utf8'), 'synthetic-cookies');
  assert.equal(await readFile(path.join(targetDir, 'Local State'), 'utf8'), '{"os_crypt":{"encrypted_key":"demo"}}');
  // Legacy directory remains untouched for rollback.
  assert.equal(await readFile(path.join(legacyPartition, 'Network', 'Cookies'), 'utf8'), 'synthetic-cookies');

  // Re-running migration is idempotent and does not overwrite newer instance data.
  await writeFile(path.join(targetDir, 'Partitions', 'account-a', 'Network', 'Cookies'), 'updated-cookies');
  const second = await ensureInstanceMigrated(root, 'A', targetDir);
  assert.equal(second.kind, 'migrated');
  assert.equal(await readFile(path.join(targetDir, 'Partitions', 'account-a', 'Network', 'Cookies'), 'utf8'), 'updated-cookies');

  // Account without legacy partition gets a fresh receipt.
  const fresh = await ensureInstanceMigrated(root, 'B', instanceDataDir(root, 'B'));
  assert.equal(fresh.kind, 'fresh');
  assert.equal(fresh.copiedFiles, 0);
});

test('清理先于迁移、迁移中清理和移除重建均不回流，单进程回退隔离旧代登录', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-reset-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { spawnWorker, children } = makeFakeSpawner();
  const profile = { language: 'en-US', zone: 'UTC', mail: '' };
  const spec = { accountId: 'A', profile, initialUrl: 'https://site.test/a' };
  const manager = new InstanceManager({ dataRoot: root, proxyPort: 7890, accounts: [spec], spawnWorker });
  const old = path.join(root, 'electron', 'Partitions');
  for (const id of ['a', 'b']) {
    await mkdir(path.join(old, 'account-' + id), { recursive: true });
    await writeFile(path.join(old, 'account-' + id, 'Cookies'), 'legacy-' + id);
  }
  assert.equal(sharedPartition(root, 'A'), 'persist:account-A');
  const starting = manager.ensureRunning('A');
  const cleaning = manager.clearInstanceLogin('A');
  await Promise.all([assert.rejects(starting, /启动已取消/), cleaning]);
  assert.equal(children.length, 0);
  const first = sharedPartition(root, 'A');
  assert.match(first, /^persist:account-A-reset-/);
  assert.equal(sharedPartition(root, 'B'), 'persist:account-B');
  assert.equal(sharedPartition(root, 'mailbox:work'), 'persist:mailbox-work');
  await manager.clearInstanceLogin('A');
  assert.notEqual(sharedPartition(root, 'A'), first);
  await manager.deleteInstanceData('A');
  manager.registerAccount(spec);
  await manager.activate('A');
  await manager.clearInstanceLogin('B'); // no registration, worker or receipt yet
  manager.registerAccount({ ...spec, accountId: 'B' });
  await manager.activate('B');
  for (const id of ['A', 'B']) {
    const dir = instanceDataDir(root, id);
    const receipt = JSON.parse(await readFile(path.join(dir, 'migration-v1.json'), 'utf8'));
    assert.equal(receipt.kind, 'fresh');
    assert.equal(await readFile(path.join(old, receipt.partitionName, 'Cookies'), 'utf8'), 'legacy-' + id.toLowerCase());
    await assert.rejects(readFile(path.join(dir, 'Partitions', receipt.partitionName, 'Cookies')), { code: 'ENOENT' });
  }
  await manager.shutdownAll();
  await writeFile(path.join(root, 'instances', '.login-resets', 'A'), 'broken');
  assert.throws(() => sharedPartition(root, 'A'), /记录损坏/);
});

test('InstanceManager 隔离 A/B 生命周期、窗口几何同步与单实例崩溃恢复', async () => {
  const { spawnWorker, children } = makeFakeSpawner();
  const profile = { name: '账号', language: 'en-US', zone: 'UTC', mail: '' };
  const manager = new InstanceManager({
    dataRoot: path.resolve('C:/synthetic-lab-root'),
    proxyPort: 45123,
    migrateLegacy: false,
    accounts: [
      { accountId: 'A', profile, initialUrl: 'https://site.test/a' },
      { accountId: 'B', profile, initialUrl: 'https://site.test/b' },
      { accountId: 'mailbox:work', profile, initialUrl: 'https://mail.test/' }
    ],
    spawnWorker
  });

  manager.setContentBounds({ x: 100, y: 152, width: 900, height: 600 });
  const snapA = await manager.activate('A');
  assert.equal(snapA.status, 'running');
  assert.equal(manager.active, 'A');
  assert.equal(manager.snapshot('A').visible, true);

  const snapB = await manager.activate('B');
  assert.equal(snapB.status, 'running');
  assert.notEqual(snapA.pid, snapB.pid);
  assert.notEqual(snapA.userDataDir, snapB.userDataDir);
  assert.equal(manager.snapshot('A').visible, false);
  assert.equal(manager.snapshot('B').visible, true);

  // Resize host window only updates active instance B.
  manager.setContentBounds({ x: 120, y: 180, width: 1020, height: 680 });
  assert.deepEqual(manager.snapshot('B').bounds, { x: 120, y: 180, width: 1020, height: 680 });

  const messages = children[1].child.sent;
  const previous = messages.length;
  manager.setHostVisible(true);
  manager.setContentBounds({ x: 120, y: 180, width: 1020, height: 680 });
  assert.equal(messages.length, previous, 'unchanged layout must not echo worker state back to the worker');
  manager.setHostVisible(false);
  manager.syncVisibility(false, 'window:123:0');
  manager.setHostVisible(true);
  assert.deepEqual(messages.slice(previous).map(m => m.type), ['hide', 'show']);
  const inactiveCount = children[0].child.sent.length;
  manager.syncVisibility(false, 'window:123:0');
  assert.equal(children[0].child.sent.length, inactiveCount);
  assert.deepEqual(messages.slice(previous + 2), [{
    type: 'show', focus: false, above: 'window:123:0', bounds: { x: 120, y: 180, width: 1020, height: 680 }
  }]);

  // Simulate crash of instance A while B is active.
  const killedPid = manager.killForCrashTest('A');
  assert.equal(killedPid, snapA.pid);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.snapshot('A').status, 'crashed');
  assert.equal(manager.snapshot('B').status, 'running');
  assert.equal(manager.snapshot('B').pid, snapB.pid);
  assert.equal(manager.snapshot('B').visible, true);

  // Restart A independently -> new PID, B still intact.
  const restartedA = await manager.restart('A');
  assert.equal(restartedA.status, 'running');
  assert.notEqual(restartedA.pid, snapA.pid);
  assert.notEqual(restartedA.pid, snapB.pid);
  assert.equal(manager.snapshot('B').status, 'running');
  assert.equal(manager.snapshot('B').pid, snapB.pid);

  const restored = { id: 'mail-saved', url: 'https://mail.test/inbox' };
  await manager.activate('mailbox:work', { firstTab: restored });
  assert.equal(children.at(-1).config.initialTabId, restored.id);
  assert.equal(children.at(-1).config.initialUrl, restored.url);
  const mailChild = children.at(-1).child;
  mailChild.emit('message', {
    type: 'claude-link', spaceKey: 'mailbox:work', tabId: 'tab-1', url: 'https://claude.ai/login?token=demo'
  });
  assert.ok(manager.claudeLink);
  const cancelled = await manager.resolveClaudeLink(manager.claudeLink.id);
  assert.equal(cancelled.cancelled, true);
  assert.equal(manager.claudeLink, null);

  mailChild.emit('message', {
    type: 'claude-link', spaceKey: 'mailbox:work', tabId: 'tab-1', url: 'https://claude.ai/login?token=demo2'
  });
  const routed = await manager.resolveClaudeLink(manager.claudeLink.id, 'B');
  assert.equal(routed.cancelled, false);
  assert.equal(manager.active, 'B');
  const childB = children.find(item => item.config.accountId === 'B').child;
  assert.ok(childB.sent.some(msg => msg.type === 'open-tab' && msg.url === 'https://claude.ai/login?token=demo2'));

  await manager.shutdownAll();
  assert.equal(manager.snapshot('A').status, 'stopped');
  assert.equal(manager.snapshot('B').status, 'stopped');
  assert.equal(manager.snapshot('mailbox:work').status, 'stopped');
  assert.equal(children.length, 4);
});

test('按账号独立 proxyPort 校验、持久化向后兼容与独立实例目录清理', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-acct-proxy-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.throws(() => checkProfile({ language: 'en-US', zone: 'UTC', mail: '', proxyPort: 70000 }), /1–65535/);
  const saved = {
    port: 7890,
    profiles: {
      A: checkProfile({ name: '账号 A', language: 'en-US', zone: 'America/Los_Angeles', mail: '', proxyPort: 18081 }),
      B: checkProfile({ name: '账号 B', language: 'ja-JP', zone: 'Asia/Tokyo', mail: '' })
    },
    mailboxes: {}
  };
  await saveSettings(root, saved);
  const reloaded = await loadSettings(root);
  assert.equal(reloaded.profiles.A.proxyPort, 18081);
  assert.equal(reloaded.profiles.B.proxyPort, undefined);

  const { spawnWorker, children } = makeFakeSpawner();
  const navigatedEvents = [];
  const claudeLinkEvents = [];
  const shortcutEvents = [];
  const manager = new InstanceManager({
    dataRoot: root,
    proxyPort: 7890,
    accounts: [
      { accountId: 'A', profile: reloaded.profiles.A, initialUrl: 'https://site.test/a' },
      { accountId: 'B', profile: reloaded.profiles.B, initialUrl: 'https://site.test/b' },
      { accountId: 'mailbox:work', profile: { language: 'system', zone: 'system', mail: '' }, initialUrl: 'https://mail.test/' }
    ],
    spawnWorker,
    onNavigate: event => navigatedEvents.push(event),
    onClaudeLink: link => claudeLinkEvents.push(link),
    onShortcut: action => shortcutEvents.push(action)
  });

  await manager.activate('A');
  await manager.activate('B');
  await manager.activate('mailbox:work');
  assert.equal(manager.snapshot('A').clientHintsScope, 'page', 'reports actual page scope when non-native');
  assert.equal(manager.snapshot('B').clientHintsScope, 'native', 'reports actual native scope when supported');

  const childA = children.find(c => c.config.accountId === 'A').child;
  childA.emit('message', {
    type: 'navigated', spaceKey: 'A', tabId: 'tab-1', url: 'https://site.test/after-nav', sameDocument: false
  });
  assert.deepEqual(navigatedEvents, [{ spaceKey: 'A', tabId: 'tab-1', url: 'https://site.test/after-nav', sameDocument: false }]);
  childA.emit('message', { type: 'shortcut', action: 'new-tab' });
  childA.emit('message', { type: 'shortcut', action: 'restore-tab' });
  childA.emit('message', { type: 'shortcut', action: 'focus-address' });
  assert.deepEqual(shortcutEvents, ['new-tab', 'restore-tab', 'focus-address']);

  const childMail = children.find(c => c.config.accountId === 'mailbox:work').child;
  childMail.emit('message', {
    type: 'claude-link', spaceKey: 'mailbox:work', tabId: 'source-tab-a', url: 'https://claude.ai/login?token=xyz'
  });
  assert.deepEqual(claudeLinkEvents, [{ spaceKey: 'mailbox:work', tabId: 'source-tab-a', url: 'https://claude.ai/login?token=xyz' }]);

  const cfgA = children.find(c => c.config.accountId === 'A').config;
  const cfgB = children.find(c => c.config.accountId === 'B').config;
  assert.equal(cfgA.proxyPort, 18081, 'Account A uses its dedicated proxyPort');
  assert.equal(cfgB.proxyPort, 7890, 'Account B inherits shared proxyPort');

  // Seed fake partition files and verify clearInstanceLogin preserves migration-v1.json.
  const partA = path.join(instanceDataDir(root, 'A'), 'Partitions', 'account-a');
  await mkdir(partA, { recursive: true });
  await writeFile(path.join(partA, 'Cookies'), 'a-cookie');
  await manager.clearInstanceLogin('A');
  await assert.rejects(readFile(path.join(partA, 'Cookies')));
  const receiptA = JSON.parse(await readFile(path.join(instanceDataDir(root, 'A'), 'migration-v1.json'), 'utf8'));
  assert.equal(receiptA.version, 1, 'clearInstanceLogin preserves migration receipt to prevent legacy re-import');

  // deleteInstanceData removes the entire instance directory.
  await manager.deleteInstanceData('B');
  await assert.rejects(readFile(path.join(instanceDataDir(root, 'B'), 'migration-v1.json')));
  await manager.shutdownAll();
});

test('独立实例只为开启恢复的账号提供恢复根目录，邮箱和其他账号不参与', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { appliedProfile } = await import('../shell/exit-locale.ts');
  const matchedLocale = { language: 'fr-FR', zone: 'Europe/Paris' };
  const basic = { language: 'en-US', zone: 'America/Los_Angeles', mail: '' };
  const profile = checkProfile({ ...basic, matchedLocale, autoLocale: true, restoreSession: true });
  const { spawnWorker, children } = makeFakeSpawner();
  const warnings = [];
  const manager = new InstanceManager({ dataRoot: root, proxyPort: 7890, spawnWorker,
    onRecoveryWarning: id => warnings.push(id),
    accounts: ['A', 'B', 'mailbox:work'].map(accountId => ({
      accountId, initialUrl: 'https://app.test/', profile: accountId === 'A' ? appliedProfile(profile) : basic
    }))
  });
  for (const id of ['A', 'B', 'mailbox:work']) await manager.activate(id);
  const [a,b,mail] = children;
  assert.equal(a.config.profile.language, 'fr-FR');
  assert.equal(a.config.profile.zone, 'Europe/Paris');
  assert.equal(a.config.recoveryRoot, root);
  assert.equal(b.config.recoveryRoot, undefined);
  assert.equal(mail.config.recoveryRoot, undefined);
  a.child.emit('message', { type: 'recovery-warning' });
  assert.deepEqual(warnings, ['A']);
  await manager.shutdownAll();
});

test('InstanceManager 透传代理在线状态、新标签链接、提示消息、页面错误并支持 stopAll 恢复', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-proxy-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { spawnWorker, children } = makeFakeSpawner();
  const profile = { name: '账号', language: 'en-US', zone: 'UTC', mail: '' };
  const openedLinks = [];
  const closedTabs = [];
  const notices = [];
  const manager = new InstanceManager({
    dataRoot: root,
    proxyPort: 7890,
    migrateLegacy: false,
    accounts: [{ accountId: 'A', profile, initialUrl: 'https://site.test/a' }],
    spawnWorker,
    onOpenLink: event => openedLinks.push(event),
    onTabClosed: event => closedTabs.push(event),
    onNotice: (spaceKey, message) => notices.push({ spaceKey, message })
  });

  await manager.activate('A');
  const childA = children[0].child;

  // Propagate proxyOnline false -> true and tab error via state message.
  childA.emit('message', {
    type: 'state',
    activeTabId: 'tab-1',
    tabs: [{ id: 'tab-1', url: 'https://site.test/a', title: 'Error', error: '网页加载失败（ERR_PROXY_CONNECTION_FAILED）。', rendererPid: 42000 }],
    proxyOnline: false,
    url: 'https://site.test/a',
    title: 'Error',
    rendererPid: 42000,
    visible: true,
    bounds: null
  });
  assert.equal(manager.snapshot('A').proxyOnline, false);
  assert.equal(manager.snapshot('A').tabs[0].error, '网页加载失败（ERR_PROXY_CONNECTION_FAILED）。');

  childA.emit('message', {
    type: 'state',
    activeTabId: 'tab-1',
    tabs: [{ id: 'tab-1', url: 'https://site.test/a', title: 'OK', rendererPid: 42000 }],
    proxyOnline: true,
    url: 'https://site.test/a',
    title: 'OK',
    rendererPid: 42000,
    visible: true,
    bounds: null
  });
  assert.equal(manager.snapshot('A').proxyOnline, true);
  assert.equal(manager.snapshot('A').tabs[0].error, undefined);

  // Forward open-link, tab-closed and notice events.
  childA.emit('message', {
    type: 'open-link', spaceKey: 'A', tabId: 'tab-1', url: 'https://docs.anthropic.com/', foreground: false
  });
  childA.emit('message', {
    type: 'tab-closed', spaceKey: 'A', tabId: 'tab-2'
  });
  childA.emit('message', {
    type: 'notice', spaceKey: 'A', message: '已拦截这个链接使用的协议。'
  });
  assert.deepEqual(openedLinks, [{ spaceKey: 'A', tabId: 'tab-1', url: 'https://docs.anthropic.com/', foreground: false }]);
  assert.deepEqual(closedTabs, [{ spaceKey: 'A', tabId: 'tab-2' }]);
  assert.deepEqual(notices, [{ spaceKey: 'A', message: '已拦截这个链接使用的协议。' }]);

  // stopAll stops all workers cleanly without permanently locking out subsequent ensureRunning.
  await manager.stopAll();
  assert.equal(manager.snapshot('A').status, 'stopped');
  assert.equal(manager.snapshot('A').proxyOnline, undefined);
  const resumed = await manager.activate('A');
  assert.equal(resumed.status, 'running');
  await manager.shutdownAll();
});

test('InstanceManager 自动休眠超时后台实例、不误杀当前账号并支持无缝唤醒', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-hibernate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spawned = makeFakeSpawner();
  const { spawnWorker } = spawned;
  const profile = { name: '账号', language: 'en-US', zone: 'UTC', mail: '' };
  let held = true;
  const manager = new InstanceManager({
    dataRoot: root,
    proxyPort: 7890,
    migrateLegacy: false,
    holdForShell: id => held && id === 'A',
    idleTimeoutMs: 5_000,
    accounts: [
      { accountId: 'A', profile, initialUrl: 'https://site.test/a' },
      { accountId: 'B', profile, initialUrl: 'https://site.test/b' }
    ],
    spawnWorker
  });

  manager.setContentBounds({ x: 0, y: 0, width: 900, height: 600 });
  const snapA = await manager.activate('A');
  await manager.activate('B');
  assert.equal(manager.snapshot('A').status, 'running');
  assert.equal(manager.snapshot('A').visible, false);
  assert.equal(manager.snapshot('B').status, 'running');
  assert.equal(manager.snapshot('B').visible, true);

  // Before idle timeout, nothing is hibernated.
  assert.deepEqual(await manager.hibernateIdle(Date.now() + 1_000), []);
  assert.equal(manager.snapshot('A').status, 'running');

  assert.deepEqual(await manager.hibernateIdle(Date.now() + 10_000), [], 'mailbox chooser');
  held = false;
  // A busy worker must veto eviction. A successful but stale reply must not
  // stop a worker that became active while it was waiting for storage.
  const child = spawned.children[0].child;
  child.prepare = reply => reply(false);
  assert.deepEqual(await manager.hibernateIdle(Date.now() + 10_000), []);
  let resume;
  child.prepare = reply => { resume = reply; };
  const stale = manager.hibernateIdle(Date.now() + 10_000);
  await manager.activate('A');
  resume(true);
  assert.deepEqual(await stale, []);
  assert.equal(manager.snapshot('A').pid, snapA.pid);
  await manager.activate('B');
  child.prepare = null;

  // After idle timeout, hidden account A is cleanly hibernated while active B stays running.
  const hibernated = await manager.hibernateIdle(Date.now() + 10_000);
  assert.deepEqual(hibernated, ['A']);
  assert.equal(manager.snapshot('A').status, 'stopped');
  assert.equal(manager.snapshot('A').hibernations, 1);
  assert.equal(manager.snapshot('B').status, 'running');
  assert.equal(manager.snapshot('B').hibernations, 0);

  // Switching back to A seamlessly relaunches a fresh worker process.
  const wokeA = await manager.activate('A');
  assert.equal(wokeA.status, 'running');
  assert.notEqual(wokeA.pid, snapA.pid);
  assert.equal(wokeA.hibernations, 1);
  await manager.shutdownAll();
});
