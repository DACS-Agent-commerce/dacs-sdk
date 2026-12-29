import { contentHash } from '@kynesyslabs/dacs';
import { deliverySweep } from '../devnet-demo/delivery-sweep.mjs';
import { isProvenUnsignedAbsence } from './native-dem-delivery-consumer.mjs';

// The saved evidence must match the delivery. Each earlier signature needs
// its own window proof. An unsigned first write needs the journal check.
export async function unsignedDeliveryEvidence(session, work, address, read, unsignedCreate) {
  const saved = session.deliveryEvidenceWork, ready = session.deliveryReady;
  return work.deliveryEvidenceRecord === 1 && saved.receipt === undefined && saved.address === address &&
    Boolean(ready?.evidence) && saved.evidenceHash === ready.evidenceHash && contentHash(ready.evidence) === ready.evidenceHash &&
    (deliverySweep.proven(read, address, ready.evidenceHash) ||
      (isProvenUnsignedAbsence(read) && await unsignedCreate(address, 'SettlementEvidence')));
}
