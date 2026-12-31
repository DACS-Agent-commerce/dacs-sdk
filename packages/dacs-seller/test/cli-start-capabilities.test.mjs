// The session-bound testnet capabilities a start's afterFinalize hook gives the host, built directly over a finalized production
// port on the CLI fixture node: the rail record, the Agreement anchor over the live SR-2 adapter, native delivery and the DEM
// context with one TP-1 token, the party Vet store, and the port's own readers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { sessionCapabilityInputs, startCliFixtureNode } = await import('./helpers/cli-fixture-node.mjs');

const { buildSessionCapabilities, PARTY_VET_STORE_FILE } = await import('../src/cli/testnet-capabilities.mjs');
const { demDeliveryContextHost } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const { purchaseSupport } = await import('../src/dacs/listing.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { openPartyVetStore } = await import('../src/devnet-demo/party-vet-store.mjs');
const { tp1AuthorityLabel } = await import('@kynesyslabs/dacs-client/node-wallet');
const { buyer } = await import('./helpers/protocol-fixture.mjs');
const { railSteward } = await import('./helpers/rail-authority-fixture.mjs');
const { fixtureIdentityBundle } = await import('./fixtures/listings.mjs');

const MEMBERS = ['agreementAnchor', 'demDeliveryContext', 'nativeDemDelivery', 'railAuthority', 'readCommitmentReceipt', 'sessionAdmission'];
const JOB = '01M5YKPJG0248H248H248H248H';
const VET_RECORD_DOMAIN = 'dacs-composite:v1:';
const refusalOf = (work) => work.then(() => assert.fail('TEST the build was expected to refuse'), (error) => error);
const storePath = (lease) => join(lease.dataDirectory, PARTY_VET_STORE_FILE);

// The fixture buyer's context request for this job under `inputs`' Listing and key.
function buyerContext({ key, listing, now }) {
  const generatedAt = now();
  return { scope: { jobId: JOB, buyer: buyer.claim, seller: key.claim, generatedAt, payee: addressForClaim(key.claim), listingPin: listingPin(listing), price: purchaseSupport(listing).price },
    buyerIdentityBundle: fixtureIdentityBundle(buyer, generatedAt - 1000) };
}
const resolveBuyer = (capabilities, input) => demDeliveryContextHost(capabilities.demDeliveryContext).resolveBuyer(input, { writable: () => true, signal: new AbortController().signal });

// The rows of the party Vet store at `path`, read through a store opened on its own.
async function storeRows(path) {
  const store = openPartyVetStore({ path, mode: 'open' });
  try { return await store.entries(); } finally { store.close(); }
}

test('with a signed rail record the builder returns the six members, the rail record unchanged and the port\'s own sessionAdmission and readCommitmentReceipt', async (t) => {
  const { inputs, world } = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const capabilities = await buildSessionCapabilities(inputs);
  assert.deepEqual(Object.keys(capabilities).sort(), MEMBERS);
  assert.equal(capabilities.railAuthority, inputs.railAuthority);
  assert.equal(capabilities.sessionAdmission, world.port.sessionAdmission);
  assert.equal(capabilities.readCommitmentReceipt, world.port.readCommitmentReceipt);
});

test('direct capability construction rejects an unsigned or wrong-steward rail record and null before returning any member', async (t) => {
  const { inputs } = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const steward = railSteward(), other = railSteward();
  const records = {
    'an unsigned definition': { ...steward.railAuthority(), rail: steward.unsignedRail() },
    'a definition signed by another steward': { ...steward.railAuthority(), stewardClaim: other.stewardClaim, stewardPublicKey: other.stewardPublicKey },
    null: null,
    undefined,
  };
  for (const [label, railAuthority] of Object.entries(records)) {
    const refusal = await refusalOf(buildSessionCapabilities({ ...inputs, railAuthority }));
    assert.equal(refusal.name, 'TypeError', `${label}: ${refusal.message}`);
    assert.match(refusal.message, /railAuthority/, label);
  }
  assert.equal(existsSync(storePath(inputs.lease)), false, 'no refused build opened the party Vet store');
});

test('each member is built inside its own named step, the token admission in the nativeDemDelivery step, and the default step keeps the raw error', async (t) => {
  const { inputs } = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const steps = [];
  const naming = async (name, build) => {
    steps.push(name);
    try { return await build(); } catch (cause) { throw Object.assign(new Error(`TEST step ${name}`), { step: name, cause }); }
  };
  await buildSessionCapabilities(inputs, { step: naming });
  assert.deepEqual(steps, ['railAuthority', 'agreementAnchor', 'nativeDemDelivery', 'demDeliveryContext', 'sessionAdmission', 'readCommitmentReceipt']);
  // A connection other than the binding's refuses the token admission, inside the nativeDemDelivery step.
  const { authority } = inputs.walletSession;
  const moved = { ...inputs.walletSession, authority: { ...authority, context: () => ({ ...authority.context(), connectionId: 'TEST-another-connection' }) } };
  const refusal = await refusalOf(buildSessionCapabilities({ ...inputs, walletSession: moved }, { step: naming }));
  assert.equal(refusal.step, 'nativeDemDelivery');
  assert.match(String(refusal.cause?.code), /^tp1_/, refusal.cause?.message);
  const raw = await refusalOf(buildSessionCapabilities({ ...inputs, walletSession: moved }));
  assert.equal(raw.code, refusal.cause.code, 'the default step rejects with the admission refusal itself');
});

test('through buildSessionCapabilities alone over a finalized fixture port, the generated token builds the delivery capability and DEM context for the same binding; a test-only anchor with a different authority throws the raw anchor TypeError, and the valid control keeps the bound label', async (t) => {
  const { inputs } = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const label = tp1AuthorityLabel(inputs.binding);
  assert.equal(inputs.walletSession.artifactAnchor.authority, label, 'the finalized port declares the binding\'s own label');
  const capabilities = await buildSessionCapabilities(inputs);
  assert.deepEqual([capabilities.nativeDemDelivery.authority, capabilities.demDeliveryContext.authority], [label, label], 'both keep the label string, never the token');
  const foreign = { ...inputs.walletSession, artifactAnchor: { ...inputs.walletSession.artifactAnchor, authority: `TP1-${'f'.repeat(32)}` } };
  const refusal = await refusalOf(buildSessionCapabilities({ ...inputs, walletSession: foreign }));
  assert.equal(refusal.name, 'TypeError');
  assert.match(refusal.message, /exact seller native artifact anchor/);
});

test('the real opened seller key signs both Vet records through the composed provider\'s signBytes adapter; omitting that adapter makes provider construction throw TypeError', async (t) => {
  const { inputs, key } = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const signed = [];
  const counted = { claim: key.claim, sign: (bytes) => { signed.push(Buffer.from(bytes).toString('latin1')); return key.sign(bytes); } };
  const answer = await resolveBuyer(await buildSessionCapabilities({ ...inputs, key: counted }), buyerContext(inputs));
  assert.equal(answer.disposition, 'present', JSON.stringify(answer));
  assert.equal(answer.value.input.buyer.vetRecordRef.signer, key.claim);
  assert.deepEqual(signed.map((bytes) => bytes.startsWith(VET_RECORD_DOMAIN)), [true, true], 'the buyer and seller Vet records, each signed once by the key');
  const refusal = await refusalOf(buildSessionCapabilities({ ...inputs, key: { claim: key.claim } }));
  assert.equal(refusal.name, 'TypeError');
  assert.match(refusal.message, /must belong to the seller/);
});

test('the party Vet store is created on first construction, opened on restart, and retains the first call\'s row', async (t) => {
  const first = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const path = storePath(first.lease), input = buyerContext(first.inputs);
  assert.equal(existsSync(path), false);
  const answer = await resolveBuyer(await buildSessionCapabilities(first.inputs), input);
  assert.equal(answer.disposition, 'present', JSON.stringify(answer));
  await first.lease.closeAll();
  const written = await storeRows(path);
  assert.equal(written.length, 1, 'the provider wrote the job\'s party Vet row');

  const restarted = await first.restart();
  assert.notEqual(restarted.lease, first.lease, 'a fresh lease');
  const again = await resolveBuyer(await buildSessionCapabilities(restarted.inputs), input);
  assert.deepEqual(again.value.input.buyer.vetRecordRef, answer.value.input.buyer.vetRecordRef, 'the restarted provider answers from the retained row');
  await restarted.lease.closeAll();
  assert.deepEqual(await storeRows(path), written, 'the row is unchanged');
});

test('a build that fails after the party Vet store opened leaves the store to the lease, and the next start opens it with its row', async (t) => {
  const first = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const path = storePath(first.lease), input = buyerContext(first.inputs);
  await resolveBuyer(await buildSessionCapabilities(first.inputs), input);
  const refusal = await refusalOf(buildSessionCapabilities({ ...first.inputs, key: { claim: first.inputs.key.claim } }));
  assert.equal(refusal.name, 'TypeError', 'the provider refused after the store opened');
  await first.lease.closeAll();
  const written = await storeRows(path);
  const restarted = await first.restart();
  assert.equal((await resolveBuyer(await buildSessionCapabilities(restarted.inputs), input)).disposition, 'present');
  await restarted.lease.closeAll();
  assert.deepEqual(await storeRows(path), written, 'the row the first build wrote is kept');
});

test('the live Agreement adapter receives the host\'s observeIdentity callback and calls it during readAgreement; omitting it makes adapter construction throw a live or passive adapter needs observeIdentity', async (t) => {
  const fixture = startCliFixtureNode(t);
  const { inputs, world, identityReads } = await sessionCapabilityInputs(t, fixture);
  const { agreementAnchor } = await buildSessionCapabilities(inputs);
  const f = fixture.node.serve(world, (content) => { content.data[1].metadata.artifactKind = 'Agreement'; });
  const answer = await agreementAnchor.readAgreement({ logicalAddress: f.logicalAddress, writer: f.expectedWriter, agreementHash: contentHash(f.artifact), signedProjection: f.signed });
  assert.equal(answer.disposition, 'present', answer.reason);
  assert.ok(identityReads.count >= 1, 'the host\'s observer was asked during the read');
  const refusal = await refusalOf(buildSessionCapabilities({ ...inputs, observeIdentity: undefined }));
  assert.equal(refusal.name, 'TypeError');
  assert.match(refusal.message, /live or passive adapter needs observeIdentity/);
});

test('over the live adapter and the fixture node a present Agreement reads present, a contributed hash that differs is rejected, an unproven missing Agreement and an invalid native record are indeterminate, never absent', async (t) => {
  const fixture = startCliFixtureNode(t);
  const { inputs, world, identityReads } = await sessionCapabilityInputs(t, fixture);
  const { agreementAnchor } = await buildSessionCapabilities(inputs);
  const asAgreement = (content) => { content.data[1].metadata.artifactKind = 'Agreement'; };
  const read = (f, agreementHash = contentHash(f.artifact)) => agreementAnchor.readAgreement({ logicalAddress: f.logicalAddress, writer: f.expectedWriter, agreementHash, signedProjection: f.signed });
  const present = fixture.node.serve(world, asAgreement);
  assert.equal((await read(present)).disposition, 'present');
  assert.ok(fixture.node.servedReads.length > 0 && identityReads.count > 0, 'the node received the native read and the observer was asked');
  const differing = await read(present, 'e'.repeat(64));
  assert.deepEqual([differing.disposition, differing.authenticated], ['rejected', true], differing.reason);

  const missing = fixture.node.serve(world, asAgreement);
  missing.state.rows = [];
  const reads = fixture.node.servedReads.length, observed = identityReads.count;
  // Without a signed CREATE to name its address, the program is looked up in the name index.
  const unproven = await agreementAnchor.readAgreement({ logicalAddress: missing.logicalAddress, writer: missing.expectedWriter, agreementHash: contentHash(missing.artifact) });
  assert.equal(unproven.disposition, 'indeterminate', unproven.reason);
  assert.ok(fixture.node.servedReads.length > reads && identityReads.count > observed, 'the missing read reached the node after the observer');

  const invalid = fixture.node.serve(world, asAgreement);
  invalid.tx.signature = { ...invalid.tx.signature, data: `0x${'0'.repeat(128)}` };
  const unauthenticated = await read(invalid);
  assert.equal(unauthenticated.disposition, 'indeterminate', unauthenticated.reason);
  assert.match(unauthenticated.reason, /invalid/);
});

test('the configured Agreement reader keeps a buyer place on an unreadable address or an unproven nonce', async t => {
  const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
  const { agreementCreateProjection } = await import('./helpers/agreement-create-projection.mjs');
  const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
  const { finalizeFixedPriceAgreementContributions, sha256Hex } = await import('@kynesyslabs/dacs');
  const fixture = startCliFixtureNode(t);
  const { inputs } = await sessionCapabilityInputs(t, fixture);
  const f = await commitmentFixture(t, { early: true, vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  f.config.agreementAnchor = (await buildSessionCapabilities(inputs)).agreementAnchor;
  let proof = null, calls = 0;
  f.native.agreementExclusion = async projection => {
    assert.deepEqual(projection, signed);
    calls++;
    return proof;
  };
  const { agent, agreement } = await f.prepare();
  const signed = agreementCreateProjection(agreement);
  signed.content.reference_block = 100;
  signed.hash = sha256Hex(JSON.stringify(signed.content));
  signed.signature.data = '0x' + buyer.signBytes(Buffer.from(signed.hash)).toString('hex');
  const proposal = await f.proposal(agent, JOB);
  const response = await agent.receiveProposal(proposal);
  const next = await finalizeFixedPriceAgreementContributions(proposal.proposal.plan,
    [proposal.proposal.buyerContribution, response.contribution], contributionVerifier);
  const ask = () => agent.commitOnSignature({ jobId: JOB, agreement: next, signedProjection: agreementCreateProjection(next) });
  await agent.commitOnSignature({ jobId: agreement.jobId, agreement, signedProjection: signed });
  const native = { storageAddress: signed.content.to, programName: signed.content.data[1].programName, success: true };
  fixture.node.serveRecord({ native, state: { rows: [] }, tx: {}, block: {} });
  const held = { code: 'seller_signature_buyer_unresolved' };
  await assert.rejects(ask(), held);
  assert.equal(calls, 0, 'unreadable owner');
  native.owner = addressForClaim(inputs.key.claim);
  await assert.rejects(ask(), held);
  assert.equal(calls, 1, 'complete miss without proof');
  proof = { kind: 'number-used', hash: signed.hash, blockNumber: 104 };
  await assert.rejects(ask(), held);
  assert.equal(calls, 2, 'a used number cannot release the place');
  proof = { ...proof, hash: 'b'.repeat(64) };
  await assert.rejects(ask(), held);
  assert.equal(calls, 3, 'another transaction using the number cannot release the place');
  proof = { kind: 'room-10', hash: signed.hash, blockNumber: 115, blockHash: 'b'.repeat(64), checkedThroughBlock: 115 };
  await assert.rejects(ask(), held);
  assert.equal(calls, 4, 'one block too early cannot release the place');
  assert.equal(f.local.writes.length, 1);
  proof = { kind: 'room-10', hash: signed.hash, blockNumber: 116, blockHash: 'b'.repeat(64), checkedThroughBlock: 116 };
  assert.equal((await ask()).status, 'commitment-held');
  assert.equal(calls, 5);
  assert.deepEqual(agent.durableSessionOf(agreement.jobId).signatureCommitmentClosed, proof);
});
