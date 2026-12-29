// The proof, read again from the chain, that one kept signed CREATE can never run. A replacement is prepared and signed only right after
// it. It is about that exact hash; the account number is no part of it. It reads through the wallet's source, and saves only checked blocks. It sends nothing.
import { canonicalize, demosTransactionContentMatches, sha256Hex } from '@kynesyslabs/dacs';
import { deliverySweep } from './delivery-sweep.mjs';
import { resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { closingVersion, FATE_UNPROVEN, proveNeverExecuted, windowVersion } from '@kynesyslabs/dacs/substrate';

// Whether the node's failed `record` is of the `signed` bytes. The node may leave out the network and the chain identity the CREATE was
// signed with, both together, and the reference block; what it does name must be the signed value.
function recordOf(record, signed, pins) {
  const { content, hash, signature } = signed, served = record.content;
  if (served === null || typeof served !== 'object' || canonicalize(record.signature ?? null) !== canonicalize(signature)) return false;
  const bound = content.network === pins.network && content.chainIdentity === pins.chainIdentity
    && !Object.hasOwn(served, 'network') && !Object.hasOwn(served, 'chainIdentity');
  return demosTransactionContentMatches(content, { reference_block: content.reference_block, ...served,
    ...(bound ? { network: content.network, chainIdentity: content.chainIdentity } : {}) }, hash);
}

/**
 * Resolves when the chain proves that the CREATE `signed` of the wallet `address` can never run, counted from the closing block of its
 * transport `row`. Rejects `indeterminate` with what is missing otherwise, also for a row without a closing block and a failed read, and
 * with a journal's own error.
 */
export async function proveCreateEnded({ source, row, signed, address }) {
  const { hash, content } = signed, { pins } = source;
  const build = row?.closing?.build;
  if (!windowVersion(build)) {
    throw Object.assign(new Error(`No last block is known for CREATE ${hash}. Keep the data directory and look up this hash. The closing block needs a qualified build.`), { code: 'indeterminate' });
  }
  const reads = (proofSignal) => ({
    call: async (message, data, signal) => {
      const answer = await source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
      if (message === 'getNetworkInfo' && closingVersion(answer?.response) !== build) throw new Error('the closing build changed');
      return answer;
    },
    connection: async () => {
      const connectionId = (await source.observeBinding({ signal: proofSignal }))?.connectionId;
      if (typeof connectionId !== 'string' || connectionId === '') throw new Error('the node connection is not identified');
      return connectionId;
    },
    failedMatches: (record) => !deliverySweep.active() && recordOf(record, signed, pins),
  });
  try {
    if (row.hash !== hash || sha256Hex(JSON.stringify(content)) !== hash) throw new Error('the retained CREATE hash differs');
    // Both binding reads and the full window share one deadline under the publication locks.
    await resolveWithDeadline(({ signal }) => proveNeverExecuted({
      sellerWrite: true, hash, nonce: content.nonce, signedReference: content.reference_block ?? null, referenceBlock: row.storageWriteReferenceBlock,
      closingBlock: row.closing.block, address, pins, reads: reads(signal), signal, progressJournal: source.journal,
    }), { timeoutMs: 30_000 });
  } catch (cause) {
    if (String(cause?.code).startsWith('journal')) throw cause;
    const missing = String(cause?.cause?.message ?? cause?.message ?? cause).slice(0, 200);
    if (cause?.code === FATE_UNPROVEN && missing.includes('no qualified build evidence')) {
      throw Object.assign(new Error(`No last block is known for CREATE ${hash}. Keep the data directory and look up this hash until a qualified build can prove the end.`, { cause }), { code: 'indeterminate' });
    }
    throw Object.assign(new Error(`the chain does not prove that the CREATE ${hash} can never run (${missing}); it stays held and nothing was signed`, { cause }), { code: 'indeterminate' });
  }
}
