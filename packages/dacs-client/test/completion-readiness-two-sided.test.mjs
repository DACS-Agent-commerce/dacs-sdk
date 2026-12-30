import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ARTIFACT_SEPARATORS, bundleAddress, canonicalize, compositeVerificationAddress, contentHash,
  finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, paymentEvidenceAddress, sha256Hex,
} from '@kynesyslabs/dacs';
import { evaluateCompletionReadiness, COMPLETION_READINESS_STANDARD_PIN } from '../src/dacs/completion-readiness.mjs';
import { protocolView } from '../src/dacs/protocol-purchases.mjs';
import { verifyDemosSignature } from '../src/signatures.mjs';

const JOB = '01J8ME0SXKQ4T9V2RC5HJ6WX7D', OTHER_JOB = '01J8ME0SXKQ4T9V2RC5HJ6WX7E';
const NOW = 1_790_000_000_000, H = 'a'.repeat(64);
const REQUIREMENT_COUNT = 46;
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// Test-only Ed25519 wallet derived from a label, so every signed value in the
// fixture is the same on every run. The keys exist nowhere else.
function deterministicWallet(label) {
  const seed = createHash('sha256').update(`completion-readiness-test:${label}`).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(12);
  return {
    address: `0x${raw.toString('hex')}`,
    claim: `did:demos:agent:${raw.toString('hex')}`,
    signBytes: (bytes) => sign(null, Buffer.from(bytes), privateKey),
  };
}

const ref = (locator, contentHash, signer) => ({ anchor: { kind: 'storage-program', locator }, contentHash, ...(signer ? { signer } : {}) });
const receipt = (logicalAddress, contentHash, writer) => ({
  receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress,
  nativeAddress: `stor-${'b'.repeat(40)}`, contentHash, writer, nonce: '4',
  transactionRef: { kind: 'demos', value: H }, state: 'finalized', observationDisposition: 'established',
  observedAt: NOW, blockRef: { id: H, height: '120', timestamp: NOW }, evidence: { kind: 'untrusted-test-proof', value: 'no-consensus-authority' },
});

