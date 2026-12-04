// Unshipped child of status-lock-holder.mjs: `node status-lock-holder-child.mjs <data directory>`. It takes the seller state lock
// as start's host does, reports `{ outcome: 'taken', pid, leaseId }` over IPC and holds the lock. On the message 'release' it
// releases the lock, reports `{ outcome: 'released' }` and exits 0. A refused lock reports its reason and exits 1.
import { PROCESS_LEASE_ID } from '../../src/dacs/process-lease.mjs';
import { acquireSellerStateLock } from '../../src/devnet-demo/seller-state-lock.mjs';

const [dataDirectory] = process.argv.slice(2);
let handle;
try { handle = await acquireSellerStateLock(dataDirectory); } catch (error) {
  process.send({ outcome: error.reason ?? error.code ?? 'failed' }, () => process.exit(1));
}
if (handle !== undefined) {
  process.on('message', (message) => {
    if (message !== 'release') return;
    handle.release();
    process.send({ outcome: 'released' }, () => process.exit(0));
  });
  process.send({ outcome: 'taken', pid: process.pid, leaseId: PROCESS_LEASE_ID });
}
