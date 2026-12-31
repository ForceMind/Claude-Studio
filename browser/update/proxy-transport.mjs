import { Readable } from 'node:stream';
import { startRelay } from '../relay.mjs';

function openGitHubRelease(url, signal, openRequest, range) {
  return new Promise((resolve, reject) => {
    const request = openRequest({ url, method: 'GET', credentials: 'omit', cache: 'no-store',
      redirect: 'manual', referrerPolicy: 'no-referrer' });
    if (range) request.setHeader('Range', range);
    const stopListening = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      reject(signal.reason);
      request.abort();
    };
    request.once('error', error => {
      stopListening();
      reject(error);
    });
    // Do not follow redirects inside Electron. Both hosts need independent checks against the same proxy.
    request.once('redirect', (status, method, location) => {
      stopListening();
      const target = URL.parse(location);
      if ((status === 302 || status === 307) && method === 'GET' && target &&
          target.origin === 'https://release-assets.githubusercontent.com' &&
          !target.username && !target.password && !target.hash &&
          /^\/github-production-release-asset\/\d+\/[\da-f-]+$/i.test(target.pathname)) {
        resolve({ url: target.href });
      } else {
        reject(Object.assign(new Error('GitHub 安装包重定向不符合发布策略。'), { retryable: false }));
      }
      request.abort();
    });
    request.once('response', response => {
      if (response.statusCode !== 200 && !(range && response.statusCode === 206)) {
        stopListening();
        reject(Object.assign(new Error('GitHub 安装包响应不可用。'), {
          retryable: [408, 429, 500, 502, 503, 504].includes(response.statusCode)
        }));
        request.abort();
        return;
      }
      response.once('close', stopListening);
      const headers = new Headers();
      for (const key of ['content-range', 'content-length', 'content-encoding']) {
        const value = response.headers?.[key];
        if (value != null) headers.set(key, String(value));
      }
      resolve({ response: new Response(Readable.toWeb(response), { status: response.statusCode, headers }) });
    });
    signal.addEventListener('abort', abort, { once: true });
    request.end();
  });
}

export function createUpdateTransport({ session, readPort, openRequest, onOnline = () => {}, connect = startRelay }) {
  let current;
  let setup = Promise.resolve();
  let closed = false;

  session.webRequest.onBeforeSendHeaders({ urls: ['https://*/*'] }, (details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    for (const name of Object.keys(requestHeaders)) {
      if (['cookie', 'authorization', 'referer', 'origin'].includes(name.toLowerCase())) delete requestHeaders[name];
    }
    callback({ requestHeaders });
  });

  function invalidate() {
    const old = current;
    current = undefined;
    old?.lifetime.abort();
    old?.relay?.close();
  }

  function route(port) {
    invalidate();
    const slot = { port, lifetime: new AbortController(), connection: new AbortController() };
    current = slot;
    slot.pending = setup.then(async () => {
      const signal = slot.lifetime.signal;
      signal.throwIfAborted();
      try {
        const relay = await connect(port, online => {
          if (current !== slot) return;
          if (online) onOnline();
          else {
            slot.connection.abort();
            slot.connection = new AbortController();
          }
        });
        slot.relay = relay;
        signal.throwIfAborted();
        await session.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + relay.port,
          proxyBypassRules: '<-loopback>' });
        await session.closeAllConnections();
        signal.throwIfAborted();
        return slot;
      } catch (error) {
        slot.relay?.close();
        if (current === slot) invalidate();
        throw error;
      }
    });
    setup = slot.pending.catch(() => {});
    return slot;
  }

  async function ensureProxy(url, slot, signal) {
    signal.throwIfAborted();
    if (!slot.relay.online || await session.resolveProxy(url) !== 'PROXY 127.0.0.1:' + slot.relay.port) {
      throw new Error('更新专用代理不可用。');
    }
    signal.throwIfAborted();
  }

  return {
    async request(url, signal, { githubRelease = false, offset = 0 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效的更新下载位置。');
      const range = offset ? 'bytes=' + offset + '-' : undefined;
      if (closed || new URL(url).protocol !== 'https:') throw new Error('更新连接未启用。');
      signal.throwIfAborted();
      const port = readPort();
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        invalidate();
        throw new Error('请先配置本地 HTTP 代理。');
      }
      const slot = await (current?.port === port ? current : route(port)).pending;
      const control = AbortSignal.any([signal, slot.lifetime.signal, slot.connection.signal]);
      await ensureProxy(url, slot, control);
      control.throwIfAborted();
      if (githubRelease) {
        const result = await openGitHubRelease(url, control, openRequest, range);
        control.throwIfAborted();
        if (result.response) return result.response;
        url = result.url;
        await ensureProxy(url, slot, control);
        control.throwIfAborted();
      }
      return session.fetch(url, { method: 'GET', credentials: 'omit', cache: 'no-store',
        ...(range && { headers: { Range: range } }),
        redirect: 'error', referrerPolicy: 'no-referrer', signal: control });
    },
    invalidate,
    close() {
      closed = true;
      invalidate();
    }
  };
}
