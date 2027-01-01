import assert from 'node:assert/strict';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { completeWireEffect, DACS_SELLER_HTTP_PATHS, inspectWireOperation } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../../dist/wire/journal.js';
import { finish } from '../../../dacs-client/test/helpers/purchase-start-delivery.mjs';
import { seller } from './protocol-fixture.mjs';
import { hasEveryPaymentRecord } from '../../src/dacs/payment-phase.mjs';

export const deliveryPin = { listingId: 'TEST', version: 1, contentHash: contentHash({ test: 'listing' }) };

// Keep the signed seller record, settlement, consumed permit and journal answer together across restart.
export async function saveDelivery(root, durable, journal, jobId, txHash = contentHash({ jobId })) {
  const target = { jobId, seller: seller.claim, path: DACS_SELLER_HTTP_PATHS.payments };
  const effect = reserveEffect(journalStore(journal), { ...target, key: contentHash({ jobId, txHash }),
    binding: contentHash(target), requestHash: contentHash({ ...target, txHash }) });
  const claim = await durable.withJob(jobId, () => {
    const bytes = Buffer.from('TEST-proposal-' + jobId), key = 'signature:' + sha256Hex(bytes);
    durable.signOnce(key, bytes, seller.signBytes);
    return finish(root, durable, jobId, key, 'finish', undefined, {
      txHash, publish: outcome => completeWireEffect(journal, effect, outcome),
    });
  });
  assert.equal(hasEveryPaymentRecord(durable.loadSession(jobId)), true);
  assert.deepEqual(durable.keptSettlementClaim(claim.settlementId), claim);
  const view = inspectWireOperation(journal, target);
  assert.equal(view.state, 'completed');
  assert.equal(JSON.parse(view.outcome.text).settlementId, claim.settlementId);
  return claim;
}
