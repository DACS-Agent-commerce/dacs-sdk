// The real seller host offers the buyer its own signed CREATEs of the job's Deliverable and delivery evidence in a payments answer that
// says its delivery is ready, and the buyer's own delivery readback (packages/dacs-client dem-delivery-consumer.mjs) verifies both from
// those bytes. The host runs through nativePaymentWorld: the stock artifact anchor over a scripted node, a signed buyer client, no
// network and no sleeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { buyerSourceCapability } from './helpers/buyer-source-capability.mjs';
import { publicSignedCreatesFor } from '../src/dacs/public-signed-creates.mjs';
import { createBuyerChainReadback, signedCreateBytes } from '../../dacs-client/src/dacs/buyer-chain-readback.mjs';
import { readDemDeliveryReady } from '../../dacs-client/src/dacs/dem-delivery-consumer.mjs';
import { createNativeDemDeliveryCapability } from '../../dacs-client/src/dacs/native-dem-delivery-consumer.mjs';

const PAYMENTS_PATH = '/dacs/v1/payments';
const COMMIT_PATH = '/dacs/v1/commitments';
const DELIVERABLE_KIND = 'Deliverable';
const EVIDENCE_KIND = 'SettlementEvidence';
const REFUSAL = 'signed_create_unavailable';
const READY_STATES = ['delivery-ready', 'delivered'];
const unused = async () => { throw new Error('unused'); };
// The buyer's native delivery capability; its readback reads through the chain readback below and never calls these.
const nativeDemDelivery = createNativeDemDeliveryCapability({ authority: 'TEST-deliverable-pointer', submit: unused, reconcile: unused, read: unused, verifyReceipt: unused });

const deliverableAddressOf = (p) => `dacs4:deliverable:${p.jobId}`;
const evidenceAddressOf = (p) => `dacs4:evidence:${p.jobId}`;
const retainedCreate = (world, p) => world.artifactAnchor.retainedSignedCreate({ logicalAddress: deliverableAddressOf(p), artifactKind: DELIVERABLE_KIND });
const retainedEvidence = (world, p) => world.artifactAnchor.retainedSignedCreate({ logicalAddress: evidenceAddressOf(p), artifactKind: EVIDENCE_KIND });
// The entries a delivery-ready payments answer carries when the seller holds both signed CREATEs.
const bothEntries = async (world, p) => ({ [deliverableAddressOf(p)]: await retainedCreate(world, p), [evidenceAddressOf(p)]: await retainedEvidence(world, p) });
const lastPaymentAnswer = (world) => world.answers.filter((answer) => answer.path === PAYMENTS_PATH && answer.status === 200).at(-1);
const effects = (world, p) => [world.evidenceCreates(p), world.deliverableWrites(p), world.deliveryEvidenceWrites(p)];
// The buyer reads the Deliverable through the same inclusion reader the seller's anchor reads it through.
const readDelivery = (world, p, answer) => readDemDeliveryReady({ anchors: null, nativeDemDelivery, agreement: p.agreement, listing: world.listing, seller: world.sellerKey.claim,
  answer, chainReadback: createBuyerChainReadback({ sourceCapability: buyerSourceCapability, reader: world.node.reader, now: world.clock }) });
const failingLookupOf = (world, kind) => async (input) => {
  if (input.artifactKind === kind) throw new Error('TEST the anchor journal cannot be read');
  return world.artifactAnchor.retainedSignedCreate(input);
};
const failingDeliverableLookup = (world) => failingLookupOf(world, DELIVERABLE_KIND);

async function paidPurchase(t, options) {
  const world = await nativePaymentWorld(t, options);
  const p = await world.purchase();
  const txHash = p.pay();
  return { world, p, txHash };
}

