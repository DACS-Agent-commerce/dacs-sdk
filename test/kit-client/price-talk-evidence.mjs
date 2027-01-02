// Passive observations only. Neither host gets a reader, a record or a decision from here.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contentHash, ed25519Verify, isCanonicalBase64Url, parseDemosAgentClaimReference, publicKeyFromRaw, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { baseUnits } from '@kynesyslabs/dacs/canonical';
import { readNegotiationMessage } from '@kynesyslabs/dacs/negotiate';
import { inspectListingTerms } from '@kynesyslabs/dacs/wire';
import { PARTY_VET_STORE_FILE } from '../../packages/dacs-seller/src/cli/testnet-capabilities.mjs';
import { readTalkSnapshot } from '../../packages/dacs-seller/src/dacs/negotiation/store.mjs';

const kind = tx => tx.content.type === 'native' ? 'native' : tx.content.data[1].metadata.artifactKind;
export function writtenOnce(world, type) {
  const match = tx => kind(tx) === type;
  const sent = world.node.broadcasts.filter(match);
  assert.equal(sent.length, 1, type);
  assert.deepEqual(world.signedTransactions.filter(match).map(tx => tx.hash), [sent[0].hash]);
  assert.ok(world.node.applied.has(sent[0].hash));
  return sent[0];
}

export function checkRecords(world, operation) {
  const { jobId } = operation.terms.protocol;
  const { contextAcceptance, vet } = operation.state.protocol;
  const { buyer, seller } = contextAcceptance.resolved.input;
  const db = new DatabaseSync(join(world.dataDirectory, PARTY_VET_STORE_FILE), { readOnly: true });
  let row;
  try {
    row = JSON.parse(db.prepare("SELECT value FROM jobs WHERE key LIKE 'party-vet/%' AND json_extract(value, '$.jobId') = ?").get(jobId).value);
  } finally { db.close(); }
  const writes = world.node.broadcasts.filter(tx => kind(tx) === 'CompositeVerificationRecord');
  assert.equal(writes.length, 2);
  for (const [role, subject, direction] of [['buyer', buyer, 'sellerAboutBuyer'], ['seller', seller, 'buyerAboutSeller']]) {
    const record = role === 'buyer' ? row.directedRecord : row.counterpartyRecord;
    assert.equal(record.jobId, jobId);
    assert.equal(record.overallDecision, 'pass');
    assert.equal(record.evaluatedParty, subject.identityBundle.presentedBy);
    assert.equal(record.signature.signer, role === 'seller' ? buyer.identityBundle.presentedBy : seller.identityBundle.presentedBy);
    assert.equal(vet[direction].result, 'pass');
    const { anchor, contentHash: hash } = subject.vetRecordRef;
    assert.equal(contentHash(record), hash);
    const tx = writes.find(tx => tx.content.data[1].metadata.logicalAddress === anchor.locator);
    assert.ok(tx && world.node.applied.has(tx.hash));
    assert.equal(contentHash(tx.content.data[1].data), hash);
  }
}

// Use the same authenticated, read-only snapshot as seller status. Wait only
// for the real workers to advance. A malformed record fails immediately.
// `next` is the buyer's own next step, which its caller repeats. `looks` is how often it looks before it gives up.
export async function observeTalk(world, jobId, ready, next = () => new Promise(resolve => setTimeout(resolve, 50)), looks = 300) {
  const root = join(world.dataDirectory, 'seller', 'negotiation');
  const name = sha256Hex('seller\0' + jobId);
  let refused = 0;
  for (let attempt = 0; attempt < looks; attempt++) {
    if (existsSync(join(root, name, 'talk.json'))) {
      // This reader takes no lock. It can meet a file that the seller is replacing, so only a lasting refusal counts.
      const { record } = await readTalkSnapshot(root, name).then(read => { refused = 0; return read; }, error => {
        if (++refused > 5) throw error;
        return {};
      });
      if (record && ready(record)) return record;
    }
    await next();
  }
  assert.fail('The hosts did not produce the required price talk evidence');
}

export function readTurn(record, index) {
  const entry = record.transcript.at(index);
  const members = [record.session.buyer, record.session.seller].map(({ primaryClaim }) => ({
    claim: primaryClaim, keyType: 'ed25519', publicKey: parseDemosAgentClaimReference(primaryClaim).publicKey,
  }));
  const checked = readNegotiationMessage(Buffer.from(entry.message, 'base64url'), record.channelId, members);
  assert.equal(checked.decision, 'pass');
  assert.equal(checked.messageHash, entry.messageHash);
  assert.equal(checked.message.sequence, entry.sequence);
  return checked.message;
}

