import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as core from '@kynesyslabs/dacs';
import { verifyAgreementCreateAuthorization } from '../src/dacs/commit-on-signature.mjs';
import { createSignatureDomainLatch } from '../src/dacs/transaction-signature-domain.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const source = readFileSync(new URL('../src/dacs/seller-agent.mjs', import.meta.url), 'utf8');
const NOW = Date.parse('2026-10-08T09:00:00.000Z');

test('client seller-agent wires node signature domain latch into early verifyAgreementCreateAuthorization', () => {
  assert.match(source, /import \{ BARE_HASH_DOMAIN, createSignatureDomainLatch \} from '\.\/transaction-signature-domain\.mjs';/);
  assert.match(source, /const signatureDomainLatch = createSignatureDomainLatch\(\);/);
  assert.match(source, /domain = signatureDomainLatch\.observe\(await readSignatureNetworkInfo\(\)\);/);
  assert.match(source, /throw new SellerAgentError\('substrate_unavailable'/);
  assert.match(source, /verifyAgreementCreateAuthorization\(signedProjection, candidate, agreementAddress, session\.buyerBundle\.presentedBy, \{ domain \}\);/);
});

test('client commit-on-signature with signatureDomainLatch accepts active chain form, refuses bare when active and latches monotonically', () => {
  const buyer = createEphemeralWallet();
  const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const logicalAddress = core.fixedPriceAgreementLogicalAddress(jobId);
  const programName = core.logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(buyer.address, programName, 1, '');
  const agreement = { agreementVersion: '1', jobId };
  const tx = buildStorageProgramCreatePayload({ from: buyer.address, storageAddress, programName, logicalAddress, signedListing: agreement, nonce: 1, timestamp: NOW });
  tx.content.from_ed25519_address = buyer.address;
  Object.assign(tx.content.data[1].metadata, { artifactKind: 'Agreement', contentHash: core.contentHash(agreement), envelopeHash: core.sha256Hex(core.canonicalize(agreement)) });
  tx.hash = core.sha256Hex(JSON.stringify(tx.content));

  const bare = { ...structuredClone(tx), signature: { type: 'ed25519', data: buyer.signHex(tx.hash) } };
  const active = { ...structuredClone(tx), signature: { type: 'ed25519', data: buyer.signHex(`demos-tx:v1:1337:${tx.hash}`) } };

  const latch = createSignatureDomainLatch();
  const inactiveDomain = latch.observe({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } });
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(bare, agreement, logicalAddress, buyer.claim, { domain: inactiveDomain }));
  assert.throws(() => verifyAgreementCreateAuthorization(active, agreement, logicalAddress, buyer.claim, { domain: inactiveDomain }));

  const activeDomain = latch.observe({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId: 1337 });
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(active, agreement, logicalAddress, buyer.claim, { domain: activeDomain }));
  assert.throws(() => verifyAgreementCreateAuthorization(bare, agreement, logicalAddress, buyer.claim, { domain: activeDomain }));

  assert.throws(() => latch.observe({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }), { code: 'signature_domain_malformed' });
});