test("the payments answer carries the exact signed CREATEs of its Deliverable and its delivery evidence, and the buyer's delivery readback reaches delivered from those bytes", async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  await p.send(txHash);
  const httpAnswer = JSON.parse(lastPaymentAnswer(world).text);
  assert.ok(READY_STATES.includes(httpAnswer.delivery?.status), JSON.stringify(httpAnswer.delivery));
  assert.deepEqual(Object.keys(httpAnswer.publicSignedCreates ?? {}), [deliverableAddressOf(p), evidenceAddressOf(p)]);
  assert.deepEqual(httpAnswer.publicSignedCreates, await bothEntries(world, p));
  const stored = JSON.parse(p.storedPaymentAnswer());
  assert.equal(Object.hasOwn(stored, 'publicSignedCreates'), false, 'the stored answer has no entry');
  const withoutEntries = { ...httpAnswer };
  delete withoutEntries.publicSignedCreates;
  assert.deepEqual(withoutEntries, stored, 'the sent answer is the stored answer plus the entries');
  const result = await readDelivery(world, p, httpAnswer);
  assert.equal(result.disposition, 'present', result.reason);
  assert.equal(result.delivery.status, 'delivered', JSON.stringify(result.delivery.evidenceHold));
  assert.deepEqual(result.chainSignedCreates[evidenceAddressOf(p)], signedCreateBytes(httpAnswer.publicSignedCreates[evidenceAddressOf(p)]));
});

test("the buyer's delivery readback verifies the Deliverable from the bytes in the payments answer", async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  const sent = await p.send(txHash);
  const offered = sent.body.publicSignedCreates[deliverableAddressOf(p)];
  const result = await readDelivery(world, p, sent.body);
  assert.equal(result.disposition, 'present', result.reason);
  assert.equal(result.delivery.deliverableRef.anchor.locator, deliverableAddressOf(p));
  assert.deepEqual(result.chainSignedCreates[deliverableAddressOf(p)], signedCreateBytes(offered));
});

test('a payments answer sent again, also after a restart, carries the same Deliverable and evidence bytes', async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  const first = (await p.send(txHash)).body.publicSignedCreates;
  assert.deepEqual(first, await bothEntries(world, p));
  const stored = p.storedPaymentAnswer(), effectsBefore = effects(world, p);
  const replayed = await p.send(txHash);
  await world.restart();
  const afterRestart = await p.send(txHash);
  for (const answer of [replayed, afterRestart]) {
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(answer.body.publicSignedCreates, first);
  }
  assert.deepEqual(effects(world, p), effectsBefore, 'no evidence, Deliverable or delivery evidence was created again');
  assert.equal(world.deliverableWrites(p), 1, 'the Deliverable was created once');
  assert.equal(p.storedPaymentAnswer(), stored, 'the stored answer is still the plain one');
});

test("a payments answer omits the entries when the seller holds no signed Deliverable or evidence CREATE, and the buyer's delivery readback stays indeterminate", async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  const lookups = [];
  world.lookupWith(async (input) => {
    lookups.push(input);
    return [DELIVERABLE_KIND, EVIDENCE_KIND].includes(input.artifactKind) ? null : world.artifactAnchor.retainedSignedCreate(input);
  });
  const sent = await p.send(txHash);
  assert.equal(sent.status, 200, sent.text);
  assert.equal(Object.hasOwn(sent.body, 'publicSignedCreates'), false);
  assert.equal(sent.text, p.storedPaymentAnswer(), 'the sent text is the plain text');
  assert.deepEqual(lookups, [{ logicalAddress: deliverableAddressOf(p), artifactKind: DELIVERABLE_KIND }, { logicalAddress: evidenceAddressOf(p), artifactKind: EVIDENCE_KIND }],
    'each lookup was reached once, the Deliverable first');
  const result = await readDelivery(world, p, sent.body);
  assert.equal(result.disposition, 'indeterminate', result.reason);
  assert.equal(result.chainSignedCreates, undefined);
});