const os = amount => BigInt(baseUnits(amount, 9));
export function agreedPrice(world, record, topPrice) {
  const { session, transcript } = record;
  assert.equal(session.status, 'accepted');
  const proposal = readTurn(record, -2);
  const accept = readTurn(record, -1);
  assert.ok(['offer', 'counter'].includes(proposal.type));
  assert.equal(accept.type, 'accept');
  assert.notEqual(accept.sender, proposal.sender);
  assert.equal(accept.refs.repliesTo, proposal.sequence);
  assert.equal(accept.body.acceptedSequence, proposal.sequence);
  assert.equal(accept.sequence, session.agreed.sequence);
  assert.equal(session.lastMessageHash, transcript.at(-1).messageHash);
  const { amount, currency } = proposal.body.price;
  assert.deepEqual({ amount, currency }, { amount: session.agreed.amount, currency: 'DEM' });
  assert.equal(session.agreed.currency, 'DEM');
  const { range } = inspectListingTerms(world.verification.listing);
  assert.ok(os(amount) >= os(range.lower) && os(amount) <= os(range.upper));
  assert.ok(os(amount) >= os(world.config.negotiation.settings.lowestPrice));
  assert.ok(os(amount) <= os(topPrice));
  return { amount, currency, amountOs: baseUnits(amount, 9) };
}

export function checkAgreement(record, operation, price) {
  const artifact = record.agreement.finalized;
  assert.equal(artifact.jobId, operation.terms.protocol.jobId);
  assert.equal(artifact.derivedFromPattern, 'rfq');
  assert.deepEqual(artifact.derivedFromChannel, {
    subnet: record.channelId, lastMessageHash: record.session.lastMessageHash,
  });
  assert.deepEqual(artifact.listingRef, record.session.listingPin);
  assert.deepEqual(artifact.terms.price, { amount: price.amount, currency: 'DEM' });
  if ('payeeBoundAgreementVersion' in artifact) {
    assert.deepEqual(artifact.terms.payoutBindings, [{
      payeeAddress: operation.terms.seller.payee,
      phaseIndex: 2,
      railId: artifact.terms.rail.railId,
    }]);
  }
  const hash = contentHash(artifact);
  const domain = 'agreementVersion' in artifact ? 'dacs-agreement:v1:' : 'dacs-payee-bound-agreement:v1:';
  const expectedBytes = signedBytes(domain, hash);
  assert.equal(artifact.signatures.length, 2);
  for (const role of ['buyer', 'seller']) {
    const claim = record.session[role].primaryClaim;
    assert.equal(artifact.parties.find(p => p.role === role).primaryClaim, claim);
    const matches = artifact.signatures.filter(s => s.party === claim);
    assert.equal(matches.length, 1);
    const [sig] = matches;
    assert.equal(sig.algorithm, 'ed25519');
    assert.ok(isCanonicalBase64Url(sig.value));
    const rawSig = Buffer.from(sig.value, 'base64url');
    assert.equal(rawSig.length, 64);
    const key = publicKeyFromRaw(parseDemosAgentClaimReference(claim).publicKey);
    assert.equal(ed25519Verify(expectedBytes, rawSig, key), true);
  }
  assert.equal(operation.terms.agreementHash, hash);
  assert.equal(operation.state.protocol.agreement.hash, hash);
  assert.deepEqual(operation.state.protocol.agreement.terms.price, price);
  assert.deepEqual(operation.terms.price, price);
}

export function checkCommitmentPayload(tx, { jobId, agreementHash, listingPin, parties }) {
  const data = tx.content.data[1].data;
  assert.equal(data.finalityCommitmentVersion, '1');
  assert.equal(data.jobId, jobId);
  assert.equal(data.agreementHash, agreementHash);
  assert.equal(data.pattern, 'rfq');
  assert.deepEqual(data.listingRef, listingPin);
  assert.deepEqual(data.parties, parties);
}

export function checkSettlementEvidencePayload(tx, { jobId, txHash, price }) {
  const data = tx.content.data[1].data;
  assert.equal(data.evidenceVersion, '1');
  assert.equal(data.jobId, jobId);
  assert.equal(data.phase, 'pay-dem');
  assert.equal(data.outcome, 'success');
  assert.equal(data.paymentTxRefs.length, 1);
  assert.equal(data.paymentTxRefs[0].kind, 'demos');
  assert.equal(data.paymentTxRefs[0].txHash, txHash);
  assert.deepEqual(data.paymentAmount, { amount: price.amount, currency: 'DEM' });
  assert.equal(baseUnits(data.paymentAmount.amount, 9), price.amountOs);
}

export function checkDeliverablePayload(tx, { jobId, agreementHash, listingPin, producer }) {
  const { data, metadata } = tx.content.data[1];
  assert.equal(metadata.logicalAddress, `dacs4:deliverable:${jobId}`);
  assert.equal(data.reportVersion, '1');
  assert.equal(data.jobId, jobId);
  assert.equal(data.agreementHash, agreementHash);
  assert.equal(data.producer, producer);
  assert.deepEqual(data.listing, listingPin);
}
