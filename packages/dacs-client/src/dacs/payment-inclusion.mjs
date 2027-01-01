import { paymentProgressStatus } from '@kynesyslabs/dacs/evidence';
import { isRecord } from './chain.mjs';

export const PROOF_START_UNKNOWN = 'This program has no checked block of the network yet, so nothing can be handed out. This purchase stays open until its deadline.';
export const EARLIER_PAYMENT_OPEN = "An earlier payment of this wallet is still being checked, so it can't start or pay another purchase yet. This call sent no payment. Don't pay the earlier purchase again. You can ask again in a few minutes.";
export const PAYMENT_NODE_ONLY = "One node has shown your payment. This program hasn't found it in the signed blocks yet. A delivery that is still due can be fetched once the payment is found there. Don't pay again.";
export const ONE_NODE = 'one-node';

const hash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const knownBlock = (block) => isRecord(block) && Number.isSafeInteger(block.height) && block.height >= 0 && hash(block.hash);
// A bare checkpoint can start a core walk, but is not a saved payment record.
export const validStart = (start, chain = start) => hash(start?.genesisHash)
  && Object.hasOwn(start, 'refreshBlocks') && Object.hasOwn(start, 'digest')
  && paymentProgressStatus(chain, start) === 'whole';

export function readProofStart(checks) {
  try {
    const start = checks.proofStart();
    return validStart(start) ? start : null;
  } catch { return null; }
}

// Absence alone selects the one-node rule. An unreadable member still requires proof.
export function handoffStart(history) {
  const event = history.find((e) => e?.type === 'payment_handoff' && e.data != null && Object.hasOwn(e.data, 'proofStart'));
  if (!event) return ONE_NODE;
  return validStart(event.data.proofStart) ? event.data.proofStart : null;
}

export function lacksProof(operation, txHash, history) {
  return operation?.status === 'settled_verified' && handoffStart(history) !== ONE_NODE
    && !(hash(txHash) && history.some((e) => e?.type === 'payment_in_signed_block' && e.data?.txHash === txHash));
}

// Called after the payment itself has passed the release decision's shape checks.
export function paymentRelease(payment, executedTx, seen, inclusion) {
  const listed = isRecord(inclusion) && inclusion.state === 'listed' && inclusion.txHash === payment.txHash
    && knownBlock(inclusion.block) && inclusion.block.height === executedTx?.blockNumber;
  const basis = inclusion === ONE_NODE ? ONE_NODE : listed ? 'signed-block' : null;
  return seen === true && basis !== null
    ? Object.freeze({ release: 'executed', purchaseOutcome: 'paid', basis, txHash: payment.txHash, blockNumber: executedTx.blockNumber })
    : Object.freeze({ release: 'locked', reason: 'not-proven', seen: seen === true });
}

// The wallet reader belongs to the chain instance. A service without that reader can only retain the observation.
const readers = new WeakMap();
export function bindPaymentReader(chain, read) {
  readers.set(chain, read);
}

export const paymentReader = chain => readers.get(chain);

// Keep the same node answers for the observation and the final decision.
export function paymentReading({ payment, executedTx, executedBlock, history }, evaluateWalletRelease) {
  const decide = (inclusion) => evaluateWalletRelease({ payment, executedTx, executedBlock, inclusion });
  if (handoffStart(history) === ONE_NODE) return decide(ONE_NODE);
  return { ...decide(), blockNumber: executedTx?.blockNumber, decide };
}
