import { evaluateWalletRelease } from './wallet-release-decision.mjs';
import { bindPaymentReader, handoffStart, paymentReading } from './payment-inclusion.mjs';

// Keep proof provenance local to this host, including its release and result activation height.
export function bindBuyerPayments(chain, checks, node, accountId, { chainIdentity, network }) {
  const verified = new WeakSet();
  bindPaymentReader(chain, async ({ operation, payment, history, signal }) => {
    const terms = operation?.terms;
    if (operation?.status !== 'settled_verified' || operation.accountId !== accountId
      || terms?.protocol?.partyCheck !== 'two-sided' || terms.network !== network
      || terms.domain?.chainIdentity !== chainIdentity || handoffStart(history)?.genesisHash !== chainIdentity) return null;
    const { executedTx, executedBlock } = await readWalletRelease(payment, (method, data) => node(method, data, signal));
    return paymentReading({ payment, history, executedTx, executedBlock }, input => evaluateWalletRelease(input, verified));
  });
  return Object.freeze({ ...checks, async provePayment(request) {
    const proof = await checks.provePayment(request);
    if (proof.state === 'listed') {
      Object.freeze(proof.block);
      verified.add(Object.freeze(proof));
    }
    return proof;
  } });
}

/** Read the payment and its block from one bound node. Reuse a transaction read in this same check. */
export async function readWalletRelease(payment, node, transaction, history) {
  const read = async (method, data) => {
    try {
      return await node(method, data) ?? null;
    } catch {
      return null;
    }
  };
  const initial = evaluateWalletRelease({ payment });
  if (initial.reason === 'payment-malformed') return { decision: initial, executedTx: null, executedBlock: null };
  const executedTx = transaction === undefined ? await read('getTxByHash', { hash: payment.txHash }) : transaction;
  const blockNumber = executedTx?.blockNumber;
  const executedBlock = executedTx?.hash === payment.txHash && Number.isSafeInteger(blockNumber) && blockNumber >= 0
    ? await read('getBlockByNumber', { blockNumber }) : null;
  const decision = history === undefined ? evaluateWalletRelease({ payment, executedTx, executedBlock })
    : paymentReading({ payment, executedTx, executedBlock, history }, evaluateWalletRelease);
  return { decision, executedTx, executedBlock };
}
