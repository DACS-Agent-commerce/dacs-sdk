// sdk-provider.mjs is a standalone zero-import module so it can be served alone
// in the browser and evaluated in isolated contexts. This test verifies that its
// local copies of the OS denomination and transaction signature domain helpers
// match the shared modules over the same valid and invalid inputs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demosCurrentSignedMessage } from '../../../dist/substrate/demosSignedContent.js';
import * as sellerDomain from '../../dacs-seller/src/dacs/signature-domain.mjs';
import { loadStandaloneHelpers } from './helpers/sdk-provider-standalone.mjs';
import * as osDenom from '../src/dacs/os-denomination.mjs';
import * as sigDomain from '../src/dacs/transaction-signature-domain.mjs';

test('sdk-provider OS denomination helpers match shared os-denomination.mjs over valid and invalid inputs', () => {
  const local = loadStandaloneHelpers();
  assert.equal(local.OS_DENOMINATION_REQUIRED, osDenom.OS_DENOMINATION_REQUIRED);

  const amountInputs = [
    '0', '1', '42', '1000000000', '999999999999999999999999999',
    '', '00', '01', '-0', '-1', '+1', '1.0', ' 1', '1 ', '1e9', '0x1', 'abc',
    0, 1, 1n, null, undefined, true, false, {}, [],
  ];
  for (const input of amountInputs) {
    assert.equal(local.isCanonicalOsText(input), osDenom.isCanonicalOsText(input), `isCanonicalOsText(${String(input)})`);
  }

  const validBase = {
    amount: '1000000000',
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
    gcr_edits: [
      { type: 'balance', operation: 'remove', amount: '1000000000' },
      { type: 'balance', operation: 'add', amount: '1000000000' },
      { type: 'nonce', operation: 'add', amount: 1 },
      { type: 'storageProgram', target: 'stor-' + 'a'.repeat(40) },
    ],
  };
  const contentInputs = [
    validBase,
    { ...validBase, amount: '0', gcr_edits: [] },
    null, undefined, 'string', 123, [],
    { ...validBase, amount: 0 },
    { ...validBase, amount: '01' },
    { ...validBase, amount: null },
    { ...validBase, transaction_fee: null },
    { ...validBase, transaction_fee: [] },
    { ...validBase, transaction_fee: { ...validBase.transaction_fee, network_fee: 1 } },
    { ...validBase, transaction_fee: { ...validBase.transaction_fee, rpc_fee: '00' } },
    { ...validBase, transaction_fee: { ...validBase.transaction_fee, additional_fee: -1 } },
    { ...validBase, gcr_edits: null },
    { ...validBase, gcr_edits: {} },
    { ...validBase, gcr_edits: [null] },
    { ...validBase, gcr_edits: [[]] },
    { ...validBase, gcr_edits: [{ type: 'balance', operation: 'remove', amount: 1 }] },
    { ...validBase, gcr_edits: [{ type: 'balance', operation: 'remove', amount: '01' }] },
    { ...validBase, gcr_edits: [{ type: 'balance', operation: 'remove', amount: '100' }, { type: 'balance', operation: 'add', amount: 100 }] },
  ];
  for (const content of contentInputs) {
    const sharedOk = osDenom.hasCanonicalOsSignedContent(content);
    const localOk = local.hasCanonicalOsSignedContent(content);
    assert.equal(localOk, sharedOk, `hasCanonicalOsSignedContent(${JSON.stringify(content)})`);
    if (sharedOk) {
      assert.doesNotThrow(() => osDenom.assertCanonicalOsSignedContent(content));
      assert.doesNotThrow(() => local.assertCanonicalOsSignedContent(content));
    } else {
      assert.throws(() => osDenom.assertCanonicalOsSignedContent(content), { code: osDenom.OS_DENOMINATION_REQUIRED });
      assert.throws(() => local.assertCanonicalOsSignedContent(content), { code: osDenom.OS_DENOMINATION_REQUIRED });
    }
  }
});

