// The real seller host offers the buyer its own signed CREATE of the job's commitment in the commit answer, and the buyer's own
// chain readback (packages/dacs-client buyer-chain-readback.mjs) confirms the commitment from those bytes. The host runs through
// nativePaymentWorld: the stock artifact anchor over a scripted node, a signed buyer client, no network and no sleeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { createBuyerChainReadback, signedCreateBytes, signedCreateFor } from '../../dacs-client/src/dacs/buyer-chain-readback.mjs';
import { createDevnetAgreementTransport } from '../../dacs-client/src/wallet/devnet-native-transport.mjs';
import { readOnlyBoundary } from '../../dacs-client/test/helpers/read-only-boundary.mjs';

const COMMIT_PATH = '/dacs/v1/commitments';
const COMMITMENT_KIND = 'FinalityCommitmentRecord';
const REFUSAL = 'signed_create_unavailable';
// The buyer's own pinned source transport; the readback reads through the world's finalized reader and never calls it.
const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary,
  expected: { network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-1', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' },
  transportOwner: { getContext() { throw new Error('unused'); }, acquireConnectionFence() { throw new Error('unused'); } },
  journal: { get: async () => null, put: async () => { throw new Error('read only'); }, entries: async () => [], withWalletLock: (_key, work) => work() } });

const commitmentAddress = (p) => `dacs3:commit:${p.jobId}`;
const retainedCreate = (world, p) => world.artifactAnchor.retainedSignedCreate({ logicalAddress: commitmentAddress(p), artifactKind: COMMITMENT_KIND });
const lastCommitAnswer = (world) => world.answers.filter((answer) => answer.path === COMMIT_PATH).at(-1);
const plainJson = (value) => JSON.parse(JSON.stringify(value));
const readCommitment = (world, p, signedProjection) => createBuyerChainReadback({ sourceCapability, reader: world.buyerReader, now: world.clock })
  .readCommitment({ agreement: p.agreement, listing: world.listing, seller: world.sellerKey.claim, signedProjection });
const failingLookup = async () => { throw new Error('TEST the anchor journal cannot be read'); };

test('the commit answer of the real seller host carries the exact signed CREATE of its commitment', async (t) => {
  const world = await nativePaymentWorld(t);
  const p = await world.purchase();
  const sent = lastCommitAnswer(world);
  assert.equal(sent.status, 200);
  const httpAnswer = JSON.parse(sent.text);
  assert.deepEqual(Object.keys(httpAnswer.publicSignedCreates ?? {}), [commitmentAddress(p)]);
  assert.deepEqual(httpAnswer.publicSignedCreates[commitmentAddress(p)], await retainedCreate(world, p));
  assert.deepEqual(plainJson(p.committed), plainJson(httpAnswer), 'the client parsed the answer the host sent');
  const stored = JSON.parse(p.storedCommitAnswer());
  assert.equal(Object.hasOwn(stored, 'publicSignedCreates'), false, 'the stored answer has no entry');
  const withoutEntry = { ...httpAnswer };
  delete withoutEntry.publicSignedCreates;
  assert.deepEqual(withoutEntry, stored, 'the sent answer is the stored answer plus the entry');
});

test('the buyer\'s commitment readback confirms the commitment from the bytes in the commit answer', async (t) => {
  const world = await nativePaymentWorld(t);
  const p = await world.purchase();
  const offered = signedCreateFor(commitmentAddress(p), { answer: p.committed });
  const result = await readCommitment(world, p, offered);
  assert.equal(result.status, 'verified', result.reason);
  assert.deepEqual(result.chainSignedCreate, signedCreateBytes(offered));
});

test('a commit answer sent again, also after a restart, carries the same signed CREATE bytes', async (t) => {
  const world = await nativePaymentWorld(t);
  const p = await world.purchase();
  const first = JSON.parse(lastCommitAnswer(world).text).publicSignedCreates;
  assert.deepEqual(first, { [commitmentAddress(p)]: await retainedCreate(world, p) });
  const stored = p.storedCommitAnswer(), before = world.snapshot(p);
  const replayed = await p.commit();
  await world.restart();
  const afterRestart = await p.commit();
  for (const answer of [replayed, afterRestart]) {
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual(answer.body.publicSignedCreates, first);
  }
  assert.equal(world.createsAt(commitmentAddress(p)), 1, 'the commitment was created once');
  assert.equal(p.storedCommitAnswer(), stored, 'the stored answer is still the plain one');
  // Each request is newly signed, so the wire journal and the accounting rows record its nonce; nothing else changes.
  const unchanged = ({ receipts, sources, holds, releases, allocations, rows }) => ({ receipts, sources, holds, releases, allocations, peerEffects: rows.peer_effects });
  assert.deepEqual(unchanged(world.snapshot(p)), unchanged(before));
});

test('a commit answer omits the entry when the seller holds no signed CREATE for the address and the buyer\'s readback stays indeterminate', async (t) => {
  const world = await nativePaymentWorld(t);
  world.lookupWith(async () => null);
  const p = await world.purchase();
  const sent = lastCommitAnswer(world);
  assert.equal(sent.status, 200);
  assert.equal(Object.hasOwn(JSON.parse(sent.text), 'publicSignedCreates'), false);
  assert.equal(sent.text, p.storedCommitAnswer(), 'the sent text is the plain text');
  const result = await readCommitment(world, p, signedCreateFor(commitmentAddress(p), { answer: p.committed }));
  assert.equal(result.status, 'indeterminate', result.reason);
});

