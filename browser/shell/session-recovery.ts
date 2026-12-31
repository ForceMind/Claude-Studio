import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { WebContents } from 'electron';

type Vault = {
  isEncryptionAvailable(): boolean;
  encryptString(input: string): Buffer;
  decryptString(input: Buffer): string;
};
type RecordData = { page: string; text: string; scroll: number | null };
const hash = (id: string) => createHash('sha256').update(id).digest('hex');
const directory = (root: string, owner: string) => path.join(root, 'session-recovery', hash(owner));

export function pruneRecovery(root: string, owner: string, keep: string[] = []) {
  const folder = directory(root, owner);
  if (!existsSync(folder)) return;
  const retained = new Set(keep.map(id => hash(id) + '.bin'));
  for (const name of readdirSync(folder)) {
    if (/^[0-9a-f]{64}\.bin$|^[0-9a-f-]{36}\.tmp$/.test(name) && !retained.has(name))
      rmSync(path.join(folder, name), { force: true });
  }
}

export function recoveryPage(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || parsed.origin !== 'https://claude.ai' || parsed.protocol !== 'https:' ||
      parsed.username || parsed.password || parsed.search || parsed.hash) return;
  if (parsed.pathname === '/' || parsed.pathname === '/new') return '/new';
  if (/^\/chat\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(parsed.pathname)) return parsed.pathname;
}

function valid(data: RecordData): boolean {
  return typeof data?.text === 'string' && data.text.length <= 100000 &&
    (data.scroll === null || (Number.isSafeInteger(data.scroll) && data.scroll >= 0 && data.scroll <= 100000000));
}

export function recoveryStore(root: string, owner: string, tab: string, vault: Vault) {
  const folder = directory(root, owner);
  const file = path.join(folder, hash(tab) + '.bin');
  function requireVault() {
    if (!vault.isEncryptionAvailable()) throw new Error('无法加密恢复记录');
  }
  // Each tab has one atomic encrypted journal. Keep recent conversations independently.
  const limit = 20;
  let unreadable = false;
  function records(): RecordData[] {
    requireVault();
    if (!existsSync(file)) return [];
    if (unreadable) throw new Error('恢复记录不可用');
    try {
      const row = JSON.parse(vault.decryptString(readFileSync(file)));
      const entries = row.version === 1 ? [row.data] : row.version === 2 ? row.entries : null;
      if (row.owner !== owner || row.tab !== tab || !Array.isArray(entries) || entries.length > limit ||
          !entries.every(d => valid(d) && typeof d.page === 'string' && recoveryPage('https://claude.ai' + d.page) === d.page))
        throw new Error('恢复记录不可用');
      return entries;
    } catch (error) {
      unreadable = true;
      throw error;
    }
  }
  function clear() {
    rmSync(file, { force: true });
    unreadable = false;
  }
  return {
    clear,
    read(page: string): RecordData | undefined {
      return records().find(row => row.page === page);
    },
    write(data: RecordData) {
      if (!valid(data) || recoveryPage('https://claude.ai' + data.page) !== data.page)
        throw new Error('恢复数据无效');
      const entries = records().filter(row => row.page !== data.page);
      if (data.text || data.scroll !== null) entries.unshift(data);
      if (!entries.length) return clear();
      const bytes = vault.encryptString(JSON.stringify({ version: 2, owner, tab, entries: entries.slice(0, limit) }));
      mkdirSync(folder, { recursive: true });
      const temp = path.join(folder, randomUUID() + '.tmp');
      try {
        writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
        renameSync(temp, file);
      } finally { rmSync(temp, { force: true }); }
    }
  };
}

