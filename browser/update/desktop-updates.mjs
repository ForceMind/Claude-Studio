import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkReleaseManifest, isNewerVersion } from './release-manifest.mjs';

export class ReleaseDataError extends Error {}

async function* boundedResponse(response, limit, signal, status = 200) {
  if (response.status !== status || !response.body || response.redirected) {
    void response.body?.cancel().catch(() => {});
    throw new Error('更新源响应不可用。');
  }
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new ReleaseDataError('更新响应超过允许的大小。');
      yield value;
    }
  } finally {
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function checkPackageResponse(response, offset, total) {
  const { status, headers } = response;
  if ([408, 429, 500, 502, 503, 504].includes(status)) throw new Error('更新服务暂时不可用。');
  const resumed = status === 206 && offset > 0;
  const expected = total - (resumed ? offset : 0);
  const range = resumed ? 'bytes ' + offset + '-' + (total - 1) + '/' + total : null;
  if ((!resumed && status !== 200) || !response.body || response.redirected ||
      headers.get('content-range') !== range ||
      (headers.has('content-length') && headers.get('content-length') !== String(expected)) ||
      (headers.get('content-encoding') || 'identity').toLowerCase() !== 'identity') {
    throw new ReleaseDataError('更新包响应或续传范围与签名清单不符。');
  }
  return resumed;
}

// The directory is edition-specific and the filename binds the prefix to the
// entire signed payload. Never resume through a link or trust a stored offset.
async function openPartial(file, total) {
  const info = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return open(file, 'wx+', 0o600);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new ReleaseDataError('更新暂存文件无效。');
  const handle = await open(file, 'r+');
  try {
    const current = await handle.stat();
    if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1 || !current.isFile())
      throw new ReleaseDataError('更新暂存文件已改变。');
    if (current.size >= total) await handle.truncate(0);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readPrefix(staged, hash, control) {
  const size = (await staged.stat()).size;
  if (!size) return 0;
  const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size));
  for (let position = 0; position < size;) {
    control.throwIfAborted();
    const { bytesRead } = await staged.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (!bytesRead) throw new ReleaseDataError('无法读取更新暂存文件。');
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return size;
}

async function transferPackage(staged, candidate, control, request, revalidate, progress, idleMs, delays) {
  let hash = createHash('sha256');
  let size = await readPrefix(staged, hash, control);
  if (size) await revalidate();
  progress(size, candidate.size, false);
  for (let attempt = 0; ; attempt++) {
    control.throwIfAborted();
    if (attempt) await revalidate();
    const idle = new AbortController();
    const signal = AbortSignal.any([control, idle.signal]);
    const watchdog = setTimeout(() => idle.abort(new Error('更新包下载长时间没有进度。')), idleMs);
    let networking = true;
    try {
      const response = await request(signal, size);
      let resumed;
      try {
        signal.throwIfAborted();
        resumed = checkPackageResponse(response, size, candidate.size);
      } catch (error) {
        void response.body?.cancel().catch(() => {});
        throw error;
      }
      if (!resumed && size) {
        // A server may ignore Range. Never append the whole file to the saved prefix.
        networking = false;
        await staged.truncate(0);
        hash = createHash('sha256');
        size = 0;
        progress(0, candidate.size, false);
        networking = true;
      }
      for await (const bytes of boundedResponse(response, candidate.size - size, signal, resumed ? 206 : 200)) {
        if (!bytes.byteLength) continue;
        networking = false;
        let written = 0;
        while (written < bytes.byteLength) {
          const { bytesWritten } = await staged.write(bytes, written, bytes.byteLength - written, size + written);
          if (!bytesWritten) throw new Error('更新暂存文件写入失败。');
          written += bytesWritten;
        }
        size += written;
        hash.update(bytes);
        progress(size, candidate.size, false);
        watchdog.refresh();
        networking = true;
      }
      if (size === candidate.size) break;
      if (attempt >= delays.length) throw new ReleaseDataError('更新包下载不完整。');
    } catch (error) {
      control.throwIfAborted();
      if (!networking || error instanceof ReleaseDataError || error?.retryable === false ||
          size >= candidate.size || attempt >= delays.length) throw error;
    } finally {
      clearTimeout(watchdog);
    }
    await delay(delays[attempt], undefined, { signal: control });
  }
  progress(size, candidate.size, true);
  if (hash.digest('hex') !== candidate.sha256) throw new ReleaseDataError('更新包的大小或哈希与签名清单不符。');
  await staged.sync();
}

async function fileDigest(file, limit) {
  const handle = await open(file, 'r');
  const stream = handle.createReadStream({ autoClose: false });
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const bytes of stream) {
      size += bytes.length;
      if (size > limit) throw new ReleaseDataError('更新包超过签名允许的大小。');
      hash.update(bytes);
    }
    return { size, sha256: hash.digest('hex') };
  } finally {
    stream.destroy();
    await handle.close();
  }
}