test("a payments answer omits the evidence entry when the seller holds none, keeps the Deliverable entry, and the buyer's readback stays delivery-ready", async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  const lookups = [];
  world.lookupWith(async (input) => {
    lookups.push(input);
    return input.artifactKind === EVIDENCE_KIND ? null : world.artifactAnchor.retainedSignedCreate(input);
  });
  const sent = await p.send(txHash);
  assert.equal(sent.status, 200, sent.text);
  assert.deepEqual(Object.keys(sent.body.publicSignedCreates), [deliverableAddressOf(p)]);
  assert.deepEqual(sent.body.publicSignedCreates[deliverableAddressOf(p)], await retainedCreate(world, p));
  assert.deepEqual(lookups, [{ logicalAddress: deliverableAddressOf(p), artifactKind: DELIVERABLE_KIND }, { logicalAddress: evidenceAddressOf(p), artifactKind: EVIDENCE_KIND }],
    'the Deliverable was looked up first, then the evidence');
  const result = await readDelivery(world, p, sent.body);
  assert.equal(result.disposition, 'present', result.reason);
  assert.equal(result.delivery.status, 'delivery-ready');
});

test("a payments answer is refused with its own code when the seller's store cannot be read, and the same request is answered with the bytes once the store reads again", async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  world.lookupWith(failingDeliverableLookup(world));
  const refused = await p.send(txHash);
  assert.equal(world.answers.at(-1).status, 503);
  assert.deepEqual([refused.status, refused.body.error], [503, REFUSAL]);
  assert.doesNotMatch(refused.text, /publicSignedCreates|TEST the anchor journal/, 'the refusal carries no entry and no cause');
  assert.equal(world.deliverableWrites(p), 1, 'the Deliverable effect ran once');
  assert.equal(p.storedPaymentAnswer(), null, 'no answer was stored');
  assert.equal(world.wireState(p).state, 'pending', 'the attempt stays unfinished until its lease ends');
  const effectsAfterRefusal = effects(world, p);

  world.lookupWith(null);
  const answered = await p.send(txHash);
  assert.equal(answered.status, 200, answered.text);
  assert.deepEqual(answered.body.publicSignedCreates, await bothEntries(world, p));
  assert.deepEqual(effects(world, p), effectsAfterRefusal, 'the retry created nothing again');
  assert.equal(world.deliverableWrites(p), 1);

  const stored = p.storedPaymentAnswer();
  assert.notEqual(stored, null);
  world.lookupWith(failingDeliverableLookup(world));
  const cachedRefusal = await p.send(txHash);
  assert.deepEqual([cachedRefusal.status, cachedRefusal.body.error], [503, REFUSAL]);
  assert.equal(p.storedPaymentAnswer(), stored, 'the stored answer is unchanged');
});

test('a payments answer is refused with its own code when the delivery evidence lookup fails, and the same request is answered once it works', async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  world.lookupWith(failingLookupOf(world, EVIDENCE_KIND));
  const refused = await p.send(txHash);
  assert.deepEqual([refused.status, refused.body.error], [503, REFUSAL]);
  assert.doesNotMatch(refused.text, /publicSignedCreates|TEST the anchor journal/, 'the refusal carries no entry and no cause');
  assert.equal(p.storedPaymentAnswer(), null, 'no answer was stored');
  assert.equal(world.wireState(p).state, 'pending', 'the attempt stays unfinished until its lease ends');
  const effectsAfterRefusal = effects(world, p);

  world.lookupWith(null);
  const answered = await p.send(txHash);
  assert.equal(answered.status, 200, answered.text);
  assert.deepEqual(answered.body.publicSignedCreates, await bothEntries(world, p));
  assert.deepEqual(effects(world, p), effectsAfterRefusal, 'the retry created nothing again');

  const stored = p.storedPaymentAnswer();
  assert.notEqual(stored, null);
  world.lookupWith(failingLookupOf(world, EVIDENCE_KIND));
  const cachedRefusal = await p.send(txHash);
  assert.deepEqual([cachedRefusal.status, cachedRefusal.body.error], [503, REFUSAL]);
  assert.equal(p.storedPaymentAnswer(), stored, 'the stored answer is unchanged');
});