// Evaluated only in the main frame's isolated world. No bridge is exposed to the page.
export function pageSnapshot(href: string, previous?: RecordData) {
  if (window !== window.top || location.href !== href) return;
  const local = window as Window & { recovery?: { href: string; typed: boolean; moved: boolean } };
  if (!local.recovery) {
    const mark = (event: Event) => {
      const state = local.recovery;
      if (!state || !event.isTrusted) return;
      if (event.type === 'input') state.typed = true;
      else state.moved = true;
    };
    for (const type of ['input', 'wheel', 'touchmove', 'keydown', 'pointerdown'])
      window.addEventListener(type, mark, { capture: true, passive: true });
  }
  if (local.recovery?.href !== href) local.recovery = { href, typed: false, moved: false };
  const state = local.recovery;
  const editor = document.querySelector<HTMLElement>(
    'div.ProseMirror[contenteditable="true"], textarea[data-testid="chat-input"]'
  );
  if (!editor || !editor.isConnected || !editor.getClientRects().length ||
      editor.closest('[role="dialog"],[aria-hidden="true"],[data-testid*="artifact"]') ||
      editor.querySelector('input,textarea,[contenteditable="false"]')) return;
  const area = editor instanceof HTMLTextAreaElement;
  const read = () => {
    const value = area ? editor.value : editor.children.length &&
      Array.from(editor.children).every(el => el.tagName === 'P')
        ? Array.from(editor.children, el => el.textContent || '').join('\n') : editor.innerText;
    return value.trim() ? value : '';
  };
  let text = read();
  if (previous?.text && !text && !state.typed) {
    if (area) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, previous.text);
    } else {
      const nodes = previous.text.split(/\r?\n/).map(line => {
        const p = document.createElement('p');
        if (line) p.textContent = line;
        else p.append(document.createElement('br'));
        return p;
      });
      editor.replaceChildren(...nodes);
    }
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: previous.text }));
    text = read();
  }
  if (text.length > 100000) return { overflow: true };
  let scroll: number | null = null;
  if (location.pathname.startsWith('/chat/')) {
    let node = document.querySelector<HTMLElement>('[data-testid="user-message"], .font-claude-response, [data-is-streaming]')?.parentElement;
    while (node && node !== document.body && !/auto|scroll/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
    const pane = node && node !== document.body ? node : document.scrollingElement;
    if (pane && pane.scrollHeight > pane.clientHeight) {
      if (previous?.scroll != null && !state.moved) {
        if (pane.scrollHeight - pane.clientHeight < previous.scroll) return { text, scroll: previous.scroll, waiting: true };
        pane.scrollTop = previous.scroll;
      }
      scroll = Math.max(0, Math.round(pane.scrollTop));
    } else if (previous?.scroll != null && !state.moved) return { text, scroll: previous.scroll, waiting: true };
  }
  return { text, scroll, waiting: false };
}

