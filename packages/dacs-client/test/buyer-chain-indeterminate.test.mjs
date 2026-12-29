// the source change decision cases ported from buyer-chain-readback-unit with an injected
// read-only adapter. The real opaque source capability is never invoked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { contentHash, DacsError } from '@kynesyslabs/dacs';
import { createBuyerChainReadback } from '../src/dacs/buyer-chain-readback.mjs';
import { DemosSr2Error } from '../src/dacs/demos-sr2-adapter.mjs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';
import { deliverableAddress, deliveryEvidenceAddress, listingPin } from '../src/dacs/purchase-protocol.mjs';
import { AGREEMENT, FIRST_OBSERVATION_MS, JOB_ID, LISTING, commitmentFixtureNode, SELLER, signedCreate } from './helpers/commitment-fixture-node.mjs';
import { committedPurchase } from './helpers/wire-committed-purchase.mjs';
import { JOB, party, PUBLIC_ENDPOINT, T0 } from './helpers/wire-client-fixture.mjs';
import { addressForClaim } from '../src/signatures.mjs';
const sourceCapability=createDevnetAgreementTransport({ boundary: readOnlyBoundary,expected:{network:'testnet',chainIdentity:'f'.repeat(64),pinVersion:'TEST-1',endpoint:'https://rpc.invalid/',transportAuthority:'TEST-owner'},transportOwner:{getContext(){throw Error('unused');},acquireConnectionFence(){throw Error('unused');}},journal:{get:async()=>null,put:async()=>{throw Error('read only');},entries:async()=>[],withWalletLock:(_k,w)=>w()}});
const seller='did:demos:agent:'+'a'.repeat(64),jobId='01HZY3K8V9Q2W4E6R7T8Y9X0AB',address='dacs4:deliverable:'+jobId;
const signedProjection={hash:'b'.repeat(64),content:{from:'0x'+'a'.repeat(64),to:'stor-'+'c'.repeat(40),data:['storageProgram',{metadata:{logicalAddress:address,artifactKind:'Deliverable'}}]},signature:{type:'ed25519',data:'00'}};
const listing={listingId:'TEST',listingVersion:1,seller:{identity:{presentedBy:seller}}};
for(const [label,error] of [['unmarked adapter invalid',new DemosSr2Error('invalid','node bytes did not authenticate')],['foreign invalid',Object.assign(new Error('foreign'),{code:'invalid'})],['invalid lookalike',{code:'invalid',contradiction:true,message:'node flag'}]])test(`the source change ${label} stays indeterminate`,async()=>{
 const chain=createBuyerChainReadback({sourceCapability,reader:{read:async()=>{throw error;},verifyReceipt:async()=>{throw Error('must not verify a missing record');}}});
 const result=await chain.readDeliverable({jobId,agreementHash:'d'.repeat(64),listing,seller,signedProjection,receiptContentHash:'e'.repeat(64),deliveryBinding:{jobId,agreementHash:'d'.repeat(64),listing:{listingId:listing.listingId,version:listing.listingVersion,contentHash:contentHash(listing)},payloadHash:'e'.repeat(64)}});
 assert.equal(result.status,'indeterminate',JSON.stringify(result));assert.equal(result.code,'invalid');
});
test('the source change an SDK permanent error before commitment authentication stays indeterminate',async()=>{
 const agreement={jobId,parties:[{role:'buyer',primaryClaim:'did:demos:agent:'+'e'.repeat(64)},{role:'seller',primaryClaim:seller}],listingRef:{listingId:'TEST',version:1,contentHash:'f'.repeat(64)}};
 const logicalAddress='dacs3:commit:'+jobId,artifact={TEST:'unauthenticated shape'},projection=structuredClone(signedProjection);projection.content.data[1].metadata={logicalAddress,artifactKind:'FinalityCommitmentRecord'};
 const chain=createBuyerChainReadback({sourceCapability,reader:{read:async()=>({status:'present',artifact,artifactKind:'FinalityCommitmentRecord',receipt:{writer:seller,logicalAddress,contentHash:contentHash(artifact),transactionRef:{value:projection.hash},nativeAddress:projection.content.to}}),verifyReceipt:async()=> 'valid'}});
 const result=await chain.readCommitment({agreement,listing,seller,signedProjection:projection});
 assert.equal(result.status,'indeterminate',JSON.stringify(result));
});

const causeChain = (error) => { const chain = []; for (let at = error; at instanceof Error && chain.length < 6; at = at.cause) chain.push(at); return chain; };

