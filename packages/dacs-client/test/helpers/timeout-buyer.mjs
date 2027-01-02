import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { openBuyerTalkStore } from '../../src/host/buyer-talk-store.mjs';
import { createSqlitePurchaseStore } from '../../src/seams/purchase-store-not-wired.mjs';
import { createProvenUnpaid, savedNoDeal, savedUnpaid } from '../../src/dacs/unpaid-closing.mjs';
import { buyerTalkService } from '../../src/dacs/rfq-adoption.mjs';

export function buyer(db, { accountId, buyer, now, journal, sleep, ready }) {
  db.exec('PRAGMA synchronous=EXTRA');
  const store = createSqlitePurchaseStore();
  const records = openBuyerTalkStore({ db, store, accountId, buyer, stopped: () => false });
  const get = (account, id) => {
    const row = db.prepare('SELECT * FROM operations WHERE account_id = ? AND id = ?').get(account, id);
    return { ...row, accountId: account, terms: JSON.parse(row.terms), state: JSON.parse(row.state) };
  };
  const host = { accountId, buyer, store: records, clock: { read: now }, savedJob: records.savedJob,
    pendingTalks: () => records.pendingTalks().map(item => get(accountId, item.operation_id)),
    async withSavedJob(id, run) {
      await ready?.();
      return records.withJobLock(id, run);
    } };
  const unpaid = { get, transaction: run => store.transaction(db, run),
    provenUnpaid: createProvenUnpaid({ db, journal, claimsKey: () => 'claims', now }),
    noDeal: (row, lifecycle) => savedNoDeal(row, savedUnpaid(db, row.id), lifecycle) };
  return buyerTalkService({ host, unpaid, sleep,
    cancel({ operationId }) {
      db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(operationId);
      db.exec('UPDATE budget SET held = held - 1, cancellations = cancellations + 1');
    } });
}

// Both processes have read the pending purchase before either is allowed to recover it.
if (process.send) {
  const [path, accountId, claim, at] = process.argv.slice(2);
  const db = new DatabaseSync(path, { timeout: 5000 });
  const sleeps = [];
  const service = buyer(db, { accountId, buyer: claim, now: () => Number(at), journal: { entriesSync: () => [] },
    sleep: ms => { sleeps.push(ms); return new Promise(() => {}); },
    async ready() {
      const go = once(process, 'message');
      process.send('ready');
      await go;
      setImmediate(async () => {
        await service.close();
        db.close();
        process.send(sleeps);
        process.disconnect();
      });
    } });
}
