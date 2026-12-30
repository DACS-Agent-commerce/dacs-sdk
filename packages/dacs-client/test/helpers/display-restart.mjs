import { writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const { createPublicPurchaseService } = await import('../../src/purchases.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');

const [, , file, id, proof] = process.argv;
const db = new DatabaseSync(file, { readOnly: true });
const store = createSqlitePurchaseStore();
const ops = createPurchaseOperations({ db, store, handoffSecret: 'fixture'.repeat(6), handoffTtlMs: 3600000 });
const account = 'local-buyer', operation = ops.get(account, id);
const service = createPublicPurchaseService({
  db, store, ops, config: {}, chain: {}, purposes: { APPROVE_PURCHASE: 'approve' },
  accounts: { listWallets: () => [{ address: operation.terms.buyer.wallet }] }, coordinates: { get: () => null },
  now: () => Date.parse(operation.expiresAt),
  purchaseChecks: { provenUnpaid: () => proof === 'true', credentialsOf: () => null },
});
writeSync(1, JSON.stringify(service.status(account, id, undefined, 'display')));
process.kill(process.pid, 'SIGKILL');
