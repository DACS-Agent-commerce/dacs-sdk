import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ARTIFACT_SEPARATORS, bundleAddress, compositeVerificationAddress, contentHash,
  finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, paymentEvidenceAddress,
} from '@kynesyslabs/dacs';
import { COMPLETION_READINESS_STANDARD_PIN } from '../src/dacs/completion-readiness.mjs';
import { protocolView } from '../src/dacs/protocol-purchases.mjs';

const JOB = '01J8ME0SXKQ4T9V2RC5HJ6WX7D';
const NOW = 1_790_000_000_000, H = 'a'.repeat(64);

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

const row = (result, id) => { const found = result.requirements.find((r) => r.id === id); assert.ok(found, id); return found; };

// JSON objects can shadow primitive-conversion methods with null.

test('a different SDK Standard pin refuses profile admission', async () => {
  const sourceUrl = new URL('../src/dacs/completion-readiness.mjs', import.meta.url);
  const source = readFileSync(sourceUrl, 'utf8');
  const changed = source.replace(`COMPLETION_READINESS_STANDARD_PIN = '${COMPLETION_READINESS_STANDARD_PIN}'`, "COMPLETION_READINESS_STANDARD_PIN = 'unsupported-sdk-pin'");
  assert.notEqual(changed, source);
  // The copy lives outside the package, so its imports are pointed at the real modules.
  const relocated = changed
    .replace("from '@kynesyslabs/dacs'", `from '${import.meta.resolve('@kynesyslabs/dacs')}'`)
    .replace("from '@kynesyslabs/dacs/ingress/v1'", `from '${import.meta.resolve('@kynesyslabs/dacs/ingress/v1')}'`)
    .replace("from './purchase-protocol.mjs'", `from '${new URL('../src/dacs/purchase-protocol.mjs', import.meta.url).href}'`)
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

// CORE §B.7 SIG-6: a signature is exactly 86 unpadded Base64URL characters. The
// shared verifier also decodes hex, a 0x prefix and surrounding whitespace, so
// these respellings of a valid signature verify unless the evaluator refuses them first.
// 86 Base64URL characters carry 516 bits for 64 bytes; set one of the 4 unused bits.

// A fixture whose buyer bundle signature contains a URL-safe character, so its
// standard-Base64 spelling differs. The search is over fixed labels, so it is the same every run.

