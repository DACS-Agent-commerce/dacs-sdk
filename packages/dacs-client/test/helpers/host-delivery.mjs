// A host's own record of the Agreement request it holds for a page, in the purchase's database: one row per purchase, `issued` once
// saved and `claimed` once handed out. Saving and handing out each run in one transaction that refuses a purchase that has ended.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { transaction } from './purchase-integrity-database.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';

// The server that holds the request can read the journal but cannot sign or send.
export async function keylessSource(journal) {
  const { createKeylessPurchaseSource } = await import('../../src/wallet/keyless-purchase-source.mjs');
  const { binding, currentLocal } = await bindFixture();
  const offline = () => { throw new Error('retirement reached the node'); };
  const owner = { currentLocal, acquireConnectionFence: offline, getContext: offline, fetchImpl: offline };
  const { sourceCapability } = await createKeylessPurchaseSource({ admission: { binding, currentLocal }, owner, journal, stopped: () => false, feeCeilingOs: '1' });
  return sourceCapability;
}

const refuse = code => { throw Object.assign(new Error(code), { code }); };

export function hostDelivery({ db }) {
  db.exec('CREATE TABLE IF NOT EXISTS agreement_delivery (operation_id TEXT PRIMARY KEY, state TEXT NOT NULL, request_hash TEXT NOT NULL, request TEXT NOT NULL)');
  const saved = id => db.prepare('SELECT * FROM agreement_delivery WHERE operation_id = ?').get(id);
  function openPurchaseId(purchase) {
    if (purchase?.status !== 'agreement_pending') refuse('purchase_ended');
    return purchase.id;
  }
  return {
    /** Saves the object the wallet's request() receives. The hash is written out here, so a fault in the client's own hash function shows. */
    save: request => transaction(db, () => {
      const id = openPurchaseId(db.prepare("SELECT id, status FROM operations WHERE json_extract(terms, '$.protocol.jobId') = ?").get(request.params[0].jobId));
      db.prepare('INSERT INTO agreement_delivery VALUES (?, ?, ?, ?)').run(id, 'issued', sha256Hex(canonicalize(request.params[0])), canonicalize(request));
    }),
    /** Hands the request out once: the only way it leaves the host. */
    fetch: id => transaction(db, () => {
      openPurchaseId(db.prepare('SELECT id, status FROM operations WHERE id = ?').get(id));
      const { changes } = db.prepare("UPDATE agreement_delivery SET state = 'claimed' WHERE operation_id = ? AND state = 'issued'").run(id);
      if (changes !== 1) refuse('request_unavailable');
      return JSON.parse(saved(id).request);
    }),
    /** The answer a host gives the client as `readAgreementDelivery`. */
    read({ operationId }) {
      const row = saved(operationId);
      return { operationId, complete: true, delivery: row ? { state: row.state, requestHash: row.request_hash } : null };
    },
  };
}