// A committed purchase whose chain answers come from an injected reader: `verdict` is the receipt answer and
// `record` the native commitment the reader returns; `reads` and `receiptChecks` count the reader's calls.
async function injectedCommitment(sourceCapability, { record, factory = createBuyerChainReadback } = {}) {
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT });
  const sellerClaim = made.listing.signature.signer, logicalAddress = `dacs3:commit:${JOB}`;
  const projection = { hash: 'c'.repeat(64), content: { from: addressForClaim(sellerClaim), to: 'stor-commitment', data: ['storageProgram', { metadata: { logicalAddress, artifactKind: 'FinalityCommitmentRecord' } }] }, signature: { type: 'ed25519', data: '00' } };
  const artifact = record ?? made.anchored.record;
  const state = { verdict: 'valid', reads: 0, receiptChecks: 0, now: T0 };
  const receipt = { ...made.anchored.anchorReceipt, writer: sellerClaim, contentHash: contentHash(artifact), transactionRef: { kind: 'demos-storage-program', value: projection.hash } };
  const reader = { read: async () => { state.reads++; return { status: 'present', artifact, artifactKind: 'FinalityCommitmentRecord', receipt }; },
    verifyReceipt: async () => { state.receiptChecks++; return state.verdict; } };
  const chain = factory({ sourceCapability, reader, now: () => state.now });
  const read = (fresh = false) => chain.readCommitment({ agreement: made.agreement, listing: made.listing, seller: sellerClaim, signedProjection: projection, fresh });
  return { made, state, read };
}

function assertLocalHold(result) {
  assert.equal(result.status, 'indeterminate', result.reason);
  assert.equal(result.address, 'dacs3:commit:' + JOB);
  assert.equal(result.authenticated, undefined);
  assert.equal(result.anchored, undefined);
  assert.ok(result.reason);
}

test('a bad local signature cannot reject a matching or contradictory seller commitment', async () => {
  const node = await commitmentFixtureNode();
  const other = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT, price: '2' });
  for (const record of [undefined, other.anchored.record]) {
    const c = await injectedCommitment(node.sourceCapability, { record });
    const { signatures } = c.made.agreement;
    for (const [index, signature] of signatures.entries()) {
      const original = signature.value;
      signature.value = signatures[1 - index].value;
      assertLocalHold(await c.read(true));
      signature.value = original;
    }
    const valid = await c.read(true);
    assert.deepEqual([valid.status, valid.authenticated], record ? ['rejected', true] : ['verified', undefined]);
  }
});

test('an unrelated Listing invalidates cached evidence for the job even when the original Listing returns', async () => {
  const node = await commitmentFixtureNode(), c = await injectedCommitment(node.sourceCapability);
  const original = c.made.listing;
  assert.equal((await c.read()).status, 'verified');
  c.made.listing = (await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT, listingId: 'other' })).listing;
  assertLocalHold(await c.read(true));
  c.made.listing = original;
  const reads = c.state.reads;
  assert.equal((await c.read()).status, 'verified');
  assert.equal(c.state.reads, reads + 1);
});

// Substitute only this reader's verifier so the exact same bytes can become unverifiable on a cache hit.
async function interruptibleReader() {
  const target = new URL('../src/dacs/buyer-chain-readback.mjs?verifier-outage', import.meta.url).href;
  const original = new URL('../src/dacs/purchase-protocol.mjs', import.meta.url).href;
  const source = `
    export * from '${original}';
    import { commitmentVerifier as verify } from '${original}';
    let unavailable = false;
    export function outage(value) { unavailable = value; }
    export function commitmentVerifier(input) {
      if (unavailable && input.purpose === 'agreement') throw new Error('TEST verifier unavailable');
      return verify(input);
    }`;
  const url = 'data:text/javascript,' + encodeURIComponent(source);
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === target && specifier === './purchase-protocol.mjs') return { url, shortCircuit: true };
    return next(specifier, context);
  } });
  try { return { factory: (await import(target)).createBuyerChainReadback, outage: (await import(url)).outage }; }
  finally { hook.deregister(); }
}

test('an unavailable Agreement verifier prevents cache reuse and erases the prior verification', async () => {
  const node = await commitmentFixtureNode(), { factory, outage } = await interruptibleReader();
  const c = await injectedCommitment(node.sourceCapability, { factory });
  assert.equal((await c.read()).status, 'verified');
  outage(true);
  assertLocalHold(await c.read());
  assertLocalHold(await c.read(true));
  outage(false);
  const reads = c.state.reads;
  assert.equal((await c.read()).status, 'verified');
  assert.equal(c.state.reads, reads + 1);
});

