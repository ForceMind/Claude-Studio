import net from 'node:net';
import { checkPort, checkProxyUrl, isNumericIPv4 } from './settings.mjs';

const loopback = '127.0.0.1';
const monitors = new Map();
const MAX_HEADER_BYTES = 32 * 1024;

export function parseProxyTarget(target) {
  if (typeof target === 'number') {
    return { protocol: 'tcp', host: loopback, port: checkPort(target), username: '', password: '' };
  }
  const normalized = checkProxyUrl(target);
  const parsed = new URL(normalized);
  return {
    protocol: parsed.protocol === 'socks5:' ? 'socks5' : 'http',
    host: parsed.hostname,
    port: Number(parsed.port),
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password)
  };
}

function acceptsConnections(host, port, timeout) {
  return new Promise(resolve => {
    const probe = net.connect({ host, port });
    const finish = result => { probe.destroy(); resolve(result); };
    probe.setTimeout(timeout, () => finish(false));
    probe.once('error', () => finish(false));
    probe.once('connect', () => finish(true));
  });
}

function watchUpstream(host, port, interval, onStatus) {
  const key = host + ':' + port + ':' + interval;
  let monitor = monitors.get(key);
  if (!monitor) {
    const listeners = new Set();
    let checking = false;
    const timer = setInterval(async () => {
      if (checking || !listeners.size) return;
      checking = true;
      const reachable = await acceptsConnections(host, port, 800);
      checking = false;
      for (const listener of [...listeners]) listener(reachable);
    }, interval);
    timer.unref();
    monitor = { listeners, timer };
    monitors.set(key, monitor);
  }
  monitor.listeners.add(onStatus);
  return () => {
    monitor.listeners.delete(onStatus);
    if (!monitor.listeners.size) {
      clearInterval(monitor.timer);
      monitors.delete(key);
    }
  };
}

function readHttpHeader(socket) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
    };
    const onError = err => { cleanup(); reject(err); };
    const onEnd = () => { cleanup(); reject(new Error('EOF before HTTP header')); };
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const idx = buffer.indexOf('\r\n\r\n');
      if (idx !== -1) {
        cleanup();
        resolve({
          head: buffer.subarray(0, idx).toString('latin1'),
          rest: buffer.subarray(idx + 4)
        });
        return;
      }
      if (buffer.length > MAX_HEADER_BYTES) {
        cleanup();
        reject(new Error('HTTP header too large'));
      }
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
  });
}

function readExact(socket, count, initial = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    let buffer = initial;
    if (buffer.length >= count) {
      resolve({ data: buffer.subarray(0, count), rest: buffer.subarray(count) });
      return;
    }
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
    };
    const onError = err => { cleanup(); reject(err); };
    const onEnd = () => { cleanup(); reject(new Error('Unexpected EOF')); };
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= count) {
        cleanup();
        resolve({ data: buffer.subarray(0, count), rest: buffer.subarray(count) });
      }
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
  });
}