test('sdk-provider signature domain helpers match shared transaction-signature-domain.mjs over valid and invalid inputs', () => {
  const local = loadStandaloneHelpers();
  const networkInfos = [
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } },
    { forks: { osDenomination: { activated: false }, signatureDomain: { activated: false } }, chainId: 1 },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: 0 },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: 7 },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: Number.MAX_SAFE_INTEGER },
    null, undefined, [], 'info', {},
    { forks: {} },
    { forks: { osDenomination: {}, signatureDomain: { activated: false } } },
    { forks: { osDenomination: { activated: 'true' }, signatureDomain: { activated: false } } },
    { forks: { osDenomination: { activated: true } } },
    { forks: { osDenomination: { activated: true }, signatureDomain: {} } },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: 'false' } } },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: -1 },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: 1.5 },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: '7' },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: Number.MAX_SAFE_INTEGER + 1 },
  ];

  const validPairs = [];
  for (const info of networkInfos) {
    let sharedDomain = null;
    let sharedThrew = false;
    try {
      sharedDomain = sigDomain.signatureDomainFromNetworkInfo(info);
    } catch (error) {
      assert.equal(error.code, 'signature_domain_malformed');
      sharedThrew = true;
    }
    const localDomain = local.signatureDomainFromNetworkInfo(info);
    if (sharedThrew) {
      assert.equal(localDomain, null, `invalid info returns null in sdk-provider: ${JSON.stringify(info)}`);
    } else {
      assert.deepEqual({ ...localDomain }, { activated: sharedDomain.activated, chainId: sharedDomain.chainId }, JSON.stringify(info));
      validPairs.push([localDomain, sharedDomain]);
    }
  }

  const hash = 'a'.repeat(64);
  for (const [localA, sharedA] of validPairs) {
    assert.equal(local.signatureDomainMessage(localA, hash), sigDomain.transactionSignatureMessage(sharedA, hash));
    assert.equal(local.sameSignatureDomain(localA, null), sigDomain.sameSignatureDomain(sharedA, null));
    assert.equal(local.sameSignatureDomain(null, localA), sigDomain.sameSignatureDomain(null, sharedA));
    for (const [localB, sharedB] of validPairs) {
      assert.equal(local.sameSignatureDomain(localA, localB), sigDomain.sameSignatureDomain(sharedA, sharedB));
    }
  }
});

test('client, seller, embedded wallet and core select the same current message for a common fork answer', async () => {
  const local = loadStandaloneHelpers(), hash = 'a'.repeat(64);
  const active = { activated: true, activationHeight: 25 };
  const chainBound = id => `demos-tx:v1:${id}:${hash}`;
  for (const [fork, chainId, expected] of [
    [{ activated: false }, undefined, hash],
    [{ activated: false }, 7, hash],
    [active, 0, chainBound(0)],
    [active, 7, chainBound(7)],
    [active, Number.MAX_SAFE_INTEGER, chainBound(Number.MAX_SAFE_INTEGER)],
    [undefined, 7, null], [null, 7, null], [{}, 7, null], [{ activated: 'true' }, 7, null],
    [active, undefined, null], [active, -1, null], [active, '7', null], [active, 1.5, null], [active, 2 ** 53, null],
  ]) {
    const info = { forks: { osDenomination: { activated: true }, signatureDomain: fork }, chainId };
    const label = JSON.stringify(info);
    for (const [reader, code] of [[sigDomain, 'signature_domain_malformed'], [sellerDomain, 'signature_domain_unreadable']]) {
      const read = () => reader.signatureDomainFromNetworkInfo(info);
      if (expected === null) assert.throws(read, { code }, label);
      else assert.equal(reader.transactionSignatureMessage(read(), hash), expected, label);
    }
    const domain = local.signatureDomainFromNetworkInfo(info);
    assert.equal(domain === null ? null : local.signatureDomainMessage(domain, hash), expected, label);
    assert.equal(demosCurrentSignedMessage(info, hash), expected, label);
    const prefix = await sigDomain.readTransactionSignaturePrefix(async () => info, active.activationHeight);
    assert.equal(prefix === null ? null : prefix + hash, expected, label);
  }
});