test('ordinary commitment, delivery and payment evidence reads retain verified evidence on a foreign fault and evict a receipt cache after failed reauthentication', async (t) => {
  await t.test('a foreign fault at the source leaves each read indeterminate with its cause', async () => {
    // The commitment read fails at the record itself, the other two at the name index.
    const recordNode = await commitmentFixtureNode(), listNode = await commitmentFixtureNode(), injected = new Error('TEST foreign fault');
    recordNode.fail('storage', injected);
    listNode.fail('searchStoragePrograms', injected);
    const [recordChain, chain] = [recordNode, listNode].map(({ sourceCapability }) => createBuyerChainReadback({ sourceCapability, now: () => FIRST_OBSERVATION_MS }));
    const agreementHash = 'd'.repeat(64), payloadHash = 'e'.repeat(64);
    const deliveryBinding = { jobId: JOB_ID, agreementHash, listing: listingPin(LISTING), payloadHash };
    const reads = {
      commitment: recordChain.readCommitment({ agreement: AGREEMENT, listing: LISTING, seller: SELLER.claim, signedProjection: recordNode.projection, fresh: true }),
      deliverable: chain.readDeliverable({ jobId: JOB_ID, agreementHash, listing: LISTING, seller: SELLER.claim, deliveryBinding, receiptContentHash: payloadHash, settlementId: 'TEST-settlement',
        signedProjection: signedCreate({ TEST: 'deliverable' }, { logicalAddress: deliverableAddress(JOB_ID), artifactKind: 'Deliverable' }) }),
      deliveryEvidence: chain.readDeliveryEvidence({ agreement: AGREEMENT, listing: LISTING, seller: SELLER.claim,
        signedProjection: signedCreate({ TEST: 'evidence' }, { logicalAddress: deliveryEvidenceAddress(JOB_ID), artifactKind: 'SettlementEvidence' }) }),
    };
    for (const [name, pending] of Object.entries(reads)) {
      const result = await pending;
      assert.equal(result.status, 'indeterminate', name);
      assert.equal(result.authenticated, undefined, name);
      assert.ok(causeChain(result.cause).includes(injected), `${name} keeps the source error as its cause`);
    }
  });
  await t.test('a failed fresh receipt reauthentication evicts the cached commitment and keeps no verdict', async () => {
    const node = await commitmentFixtureNode();
    const c = await injectedCommitment(node.sourceCapability);
    const verified = await c.read();
    assert.equal(verified.status, 'verified', JSON.stringify(verified));
    assert.deepEqual(await c.read(), verified, 'a second read reuses the verified commitment');
    assert.equal(c.state.reads, 1);
    c.state.verdict = 'indeterminate';
    const failed = await c.read(true);
    assert.equal(failed.status, 'indeterminate');
    assert.equal(failed.authenticated, undefined);
    c.state.verdict = 'valid';
    assert.equal((await c.read()).status, 'verified');
    assert.equal(c.state.reads, 3, 'the evicted entry is read again');
  });
});

test('readCommitment with malformed local now refuses before resume; a permanent resume error rejects only after authenticated attributable resolution, while an unauthenticated record stays indeterminate', async (t) => {
  const node = await commitmentFixtureNode();
  const seller = party(2);
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT });
  const unsigned = { ...made.anchored.record, agreementHash: 'd'.repeat(64) };
  delete unsigned.signature;
  // The seller signed a record that binds another Agreement: an authenticated contradiction of this purchase.
  const contradicting = { ...unsigned, signature: { algorithm: 'ed25519', signer: seller.claim, value: seller.sign(Buffer.from(`dacs-finality-commitment:v1:${contentHash(unsigned)}`, 'utf8')).toString('base64url') } };
  for (const now of [Number.NaN, -1, 1.5, '1793102400000']) await t.test(`a local clock of ${String(now)}`, async () => {
    const c = await injectedCommitment(node.sourceCapability, { record: contradicting });
    c.state.now = now;
    const result = await c.read(true);
    assert.equal(result.status, 'indeterminate', JSON.stringify(result));
    assert.equal(result.authenticated, undefined);
    assert.match(result.reason, /local commitment clock/);
    assert.equal(c.state.receiptChecks, 1, 'only the read\'s own receipt check ran: no resume');
  });
  await t.test('an authenticated seller record that contradicts the purchase', async () => {
    const c = await injectedCommitment(node.sourceCapability, { record: contradicting });
    const result = await c.read(true);
    assert.deepEqual({ status: result.status, authenticated: result.authenticated }, { status: 'rejected', authenticated: true });
  });
  await t.test('a record whose signature does not verify', async () => {
    const c = await injectedCommitment(node.sourceCapability, { record: { ...contradicting, signature: { ...contradicting.signature, value: made.anchored.record.signature.value } } });
    const result = await c.read(true);
    assert.equal(result.status, 'indeterminate', JSON.stringify(result));
    assert.equal(result.authenticated, undefined);
  });
});
