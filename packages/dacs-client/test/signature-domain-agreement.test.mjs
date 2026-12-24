import test from 'node:test';
import assert from 'node:assert/strict';
import { demosSignedMessage } from '../../../dist/substrate/demosSignedContent.js';
import * as clientDomain from '../src/dacs/transaction-signature-domain.mjs';
import * as sellerDomain from '../../dacs-seller/src/dacs/signature-domain.mjs';
import { verifyTransactionSignature as sellerVerifyTx } from '../../dacs-seller/src/dacs/transaction-signature.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const HASH = 'a'.repeat(64);
const activeInfo = (chainId = 1337, activationHeight = 100) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});

async function clientPrefixMessage(info, blockNumber) {
  const prefix = await clientDomain.readTransactionSignaturePrefix(async () => info, blockNumber);
  return prefix === null ? null : `${prefix}${HASH}`;
}

function clientDomainMessage(info, blockNumber) {
  try {
    const domain = clientDomain.signatureDomainFromNetworkInfo(info);
    return clientDomain.transactionSignatureMessage(domain, HASH, blockNumber);
  } catch {
    return null;
  }
}

function sellerDomainMessage(info, blockNumber) {
  try {
    const domain = sellerDomain.signatureDomainFromNetworkInfo(info);
    return sellerDomain.transactionSignatureMessage(domain, HASH, blockNumber);
  } catch {
    return null;
  }
}

test('reader table checks client, seller and core signature-domain readers on identical node answers', async () => {
  const cases = [
    { name: 'inactive, block 50', info: inactiveInfo(), block: 50, clientPrefix: HASH, clientDom: HASH, seller: HASH, core: HASH },
    { name: 'inactive, no block', info: inactiveInfo(), block: undefined, clientPrefix: HASH, clientDom: HASH, seller: HASH, core: HASH },
    { name: 'active, block below activationHeight', info: activeInfo(1337, 100), block: 99, clientPrefix: HASH, clientDom: HASH, seller: HASH, core: HASH },
    { name: 'active, block at activationHeight', info: activeInfo(1337, 100), block: 100, clientPrefix: `demos-tx:v1:1337:${HASH}`, clientDom: `demos-tx:v1:1337:${HASH}`, seller: `demos-tx:v1:1337:${HASH}`, core: `demos-tx:v1:1337:${HASH}` },
    { name: 'active, block above activationHeight', info: activeInfo(1337, 100), block: 105, clientPrefix: `demos-tx:v1:1337:${HASH}`, clientDom: `demos-tx:v1:1337:${HASH}`, seller: `demos-tx:v1:1337:${HASH}`, core: `demos-tx:v1:1337:${HASH}` },
    // Active with no block: unincluded transaction uses active chain form in domain readers; block-only readers return null.
    { name: 'active, no block', info: activeInfo(1337, 100), block: undefined, clientPrefix: null, clientDom: `demos-tx:v1:1337:${HASH}`, seller: `demos-tx:v1:1337:${HASH}`, core: null },
    // Missing signatureDomain fork member: all reject.
    { name: 'signatureDomain missing', info: { forks: { osDenomination: { activated: true } }, chainId: 1337 }, block: 100, clientPrefix: null, clientDom: null, seller: null, core: null },
    // Missing osDenomination fork member: client and seller reject; core demosSignedMessage ignores osDenomination (finding).
    { name: 'osDenomination missing', info: { forks: { signatureDomain: { activated: true, activationHeight: 100 } }, chainId: 1337 }, block: 100, clientPrefix: null, clientDom: null, seller: null, core: `demos-tx:v1:1337:${HASH}` },
    // Non-boolean activated: all reject.
    { name: 'activated not boolean', info: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: 'true', activationHeight: 100 } }, chainId: 1337 }, block: 100, clientPrefix: null, clientDom: null, seller: null, core: null },
    // Bad chainIds: all reject.
    { name: 'chainId missing', info: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 100 } } }, block: 100, clientPrefix: null, clientDom: null, seller: null, core: null },
    { name: 'chainId negative', info: activeInfo(-1, 100), block: 100, clientPrefix: null, clientDom: null, seller: null, core: null },
    { name: 'chainId text', info: activeInfo('1337', 100), block: 100, clientPrefix: null, clientDom: null, seller: null, core: null },
    // Missing activationHeight with active fork: block-relative checks all reject; client domain reader accepts without blockNumber.
    { name: 'activationHeight missing, with block', info: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: 1337 }, block: 100, clientPrefix: null, clientDom: null, seller: null, core: null },
    { name: 'activationHeight missing, no block', info: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: 1337 }, block: undefined, clientPrefix: null, clientDom: `demos-tx:v1:1337:${HASH}`, seller: null, core: null },
  ];

  for (const row of cases) {
    assert.equal(await clientPrefixMessage(row.info, row.block), row.clientPrefix, `clientPrefix: ${row.name}`);
    assert.equal(clientDomainMessage(row.info, row.block), row.clientDom, `clientDom: ${row.name}`);
    assert.equal(sellerDomainMessage(row.info, row.block), row.seller, `seller: ${row.name}`);
    assert.equal(demosSignedMessage(row.info, HASH, row.block), row.core, `core: ${row.name}`);
  }
});

