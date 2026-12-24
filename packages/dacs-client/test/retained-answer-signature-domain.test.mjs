import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize, demosSignedTransactionProofHash } from '@kynesyslabs/dacs';
import { retainedAnswerProblem, replacementAnswerProblem } from '../src/dacs/seller-session-lifecycle.mjs';
import { createSignatureDomainLatch, signatureDomainFromNetworkInfo } from '../src/dacs/transaction-signature-domain.mjs';
import { SUPPORTED_PIPELINE } from '../src/dacs/purchase-protocol.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { retainedAnswerFixture, boundTerms, FIXTURE_LISTING } from './helpers/retained-answer-fixture.mjs';

const activeInfo = (chainId = 1337, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});

function buildOperation({ buyer, seller, blockHeight = 1, chainId = null }) {
  const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const base = retainedAnswerFixture({ buyer, seller, jobId });
  const listing = {
    listingId: 'listing', listingVersion: 1, offering: { deliverable: { kind: 'storage-program' } },
    pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } },
    pipeline: SUPPORTED_PIPELINE.map((kind) => (kind === 'pay-dem' ? { kind, parameters: { rail: 'demos-native:DEM' } } : { kind })),
  };
  const fields = { ...structuredClone(base), listing };
  const tx = fields.sellerAnswer.signedProjection;
  const message = chainId === null ? tx.hash : `demos-tx:v1:${chainId}:${tx.hash}`;
  tx.signature = { type: 'ed25519', data: seller.signHex(message) };
  fields.paymentEvidence.blockNumber = blockHeight;
  fields.paymentEvidence.anchorReceipt.blockRef.height = String(blockHeight);
  const proof = JSON.parse(Buffer.from(fields.paymentEvidence.anchorReceipt.evidence.value, 'base64url').toString('utf8'));
  proof.signedTransactionHash = demosSignedTransactionProofHash(tx);
  fields.paymentEvidence.anchorReceipt.evidence.value = Buffer.from(canonicalize(proof), 'utf8').toString('base64url');
  return {
    status: 'settled_verified',
    terms: { ...boundTerms({ seller }), listing: FIXTURE_LISTING, buyer: { wallet: buyer.address }, protocol: { jobId } },
    state: { protocol: fields },
  };
}

test('retainedAnswerProblem uses receipt block height: accepts pre-activation bare writes after activation and handles 50-block pool grace boundaries', () => {
  const buyer = createEphemeralWallet();
  const seller = createEphemeralWallet();
  const latch = createSignatureDomainLatch();
  const inactive = latch.observe(inactiveInfo());
  const activeAt100 = latch.observe(activeInfo(1337, 100));

  // (1) Active form, chain-bound signature at/after activationHeight: accepted.
  const atActivationChain = buildOperation({ buyer, seller, blockHeight: 100, chainId: 1337 });
  assert.equal(retainedAnswerProblem(atActivationChain, { domain: activeAt100 }), null);
  assert.equal(replacementAnswerProblem(atActivationChain, atActivationChain.state.protocol, { domain: activeAt100 }), null);

  // (2) Active form from block 0, bare signature on a new transaction: refused.
  const activeFromZero = signatureDomainFromNetworkInfo(activeInfo(1337, 0));
  const bareAt1 = buildOperation({ buyer, seller, blockHeight: 1, chainId: null });
  assert.match(retainedAnswerProblem(bareAt1, { domain: activeFromZero }) ?? '', /lacks the seller's authorization/);

  // (3) Signed while inactive and included before activationHeight (99 < 100), read after activation: still accepted.
  const preActivationBare = buildOperation({ buyer, seller, blockHeight: 99, chainId: null });
  assert.equal(retainedAnswerProblem(preActivationBare, { domain: activeAt100 }), null);

  // Chain-bound signature before activationHeight is refused (wrong form for block 99).
  const preActivationChain = buildOperation({ buyer, seller, blockHeight: 99, chainId: 1337 });
  assert.match(retainedAnswerProblem(preActivationChain, { domain: activeAt100 }) ?? '', /lacks the seller's authorization/);

  // Pool-grace boundaries [100, 150]: bare signature held as undecided in activation window, never accepted and never plain invalid.
  for (const height of [100, 103, 150]) {
    const chainOp = buildOperation({ buyer, seller, blockHeight: height, chainId: 1337 });
    assert.equal(retainedAnswerProblem(chainOp, { domain: activeAt100 }), null, `chain-bound accepted at ${height}`);
    const bareOp = buildOperation({ buyer, seller, blockHeight: height, chainId: null });
    assert.match(retainedAnswerProblem(bareOp, { domain: activeAt100 }) ?? '', /cannot be decided.*activation window/, `bare held undecided at ${height}`);
  }

  // Outside 50-block pool grace (151): bare refused as lacking authorization.
  const pastGraceBare = buildOperation({ buyer, seller, blockHeight: 151, chainId: null });
  assert.match(retainedAnswerProblem(pastGraceBare, { domain: activeAt100 }) ?? '', /lacks the seller's authorization/);

  // (5) Active domain without activationHeight cannot decide a block-included receipt.
  const noHeight = signatureDomainFromNetworkInfo({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: 1337 });
  assert.match(retainedAnswerProblem(atActivationChain, { domain: noHeight }) ?? '', /cannot be decided/);

  // (6) Inactive domain accepts bare and refuses chain-bound.
  assert.equal(retainedAnswerProblem(preActivationBare, { domain: inactive }), null);
  assert.match(retainedAnswerProblem(preActivationChain, { domain: inactive }) ?? '', /lacks the seller's authorization/);

  // Monotonic latch: reverting from active to inactive throws.
  assert.throws(() => latch.observe(inactiveInfo()), { code: 'signature_domain_malformed' });
});

test('protocol-purchases reads node getNetworkInfo through its signature domain latch before replacementAnswerProblem', () => {
  const source = readFileSync(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), 'utf8');
  assert.match(source, /createSignatureDomainLatch/);
  assert.match(source, /getNetworkInfo/);
  assert.match(source, /replacementAnswerProblem\([^)]*,\s*\{\s*domain\s*\}\)/);
});
