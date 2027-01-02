// The proof, read again from the chain, that one kept signed CREATE can never run. A replacement is prepared and signed only right after
// it. It is about that exact hash; the account number is no part of it. It reads through the wallet's source, and saves only checked blocks. It sends nothing.
import { canonicalize, demosTransactionContentMatches, sha256Hex } from '@kynesyslabs/dacs';
import { deliverySweep } from './delivery-sweep.mjs';
import { resolveWithDeadline } from '../util/bounded-resolution.mjs';
import { canReclose, closingVersion, FATE_UNPROVEN, onStorageWriteChain, proveNeverExecuted, rpcEnvelope, savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { isReleasedRow } from './wallet-lane-hold.mjs';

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
  let build = row?.closing?.build;
  if (!savedWindowBuild(build)) {
    throw Object.assign(new Error(`No last block is known for CREATE ${hash}. Keep the data directory and look up this hash. The closing block needs a qualified build.`), { code: 'indeterminate' });
  }
  const reads = (proofSignal) => ({
    endpoint: pins.endpoint, checkRoute: source.checkRoute,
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
    await source.checkRoute();
    // Keep the proven transport end intact. A new mark grants no release or scan credit.
    const key = 'dacs/create-closing/v1/' + hash, released = isReleasedRow(row);
    const scope = JSON.stringify([pins.network, pins.chainIdentity, address, hash, row.storageWriteReferenceBlock, row.closing]);
    const saved = released ? await source.journal.get(key) : undefined;
    let block = row.closing.block;
    if (saved !== undefined) {
      if (saved.scope !== scope || !savedWindowBuild(saved.build) || !Number.isSafeInteger(saved.block.number)
          || saved.block.number < block.number || typeof saved.block.hash !== 'string' || !/^[0-9a-f]{64}$/.test(saved.block.hash)) throw new Error('invalid CREATE closing mark');
      ({ block, build } = saved);
    }
    const next = await resolveWithDeadline(async ({ signal }) => {
      const proof = reads(signal);
      if (released) {
        const node = async (message, data = {}) => {
          const reply = await source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
          if (!rpcEnvelope(reply, 200, extra => extra === null || extra === '')) throw new Error('invalid closing reply');
          if (message === 'getNetworkInfo' && await source.checkRoute(reply.response, signal) !== connection) throw new Error('the CREATE connection changed');
          return reply.response;
        };
        const connection = await proof.connection(), live = closingVersion(await node('getNetworkInfo'));
        if (canReclose(build, live)) {
          const number = await node('getLastBlockNumber');
          if (!Number.isSafeInteger(number) || number < block.number) throw new Error('head below the CREATE close');
          const head = await node('getBlockByNumber', { blockNumber: number });
          if (head?.number !== number || head.status !== 'confirmed' || typeof head.hash !== 'string' || !/^[0-9a-f]{64}$/.test(head.hash) || !onStorageWriteChain(head, pins)
              || closingVersion(await node('getNetworkInfo')) !== live || await proof.connection() !== connection) throw new Error('unconfirmed CREATE close');
          return { scope, build: live, block: { number, hash: head.hash } };
        }
        if (live !== build) throw new Error('the closing build changed');
      }
      await proveNeverExecuted({
        sellerWrite: true, hash, nonce: content.nonce, signedReference: content.reference_block ?? null, referenceBlock: row.storageWriteReferenceBlock,
        closingBlock: block, address, pins, reads: proof, signal, progressJournal: source.journal,
      });
    }, { timeoutMs: 30_000 });
    await source.checkRoute();
    if (!next) return;
    await source.journal.compareAndPut(key, saved, next);
    throw new Error('the new CREATE closing block needs its whole window');
  } catch (cause) {
    if (String(cause?.code).startsWith('journal')) throw cause;
    const missing = String(cause?.cause?.message ?? cause?.message ?? cause).slice(0, 200);
    if (cause?.code === FATE_UNPROVEN && missing.includes('no qualified build evidence')) {
      throw Object.assign(new Error(`No last block is known for CREATE ${hash}. Keep the data directory and look up this hash until a qualified build can prove the end.`, { cause }), { code: 'indeterminate' });
    }
    throw Object.assign(new Error(`the chain does not prove that the CREATE ${hash} can never run (${missing}); it stays held and nothing was signed`, { cause }), { code: 'indeterminate' });
  }
}
