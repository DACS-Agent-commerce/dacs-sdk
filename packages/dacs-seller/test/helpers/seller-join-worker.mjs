import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, compositeVerificationAddress, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { createDevnetDemoAgreementContextProvider } from '../../src/devnet-demo/agreement-context.mjs';
import { resumeContext } from '../../src/dacs/seller-context-recovery.mjs';
import { verifyComponent } from '../../src/dacs/listing.mjs';
import { productionFixture, recordFor } from './vet-production-fixture.mjs';
import { inCodeSessionRegistry } from './session-registry-fixture.mjs';
import { checkAnswer } from '../../src/dacs/seller-presentation.mjs';
import { seller, NOW } from './protocol-fixture.mjs';

const [, , directory, cut] = process.argv;
const file = join(directory, 'saved.json');
const disk = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { rows: {}, issues: 0, signs: 0, writes: 0, evaluations: 0 };
function save(step) {
  writeFileSync(file, JSON.stringify(disk));
  if (cut === step) process.kill(process.pid, 'SIGKILL');
}
const store = {
  entries: () => Object.entries(disk.rows),
  read: key => disk.rows[key] ?? null,
  update(key, change) {
    const next = change(structuredClone(this.read(key)), this.entries);
    if (next !== undefined) {
      disk.rows[key] = next;
      save(next.seller ? 'answer' : next.directedRecord ? 'records' : next.presentation?.signing.state ?? (next.issuance ? 'issued' : 'binding'));
    }
    return this.read(key);
  },
};

const w = productionFixture();
const input = w.input(), { jobId, buyer } = input.scope;
const base = w.listing.buyerRequirement;
const hash = value => sha256Hex(canonicalize(value));
const receipt = record => ({ transactionRef: { value: hash(record) }, writer: record.signature.signer, contentHash: contentHash(record), state: 'finalized',
  logicalAddress: compositeVerificationAddress(jobId, record.evaluatedParty) });
const signedRecord = row => row.signature && { ...row.body, signature: row.signature };
if (!disk.own) {
  const { signature, ...body } = await recordFor({ jobId, identityBundle: input.buyerIdentityBundle, requirement: base }, seller);
  const { snapshotHash: registryHash } = await inCodeSessionRegistry(jobId);
  disk.own = { operationId: hash(body), body, signature: null, receipt: null, evaluator: seller.claim,
    registryHash, presence: { sessionRecipeRegistrySnapshotHash: registryHash } };
  disk.fixtureSignature = signature;
  save('decision');
}
const directedVet = {
  saved: () => disk.own,
  finish() {
    if (!disk.own.signature) {
      disk.own.signature = disk.fixtureSignature;
      disk.writes++;
      disk.own.receipt = receipt(signedRecord(disk.own));
      save('written');
    }
    return disk.own;
  },
};
const issued = { issuer: buyer, jobId, seller: seller.claim, sessionNonce: 'a'.repeat(32), expiresAt: NOW + 60_000 };
const counterparty = {
  issueChallenge({ idempotencyKey }) {
    assert.equal(Object.values(disk.rows)[0].issuance.key, idempotencyKey);
    if (disk.key) assert.equal(idempotencyKey, disk.key);
    else {
      disk.key = idempotencyKey;
      disk.issues++;
      save('challenge');
    }
    return issued;
  },
  readRecord({ identityBundle, requirement }) {
    return disk.other ? { status: 'present', record: disk.other } : {
      status: 'unattempted', issuer: buyer, jobId, bundleHash: identityBundleHash(identityBundle), requirementHash: hash(requirement),
    };
  },
  async evaluate(request) {
    disk.evaluations++;
    disk.other = await recordFor(request);
    save('evaluated');
    return disk.other;
  },
};
const wallet = {
  claim: seller.claim,
  signBytes(bytes, request) {
    assert.equal(Object.values(disk.rows)[0].presentation.signing.reservation, request.reservation);
    assert.equal(bytes.toString('hex'), request.signedBytes);
    disk.signs++;
    disk.signature = Buffer.from(w.config.wallet.signBytes(bytes)).toString('base64url');
    disk.request = request;
    save('signed');
    return disk.signature;
  },
  reconcilePresentationSignature(request) {
    if (disk.signature) assert.deepEqual(request, disk.request);
    return Buffer.from(JSON.stringify({ ...request, ...(!disk.signature ? { status: 'unsigned' } : { status: 'signed', signature: disk.signature }) }));
  },
};
const provider = createDevnetDemoAgreementContextProvider({ ...w.config, store, wallet, counterparty: null,
  anchor: { ...w.anchor, publish: () => assert.fail('unexpected write'), verifyReceipt: () => 'valid' } });
const ports = {
  directedVet, counterparty, signedRecord, endCheck: () => assert.fail('unexpected close'),
  expectedEvaluations: session => ({ ok: true, evaluations: { buyerAboutSeller: { session, subject: seller.claim, evaluator: buyer, requirement: hash(base) } } }),
  BASE_REQUIREMENT: base, possibleRequirements: () => new Map([[hash(base), base]]),
  prepareSellerAnswer(value, { evaluation, now, identity }) {
    const bundle = { ...identity, presentedAt: now, sessionNonce: value.sessionNonce };
    delete bundle.presentation;
    return { bundle, challenge: { for: evaluation, nonce: value.sessionNonce, until: value.expiresAt },
      signedBytes: Buffer.from('dacs-bundle-presentation:v1:' + identityBundleHash(bundle)) };
  },
  checkAnswer,
  deps: { nowMs: () => NOW, resolve: async () => null, resolveRecipe: async () => null, isRecipeSignerAuthorized: () => false,
    isVerifyResultSignerAuthorized: () => false, resolvePublicKey: signature => signature.signer, verify: verifyComponent, verifyAuthorityAttestation: () => 'unresolved' },
  receiptOf: record => ({ from: 'chain', receipt: receipt(record) }),
  otherSide(_, [{ from, record }], question, _deps, receiptOf) {
    assert.equal(from, 'evaluator');
    assert.equal(question.evaluation.evaluator, buyer);
    disk.copy = record;
    save('copies');
    return { state: 'fetched', copies: [{ verification: { status: 'valid', record }, receipt: receiptOf(record).receipt }] };
  },
};
provider.bindCounterparty(ports);
assert.throws(() => provider.bindCounterparty(ports), TypeError);
const options = { writable: () => true };
const answer = Object.keys(disk.rows).length ? await resumeContext(provider, input)(options) : await provider.resolveBuyer(input, options);
assert.equal(answer.disposition, 'present');
assert.deepEqual([disk.issues, disk.signs, disk.evaluations, disk.writes], [1, 1, 1, 1]);
if (disk.outcome) assert.deepEqual(answer, disk.outcome);
disk.outcome = answer;
save('finished');