function fixture(walletLabel = 'default') {
  const buyer = deterministicWallet(`${walletLabel}:buyer`), seller = deterministicWallet(`${walletLabel}:seller`);
  const terms = {
    buyer: { wallet: buyer.address }, seller: { claim: seller.claim, payee: seller.address },
    listing: { listingId: 'readiness-report', version: 1, contentHash: H }, price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' },
    protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: JOB,
      transportBinding: { source: 'devnet-agreement-transport/v1' }, orchestration: 'seller-as-phase-orchestrator-v1' },
  };
  const unsigned = {
    payeeBoundAgreementVersion: '1', jobId: JOB, listingRef: { ...terms.listing },
    // DACS-2 §7.7.2: each composite is signed by the counterparty that ran Vet.
    parties: [buyer, seller].map((wallet, index) => ({ role: index === 0 ? 'buyer' : 'seller', primaryClaim: wallet.claim,
      bundleHash: H, vetRecordRef: ref(compositeVerificationAddress(JOB, wallet.claim), H, (index === 0 ? seller : buyer).claim) })),
    terms: { deliverable: { deliverableType: 'storage-program', hash: H }, price: { amount: '2.5', currency: 'DEM' },
      rail: { railId: 'demos-native:DEM', railVersion: 1 }, deadline: NOW + 60_000,
      payoutBindings: [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: seller.address }] },
    derivedFromPattern: 'fixed-price', generatedAt: NOW - 10_000,
  };
  const agreementHash = contentHash(unsigned);
  const artifact = { ...unsigned, signatures: [buyer, seller].map((wallet) => ({ party: wallet.claim, algorithm: 'ed25519',
    value: wallet.signBytes(Buffer.from(`${ARTIFACT_SEPARATORS.PayeeBoundAgreementDocument}${agreementHash}`)).toString('base64url') })) };
  const report = { reportVersion: '1', jobId: JOB, agreementHash, producer: seller.claim, text: 'Purchased report' };
  const payloadHash = contentHash(report), d = `dacs4:deliverable:${JOB}`, e = `dacs4:evidence:${JOB}`;
  const message = `${ARTIFACT_SEPARATORS.FaultAttestationBundle}${H}`;
  const operation = { terms, status: 'settled_verified', state: { protocol: {
    stage: 'delivered', agreement: { artifact, hash: agreementHash, terms: {}, ref: ref(fixedPriceAgreementLogicalAddress(JOB), agreementHash),
      anchorReceipt: receipt(fixedPriceAgreementLogicalAddress(JOB), agreementHash, buyer.claim) },
    commitment: { status: 'verified', contentHash: H, signer: seller.claim,
      ref: ref(finalityCommitmentAddress(JOB), H, seller.claim), anchorReceipt: receipt(finalityCommitmentAddress(JOB), H, seller.claim) },
    transfer: { txHash: H, blockNumber: 120 }, paymentEvidence: { txHash: H, blockNumber: 120,
      ref: ref(paymentEvidenceAddress(JOB, 'demos-native:DEM', 2), H), anchorReceipt: receipt(paymentEvidenceAddress(JOB, 'demos-native:DEM', 2), H, seller.claim) },
    delivery: { status: 'delivered', report, payloadHash, deliverableRef: ref(d, payloadHash), anchorReceipt: receipt(d, payloadHash, seller.claim),
      evidenceHash: H, evidenceRef: ref(e, H), evidenceReceipt: receipt(e, H, seller.claim) },
    bundle: { bundleHash: H, message, buyerCopyHash: H, buyerSignature: buyer.signBytes(Buffer.from(message)).toString('base64url'),
      sellerSignature: seller.signBytes(Buffer.from(message)).toString('base64url'), buyerCopyRef: ref(bundleAddress(JOB, 'buyer'), H), sellerCopyRef: ref(bundleAddress(JOB, 'seller'), H) },
  } } };
  return { operation, buyer, seller, p: operation.state.protocol };
}
const evaluate = (f) => evaluateCompletionReadiness(f.operation, protocolView(f.operation));
const row = (result, id) => { const found = result.requirements.find((r) => r.id === id); assert.ok(found, id); return found; };
function expect(f, id, status, code) {
  const result = evaluate(f); assert.equal(result.status, 'held');
  assert.equal(row(result, id).status, status); assert.equal(row(result, id).code, code);
}

// JSON objects can shadow primitive-conversion methods with null.
const scalarCases = [
  ['seller.claim', (f, v) => { f.operation.terms.seller.claim = v; }, 'purchase.scope', 'scope.invalid'],
  ['transfer.txHash', (f, v) => { f.p.transfer.txHash = v; }, 'payment.observation', 'payment.shape'],
  ['commitment reference contentHash', (f, v) => { f.p.commitment.ref.contentHash = v; }, 'commitment.receipt', 'receipt.hash'],
  ['payment reference contentHash', (f, v) => { f.p.paymentEvidence.ref.contentHash = v; }, 'payment.receipt', 'receipt.hash'],
  ['delivery evidence reference contentHash', (f, v) => { f.p.delivery.evidenceRef.contentHash = v; }, 'delivery.receipt', 'receipt.hash'],
  ['bundle.bundleHash', (f, v) => { f.p.bundle.bundleHash = v; }, 'bundle.buyer.signature', 'bundle.signature-invalid'],
  ['bundle buyer signature', (f, v) => { f.p.bundle.buyerSignature = v; }, 'bundle.buyer.signature', 'bundle.signature-noncanonical'],
  ['bundle seller signature', (f, v) => { f.p.bundle.sellerSignature = v; }, 'bundle.seller.signature', 'bundle.signature-noncanonical'],
  ...['substrate', 'finalityProfile'].map((key) => [`receipt ${key}`, (f, v) => { f.p.agreement.anchorReceipt[key] = v; }, 'agreement.receipt', 'receipt.shape']),
  ...['evidence', 'transactionRef'].map((key) => [`receipt ${key}.kind`, (f, v) => { f.p.agreement.anchorReceipt[key].kind = v; }, 'agreement.receipt', 'receipt.shape']),
  ['Agreement signature party', (f, v) => { f.p.agreement.artifact.signatures[0].party = v; }, 'agreement.signed', 'agreement.shape'],
  ['Agreement signature value', (f, v) => { f.p.agreement.artifact.signatures[0].value = v; }, 'agreement.signed', 'agreement.shape'],
];

