import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Account } from '../shell/model.ts';
import { isMailboxSpace, partitionForSpace } from '../shell/mailbox-route.ts';

export type MigrationReceipt = {
  version: 1;
  spaceKey: string;
  partitionName: string;
  kind: 'migrated' | 'fresh' | 'existing';
  migratedAt: string;
  copiedFiles: number;
};

const safeSegment = /^[A-Za-z0-9_-]{1,64}$/;

export function instanceDirectoryName(spaceKey: Account): string {
  if (isMailboxSpace(spaceKey)) {
    const rawId = spaceKey.slice('mailbox:'.length);
    if (!safeSegment.test(rawId)) throw new Error('无效的邮箱实例标识：' + spaceKey);
    return 'mailbox-' + rawId;
  }
  if (!safeSegment.test(spaceKey)) throw new Error('无效的账号实例标识：' + spaceKey);
  return spaceKey;
}

export function partitionFolderName(spaceKey: Account): string {
  // Chromium persists `persist:<name>` under `<userData>/Partitions/<name.toLowerCase()>`.
  const partition = partitionForSpace(spaceKey);
  const raw = partition.startsWith('persist:') ? partition.slice('persist:'.length) : partition;
  return raw.toLowerCase();
}

// Keep the opt-out outside the removable instance. A new generation also retires
// sessions created by an earlier run with --shared-browser-process.
function resetFile(root: string, id: Account): string {
  return path.join(root, 'instances', '.login-resets', instanceDirectoryName(id));
}

export function sharedPartition(root: string, id: Account): string {
  const original = partitionForSpace(id);
  if (isMailboxSpace(id)) return original;
  let generation: string;
  try {
    generation = readFileSync(resetFile(root, id), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return original;
    throw error;
  }
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(generation)) {
    throw new Error('账号清理记录损坏，已阻止打开旧登录。');
  }
  return original + '-reset-' + generation;
}

export async function retireLegacyLogin(root: string, id: Account): Promise<void> {
  if (isMailboxSpace(id)) throw new Error('账号清理不能操作共享邮箱。');
  const file = resetFile(root, id);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, randomUUID(), { flag: 'wx', flush: true });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function countFiles(dir: string): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await countFiles(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

async function writeReceiptAtomic(receiptPath: string, receipt: MigrationReceipt): Promise<void> {
  const tmp = receiptPath + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(receipt, null, 2) + '\n', { encoding: 'utf8', flush: true });
    await rename(tmp, receiptPath);
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Losslessly migrates a legacy single-process Chromium partition from
 * `<dataRoot>/electron/Partitions/<partition>` into `<instanceDir>/Partitions/<partition>`.
 * Never modifies or deletes `<dataRoot>/electron/` so rollback remains intact.
 */
export async function ensureInstanceMigrated(dataRoot: string, spaceKey: Account, instanceDir: string): Promise<MigrationReceipt> {
  await mkdir(instanceDir, { recursive: true });
  const receiptPath = path.join(instanceDir, 'migration-v1.json');
  if (await pathExists(receiptPath)) {
    const existing = JSON.parse(await readFile(receiptPath, 'utf8')) as MigrationReceipt;
    if (existing && existing.version === 1 && existing.spaceKey === spaceKey) {
      return existing;
    }
  }

  const partitionName = partitionFolderName(spaceKey);
  const targetPartitionsDir = path.join(instanceDir, 'Partitions');
  const targetPartition = path.join(targetPartitionsDir, partitionName);

  // If the instance directory already has partition data (e.g. from a prior run without receipt),
  // preserve it untouched and record receipt.
  if (await pathExists(targetPartition)) {
    const receipt: MigrationReceipt = {
      version: 1,
      spaceKey,
      partitionName,
      kind: 'existing',
      migratedAt: new Date().toISOString(),
      copiedFiles: await countFiles(targetPartition)
    };
    await writeReceiptAtomic(receiptPath, receipt);
    return receipt;
  }

  const legacyPartition = path.join(path.resolve(dataRoot), 'electron', 'Partitions', partitionName);
  if (sharedPartition(dataRoot, spaceKey) !== partitionForSpace(spaceKey) || !await pathExists(legacyPartition)) {
    const receipt: MigrationReceipt = {
      version: 1,
      spaceKey,
      partitionName,
      kind: 'fresh',
      migratedAt: new Date().toISOString(),
      copiedFiles: 0
    };
    await writeReceiptAtomic(receiptPath, receipt);
    return receipt;
  }

  // Copy legacy partition into a staging folder first, verify file count, then atomically rename.
  await mkdir(targetPartitionsDir, { recursive: true });
  const staging = path.join(targetPartitionsDir, partitionName + '.migrating');
  await rm(staging, { recursive: true, force: true });
  try {
    const expectedFiles = await countFiles(legacyPartition);
    await cp(legacyPartition, staging, { recursive: true, force: true, preserveTimestamps: true });
    const copiedFiles = await countFiles(staging);
    if (copiedFiles !== expectedFiles) {
      throw new Error(`分区迁移文件数量不匹配：预期 ${expectedFiles}，实际 ${copiedFiles}`);
    }
    await rename(staging, targetPartition);
    // Preserve Chromium's Local State (os_crypt.encrypted_key) so DPAPI-encrypted cookies
    // copied from the legacy single-process userData remain readable in the isolated instance.
    const legacyLocalState = path.join(path.resolve(dataRoot), 'electron', 'Local State');
    const targetLocalState = path.join(instanceDir, 'Local State');
    if (await pathExists(legacyLocalState) && !await pathExists(targetLocalState)) {
      const tmpLocalState = targetLocalState + '.migrating';
      try {
        await cp(legacyLocalState, tmpLocalState, { force: true, preserveTimestamps: true });
        await rename(tmpLocalState, targetLocalState);
      } finally {
        await rm(tmpLocalState, { force: true }).catch(() => {});
      }
    }
    const receipt: MigrationReceipt = {
      version: 1,
      spaceKey,
      partitionName,
      kind: 'migrated',
      migratedAt: new Date().toISOString(),
      copiedFiles
    };
    await writeReceiptAtomic(receiptPath, receipt);
    return receipt;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