test('a payments answer is refused when the stored bytes name another address', async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  const otherAddress = 'dacs4:deliverable:01J8N4YV7YVYQ4DB7M8T999999';
  world.lookupWith(async (input) => {
    const projection = await world.artifactAnchor.retainedSignedCreate(input);
    if (projection !== null && input.artifactKind === DELIVERABLE_KIND) projection.content.data[1].metadata.logicalAddress = otherAddress;
    return projection;
  });
  const refused = await p.send(txHash);
  assert.deepEqual([refused.status, refused.body.error], [503, REFUSAL]);
  assert.ok(world.answers.every((answer) => !answer.text.includes(otherAddress)), 'no answer offered the changed projection');
});

test('a payments answer is refused when the stored delivery evidence names another address', async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  const otherAddress = 'dacs4:evidence:01J8N4YV7YVYQ4DB7M8T999999';
  world.lookupWith(async (input) => {
    const projection = await world.artifactAnchor.retainedSignedCreate(input);
    if (projection !== null && input.artifactKind === EVIDENCE_KIND) projection.content.data[1].metadata.logicalAddress = otherAddress;
    return projection;
  });
  const refused = await p.send(txHash);
  assert.deepEqual([refused.status, refused.body.error], [503, REFUSAL]);
  assert.ok(world.answers.every((answer) => !answer.text.includes(otherAddress)), 'no answer offered the changed projection');
});

// One character changed in each signed part of the offered Deliverable CREATE, and what the buyer's delivery readback answers for it.
const ONE_BYTE_CHANGES = {
  signature: { change: (projection) => { projection.signature.data = otherLastCharacter(projection.signature.data); }, disposition: 'indeterminate' },
  hash: { change: (projection) => { projection.hash = otherLastCharacter(projection.hash); }, disposition: 'indeterminate' },
  content: { change: (projection) => { projection.content.to = otherLastCharacter(projection.content.to); }, disposition: 'indeterminate' },
};
function otherLastCharacter(text) {
  return `${text.slice(0, -1)}${text.at(-1) === '0' ? '1' : '0'}`;
}
for (const [part, { change, disposition }] of Object.entries(ONE_BYTE_CHANGES)) {
  test(`one changed byte in the offered Deliverable CREATE ${part} is refused by the buyer's check`, async (t) => {
    const { world, p, txHash } = await paidPurchase(t);
    const sent = await p.send(txHash);
    const changed = structuredClone(sent.body.publicSignedCreates[deliverableAddressOf(p)]);
    change(changed);
    const result = await readDelivery(world, p, { ...sent.body, publicSignedCreates: { [deliverableAddressOf(p)]: changed } });
    assert.equal(result.disposition, disposition, result.reason);
    assert.equal(result.chainSignedCreates, undefined);
  });
}

test('a commit answer carries no Deliverable entry, and only a payments answer does', async (t) => {
  const { world, p, txHash } = await paidPurchase(t);
  await p.send(txHash);
  const commitAnswers = world.answers.filter((answer) => answer.path === COMMIT_PATH && answer.status === 200);
  assert.ok(commitAnswers.length > 0);
  assert.ok(world.answers.filter((answer) => answer.path !== PAYMENTS_PATH).every((answer) => !answer.text.includes('dacs4:deliverable:')));
  for (const answer of commitAnswers) assert.deepEqual(Object.keys(JSON.parse(answer.text).publicSignedCreates), [`dacs3:commit:${p.jobId}`]);
  assert.deepEqual(Object.keys(JSON.parse(lastPaymentAnswer(world).text).publicSignedCreates), [deliverableAddressOf(p), evidenceAddressOf(p)]);
});

