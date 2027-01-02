// The check step of an open price talk judges the signature and the content of both records once for the same saved texts. Everything that can
// change without a new text is asked each time. The step, the store and the signatures are the real ones; the chain and the wallets are local.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

// Counts the signature checks over a check record.
let judged = 0;
const { verify } = crypto;
crypto.verify = (...args) => {
  if (Buffer.from(args[1]).toString('latin1').startsWith('dacs-composite:v1:')) judged++;
  return verify(...args);
};
syncBuiltinESMExports();
// Keeps what the step hands to the decision over both records. The decision itself is the real one. The world's profile comes first.
let decided;
await import('../wire/privateProfile.mjs');
const dacs = await import('@kynesyslabs/dacs');
mock.module('@kynesyslabs/dacs', { namedExports: { ...dacs, decidePair: question => { decided = question; return dacs.decidePair(question); } } });
const { world } = await import('./buyer-step-world.mjs');

async function talk(t, options) {
  const w = await world(t, options);
  const { listing } = w.get().state.protocol;
  w.patch({ listing: { ...listing, pricing: { ...listing.pricing, kind: 'negotiable' } } });
  return ready(w);
}
function ready(w) {
  let receipts = 0;
  w.arrivals = [{ from: 'chain', record: w.remote }];
  w.onReceipt = () => { receipts++; };
  w.facts = [];
  // One step: what it costs, and what it hands on.
  w.cost = async () => {
    const before = [judged, w.reads, receipts];
    w.facts.push(await w.step(mutual => structuredClone(mutual)));
    return { records: judged - before[0], chainReads: w.reads - before[1], receiptProofs: receipts - before[2] };
  };
  w.refuse = async code => {
    const before = judged, error = await w.step(() => assert.fail('a refused step saves nothing')).then(() => assert.fail('not refused'), error => error);
    assert.notEqual(error.code, 'ERR_ASSERTION', error.message);
    if (code) assert.equal(error.code, code);
    return { code: error.code, records: judged - before };
  };
  w.rowOf = (party, copies) => w.db.prepare(`SELECT key, value FROM directed_vet_rows WHERE key ${copies ? '' : 'NOT'} LIKE '%/copies/%'
    AND key NOT LIKE '%/copies' AND coalesce(json_extract(value, '$.evaluatedParty'), json_extract(value, '$.body.evaluatedParty')) = ?`).get(party);
  w.write = ({ key }, value) => assert.equal(w.db.prepare('UPDATE directed_vet_rows SET value = ? WHERE key = ?').run(value, key).changes, 1);
  return w;
}
// Another letter in the middle of the signature of a record: one byte.
const oneByte = text => {
  const at = text.lastIndexOf('"signature":') + text.slice(text.lastIndexOf('"signature":')).indexOf('"value":"') + 20,changed = text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1);
  assert.equal([...changed].filter((letter, i) => letter !== text[i]).length, 1);
  return changed;
};
const ROUNDS = 10;

test('i. the same texts are judged once; the chain is asked every time', async t => {
  const w = await talk(t), first = await w.cost(), later = [];
  for (let i = 1; i < ROUNDS; i++) later.push(await w.cost());
  assert.ok(first.records >= 2);
  for (const cost of later) assert.deepEqual(cost, { records: 0, chainReads: first.chainReads, receiptProofs: first.receiptProofs });
  for (const facts of w.facts) assert.deepEqual(facts, w.facts[0]);
  const total = later.reduce((sum, { records }) => sum + records, first.records);
  t.diagnostic(`${ROUNDS} steps: ${total} checks of a record signature, ${first.records * ROUNDS} without the memory; ${first.chainReads} chain read and ${first.receiptProofs} receipt proof in every step`);
});

test('j. an ordinary fixed-price purchase judges both records in every step', async t => {
  const w = ready(await world(t)), first = await w.cost();
  assert.ok(first.records >= 2);
  for (let i = 1; i < ROUNDS; i++) assert.deepEqual(await w.cost(), first);
  t.diagnostic(`${ROUNDS} steps: ${first.records * ROUNDS} checks of a record signature, ${first.chainReads} chain read and ${first.receiptProofs} receipt proof in every step`);
});

test('a. one changed byte in the first record (the buyer\'s own) is proven anew and refused', async t => {
  const w = await talk(t);
  await w.cost();
  const row = w.rowOf(w.seller.claim, false);
  w.write(row, oneByte(row.value));
  const { records, code } = await w.refuse();
  t.diagnostic(`refused with ${code} after ${records} checks of a record signature`);
  w.write(row, row.value);
  assert.deepEqual(await w.cost(), { records: 0, chainReads: 1, receiptProofs: 1 });
});