function rehashReport(f) {
  f.p.delivery.payloadHash = f.p.delivery.deliverableRef.contentHash = sha256Hex(canonicalize(f.p.delivery.report));
}

const cases = [
  ['wrong application profile', (f) => { f.operation.terms.protocol.profile = 'unreleased-candidate'; }, 'profile.implementation', 'mismatch', 'profile.unsupported'],
  ['wrong job syntax', (f) => { f.operation.terms.protocol.jobId = `${JOB}:extra`; }, 'purchase.scope', 'mismatch', 'scope.invalid'],
  ['missing buyer wallet', (f) => { delete f.operation.terms.buyer.wallet; }, 'purchase.scope', 'mismatch', 'scope.invalid'],
  ['missing Vet reference', (f) => { delete f.p.agreement.artifact.parties[0].vetRecordRef; }, 'vet.buyer.reference', 'missing', 'reference.missing'],
  ['wrong Vet job', (f) => { f.p.agreement.artifact.parties[0].vetRecordRef.anchor.locator = compositeVerificationAddress(OTHER_JOB, f.buyer.claim); }, 'vet.buyer.reference', 'mismatch', 'reference.address'],
  ['wrong commitment reference signer', (f) => { f.p.commitment.ref.signer = f.buyer.claim; }, 'commitment.reference', 'mismatch', 'reference.signer'],
  ['extra reference field', (f) => { f.p.commitment.ref.verified = true; }, 'commitment.reference', 'mismatch', 'reference.shape'],
  ['missing Agreement bytes', (f) => { delete f.p.agreement.artifact; }, 'agreement.signed', 'missing', 'agreement.missing'],
  ['wrong Agreement type', (f) => { f.p.agreement.artifact.agreementVersion = '1'; }, 'agreement.signed', 'mismatch', 'agreement.shape'],
  ['wrong Agreement job', (f) => { f.p.agreement.artifact.jobId = OTHER_JOB; }, 'agreement.signed', 'mismatch', 'agreement.job'],
  ['wrong Agreement parties', (f) => { f.operation.terms.seller.claim = f.buyer.claim; }, 'agreement.signed', 'mismatch', 'agreement.parties'],
  ['wrong Agreement hash', (f) => { f.p.agreement.hash = H; }, 'agreement.signed', 'mismatch', 'agreement.hash'],
  ['wrong Listing pin', (f) => { f.operation.terms.listing.version = 2; }, 'agreement.signed', 'mismatch', 'agreement.listing'],
  ['wrong price', (f) => { f.operation.terms.price.amount = '3'; }, 'agreement.signed', 'mismatch', 'agreement.terms'],
  ['wrong payee', (f) => { f.operation.terms.seller.payee = f.buyer.address; }, 'agreement.signed', 'mismatch', 'agreement.terms'],
  ['wrong signature bytes', (f) => { f.p.agreement.artifact.signatures[0].value = Buffer.alloc(64).toString('base64url'); }, 'agreement.signed', 'mismatch', 'agreement.signature'],
  ['missing commitment', (f) => { delete f.p.commitment; }, 'commitment.reference', 'missing', 'reference.missing'],
  ['wrong commitment signer', (f) => { f.p.commitment.signer = f.buyer.claim; }, 'commitment.signer', 'mismatch', 'commitment.signer'],
  ['wrong commitment hash', (f) => { f.p.commitment.contentHash = 'c'.repeat(64); }, 'commitment.reference', 'mismatch', 'reference.hash'],
  ['missing payment observation', (f) => { delete f.p.transfer; }, 'payment.observation', 'missing', 'payment.missing'],
  ['malformed payment observation', (f) => { f.p.transfer.blockNumber = -1; }, 'payment.observation', 'mismatch', 'payment.shape'],
  ['wrong payment transaction', (f) => { f.p.paymentEvidence.txHash = 'c'.repeat(64); }, 'payment.binding', 'mismatch', 'payment.binding'],
  ['missing payment evidence', (f) => { delete f.p.paymentEvidence; }, 'payment.reference', 'missing', 'reference.missing'],
  ['wrong payment phase', (f) => { f.p.paymentEvidence.ref.anchor.locator = paymentEvidenceAddress(JOB, 'demos-native:DEM', 3); }, 'payment.reference', 'mismatch', 'reference.address'],
  ['missing Deliverable', (f) => { delete f.p.delivery.report; }, 'deliverable.bytes', 'missing', 'deliverable.missing'],
  ['wrong Deliverable job', (f) => { f.p.delivery.report.jobId = OTHER_JOB; }, 'deliverable.bytes', 'mismatch', 'deliverable.job'],
  ['wrong Deliverable Agreement', (f) => { f.p.delivery.report.agreementHash = H; }, 'deliverable.bytes', 'mismatch', 'deliverable.agreement'],
  ['wrong Deliverable producer', (f) => { f.p.delivery.report.producer = f.buyer.claim; }, 'deliverable.bytes', 'mismatch', 'deliverable.producer'],
  ['wrong Deliverable hash', (f) => { f.p.delivery.payloadHash = H; }, 'deliverable.bytes', 'mismatch', 'deliverable.hash'],
  ['payload signature fields are hashed as bytes', (f) => { f.p.delivery.report.signature = 'extra payload bytes'; }, 'deliverable.bytes', 'mismatch', 'deliverable.hash'],
  ['missing delivery evidence', (f) => { delete f.p.delivery.evidenceRef; }, 'delivery.reference', 'missing', 'reference.missing'],
  ['wrong delivery evidence job', (f) => { f.p.delivery.evidenceRef.anchor.locator = `dacs4:evidence:${OTHER_JOB}`; }, 'delivery.reference', 'mismatch', 'reference.address'],
  ['planned delivery evidence hash is insufficient', (f) => { delete f.p.delivery.evidenceRef; delete f.p.delivery.evidenceReceipt; }, 'delivery.evidence', 'missing', 'artifact.missing'],
  ['rejected delivery evidence stays rejected', (f) => { f.p.delivery.evidenceHold = { status: 'rejected', reason: 'wrong Deliverable hash' }; }, 'delivery.binding', 'mismatch', 'delivery.rejected'],
  ['missing bundle proposal', (f) => { delete f.p.bundle; }, 'bundle.scope', 'missing', 'bundle.missing'],
  ['missing buyer counter-signature', (f) => { delete f.p.bundle.buyerSignature; }, 'bundle.buyer.signature', 'missing', 'bundle.signature-missing'],
  ['wrong buyer signer', (f) => { f.p.bundle.buyerSignature = f.p.bundle.sellerSignature; }, 'bundle.buyer.signature', 'mismatch', 'bundle.signature-invalid'],
  ['wrong bundle domain', (f) => { f.p.bundle.message = `dacs-bundle:v1:${H}`; }, 'bundle.buyer.signature', 'mismatch', 'bundle.signature-invalid'],
  ['wrong bundle hash', (f) => { f.p.bundle.bundleHash = 'c'.repeat(64); }, 'bundle.buyer.signature', 'mismatch', 'bundle.signature-invalid'],
  ['wrong buyer copy role', (f) => { f.p.bundle.buyerCopyRef.anchor.locator = bundleAddress(JOB, 'seller'); }, 'bundle.buyer.reference', 'mismatch', 'reference.address'],
  ['wrong buyer copy hash', (f) => { f.p.bundle.buyerCopyRef.contentHash = 'c'.repeat(64); }, 'bundle.buyer.reference', 'mismatch', 'reference.hash'],
];
test('a different SDK Standard pin refuses profile admission', async () => {
  const sourceUrl = new URL('../src/dacs/completion-readiness.mjs', import.meta.url);
  const source = readFileSync(sourceUrl, 'utf8');
  const changed = source.replace(`COMPLETION_READINESS_STANDARD_PIN = '${COMPLETION_READINESS_STANDARD_PIN}'`, "COMPLETION_READINESS_STANDARD_PIN = 'unsupported-sdk-pin'");
  assert.notEqual(changed, source);
  // The copy lives outside the package, so its imports are pointed at the real modules.
  const relocated = changed
    .replace("from '@kynesyslabs/dacs'", `from '${import.meta.resolve('@kynesyslabs/dacs')}'`)
    .replace("from '@kynesyslabs/dacs/ingress/v1'", `from '${import.meta.resolve('@kynesyslabs/dacs/ingress/v1')}'`)
    .replace("from '../signatures.mjs'", `from '${new URL('../src/signatures.mjs', import.meta.url).href}'`);
  assert.notEqual(relocated, changed);
  const folder = mkdtempSync(join(tmpdir(), 'completion-readiness-pin-'));
  try {
    const temporary = join(folder, 'completion-readiness.mjs');
    writeFileSync(temporary, relocated);
    const { evaluateCompletionReadiness: evaluateWrongPin } = await import(pathToFileURL(temporary).href);
    const f = fixture(), result = evaluateWrongPin(f.operation, protocolView(f.operation));
    assert.equal(row(result, 'profile.implementation').status, 'mismatch'); assert.equal(result.status, 'held');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

// Small-order Ed25519 public keys (little-endian y, both sign bits, and
// non-canonical y >= p) accept R = identity, S = 0 for some messages.
const SMALL_ORDER_KEYS = ['01' + '00'.repeat(31), '01' + '00'.repeat(30) + '80', 'ec' + 'ff'.repeat(30) + '7f', 'ec' + 'ff'.repeat(31),
  '00'.repeat(32), '00'.repeat(31) + '80', '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  'ed' + 'ff'.repeat(30) + '7f', 'ee' + 'ff'.repeat(30) + '7f', 'ed' + 'ff'.repeat(31), 'ee' + 'ff'.repeat(31)];
const FORGED = Buffer.from('01' + '00'.repeat(63), 'hex').toString('base64url');
function resignAgreement(f, signers) {
  const unsigned = { ...f.p.agreement.artifact };
  delete unsigned.signatures;
  const hash = contentHash(unsigned), message = Buffer.from(`${ARTIFACT_SEPARATORS.PayeeBoundAgreementDocument}${hash}`);
  f.p.agreement.artifact = { ...unsigned, signatures: unsigned.parties.map((party, i) => ({ party: party.primaryClaim, algorithm: 'ed25519', value: signers[i](message) })) };
  f.p.agreement.hash = hash;
}

// CORE §B.7 SIG-6: a signature is exactly 86 unpadded Base64URL characters. The
// shared verifier also decodes hex, a 0x prefix and surrounding whitespace, so
// these respellings of a valid signature verify unless the evaluator refuses them first.
// 86 Base64URL characters carry 516 bits for 64 bytes; set one of the 4 unused bits.
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const withResidualBit = (v) => v.slice(0, -1) + B64URL[B64URL.indexOf(v.at(-1)) | 1];
const SIGNATURE_RESPELLINGS = [
  ['hex', (v) => Buffer.from(v, 'base64url').toString('hex')],
  ['0x-prefixed hex', (v) => `0x${Buffer.from(v, 'base64url').toString('hex')}`],
  ['0x-prefixed Base64URL', (v) => `0x${v}`],
  ['padded Base64URL', (v) => `${v}==`],
  ['standard Base64 alphabet', (v) => v.replace(/-/g, '+').replace(/_/g, '/')],
  ['leading whitespace', (v) => ` ${v}`],
  ['trailing whitespace', (v) => `${v} `],
  ['trailing newline', (v) => `${v}\n`],
  ['one character short', (v) => v.slice(0, -1)],
  ['one character long', (v) => `${v}A`],
  ['non-zero residual bits', withResidualBit],
];
// A fixture whose buyer bundle signature contains a URL-safe character, so its
// standard-Base64 spelling differs. The search is over fixed labels, so it is the same every run.
function fixtureWithUrlSafeBuyerSignature() {
  for (let i = 0; i < 64; i++) { const f = fixture(`url-safe-${i}`); if (/[-_]/.test(f.p.bundle.buyerSignature)) return f; }
  throw new Error('no fixed label produced a URL-safe character in the buyer signature');
}
