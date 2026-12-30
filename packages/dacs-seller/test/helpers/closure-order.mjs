import { dirname, join } from 'node:path';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { finish } from '../../../dacs-client/test/helpers/purchase-start-delivery.mjs';
import { createSellerDurableState } from '../../src/dacs/seller-durable-state.mjs';
import { buyer, seller } from './protocol-fixture.mjs';

export async function saveSellerOrder(path, request, stage) {
  const root = dirname(dirname(path)), { jobId } = request;
  const listingPin = { listingId: 'TEST', version: 1, contentHash: contentHash({ test: 'listing' }) };
  const order = { ...request, buyer: buyer.claim, seller: seller.claim, listingPin };
  const durable = await createSellerDurableState({ dir: join(root, 'seller'), listingPin,
    integritySigner: { claim: seller.claim, sign: seller.signBytes } });
  try {
    await durable.withJob(jobId, () => {
      if (stage === 'proposed') {
        durable.saveSession({ jobId, stage, buyerBundle: { presentedBy: order.buyer } });
        return;
      }
      const bytes = Buffer.from('TEST-proposal-' + jobId);
      const id = 'signature:' + sha256Hex(bytes);
      durable.signOnce(id, bytes, seller.signBytes);
      finish(root, durable, jobId, id, stage);
    });
    const [{ nativeEvidenceWork }] = durable.sessions();
    if (nativeEvidenceWork) order.agreementHash = nativeEvidenceWork.agreementHash;
    return { order, txHash: nativeEvidenceWork?.txHash };
  } finally { durable.close(); }
}
