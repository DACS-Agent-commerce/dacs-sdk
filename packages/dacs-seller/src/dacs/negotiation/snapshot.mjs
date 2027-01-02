import { createHmac, timingSafeEqual } from 'node:crypto';
import { constants, lstat, open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { canonicalize, durableRfqLifecycleRecordViolation } from '@kynesyslabs/dacs';
import { isPrivateDirectory } from '../../private-directory.mjs';

// Passive reads must never reclaim a temporary link or prepare a store directory.
export async function snapshotFile(path, encoding = 'utf8', maxBytes = 16 * 1024 * 1024) {
  if (!isPrivateDirectory(dirname(path))) throw new Error('store');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 ||
        stat.nlink !== 1 || stat.size > maxBytes) throw new Error('store');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(bytes, offset, Math.min(65536, stat.size - offset));
      if (!bytesRead) throw new Error('store');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== stat.size) throw new Error('store');
    return bytes.toString(encoding);
  } finally { await handle.close(); }
}

// Authenticate the lifecycle store's v1 envelope before projecting the v2 record.
export async function savedLifecycle(directory, key, talk) {
  const dir = join(directory, 'lifecycle');
  try { await lstat(dir); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!isPrivateDirectory(dir)) throw new Error('store');
  const jobKeyHash = basename(directory);
  const text = await snapshotFile(join(dir, 'records', jobKeyHash + '.json'));
  const { record, mac } = JSON.parse(text);
  const body = { envelopeVersion: 1, role: 'seller', jobKeyHash, record };
  const expected = createHmac('sha256', key).update('dacs-rfq-lifecycle-local-store:v1:').update(canonicalize(body)).digest('hex');
  if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac) || text !== canonicalize({ ...body, mac }) || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected)) ||
      durableRfqLifecycleRecordViolation(record) !== null || record.jobId !== talk.jobId || record.role !== 'seller' ||
      record.session.buyer.primaryClaim !== talk.binding.buyer || record.session.seller.primaryClaim !== talk.binding.seller) {
    throw new Error('store');
  }
  return record;
}
