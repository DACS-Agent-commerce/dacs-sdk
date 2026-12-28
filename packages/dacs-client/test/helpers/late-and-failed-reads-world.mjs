// The paid delegated buyer world with the buyer's own node reads under the test's control. The purchase service, its store, the
// seller host and both signers are the real ones; only the scripted node's answers to the buyer are failed, paused or replaced.
import { logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';

// Seller source loads after the kit guard fixture; the readback seam and the admission double load before any client source.
await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
await import('./delegated-commitment-readback.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./delegated-buyer-world.mjs');

const nodeAnswer = (response) => new Response(JSON.stringify({ result: 200, response }), { status: 200, headers: { 'content-type': 'application/json' } });

const noProgram = () => new Response(JSON.stringify({ success: false }), { status: 404, headers: { 'content-type': 'application/json' } });

/**
 * The three ways a record does not read back, each for its look-up by name and for the read at its own address (`atAddress`): the
 * chain does not have it, the node is out of order, or the connection fails.
 */
export const FAILED_READS = Object.freeze({
  'is not found': (_read, atAddress) => (atAddress ? noProgram() : nodeAnswer([])),
  'is not readable': () => new Response('{}', { status: 503 }),
  'cannot be asked for': () => { throw new TypeError('TEST fetch failed'); },
});

/** The answers of a chain that has only the program at `storageAddress` under this name. */
const onlyProgram = (storageAddress) => async (read, atAddress) => {
  const answered = await read();
  if (atAddress) return atAddress === storageAddress ? answered : noProgram();
  const { response } = await answered.json();
  return nodeAnswer(response.filter((row) => row.storageAddress === storageAddress));
};

/** A gate: `reached` resolves once `wait()` is called, which then waits for `release(value)`. */
export function gate() {
  const arrived = Promise.withResolvers();
  const released = Promise.withResolvers();
  const wait = () => {
    arrived.resolve();
    return released.promise;
  };
  return { reached: arrived.promise, release: released.resolve, wait };
}

/**
 * Takes over the buyer's reads of a record by its logical address, not the seller's: the look-up of its name and the read of the
 * program at its own address. `answer(address, how)` answers each with `how(read, atAddress)` until `heal()`; `hold(address)` pauses
 * the next one until `release(how)`, or ends it with the node's answer without `how`.
 */
function buyerReads(node) {
  const read = node.fetchImpl;
  const answers = new Map();
  node.fetchImpl = async (url, init) => {
    const call = init?.method === 'POST' ? JSON.parse(init.body).params?.[0] : undefined;
    const atAddress = init?.method === 'POST' ? undefined : /^\/storage-program\/(stor-[0-9a-f]{40})$/.exec(new URL(url).pathname)?.[1];
    const name = atAddress ? node.retain().programs.find(([address]) => address === atAddress)?.[1].programName
      : call?.message === 'searchStoragePrograms' ? call.data.query : undefined;
    const how = answers.get(name);
    return how ? how(() => read(url, init), atAddress) : read(url, init);
  };
  const answer = (address, how) => answers.set(logicalToStorageProgramName(address), how);
  const hold = (address) => {
    const held = gate();
    answer(address, async (own, atAddress) => {
      answers.delete(logicalToStorageProgramName(address));
      const how = await held.wait();
      return how ? how(own, atAddress) : own();
    });
    return held;
  };
  return { answer, hold, heal: () => answers.clear() };
}

/**
 * The world `w`, its buyer `reads` and `payments()`, the buyer's transfers on the node; `next()` plans one more purchase of it.
 * `signAnother(address, key, change)` returns the `signed` CREATE of a changed copy of the record at `address` by the same writer;
 * `replace` also puts it on the node in place of the first one for the buyer's reads, until `undo()`.
 */
export async function readsWorld(t, options = {}) {
  const w = await delegatedBuyerWorld(t, { paid: true, ...options });
  const { node, buyerKey } = w.native;
  const reads = buyerReads(node);
  const signAnother = (address, key, change) => {
    const { pins, transportBinding } = w.chainSource;
    const [ownAddress, own] = node.retain().programs.find(([, program]) => program.metadata.logicalAddress === address);
    const { deliveryBinding, artifactKind } = own.metadata;
    const { content } = node.create(key, { logicalAddress: address, artifact: change(own.data), artifactKind }, { ...pins, transportBinding });
    if (deliveryBinding) {
      content.data[1].metadata.deliveryBinding = structuredClone(deliveryBinding);
      content.gcr_edits[1].context.data = structuredClone({ variables: content.data[1], metadata: content.data[1].metadata });
    }
    const hash = sha256Hex(JSON.stringify(content));
    return { ownAddress, signed: { hash, content, signature: { type: 'ed25519', data: key.signWallet(hash) } } };
  };
  const replace = (address, key, change) => {
    const { ownAddress, signed } = signAnother(address, key, change);
    node.apply(signed);
    reads.answer(address, onlyProgram(signed.content.to));
    return { signed, undo: () => reads.answer(address, onlyProgram(ownAddress)) };
  };
  const next = async () => {
    const { p } = await plannedPurchase(w);
    const stored = () => w.stored(p.id);
    const events = () => w.events(p.id);
    const recheck = () => p.call('protocolRecheck');
    const submit = () => p.call('agreementSubmit', { agreementSignature: w.walletSign(stored().state.protocol.planned.agreementMessage) });
    const challenge = () => p.call('issueApprovalChallenge', { address: w.address });
    const approve = ({ challengeId, message }) => p.call('approve', { challengeId, signature: buyerKey.signWallet(message) });
    const report = () => p.call('reportWalletResult', { txHash: w.buyerPays(p) });
    return { p, stored, events, recheck, submit, challenge, approve, report };
  };
  return { w, reads, signAnother, replace, next, payments: () => node.blockHeight() - node.applied.length };
}
