// The listing recheck before the approval and before the payment is handed out: only a clear answer that the listing changed ends
// the purchase. Without a clear answer it is asked again, and then the purchase stays as it is. The purchase service, the listing
// verifier and its readers are the shipped ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { listingOnNode } = await import('./helpers/listing-on-node.mjs');
const { canonicalize, LISTING_SIZE_LIMIT_OCTETS } = await import('@kynesyslabs/dacs/listing/read-only');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');
const { OutboundError } = await import('../src/util/http.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const HOUR = 60 * 60 * 1000;

// A two-sided order: its mark is saved before its approval. The two helpers are loaded only for it.
async function twoSidedLaneWorld(t) {
  const { retainedLaneWorld: laneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
  const { timedLane } = await import('./helpers/two-sided-order.mjs');
  return timedLane(await laneWorld(t, standIns));
}

async function listedPurchase(t, { twoSided = false } = {}) {
  const w = twoSided ? await twoSidedLaneWorld(t) : await retainedLaneWorld(t, standIns), listed = listingOnNode(w.seller, NOW), purchase = await w.seedCommitted('TEST-recheck');
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.listing.contentHash', ?), state = json_set(state, '$.protocol.paymentRequest', ?) WHERE id = ?")
    .run(listed.contentHash, NO_PAYMENT_REQUEST, purchase.operationId);
  w.verifier.verify = listed.verify;
  const request = { operationId: purchase.operationId, token: purchase.token };
  const ask = () => w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  const approve = ({ challengeId, message }) => w.service.approve({ ...request, challengeId, signature: w.wallet.signHex(message) });
  return { w, ...listed, ask, approve, handOff: () => w.service.prepareHandoff(request), status: () => w.operation(purchase).status,
    endApproval: () => w.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(0).toISOString(), purchase.operationId),
    unpaid: () => assert.deepEqual([w.coordinates.get(purchase.operationId), w.sends()], [null, 0]) };
}
const code = (step) => step.then(() => null, (error) => error.code);

const NOT_FOUND = () => Response.json({}, { status: 404 });
const DOWN = () => { throw new TypeError('TEST node is down'); };
// What the node, the directory or the reader's clock says without showing that the listing changed.
const UNANSWERED = {
  'the node answers not found': ({ node }) => { node.answer = NOT_FOUND; },
  'the node is down': ({ node }) => { node.answer = DOWN; },
  'the node answers without the stored data': ({ node }) => { node.answer = () => Response.json({ success: true }); },
  'the node answers with empty data': ({ node, stored }) => { node.answer = stored({ data: {} }); },
  'the node answers with a part of the listing': ({ node, stored, listing }) => { node.answer = stored({ data: { ...listing, offering: {} } }); },
  'the node answers with an unsigned listing': ({ node, stored, listing }) => { node.answer = stored({ data: { ...listing, signature: undefined } }); },
  'the node names no owner': ({ node, stored }) => { node.answer = stored({ owner: undefined }); },
  'the node names an unreadable owner': ({ node, stored }) => { node.answer = stored({ owner: 'TEST-unreadable' }); },
  'the directory does not list it': ({ node }) => { node.listed = false; },
  'the directory entry is older than a day': ({ node }) => { node.now = NOW + 25 * HOUR; },
};
const recover = (node) => Object.assign(node, { answer: null, listed: true, now: NOW });

for (const [name, interrupt] of Object.entries(UNANSWERED)) {
  test(`${name}: before the approval nothing changes and the next try asks for it`, async (t) => {
    const p = await listedPurchase(t), before = p.w.rows();
    interrupt(p);
    assert.equal(await code(p.ask()), 'listing_recheck_unavailable');
    assert.equal(p.w.rows(), before);
    recover(p.node);
    assert.ok((await p.ask()).challengeId);
  });

  test(`${name}: at the handoff the purchase stays approved and the next try hands the payment out`, async (t) => {
    const p = await listedPurchase(t), challenge = await p.ask();
    interrupt(p);
    const { operation, payload, refused } = await p.approve(challenge);
    assert.deepEqual([operation.status, payload, refused], ['approved', null, 'listing_recheck_unavailable']);
    assert.equal(p.status(), 'approved');
    p.unpaid();
    recover(p.node);
    assert.ok((await p.handOff()).payload);
  });
}

for (const size of [LISTING_SIZE_LIMIT_OCTETS - 1, LISTING_SIZE_LIMIT_OCTETS + 1]) {
  for (const [name, damage] of [
    ['missing signer', ({ algorithm, value }) => ({ algorithm, value })],
    ['missing algorithm', ({ signer, value }) => ({ signer, value })],
    ['long ed25519 signature', ({ signer }) => ({ signer, algorithm: 'ed25519', value: Buffer.alloc(65).toString('base64url') })],
    ['long ecdsa-secp256k1 signature', ({ signer }) => ({ signer, algorithm: 'ecdsa-secp256k1', value: Buffer.alloc(73).toString('base64url') })],
    ['noncanonical signature text', (signature) => ({ ...signature, value: signature.value.slice(0, -1) + 'B' })],
  ]) {
    test(`a ${size}-byte Listing with a ${name} holds the handoff until a whole answer arrives`, async (t) => {
      // Only a two-sided order waits for a Listing whose signature cannot be read; an ordinary one ends, as in Phase 0.
      const p = await listedPurchase(t, { twoSided: true }), challenge = await p.ask();
      const { signature, ...body } = p.listing;
      body.extension = '';
      body.extension = 'x'.repeat(size - Buffer.byteLength(canonicalize(body)));
      assert.equal(Buffer.byteLength(canonicalize(body)), size);
      p.node.answer = p.stored({ data: { ...body, signature: damage(signature) } });
      const { operation, payload, refused } = await p.approve(challenge);
      assert.deepEqual([operation.status, payload, refused], ['approved', null, 'listing_recheck_unavailable']);
      assert.equal(p.status(), 'approved');
      p.unpaid();
      recover(p.node);
      assert.ok((await p.handOff()).payload);
      assert.equal(p.status(), 'payment_handoff');
      assert.equal((await p.handOff()).payload, null);
      assert.equal(p.w.sends(), 0);
    });
  }
}

test('one unanswered read is asked again within the same step, before the approval and at the handoff', async (t) => {
  const p = await listedPurchase(t);
  p.node.answers = [NOT_FOUND];
  const challenge = await p.ask();
  assert.equal(p.node.reads, 2);
  p.node.answers = [DOWN, NOT_FOUND];
  assert.ok((await p.approve(challenge)).payload);
  assert.equal(p.node.reads, 6);
});

for (const [when, answer] of [['is asked again', () => NOT_FOUND()], ['is read for the last time', (p) => p.stored()()]]) {
  test(`a host that stops while the listing ${when} asks for no approval and hands nothing out`, async (t) => {
    const early = await listedPurchase(t);
    early.node.answers = [() => { early.w.stop = true; return answer(early); }];
    assert.ok(await code(early.ask()));
    assert.equal(early.status(), 'awaiting_approval');
    const late = await listedPurchase(t), challenge = await late.ask();
    late.node.answers = [() => { late.w.stop = true; return answer(late); }];
    assert.ok(await code(late.approve(challenge)));
    assert.equal(late.status(), 'approved');
    late.unpaid();
  });
}

// The last reads before the approval is asked for and before the payment is handed out.
test('a host that stops while the seller commitment is read again asks for no approval and hands nothing out', async (t) => {
  const reader = standIns.commitmentReader, { readCommitment } = reader;
  t.after(() => { reader.readCommitment = readCommitment; });
  const stopping = (p) => async (...request) => { const answer = await readCommitment(...request); p.w.stop = true; return answer; };
  const early = await listedPurchase(t);
  reader.readCommitment = stopping(early);
  assert.equal(await code(early.ask()), 'writes_stopped');
  assert.equal(early.status(), 'awaiting_approval');
  reader.readCommitment = readCommitment;
  const late = await listedPurchase(t), challenge = await late.ask();
  reader.readCommitment = stopping(late);
  assert.equal(await code(late.approve(challenge)), 'writes_stopped');
  assert.equal(late.status(), 'approved');
  late.unpaid();
});

test('a host that stops while the wallet journal is read last hands nothing out', async (t) => {
  const p = await listedPurchase(t), challenge = await p.ask(), { getAddressNonce } = p.w.chain, { journal } = p.w.native, { get } = journal;
  let reads = 0;
  p.w.chain.getAddressNonce = async (address) => {
    journal.get = async (key) => { const entry = await get.call(journal, key); reads += 1; p.w.stop = true; return entry; };
    return getAddressNonce(address);
  };
  assert.equal(await code(p.approve(challenge)), 'writes_stopped');
  assert.ok(reads > 0);
  assert.equal(p.status(), 'approved');
  p.unpaid();
});

test('an approval window that ends while the listing is read asks for no approval', async (t) => {
  const p = await listedPurchase(t);
  p.node.answers = [() => { p.endApproval(); return p.stored()(); }];
  assert.deepEqual([await code(p.ask()), p.status()], ['invalid_state', 'expired']);
});

// A clear answer from the chain that the listing is no longer the agreed one.
const CHANGED = {
  'other content': ({ node, stored, changedListing }) => { node.answer = stored({ data: changedListing }); },
  'another owner': ({ node, stored }) => { node.answer = stored({ owner: createEphemeralWallet().address }); },
  'an ended validity': ({ node }) => { node.now = NOW + 8 * 24 * HOUR; },
};
for (const [name, change] of Object.entries(CHANGED)) {
  test(`${name} ends the purchase before the approval and at the handoff, after one read`, async (t) => {
    const early = await listedPurchase(t);
    change(early);
    assert.deepEqual([await code(early.ask()), early.status(), early.node.reads], ['terms_changed', 'terms_changed', 1]);
    const late = await listedPurchase(t), challenge = await late.ask();
    change(late);
    const { operation, payload } = await late.approve(challenge);
    assert.deepEqual([operation.status, payload, late.node.reads], ['terms_changed', null, 2]);
    late.unpaid();
  });
}

test('a node that names no chain identity leaves the purchase as it is, and another network ends it', async (t) => {
  const p = await listedPurchase(t), { networkIdentity } = p.w.chain;
  const unnamed = async () => { throw new OutboundError('invalid', 'TEST no chain identity'); };
  p.w.chain.networkIdentity = unnamed;
  assert.deepEqual([await code(p.ask()), p.status()], ['network_identity_unverified', 'awaiting_approval']);
  p.w.chain.networkIdentity = networkIdentity;
  const challenge = await p.ask();
  p.w.chain.networkIdentity = unnamed;
  const { payload, refused } = await p.approve(challenge);
  assert.deepEqual([payload, refused, p.status()], [null, 'network_identity_unverified', 'approved']);
  p.unpaid();
  p.w.observedIdentity = 'b'.repeat(64);
  p.w.chain.networkIdentity = networkIdentity;
  assert.deepEqual([(await p.handOff()).payload, p.status()], [null, 'terms_changed']);
});

for (const [result, answer, status] of [
  ['changed', p => p.stored({ data: p.changedListing }), 'terms_changed'],
  ['unavailable', () => DOWN, 'approved'],
]) {
  test(`a listing ${result} during the nonce read prevents payment handoff`, async t => {
    const p = await listedPurchase(t), challenge = await p.ask(), { getAddressNonce } = p.w.chain;
    p.w.chain.getAddressNonce = async address => {
      const nonce = await getAddressNonce(address);
      p.node.answer = answer(p);
      return nonce;
    };
    const handoff = await p.approve(challenge);
    assert.deepEqual([handoff.payload, p.status()], [null, status]);
    if (status === 'approved') assert.equal(handoff.refused, 'listing_recheck_unavailable');
    p.unpaid();
  });
}