test('saved-record signature domain helpers and pool-grace window agree across client and seller', () => {
  assert.equal(typeof clientDomain.savedSignatureDomain, 'function');
  assert.equal(typeof sellerDomain.savedSignatureDomain, 'function');
  assert.equal(typeof clientDomain.signatureDomainFromSavedRecord, 'function');
  assert.equal(typeof sellerDomain.signatureDomainFromSavedRecord, 'function');
  assert.equal(typeof clientDomain.inSignatureDomainPoolGrace, 'function');
  assert.equal(typeof sellerDomain.inSignatureDomainPoolGrace, 'function');
  assert.equal(clientDomain.SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS, 50);
  assert.equal(sellerDomain.SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS, 50);

  const clientActive = clientDomain.signatureDomainFromNetworkInfo(activeInfo(1337, 100));
  const sellerActive = sellerDomain.signatureDomainFromNetworkInfo(activeInfo(1337, 100));
  const clientInactive = clientDomain.signatureDomainFromNetworkInfo(inactiveInfo());
  const sellerInactive = sellerDomain.signatureDomainFromNetworkInfo(inactiveInfo());

  assert.deepEqual(clientDomain.savedSignatureDomain(clientActive), { activated: true, chainId: 1337 });
  assert.deepEqual(sellerDomain.savedSignatureDomain(sellerActive), { activated: true, chainId: 1337 });
  assert.deepEqual(clientDomain.savedSignatureDomain(clientInactive), { activated: false, chainId: null });
  assert.deepEqual(sellerDomain.savedSignatureDomain(sellerInactive), { activated: false, chainId: null });

  // Absent saved field decodes to bare hash in both packages.
  assert.equal(clientDomain.transactionSignatureMessage(clientDomain.signatureDomainFromSavedRecord(undefined), HASH), HASH);
  assert.equal(sellerDomain.transactionSignatureMessage(sellerDomain.signatureDomainFromSavedRecord(undefined), HASH), HASH);

  // Round-trip active and inactive saved forms in both packages.
  for (const saved of [{ activated: false, chainId: null }, { activated: true, chainId: 1337 }, { activated: true, chainId: 0 }]) {
    const cDom = clientDomain.signatureDomainFromSavedRecord(saved);
    const sDom = sellerDomain.signatureDomainFromSavedRecord(saved);
    const expected = saved.activated ? `demos-tx:v1:${saved.chainId}:${HASH}` : HASH;
    assert.equal(clientDomain.transactionSignatureMessage(cDom, HASH), expected);
    assert.equal(sellerDomain.transactionSignatureMessage(sDom, HASH), expected);
  }

  // Malformed saved records are refused with the same code in both packages.
  const malformed = [
    null, 'bare', 7, [], {},
    { activated: true }, { activated: false },
    { activated: true, chainId: null }, { activated: true, chainId: -1 }, { activated: true, chainId: '1337' }, { activated: true, chainId: 1.5 },
    { activated: false, chainId: 1337 }, { activated: 'true', chainId: 1337 },
    { activated: true, chainId: 1337, extra: true },
  ];
  for (const bad of malformed) {
    assert.throws(() => clientDomain.signatureDomainFromSavedRecord(bad), { code: 'signature_domain_malformed' }, JSON.stringify(bad));
    assert.throws(() => sellerDomain.signatureDomainFromSavedRecord(bad), { code: 'signature_domain_malformed' }, JSON.stringify(bad));
  }

  // Pool-grace boundaries: [activationHeight, activationHeight + 50] for activationHeight > 0.
  for (const [block, expected] of [[99, false], [100, true], [103, true], [150, true], [151, false], [-1, false], [undefined, false]]) {
    assert.equal(clientDomain.inSignatureDomainPoolGrace(clientActive, block), expected, `client block=${block}`);
    assert.equal(sellerDomain.inSignatureDomainPoolGrace(sellerActive, block), expected, `seller block=${block}`);
  }
  const clientGenesis = clientDomain.signatureDomainFromNetworkInfo(activeInfo(1337, 0));
  const sellerGenesis = sellerDomain.signatureDomainFromNetworkInfo(activeInfo(1337, 0));
  assert.equal(clientDomain.inSignatureDomainPoolGrace(clientGenesis, 0), false);
  assert.equal(sellerDomain.inSignatureDomainPoolGrace(sellerGenesis, 0), false);
  assert.equal(clientDomain.inSignatureDomainPoolGrace(clientGenesis, 1), false);
  assert.equal(sellerDomain.inSignatureDomainPoolGrace(sellerGenesis, 1), false);
});