async function readState(file) {
  const handle = await open(file, 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return undefined;
  try {
    if ((await handle.stat()).size > 4096) throw new Error();
    const data = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
    if (!Number.isSafeInteger(data.sequence) || data.sequence < 1 ||
        typeof data.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.digest)) throw new Error();
    isNewerVersion(data.version, data.version);
    return { sequence: data.sequence, digest: data.digest, version: data.version };
  } catch {
    throw new ReleaseDataError('更新记录损坏，已暂停接受更新。');
  } finally {
    await handle.close();
  }
}

async function writeState(file, state) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(state), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function validate(envelope, target, previous, now) {
  try {
    return checkReleaseManifest(envelope, { ...target, previous, now });
  } catch {
    throw new ReleaseDataError('更新清单的签名、版本或发布目标无效。');
  }
}

export class DesktopUpdates {
  #target;
  #request;
  #verifyPlatform;
  #stateDirectory;
  #stateFile;
  #stagingDirectory;
  #recovery;
  #onReady;
  #candidate;
  #ready;
  #operations = Promise.resolve();
  #lifetime = new AbortController();
  #download;
  #now;
  #downloadIdleMs;
  #retryDelays;

  constructor({ target, request, root, verifyPlatform, onReady = () => {}, now = Date.now,
    downloadIdleMs = 90_000, retryDelays = [1000, 3000, 8000] }) {
    this.#downloadIdleMs = downloadIdleMs;
    this.#retryDelays = retryDelays;
    this.#target = target;
    this.#request = request;
    this.#verifyPlatform = verifyPlatform;
    this.#onReady = onReady;
    this.#now = now;
    this.#stateDirectory = path.join(root, 'update-state');
    const id = target.platform + '-' + target.arch + '-' + target.channel + (target.edition ? '-' + target.edition : '');
    this.#stateFile = path.join(this.#stateDirectory, id + '.json');
    this.#stagingDirectory = path.join(root, 'update-staging', id);
  }