function parseAuthority(authority, defaultPort) {
  const colon = authority.lastIndexOf(':');
  if (colon <= 0) return { host: authority, port: defaultPort };
  const host = authority.slice(0, colon);
  const port = Number(authority.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid target authority');
  return { host, port };
}

async function socks5Handshake(upstream, endpoint, destHost, destPort) {
  const hasAuth = Boolean(endpoint.username || endpoint.password);
  const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
  upstream.write(methods);
  let { data: choice, rest } = await readExact(upstream, 2);
  if (choice[0] !== 0x05) throw new Error('Invalid SOCKS5 version');
  if (choice[1] === 0x02) {
    if (!hasAuth) throw new Error('SOCKS5 upstream requires credentials');
    const userBuf = Buffer.from(endpoint.username, 'utf8');
    const passBuf = Buffer.from(endpoint.password, 'utf8');
    if (userBuf.length > 255 || passBuf.length > 255) throw new Error('SOCKS5 credentials too long');
    upstream.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
    const authResp = await readExact(upstream, 2, rest);
    rest = authResp.rest;
    if (authResp.data[1] !== 0x00) throw new Error('SOCKS5 authentication failed');
  } else if (choice[1] !== 0x00) {
    throw new Error('SOCKS5 method rejected');
  }

  let addrBuf;
  if (isNumericIPv4(destHost)) {
    addrBuf = Buffer.from([0x01, ...destHost.split('.').map(Number)]);
  } else {
    const hostBytes = Buffer.from(destHost, 'utf8');
    if (!hostBytes.length || hostBytes.length > 255) throw new Error('Invalid SOCKS5 destination host');
    addrBuf = Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(destPort, 0);
  upstream.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

  const replyHead = await readExact(upstream, 4, rest);
  rest = replyHead.rest;
  if (replyHead.data[0] !== 0x05 || replyHead.data[1] !== 0x00) {
    throw new Error('SOCKS5 CONNECT failed: ' + replyHead.data[1]);
  }
  const atyp = replyHead.data[3];
  let skip = 2;
  if (atyp === 0x01) skip += 4;
  else if (atyp === 0x04) skip += 16;
  else if (atyp === 0x03) {
    const lenRead = await readExact(upstream, 1, rest);
    rest = lenRead.rest;
    skip += lenRead.data[0];
  } else {
    throw new Error('Unsupported SOCKS5 address type');
  }
  const tail = await readExact(upstream, skip, rest);
  return tail.rest;
}

async function handleAuthHttpBridge(client, upstream, endpoint) {
  const { head, rest } = await readHttpHeader(client);
  const lines = head.split('\r\n');
  const authHeader = 'Proxy-Authorization: Basic ' + Buffer.from(`${endpoint.username}:${endpoint.password}`, 'utf8').toString('base64');
  const filtered = lines.filter((line, idx) => idx === 0 || !/^proxy-authorization:/i.test(line));
  filtered.push(authHeader);
  upstream.write(filtered.join('\r\n') + '\r\n\r\n');
  if (rest.length) upstream.write(rest);
  client.pipe(upstream).pipe(client);
}

async function handleSocks5Bridge(client, upstream, endpoint) {
  const { head, rest } = await readHttpHeader(client);
  const lines = head.split('\r\n');
  const parts = lines[0].split(' ');
  if (parts.length < 3) throw new Error('Malformed HTTP proxy request');
  const [method, rawTarget, version] = parts;
  if (method.toUpperCase() === 'CONNECT') {
    const { host, port } = parseAuthority(rawTarget, 443);
    const leftover = await socks5Handshake(upstream, endpoint, host, port);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (rest.length) upstream.write(rest);
    if (leftover.length) client.write(leftover);
    client.pipe(upstream).pipe(client);
    return;
  }
  const targetUrl = new URL(rawTarget);
  if (targetUrl.protocol !== 'http:') throw new Error('Only HTTP absolute-form requests are supported over SOCKS5');
  const host = targetUrl.hostname;
  const port = targetUrl.port ? Number(targetUrl.port) : 80;
  const leftover = await socks5Handshake(upstream, endpoint, host, port);
  const pathPart = (targetUrl.pathname || '/') + targetUrl.search;
  const rebuilt = [`${method} ${pathPart} ${version}`];
  let hasHost = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^proxy-(?:connection|authorization):/i.test(line)) continue;
    if (/^host:/i.test(line)) hasHost = true;
    rebuilt.push(line);
  }
  if (!hasHost) rebuilt.push('Host: ' + targetUrl.host);
  rebuilt.push('Connection: close');
  upstream.write(rebuilt.join('\r\n') + '\r\n\r\n');
  if (rest.length) upstream.write(rest);
  if (leftover.length) client.write(leftover);
  client.pipe(upstream).pipe(client);
}

// Forward opaque bytes or translate HTTP/SOCKS5 auth to one numeric IPv4 endpoint.
// Never resolve or dial a web destination directly from the Windows host.
/** @param {number | string} target @param {(online: boolean) => void} [changed] */
export async function startRelay(target, changed = () => {}, interval = 1000) {
  const endpoint = parseProxyTarget(target);
  if (!await acceptsConnections(endpoint.host, endpoint.port, 800)) {
    throw new Error('代理端口未监听或无法连接。');
  }
  const sockets = new Set();
  let online = true;
  let closed = false;
  const needsAuthHttp = endpoint.protocol === 'http' && Boolean(endpoint.username || endpoint.password);
  const needsSocks5 = endpoint.protocol === 'socks5';

  const server = net.createServer(client => {
    client.on('error', () => client.destroy());
    if (closed || !online) { client.destroy(); return; }
    const upstream = net.connect({ host: endpoint.host, port: endpoint.port });
    sockets.add(client);
    sockets.add(upstream);
    const release = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.once('close', release);
    upstream.once('close', release);
    upstream.on('error', release);
    upstream.setTimeout(3000, release);
    upstream.once('connect', () => {
      upstream.setTimeout(0);
      if (needsSocks5) {
        void handleSocks5Bridge(client, upstream, endpoint).catch(() => {
          try { if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
          release();
        });
      } else if (needsAuthHttp) {
        void handleAuthHttpBridge(client, upstream, endpoint).catch(() => {
          try { if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch {}
          release();
        });
      } else {
        client.pipe(upstream).pipe(client);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: loopback, port: 0, exclusive: true }, resolve);
  });
  // A stopped upstream could free its port between the probe and bind.
  if (endpoint.host === loopback && server.address().port === endpoint.port) {
    server.close();
    throw new Error('临时转发端口与上游端口冲突，请重试。');
  }
  const stopWatching = watchUpstream(endpoint.host, endpoint.port, interval, reachable => {
    if (closed || online === reachable) return;
    online = reachable;
    if (!online) for (const stream of sockets) stream.destroy();
    changed(online);
  });
  return {
    port: server.address().port,
    get online() { return online; },
    close() {
      if (closed) return;
      closed = true;
      stopWatching();
      server.close();
      for (const stream of sockets) stream.destroy();
    }
  };
}