test('fork switch recognizes own bare-signed write across activation boundary and holds foreign bare writes inside the 50-block pool grace', () => {
  const buyer = createEphemeralWallet();
  const seller = createEphemeralWallet();
  const buyerSig = buyer.signHex(HASH);
  const sellerSig = seller.signHex(HASH);

  // Kept domain recorded when the write was signed under the inactive fork.
  const keptBare = clientDomain.savedSignatureDomain(clientDomain.signatureDomainFromNetworkInfo(inactiveInfo()));
  const clientKept = clientDomain.signatureDomainFromSavedRecord(keptBare);
  const sellerKept = sellerDomain.signatureDomainFromSavedRecord(keptBare);

  // Fork activates at block 100 on chain 1337.
  const clientNowActive = clientDomain.signatureDomainFromNetworkInfo(activeInfo(1337, 100));
  const sellerNowActive = sellerDomain.signatureDomainFromNetworkInfo(activeInfo(1337, 100));

  // Own write: recognized in all three inclusion blocks (99, 100, 103) by its kept form.
  for (const blockNumber of [99, 100, 103]) {
    assert.equal(clientDomain.verifyTransactionSignature({ address: buyer.address, hash: HASH, signature: buyerSig, domain: clientKept }), true);
    assert.equal(sellerVerifyTx({ address: buyer.address, hash: HASH, signature: buyerSig, domain: sellerKept }), true);
    assert.equal(blockNumber >= 99, true);
  }

  // Foreign write (verified by block rule):
  // (1) Block 99 (before activationHeight): accepted.
  assert.equal(clientDomain.verifyTransactionSignature({ address: seller.address, hash: HASH, signature: sellerSig, domain: clientNowActive, blockNumber: 99 }), true);
  assert.equal(sellerVerifyTx({ address: seller.address, hash: HASH, signature: sellerSig, domain: sellerNowActive, blockNumber: 99 }), true);

  // (2) Block 100 (at activationHeight), (3) block 103 (waited in pool), (4) block 150 (end of grace):
  // does not match active form, and inSignatureDomainPoolGrace is true -> held as undecided, never accepted as bare and never refused as invalid.
  for (const blockNumber of [100, 103, 150]) {
    assert.equal(clientDomain.verifyTransactionSignature({ address: seller.address, hash: HASH, signature: sellerSig, domain: clientNowActive, blockNumber }), false);
    assert.equal(sellerVerifyTx({ address: seller.address, hash: HASH, signature: sellerSig, domain: sellerNowActive, blockNumber }), false);
    assert.equal(clientDomain.inSignatureDomainPoolGrace(clientNowActive, blockNumber), true);
    assert.equal(sellerDomain.inSignatureDomainPoolGrace(sellerNowActive, blockNumber), true);
  }

  // (5) Block 151 (outside 50-block pool grace): refused.
  assert.equal(clientDomain.verifyTransactionSignature({ address: seller.address, hash: HASH, signature: sellerSig, domain: clientNowActive, blockNumber: 151 }), false);
  assert.equal(sellerVerifyTx({ address: seller.address, hash: HASH, signature: sellerSig, domain: sellerNowActive, blockNumber: 151 }), false);
  assert.equal(clientDomain.inSignatureDomainPoolGrace(clientNowActive, 151), false);
  assert.equal(sellerDomain.inSignatureDomainPoolGrace(sellerNowActive, 151), false);
});