test('the signed CREATE pointer looks up the Deliverable and then its delivery evidence only for a payments answer that says its delivery is ready', async () => {
  const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV', logicalAddress = `dacs4:deliverable:${jobId}`, evidenceAddress = `dacs4:evidence:${jobId}`;
  const lookups = [];
  const spyAnchor = { retainedSignedCreate: async (input) => {
    lookups.push(input);
    return { hash: 'TEST-hash', content: { data: ['storage', { metadata: { logicalAddress: input.logicalAddress, artifactKind: input.artifactKind } }] }, signature: { type: 'ed25519', data: 'TEST' } };
  } };
  const pointer = publicSignedCreatesFor(spyAnchor);
  const ready = (status) => ({ status: 'payment-evidenced', delivery: { status, logicalAddress } });

  for (const status of READY_STATES) {
    lookups.length = 0;
    const result = await pointer(jobId, ready(status), PAYMENTS_PATH);
    assert.deepEqual(lookups, [{ logicalAddress, artifactKind: DELIVERABLE_KIND }, { logicalAddress: evidenceAddress, artifactKind: EVIDENCE_KIND }], status);
    assert.deepEqual(Object.keys(result.publicSignedCreates), [logicalAddress, evidenceAddress]);
    assert.deepEqual(result.publicSignedCreates[logicalAddress].content.data[1].metadata, { logicalAddress, artifactKind: DELIVERABLE_KIND });
    assert.deepEqual(result.publicSignedCreates[evidenceAddress].content.data[1].metadata, { logicalAddress: evidenceAddress, artifactKind: EVIDENCE_KIND });
  }

  lookups.length = 0;
  const failingDeliverable = publicSignedCreatesFor({ retainedSignedCreate: async (input) => {
    lookups.push(input);
    throw new Error('TEST the anchor journal cannot be read');
  } });
  await assert.rejects(failingDeliverable(jobId, ready('delivered'), PAYMENTS_PATH), /TEST the anchor journal/);
  assert.deepEqual(lookups, [{ logicalAddress, artifactKind: DELIVERABLE_KIND }], 'a failed Deliverable lookup starts no evidence lookup');

  lookups.length = 0;
  const notPointed = [[{ status: 'payment-evidenced' }, PAYMENTS_PATH], [ready('pending'), PAYMENTS_PATH], [ready('held'), PAYMENTS_PATH],
    [{ status: 'payment-evidenced', delivery: { status: 'delivered', logicalAddress: 'dacs4:deliverable:01ARZ3NDEKTSV4RRFFQ69G5FAW' } }, PAYMENTS_PATH],
    [ready('delivered'), '/dacs/v1/agreements/proposals']];
  for (const [answer, path] of notPointed) assert.equal(await pointer(jobId, answer, path), answer, JSON.stringify([answer, path]));
  assert.deepEqual(lookups, [], 'no answer above was looked up');

  const unretained = publicSignedCreatesFor({ retainedSignedCreate: async () => null }), readyAnswer = ready('delivery-ready');
  assert.equal(await unretained(jobId, readyAnswer, PAYMENTS_PATH), readyAnswer);

  await assert.rejects(pointer('not-a-job-id', ready('delivery-ready'), PAYMENTS_PATH));
  assert.deepEqual(lookups, [], 'a job id that is not canonical is refused before any lookup');

  const committed = await pointer(jobId, ready('delivered'), COMMIT_PATH);
  assert.deepEqual(lookups.map((input) => input.artifactKind), ['FinalityCommitmentRecord']);
  assert.deepEqual(Object.keys(committed.publicSignedCreates), [`dacs3:commit:${jobId}`]);
});

test('a seller host started without the signed CREATE option answers a payment without the entry', async (t) => {
  for (const [label, options] of [['option false', { publishSignedCreates: false }], ['option left out', { publishSignedCreates: undefined }]]) {
    await t.test(label, async (t) => {
      const { world, p, txHash } = await paidPurchase(t, options);
      const sent = await p.send(txHash);
      assert.equal(sent.status, 200, sent.text);
      assert.ok(READY_STATES.includes(sent.body.delivery?.status), JSON.stringify(sent.body.delivery));
      assert.equal(Object.hasOwn(sent.body, 'publicSignedCreates'), false);
      const result = await readDelivery(world, p, sent.body);
      assert.equal(result.disposition, 'indeterminate', result.reason);
    });
  }
});