test('a commit answer is refused with its own code when the seller\'s store cannot be read, and the same request is answered with the bytes once the store reads again', async (t) => {
  const world = await nativePaymentWorld(t);
  const p = await world.purchase({ commit: false });
  const address = commitmentAddress(p);
  world.lookupWith(failingLookup);
  const refused = await p.commit();
  assert.equal(world.answers.at(-1).status, 503);
  assert.deepEqual([refused.status, refused.body.error], [503, REFUSAL]);
  assert.doesNotMatch(refused.text, /publicSignedCreates|TEST the anchor journal/, 'the refusal carries no entry and no cause');
  assert.equal(world.createsAt(address), 1, 'the commitment effect ran once');
  assert.equal(p.storedCommitAnswer(), null, 'no answer was stored');

  world.lookupWith(null);
  const answered = await p.commit();
  assert.equal(answered.status, 200, answered.text);
  assert.deepEqual(answered.body.publicSignedCreates, { [address]: await retainedCreate(world, p) });
  assert.equal(world.createsAt(address), 1, 'the retry created nothing again');

  const stored = p.storedCommitAnswer();
  assert.notEqual(stored, null);
  world.lookupWith(failingLookup);
  const cachedRefusal = await p.commit();
  assert.deepEqual([cachedRefusal.status, cachedRefusal.body.error], [503, REFUSAL]);
  assert.equal(p.storedCommitAnswer(), stored, 'the stored answer is unchanged');
});

test('a commit answer is refused when the stored bytes name another address', async (t) => {
  const world = await nativePaymentWorld(t);
  const p = await world.purchase({ commit: false });
  const otherAddress = 'dacs3:commit:01J8N4YV7YVYQ4DB7M8T999999';
  world.lookupWith(async (input) => {
    const projection = await world.artifactAnchor.retainedSignedCreate(input);
    if (projection !== null) projection.content.data[1].metadata.logicalAddress = otherAddress;
    return projection;
  });
  const refused = await p.commit();
  assert.deepEqual([refused.status, refused.body.error], [503, REFUSAL]);
  assert.ok(world.answers.every((answer) => !answer.text.includes(otherAddress)), 'no answer offered the changed projection');
});

// One character changed in each signed part of the offered CREATE, and what the buyer's readback answers for it.
const ONE_BYTE_CHANGES = {
  signature: { change: (projection) => { projection.signature.data = otherLastCharacter(projection.signature.data); }, status: 'indeterminate' },
  hash: { change: (projection) => { projection.hash = otherLastCharacter(projection.hash); }, status: 'indeterminate' },
  content: { change: (projection) => { projection.content.to = otherLastCharacter(projection.content.to); }, status: 'indeterminate' },
};
function otherLastCharacter(text) {
  return `${text.slice(0, -1)}${text.at(-1) === '0' ? '1' : '0'}`;
}
for (const [part, { change, status }] of Object.entries(ONE_BYTE_CHANGES)) {
  test(`one changed byte in the offered signed CREATE ${part} is refused by the buyer's check`, async (t) => {
    const world = await nativePaymentWorld(t);
    const p = await world.purchase();
    const changed = structuredClone(signedCreateFor(commitmentAddress(p), { answer: p.committed }));
    change(changed);
    const result = await readCommitment(world, p, changed);
    assert.equal(result.status, status, result.reason);
    assert.equal(result.chainSignedCreate, undefined);
  });
}

test('a payment answer from the real seller host carries no signed CREATE entry', async (t) => {
  const world = await nativePaymentWorld(t);
  const p = await world.purchase();
  const paid = await p.send(p.pay());
  assert.equal(paid.status, 200, paid.text);
  assert.equal(Object.hasOwn(paid.body, 'publicSignedCreates'), false);
});

test('a seller host started without the signed CREATE option answers without the entry, also over an artifact anchor that has no lookup', async (t) => {
  const legs = [['option left out', { publishSignedCreates: undefined }, false], ['option false', { publishSignedCreates: false }, false],
    ['option left out over an anchor with no lookup', { publishSignedCreates: undefined }, true]];
  for (const [label, options, withoutLookup] of legs) {
    await t.test(label, async (t) => {
      const world = await nativePaymentWorld(t, options);
      if (withoutLookup) {
        world.lookupWith(false);
        await world.restart();
      }
      const p = await world.purchase();
      const sent = lastCommitAnswer(world);
      assert.equal(sent.status, 200);
      assert.equal(Object.hasOwn(JSON.parse(sent.text), 'publicSignedCreates'), false);
      assert.equal(sent.text, p.storedCommitAnswer());
    });
  }
});

test('the host refuses a signed CREATE option that is not a boolean, or true over an artifact anchor with no lookup, before it opens anything', async (t) => {
  for (const value of [null, 'true', 1, () => {}]) {
    await t.test(`publishSignedCreates ${typeof value} ${String(value)}`, async (t) => {
      const directories = { data: realpathSync(mkdtempSync(join(tmpdir(), 'TEST-signed-create-option-'))), wallet: realpathSync(mkdtempSync(join(tmpdir(), 'TEST-signed-create-wallet-'))) };
      t.after(() => { for (const directory of Object.values(directories)) rmSync(directory, { recursive: true, force: true }); });
      await assert.rejects(nativePaymentWorld(t, { publishSignedCreates: value, directories }), { name: 'TypeError', message: 'publishSignedCreates must be boolean' });
      assert.deepEqual(readdirSync(directories.data).filter((name) => ['transport', 'wire-journal'].includes(name)), [], 'nothing was opened');
    });
  }
  await t.test('publishSignedCreates true over an anchor with no lookup', async (t) => {
    const world = await nativePaymentWorld(t);
    const p = await world.purchase();
    world.lookupWith(false);
    const before = world.snapshot(p);
    await assert.rejects(world.restart(), { name: 'TypeError', message: 'publishSignedCreates needs an artifactAnchor with retainedSignedCreate' });
    assert.deepEqual(world.snapshot(p), before);
  });
});
