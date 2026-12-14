import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { instanceDataDir, InstanceManager } from '../instances/manager.ts';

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
        if (msg.type === 'shutdown') {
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
  assert.notEqual(dirA, dirB);
  assert.equal(dirA, path.join(root, 'instances', 'A'));
  assert.equal(dirB, path.join(root, 'instances', 'B'));
  for (const invalid of ['', '..', '../escape', 'A/B', 'A\\B', 'a b', 'a:b']) {
    assert.throws(() => instanceDataDir(root, invalid), /无效的账号实例标识/);
  }
});

test('InstanceManager 隔离 A/B 生命周期、窗口几何同步与单实例崩溃恢复', async () => {
  const { spawnWorker, children } = makeFakeSpawner();
  const profile = { name: '账号', language: 'en-US', zone: 'UTC', mail: '' };
  const manager = new InstanceManager({
    dataRoot: path.resolve('C:/synthetic-lab-root'),
    proxyPort: 45123,
    accounts: [
      { accountId: 'A', profile, initialUrl: 'https://site.test/a' },
      { accountId: 'B', profile, initialUrl: 'https://site.test/b' }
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

  await manager.shutdownAll();
  assert.equal(manager.snapshot('A').status, 'stopped');
  assert.equal(manager.snapshot('B').status, 'stopped');
  assert.equal(children.length, 3);
});
