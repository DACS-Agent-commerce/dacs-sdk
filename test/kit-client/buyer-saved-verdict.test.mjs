import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { CONTROL_PROVED, contentHash, identityBundleHash, sha256Hex, vetKey } = await import('@kynesyslabs/dacs');

const { protocolView } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs?wallet-flow');
const nextJob = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
const state = w => w.get().state.protocol;
const read = w => w.protocol.vetStep(w.get());

async function purchase(t) {
  const w = await world(t);
  const initial = state(w).vet;
  assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  assert.deepEqual(state(w).vet, initial);
  return w;
}

function passed(w) {
  const { buyerAboutSeller, sellerAboutBuyer } = state(w).vet;
  assert.deepEqual([buyerAboutSeller.result, sellerAboutBuyer.result], ['pass', 'pass']);
  for (const side of [buyerAboutSeller, sellerAboutBuyer]) {
    assert.equal(side.control, CONTROL_PROVED);
    assert.ok(side.checked);
  }
  assert.equal(w.localWrites, 1);
  assert.equal(w.get().status, 'agreement_pending');
}

test('the saved pair passes on the first write, repeat and restart without new arrivals', async t => {
  const w = await purchase(t);
  passed(w);
  const original = state(w).vet;
  assert.deepEqual(w.arrivals, []);
  await read(w);
  assert.deepEqual(state(w).vet, original);
  await w.reopen();
  assert.deepEqual(state(w).vet, original);
  w.patch({ vet: null });
  await read(w);
  passed(w);
  assert.deepEqual(state(w).vet, original);
});

test('the next ordinary purchase in the same store supplies no verdict or nonce to its neighbour', async t => {
  const w = await purchase(t);
  const { accountId, terms, expiresAt } = w.get();
  const ordinary = { ...terms.protocol };
  for (const field of ['partyCheck', 'policyDigest', 'requirement', 'requirementHash', 'credentialLimits']) delete ordinary[field];
  const nextTerms = { ...terms, protocol: { ...ordinary, jobId: nextJob } };
  const challenge = { ...state(w).challenge, sessionNonce: sha256Hex(nextJob) };
  const { operation: next } = w.ops.createIdempotent({
    accountId, kind: 'purchase', jobId: nextJob, idempotencyKey: nextJob, request: {}, status: 'agreement_pending',
    terms: nextTerms, termsHash: contentHash(nextTerms), expiresAt, state: { protocol: { stage: 'identity', challenge } },
  });
  const reads = w.reads;
  await assert.rejects(w.protocol.vetStep(next), { code: 'two_sided_check_off' });
  assert.equal(w.reads, reads);
  assert.equal(Object.hasOwn(protocolView(next), 'vet'), false);
  const own = state(w).challenge;
  w.patch({ vet: null, challenge: next.state.protocol.challenge });
  await assert.rejects(read(w), { code: 'vet_not_passed' });
  assert.equal(state(w).vet, null);
  w.patch({ challenge: own });
  await read(w);
  passed(w);
  assert.deepEqual(w.ops.get(accountId, next.id).state, next.state);
});

test('a replaced presentation signature fails even though the identity bundle hash excludes it', async t => {
  const w = await purchase(t);
  const original = state(w).buyerBundle, changed = structuredClone(original);
  changed.presentation.signatures[0].signature = 'A'.repeat(86);
  assert.equal(identityBundleHash(changed), identityBundleHash(original));
  w.patch({ vet: null, buyerBundle: changed });
  await assert.rejects(read(w), { code: 'vet_not_passed' });
  assert.equal(state(w).vet, null);
  w.patch({ buyerBundle: original });
  await read(w);
  passed(w);
});

test('a damaged accepted seller answer cannot supply presence until the original is restored', async t => {
  const w = await purchase(t);
  w.patch({ vet: null });
  const { answer } = w.db.prepare("SELECT answer FROM identity_challenges WHERE state='accepted'").get();
  const save = w.db.prepare("UPDATE identity_challenges SET answer=? WHERE state='accepted'");
  save.run('{}');
  await assert.rejects(read(w), { code: 'invalid_state' });
  assert.equal(state(w).vet, null);
  save.run(answer);
  await read(w);
  passed(w);
});

test('a missing, different or concurrently removed snapshot cannot be replaced by a current default', async t => {
  const w = await purchase(t);
  const original = state(w).recipeSnapshotHash;
  for (const recipeSnapshotHash of [null, sha256Hex(nextJob)]) {
    w.patch({ vet: null, recipeSnapshotHash });
    await assert.rejects(read(w), { code: 'registry_unknown' });
    assert.equal(state(w).vet, null);
  }
  w.patch({ recipeSnapshotHash: original });
  w.onRead = () => w.patch({ recipeSnapshotHash: null });
  await assert.rejects(read(w), { code: 'vet_not_passed' });
  assert.equal(state(w).vet, null);
  w.onRead = undefined;
  w.patch({ recipeSnapshotHash: original });
  await read(w);
  passed(w);
});

test('the local record needs its own valid signature even with a matching saved receipt', async t => {
  const w = await purchase(t);
  const key = vetKey(w.buyer.claim, w.get().terms.protocol.jobId);
  const { value } = w.db.prepare('SELECT value FROM directed_vet_rows WHERE key=?').get(key);
  const save = w.db.prepare('UPDATE directed_vet_rows SET value=? WHERE key=?');
  const row = JSON.parse(value);
  row.signature.value = 'A'.repeat(86);
  row.receipt.contentHash = contentHash({ ...row.body, signature: row.signature });
  w.patch({ vet: null });
  save.run(JSON.stringify(row), key);
  await read(w);
  assert.notEqual(state(w).vet.buyerAboutSeller.result, 'pass');
  save.run(value, key);
  await read(w);
  passed(w);
});

test('a foreign signed record and a damaged peer signature cannot replace the seller proof', async t => {
  const w = await purchase(t);
  w.db.prepare("DELETE FROM directed_vet_rows WHERE key LIKE '%/copies%'").run();
  const { signature, ...body } = w.remote;
  const foreign = { ...body, jobId: nextJob };
  const value = w.seller.signBytes(Buffer.from('dacs-composite:v1:' + contentHash(foreign))).toString('base64url');
  for (const record of [{ ...foreign, signature: { ...signature, value } }, { ...w.remote, signature: { ...signature, value } }]) {
    w.patch({ vet: null });
    w.arrivals = [{ from: 'chain', record }];
    await read(w);
    assert.notEqual(state(w).vet.sellerAboutBuyer.result, 'pass');
  }
  w.arrivals = [{ from: 'chain', record: w.remote }];
  await read(w);
  passed(w);
});

test('an unreadable source leaves the result unsaved until the same records can be read', async t => {
  const w = await purchase(t);
  w.patch({ vet: null });
  w.unreadable = true;
  await assert.rejects(read(w), /unreadable/);
  assert.equal(state(w).vet, null);
  w.unreadable = false;
  await read(w);
  passed(w);
});

test('an expired review window never saves a fresh pass', async t => {
  const w = await purchase(t);
  w.patch({ vet: null });
  w.at += 600000;
  await assert.rejects(read(w), { code: 'purchase_deadline_passed' });
  assert.equal(state(w).vet, null);
  assert.equal(w.localWrites, 1);
});
