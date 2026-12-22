// The paid delegated buyer world with the buyer's own node reads under the test's control. The purchase service, its store, the
// seller host and both signers are the real ones; only the scripted node's answers to the buyer are failed, paused or replaced.
import { logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';

// Seller source loads after the kit guard fixture; the readback seam and the admission double load before any client source.
await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
await import('./delegated-commitment-readback.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./delegated-buyer-world.mjs');

const nodeAnswer = (response) => new Response(JSON.stringify({ result: 200, response }), { status: 200, headers: { 'content-type': 'application/json' } });

/** The three ways a record does not read back: the node does not list it, the node is out of order, or the connection fails. */
export const FAILED_READS = Object.freeze({
  'is not found': () => nodeAnswer([]),
  'is not readable': () => new Response('{}', { status: 503 }),
  'cannot be asked for': () => { throw new TypeError('TEST fetch failed'); },
});

/** A look-up answer that lists only the program at `storageAddress`. */
const onlyProgram = (storageAddress) => async (read) => {
  const { response } = await (await read()).json();
  return nodeAnswer(response.filter((row) => row.storageAddress === storageAddress));
};

/** A gate: `reached` resolves once `wait()` is called, which then waits for `release(value)`. */
export function gate() {
  let arrive;
  let release;
  const reached = new Promise((resolve) => { arrive = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  const wait = () => {
    arrive();
    return released;
  };
  return { reached, release, wait };
}

/**
 * Takes over the buyer's look-up of a record by its logical address; the seller keeps reading the node itself. `answer(address, how)`
 * answers every look-up with `how(read)` until `heal()`. `hold(address)` pauses the next look-up only, until `release(how)`; without
 * a `how` the node's own answer ends it.
 */
function buyerReads(node) {
  const read = node.fetchImpl;
  const answers = new Map();
  node.fetchImpl = async (url, init) => {
    const call = init?.method === 'POST' ? JSON.parse(init.body).params?.[0] : undefined;
    const how = call?.message === 'searchStoragePrograms' ? answers.get(call.data.query) : undefined;
    return how ? how(() => read(url, init)) : read(url, init);
  };
  const answer = (address, how) => answers.set(logicalToStorageProgramName(address), how);
  const hold = (address) => {
    const held = gate();
    answer(address, async (own) => {
      answers.delete(logicalToStorageProgramName(address));
      const how = await held.wait();
      return how ? how(own) : own();
    });
    return held;
  };
  return { answer, hold, heal: () => answers.clear() };
}

/**
 * The world `w`, its buyer `reads` and `payments()`, the buyer's transfers on the node; `next()` plans one more purchase of it.
 * `replace(address, key, change)` puts another record, changed and signed by the same writer, in place of the one at `address` for
 * the buyer's reads, and returns its `signed` CREATE and `undo()`, after which they see only the first one.
 */
export async function readsWorld(t, options = {}) {
  const w = await delegatedBuyerWorld(t, { paid: true, ...options });
  const { node, buyerKey } = w.native;
  const reads = buyerReads(node);
  const replace = (address, key, change) => {
    const { pins, transportBinding } = w.chainSource;
    const [ownAddress, own] = node.retain().programs.find(([, program]) => program.metadata.logicalAddress === address);
    const { deliveryBinding, artifactKind } = own.metadata;
    const { content } = node.create(key, { logicalAddress: address, artifact: change(own.data), artifactKind }, { ...pins, transportBinding });
    if (deliveryBinding) {
      content.data[1].metadata.deliveryBinding = structuredClone(deliveryBinding);
      content.gcr_edits[1].context.data = structuredClone({ variables: content.data[1], metadata: content.data[1].metadata });
    }
    const hash = sha256Hex(JSON.stringify(content));
    const signed = { hash, content, signature: { type: 'ed25519', data: key.signWallet(hash) } };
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
  return { w, reads, replace, next, payments: () => node.blockHeight() - node.applied.length };
}