  get offer() {
    return this.#candidate && this.#verifyPlatform ?
      { token: this.#candidate.asset.state.digest, version: this.#candidate.asset.version } : undefined;
  }

  get ready() {
    return this.#ready && { token: this.#ready.token, version: this.#ready.version };
  }

  async check(signal) {
    const control = AbortSignal.any([signal, this.#lifetime.signal, AbortSignal.timeout(15_000)]);
    this.#recovery ??= this.#recoverStaging();
    await this.#recovery;
    control.throwIfAborted();
    const response = await this.#request(this.#target.feed, control);
    const chunks = [];
    for await (const bytes of boundedResponse(response, 16_384, control)) chunks.push(bytes);
    const envelope = Buffer.concat(chunks).toString('utf8');
    return this.#serialize(async () => {
      control.throwIfAborted();
      const previous = await readState(this.#stateFile);
      const asset = validate(envelope, this.#target, previous, this.#now());
      control.throwIfAborted();
      if (asset.state.digest !== previous?.digest) {
        await mkdir(this.#stateDirectory, { recursive: true });
        await writeState(this.#stateFile, asset.state);
      }
      control.throwIfAborted();
      if (this.#ready?.token !== asset.state.digest) await this.#removeReady();
      if (!this.#download) await this.#discardOtherPrefixes(asset.available ? asset.state.digest : undefined);
      this.#candidate = asset.available ? { asset, envelope } : undefined;
      return asset.available ? asset.version : undefined;
    });
  }

  async download(token, progress = (_written, _total, _verifying) => {}) {
    if (!this.#verifyPlatform || this.#download) throw new Error('当前无法下载更新。');
    this.#download = this.#downloadCandidate(token, progress);
    try { return await this.#download; }
    finally { this.#download = undefined; }
  }

  async #downloadCandidate(token, progress) {
    if (this.#ready?.token === token) {
      await this.verifyReady(token);
      return this.ready;
    }
    const candidate = await this.#serialize(() => this.#validateCandidate(token));
    const control = this.#lifetime.signal;
    await mkdir(this.#stagingDirectory, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(path.join(this.#stagingDirectory, 'package-'));
    const file = path.join(directory, 'ClaudeBrowser-' + candidate.version + this.#target.extension);
    const partial = path.join(this.#stagingDirectory, token + '.part');
    let retained = false;
    try {
      const staged = await openPartial(partial, candidate.size);
      let preserve = false;
      try {
        try {
          await transferPackage(staged, candidate, control,
            (signal, offset) => this.#request(candidate.url, signal, {
              githubRelease: this.#target.isGitHubReleaseAsset?.(candidate) === true, offset
            }),
            () => this.#serialize(() => this.#validateCandidate(token)),
            progress, this.#downloadIdleMs, this.#retryDelays);
        } catch (error) {
          // Keep only incomplete transfers. Invalid responses, expired offers and
          // failed integrity checks must force a fresh download on the next attempt.
          const { size } = await staged.stat();
          preserve = !(error instanceof ReleaseDataError) && error?.retryable !== false &&
            size > 0 && size < candidate.size && this.#candidate?.asset.state.digest === token;
          if (preserve) await staged.sync();
          throw error;
        } finally {
          await staged.close();
        }
        await rename(partial, file);
      } finally {
        if (!preserve) await rm(partial, { force: true });
      }
      control.throwIfAborted();
      await this.#verifyPlatform(file, candidate, AbortSignal.any([control, AbortSignal.timeout(10 * 60_000)]));
      return await this.#serialize(async () => {
        control.throwIfAborted();
        await this.#validateCandidate(token);
        await this.#removeReady();
        this.#ready = { file, directory, token, version: candidate.version };
        retained = true;
        this.#onReady(this.ready);
        return this.ready;
      });
    } finally {
      if (!retained) await this.#removePackage({ file, directory });
    }
  }

  async verifyReady(token) {
    return this.#serialize(() => this.#verifyReady(token));
  }

  async saveVerified(token, destination) {
    return this.#serialize(async () => {
      const { file, candidate } = await this.#verifyReady(token);
      if (!destination.toLowerCase().endsWith(this.#target.extension)) throw new Error('保存路径的扩展名不匹配。');
      await copyFile(file, destination, constants.COPYFILE_EXCL);
      try { await this.#verifyBytes(destination, candidate); }
      catch (error) {
        await rm(destination, { force: true });
        throw error;
      }
    });
  }

  async installVerified(token, installer) {
    return this.#serialize(async () => {
      const verified = await this.#verifyReady(token);
      return installer(verified, () => this.#validateCandidate(token), this.#lifetime.signal);
    });
  }

  async #verifyReady(token) {
    const ready = this.#ready;
    if (!ready || token !== ready.token) throw new Error('更新包已改变，请重新检查。');
    try {
      const candidate = await this.#validateCandidate(token);
      await this.#verifyBytes(ready.file, candidate);
      const control = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(30_000)]);
      await this.#verifyPlatform(ready.file, candidate, control);
      await this.#verifyBytes(ready.file, candidate);
      control.throwIfAborted();
      await this.#validateCandidate(token);
      return { file: ready.file, candidate };
    } catch (error) {
      await this.#removeReady();
      throw error;
    }
  }

  async #verifyBytes(file, candidate) {
    const actual = await fileDigest(file, candidate.size);
    if (actual.sha256 !== candidate.sha256 || actual.size !== candidate.size) {
      throw new ReleaseDataError('已下载的更新包已改变。');
    }
  }

  async close() {
    this.#lifetime.abort();
    await this.#download?.catch(() => {});
    await this.#serialize(async () => {
      this.#candidate = undefined;
      await this.#removeReady();
    });
  }

  /** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
  #serialize(work) {
    const run = this.#operations.then(work);
    this.#operations = run.then(() => {}, () => {});
    return run;
  }

  async #validateCandidate(token) {
    this.#lifetime.signal.throwIfAborted();
    const current = this.#candidate;
    if (!current || current.asset.state.digest !== token) throw new Error('更新清单已改变，请重新确认。');
    const previous = await readState(this.#stateFile);
    if (previous?.digest !== token) throw new ReleaseDataError('更新记录已改变，请重新检查。');
    return validate(current.envelope, this.#target, previous, this.#now());
  }

  async #removeReady() {
    const ready = this.#ready;
    if (!ready) return;
    this.#ready = undefined;
    this.#onReady(undefined);
    await this.#removePackage(ready);
  }

  async #removePackage({ file, directory }) {
    await rm(file, { force: true });
    await rmdir(directory);
  }

  async #discardOtherPrefixes(keep) {
    const files = await readdir(this.#stagingDirectory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of files) {
      if (entry.isFile() && /^[a-f0-9]{64}\.part$/.test(entry.name) && entry.name !== keep + '.part')
        await rm(path.join(this.#stagingDirectory, entry.name), { force: true });
    }
  }

  async #recoverStaging() {
    // The application acquires its per-profile single instance lock before recovery.
    const folder = await lstat(this.#stagingDirectory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!folder) return;
    if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error('更新暂存目录无效。');
    for (const entry of await readdir(this.#stagingDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !/^package-[a-z0-9]{6}$/i.test(entry.name)) continue;
      const directory = path.join(this.#stagingDirectory, entry.name);
      const contents = await readdir(directory, { withFileTypes: true });
      const [file] = contents;
      if (!file) {
        await rmdir(directory);
        continue;
      }
      if (contents.length === 1 && file.isFile() && /^ClaudeBrowser-\d+\.\d+\.\d+\.(exe|zip)$/.test(file.name) &&
          file.name.endsWith(this.#target.extension)) {
        await this.#removePackage({ file: path.join(directory, file.name), directory });
      }
    }
  }
}

export function downloadLabel(written, total, verifying) {
  const mb = bytes => (bytes / 1048576).toFixed(1);
  const percent = Math.floor(written * 100 / total);
  return (verifying ? '正在验证更新包…' : '正在下载更新') +
    '  ' + percent + '%  ·  ' + mb(written) + ' MB / ' + mb(total) + ' MB';
}