export function trackRecovery(contents: WebContents, root: string, owner: string, tab: string,
  vault: Vault, warning: (overflow?: boolean) => void) {
  const store = recoveryStore(root, owner, tab, vault);
  let previous: RecordData | undefined, last = '', href = '', generation = 0;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let finishing: Promise<boolean> | undefined;
  let warned: 'overflow' | 'storage' | undefined;
  let stopped = false, ready = false, active = true, disabled = false;
  let retryUntil = 0;
  let unsaved = false;
  const warn = (overflow = false) => {
    unsaved = true;
    const reason = overflow ? 'overflow' : 'storage';
    if (reason !== warned) warning(overflow);
    warned = reason;
  };
  function stopTimer() {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
  }
  function startTimer() {
    if (stopped || disabled || finishing || !active || timer) return;
    timer = setInterval(() => { void tick(); }, 1200);
    timer.unref();
  }
  async function sample(restoreOnly: boolean) {
    if (!ready || stopped || disabled || contents.isDestroyed()) return;
    const url = contents.getURL();
    const page = recoveryPage(url);
    if (!page) return;
    const rev = generation;
    if (url !== href) {
      try {
        previous = store.read(page);
      } catch {
        previous = undefined;
        last = '';
        href = url;
        warn();
        if (!vault.isEncryptionAvailable()) {
          disabled = true;
          stopTimer();
        }
        return;
      }
      last = previous ? JSON.stringify(previous) : '';
      retryUntil = Date.now() + 15000;
      href = url;
    }
    // A background document may restore an existing record, never start recording on its own.
    if (restoreOnly && !previous) return;
    const code = '(' + pageSnapshot.toString() + ')(' + JSON.stringify(url) + ',' + JSON.stringify(previous) + ')';
    const result = await contents.executeJavaScriptInIsolatedWorld(1002, [{ code }]);
    if (stopped || disabled || rev !== generation || contents.isDestroyed() || contents.getURL() !== url || !result) return;
    // An oversized draft is not an empty editor. Never overwrite a known good snapshot.
    if (result.overflow) { warn(true); return; }
    const data = { page, text: result.text, scroll: result.scroll };
    if (!valid(data)) return;
    // Scroll may need to wait for older messages. Never insert the same text a second time.
    previous = result.waiting && Date.now() < retryUntil ? { ...data, text: '' } : undefined;
    if (restoreOnly) return;
    const encoded = JSON.stringify(data);
    if (last === encoded) {
      // A failed edit may have been reverted to the last durable snapshot.
      unsaved = false;
      warned = undefined;
      return;
    }
    try {
      store.write(data);
      last = encoded;
      unsaved = false;
      warned = undefined;
    } catch {
      warn();
      if (!vault.isEncryptionAvailable()) {
        disabled = true;
        stopTimer();
      }
    }
  }
  function tick(restoreOnly = false): Promise<void> {
    if (stopped || disabled) return Promise.resolve();
    if (!running) {
      const rev = generation;
      running = sample(restoreOnly).catch(() => {
        if (!stopped && rev === generation) warn();
      }).finally(() => { running = undefined; });
    }
    return running;
  }
  async function flush(): Promise<boolean> {
    if (stopped || disabled) return false;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          if (running) await running;
          await tick();
          return !unsaved && !disabled && !stopped;
        })(),
        new Promise<boolean>(resolve => { expiry = setTimeout(() => resolve(false), 1100); })
      ]);
    } finally { clearTimeout(expiry); }
  }
  startTimer();
  function cancelRetry() {
    clearTimeout(retry);
    retry = undefined;
  }
  function reset() {
    cancelRetry();
    generation++;
    href = '';
    previous = undefined;
    ready = false;
  }
  function committed() {
    unsaved = disabled = false;
    warned = undefined;
    ready = true;
    startTimer();
  }
  async function restoreDocument(rev: number) {
    if (running) await running;
    if (stopped || disabled || finishing || rev !== generation) return;
    await tick(!active);
    scheduleRetry(rev);
  }
  function scheduleRetry(rev: number) {
    if (active || stopped || disabled || finishing || rev !== generation || !previous || Date.now() >= retryUntil) return;
    // Hidden cold starts have no polling timer. Give a late editor/history a bounded chance.
    cancelRetry();
    retry = setTimeout(() => { void restoreDocument(rev); }, 350);
    retry.unref();
  }
  function dispose() { stopped = true; stopTimer(); reset(); }
  contents.once('destroyed', dispose);
  contents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) reset();
  });
  contents.on('dom-ready', () => { committed(); void restoreDocument(generation); });
  contents.on('did-navigate-in-page', (_event, url, main) => {
    if (!main) return;
    const old = recoveryPage(href);
    const next = recoveryPage(url);
    if (old === next && old) { href = url; return; }
    reset();
    committed();
    if (old === '/new' && next && next !== old) {
      // A newly sent message changes /new into /chat/<id> without a full navigation.
      try { store.write({ page: old, text: '', scroll: null }); } catch { warn(); }
    }
    if (!active) void restoreDocument(generation);
  });
  return {
    dispose,
    finish() {
      if (!finishing) {
        stopTimer();
        cancelRetry();
        finishing = flush().then(saved => {
          if (!saved && !stopped && !unsaved) warn();
          return saved;
        }).finally(dispose);
      }
      return finishing;
    },
    flush,
    setActive(next: boolean) {
      if (stopped || disabled || finishing || active === next) return;
      cancelRetry();
      active = next;
      if (active) {
        startTimer();
        void tick();
      } else {
        stopTimer();
        if (ready) {
          const rev = generation;
          void flush().then(() => scheduleRetry(rev));
        }
      }
    }
  };
}