test('b. one changed byte in the second record (the seller\'s), saved or answered by the chain, is refused', async t => {
  const w = await talk(t);
  await w.cost();
  const row = w.rowOf(w.buyer.claim, true);
  w.write(row, oneByte(row.value));
  const { records, code } = await w.refuse();
  t.diagnostic(`refused with ${code} after ${records} checks of a record signature`);
  w.write(row, row.value);
  await w.cost();
  // The saved copies stay good. The chain now answers another signed record of the same seller.
  const { signature, ...body } = w.remote, other = { ...body, generatedAt: body.generatedAt + 1 };
  const { contentHash } = await import('@kynesyslabs/dacs');
  const value = w.seller.signBytes(Buffer.from('dacs-composite:v1:' + contentHash(other))).toString('base64url');
  w.arrivals = [{ from: 'chain', record: { ...other, signature: { ...signature, value } } }];
  assert.ok((await w.refuse()).records > 0, 'the new answer is judged');
});

test('c. a changed saved order text is proven anew', async t => {
  const w = await talk(t), first = await w.cost();
  assert.equal((await w.cost()).records, 0);
  w.patch({ revision: 7 });
  assert.equal((await w.cost()).records, first.records);
  assert.equal((await w.cost()).records, 0);
});

test('d. an end that is reached between two steps refuses although every text is the same', async t => {
  const w = await talk(t);
  await w.cost();
  w.at += 1_800_001;
  await w.refuse('purchase_deadline_passed');
});

test('d. after the end of a presented claim the records are judged anew', async t => {
  const start = 2000000000000, w = await talk(t, { sellerClaims: [{ ref: 'domain:example.com', expiresAt: start + 60_000 }] });
  assert.equal(w.at, start);
  const first = await w.cost();
  // The clock of a step runs on by itself from the time set here.
  w.at = start + 30_000;
  assert.equal((await w.cost()).records, 0, 'the claim still counts');
  w.at = start + 60_001;
  for (let i = 0; i < 2; i++) assert.equal((await w.cost()).records, first.records, 'the claim has ended');
});

test('e. a seller taken off the own list between two steps is refused although every text is the same', async t => {
  const w = await talk(t);
  await w.cost();
  w.list.remove(w.seller.claim);
  await w.refuse('admission_ended');
});

test('f. a stop or an unknown payment state between two steps refuses although every text is the same', async t => {
  const w = await talk(t);
  await w.cost();
  w.stopped = true;
  await w.refuse();
  w.stopped = false;
  w.unknown = true;
  await w.refuse('payment_state_unknown');
  w.unknown = false;
  assert.equal((await w.cost()).records, 0);
});

test('g. an unproven or failed answer is not remembered, and a good one does not hide it', async t => {
  const w = await talk(t);
  w.missingReceipt = true;
  await w.refuse('recheck');
  await w.refuse('recheck');
  w.missingReceipt = false;
  const first = await w.cost();
  assert.ok(first.records >= 2, 'the refused proof left nothing behind');
  for (const flag of ['missingReceipt', 'unreadable']) {
    w[flag] = true;
    await w.refuse('recheck');
    w[flag] = false;
    assert.equal((await w.cost()).records, 0);
  }
  // The receipt of this very moment counts, not the one of the remembered proof.
  w.receiptRecord = w.local;
  await w.refuse();
  w.receiptRecord = undefined;
  assert.equal((await w.cost()).records, 0);
});

test('g. a remembered seller copy whose chain receipt comes from another writer counts for nothing', async t => {
  const w = await talk(t);
  await w.cost();
  const { signature } = w.remote, handed = () => decided.sides.sellerAboutBuyer.copies.map(({ receipt }) => receipt && receipt.writer);
  assert.deepEqual(handed(), [w.seller.claim]);
  w.receiptRecord = { ...w.remote, signature: { ...signature, signer: w.buyer.claim } };
  const { records } = await w.refuse('vet_not_passed');
  assert.equal(records, 0, 'the remembered copy is used');
  // The decision leaves out another writer too. This step must not even hand it over.
  assert.deepEqual(handed(), [null]);
  assert.equal(w.get().status, 'agreement_pending', 'a foreign receipt does not end the order');
  w.receiptRecord = undefined;
  assert.equal((await w.cost()).records, 0);
  assert.deepEqual(w.facts.at(-1), w.facts[0]);
});

test('h. a step that changes what it was handed changes no later answer, and a restart starts empty', async t => {
  const w = await talk(t), first = await w.cost();
  await w.step(mutual => {
    mutual.sellerAboutBuyer.record.overallDecision = 'fail';
    mutual.buyerAboutSeller.record.signature.value = 'changed';
    mutual.sellerAboutBuyer.receipt.contentHash = 'changed';
  });
  assert.equal((await w.cost()).records, 0);
  assert.deepEqual(w.facts.at(-1), w.facts[0]);
  await w.reopen();
  assert.equal((await w.cost()).records, first.records);
  assert.deepEqual(w.facts.at(-1), w.facts[0]);
});
