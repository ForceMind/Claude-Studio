import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { recoverPopupConnection } from '../instances/popup-recovery.ts';

const url = 'http://windows-p1.test/A/popup';

test('only a failed first proxy connection may reload the original popup, once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  function fixture(online = true) {
    const guest = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, isLoadingMainFrame: () => false, getURL: () => url,
      reloads: 0, reload() { this.reloads++; }
    });
    recoverPopupConnection(guest, url, () => online);
    guest.emit('did-start-navigation', { url, isMainFrame: true });
    return guest;
  }
  const fail = (g, code = -130, destination = url, main = true) =>
    g.emit('did-fail-load', {}, code, '', destination, main);
  const retry = fixture();
  fail(retry);
  t.mock.timers.tick(499);
  assert.equal(retry.reloads, 0);
  t.mock.timers.tick(1);
  fail(retry);
  t.mock.timers.tick(1000);
  assert.equal(retry.reloads, 1);

  for (const before of ['did-navigate', 'will-redirect', 'destroyed']) {
    const g = fixture();
    g.emit(before);
    fail(g);
    t.mock.timers.tick(1000);
    assert.equal(g.reloads, 0);
  }
  for (const cancel of [
    g => g.emit('destroyed'),
    g => g.emit('did-start-navigation', { url, isMainFrame: true }),
    g => { g.isLoadingMainFrame = () => true; },
    g => { g.getURL = () => url + '/other'; }
  ]) {
    const g = fixture();
    fail(g);
    cancel(g);
    t.mock.timers.tick(1000);
    assert.equal(g.reloads, 0);
  }
  for (const [online, code, destination, main] of [
    [false, -130, url, true], [true, -130, url + '/next', true],
    [true, -130, url, false], [true, -3, url, true], [true, -105, url, true]
  ]) {
    const g = fixture(online);
    fail(g, code, destination, main);
    t.mock.timers.tick(1000);
    assert.equal(g.reloads, 0);
  }
});
