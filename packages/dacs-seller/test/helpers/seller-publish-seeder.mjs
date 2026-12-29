// Unshipped test helper: a seller CREATE left pending on the real session. It is published through the port's own anchor
// with no resend check, the node accepts its broadcast without applying it, and every later readback of its hash reads it as
// not yet known, so the anchor's one resend of it stays unspent.
import assert from 'node:assert/strict';
import { jsonResponse } from './seller-node-wallet-world.mjs';

// A seeded publish answers well within this many milliseconds: the first status read after the broadcast fails at once, so
// the transport's inclusion poll ends without waiting.
const SEED_DEADLINE_MS = 5_000;
// The first status read of the seeded hash: a node error, which ends the inclusion poll at once.
const UNAVAILABLE = Object.freeze({ result: 503, response: 'TEST-unavailable', require_reply: false, extra: null });
// Every later status read: the envelope a node gives for a transaction it does not know yet, which reads back as pending.
const NOT_YET_KNOWN = Object.freeze({ result: 200, response: { state: 'unknown' }, require_reply: false, extra: '' });
// A transaction read of the seeded hash: the node's not-found answer.
const NOT_FOUND = Object.freeze({ result: 400, response: 'error', require_reply: false, extra: null });
// The numeric block-0 read the recovery's binder makes, which takes only the exact identity envelope (`extra: ''`).
const identityBlock = (chainIdentity) => ({ result: 200, response: { number: 0, status: 'confirmed', hash: chainIdentity }, require_reply: false, extra: '' });

const callOf = (row) => row.body?.params?.[0];

/**
 * Publishes `input` (`{ logicalAddress, artifact, artifactKind }`) through `world.port.artifactAnchor` with no `authorize`, so
 * the anchor's read of it is passive, over a node reply installed in front of `world.node.reply`. The reply accepts the next
 * broadcast without applying it, answers the first status read of its hash with a node error and every later one as not yet
 * known, answers a transaction read of the hash as not found, and passes every other request to the reply before it; it stays
 * installed. Once the publish is done it also answers the numeric block-0 identity read in the exact envelope the recovery's
 * binder requires, so the one resend can run. Checks the seeding: one transmission within 5,000 ms whose first status read got the error, the anchor's intent
 * `issued` with the hash, the transport's row `broadcast-accepted` with an accepted storage-write submission and no resend, the
 * account nonce one below the CREATE's, and no recovery row. Needs `world.session` (set by `world.finalize()`).
 * Resolves `{ hash, logicalAddress }`.
 */
export async function seedPendingCreate(world, input) {
  const { node, session } = world, previous = node.reply;
  let hash = null, statusReads = 0, firstStatus = null, seeded = false;
  const chainIdentity = world.stages.binding.profile.chainIdentity;
  node.reply = (row) => {
    const call = callOf(row);
    if (seeded && call?.message === 'getBlockByNumber' && call.data?.blockNumber === 0) return jsonResponse(identityBlock(chainIdentity));
    if (call?.extra === 'broadcastTx' && hash === null) {
      hash = call.data.response.data.transaction.hash;
      return jsonResponse({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } });
    }
    if (hash !== null && call?.data?.hash === hash && call.message === 'getTransactionStatus') {
      const answer = statusReads++ === 0 ? UNAVAILABLE : NOT_YET_KNOWN;
      firstStatus ??= answer;
      return jsonResponse(answer);
    }
    if (hash !== null && call?.data?.hash === hash && call.message === 'getTxByHash') return jsonResponse(NOT_FOUND);
    return previous?.(row);
  };
  const broadcasts = node.broadcasts.length, started = performance.now();
  await world.port.artifactAnchor.publish({ ...input, authorizeSigning: () => true, operationClass: 'job-create', currentAuthorization: () => true });
  const elapsed = performance.now() - started;
  seeded = true;

  assert.equal(node.broadcasts.length - broadcasts, 1, 'the seeded CREATE was transmitted once');
  assert.ok(elapsed < SEED_DEADLINE_MS, `the seeding took ${elapsed} ms`);
  assert.equal(firstStatus, UNAVAILABLE, 'the first status read after the broadcast got the node error');
  const intents = [...await session.artifactJournal.entries()].map(([, row]) => row).filter((row) => row?.input?.logicalAddress === input.logicalAddress);
  assert.deepEqual(intents.map(({ stage, hash: issued }) => ({ stage, hash: issued })), [{ stage: 'issued', hash }], 'the anchor\'s intent is issued with the hash');
  const row = await session.transport.journal.get(`devnet/native-transfer/${hash}`);
  assert.deepEqual({ stage: row?.stage, submission: row?.storageWriteSubmission, resends: row?.storageWriteResends ?? 0, tries: row?.storageWriteTries?.count },
    { stage: 'broadcast-accepted', submission: 'accepted', resends: 0, tries: 0 }, 'the transport kept the accepted submission');
  assert.ok(Object.hasOwn(row, 'storageWriteSubmissionProfile') && Object.hasOwn(row, 'storageWriteGas'), 'the row keeps the submission profile and gas');
  assert.equal(node.nonce, row.signedTransaction.content.nonce - 1, 'the broadcast was not applied');
  assert.equal(await session.artifactJournal.get(`demo/recovery/${hash}`), undefined, 'no recovery row');
  await makeResendDue(session, hash);
  await mirrorSeededTry(session, hash);
  return { hash, logicalAddress: input.logicalAddress };
}

/** Saves the last send or try of the CREATE `hash` as one long ago, so its same bytes may go out again now; its count stays. */
export async function makeResendDue(session, hash) {
  const key = `devnet/native-transfer/${hash}`, { journal } = session.transport, row = await journal.get(key);
  assert.ok(Number.isSafeInteger(row?.storageWriteTries?.count), 'the transport counts the tries of this CREATE');
  await journal.put(key, { ...row, storageWriteTries: { ...row.storageWriteTries, lastAt: 0 } });
}

/** Mirror a fixture edit to the per-hash row in the wallet lane, as the transport does when it records a try. */
export async function mirrorSeededTry(session, hash) {
  const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
  const { journal, pins } = session.transport, lane = nativeWalletLaneKey(pins, session.address);
  const row = await journal.get(`devnet/native-transfer/${hash}`), current = await journal.get(lane);
  assert.equal(current.hash, hash);
  assert.deepEqual(current.signedTransaction, row.signedTransaction);
  assert.equal(current.storageWriteResends, row.storageWriteResends);
  await journal.put(lane, row);
}
