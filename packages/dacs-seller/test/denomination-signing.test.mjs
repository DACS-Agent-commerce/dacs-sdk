import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPaymentEvidenceWalletJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { createAnchorProjectionChecker } from '../src/devnet-demo/artifact-projection-check.mjs';

const network = osDenomination => ({
  chainId: 7, forks: { signatureDomain: { activated: true, activationHeight: 0 }, osDenomination },
});

test('the evidence journal waits for active OS denomination before calling the signer', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let info, reads = 0, calls = 0;
  const reachedSigner = new Error('signer called');
  const journal = createPaymentEvidenceWalletJournal({
    path: join(dir, 'journal.sqlite'),
    readNetworkInfo: async () => { reads++; return info; },
    signCreate: async () => { calls++; throw reachedSigner; },
    readAccountNonce: assert.fail, readTransactionState: assert.fail, broadcast: assert.fail,
  });
  t.after(() => journal.close());
  const input = { logicalAddress: 'test-evidence', receiptContentHash: 'a'.repeat(64) };
  for (const flag of [{ activated: false }, undefined, {}, { activated: 'true' }]) {
    info = network(flag);
    await assert.rejects(journal.anchorEvidence(input), error => {
      assert.equal(calls, 0);
      assert.equal(error.code, 'wallet_signature_domain_unreadable');
      assert.equal(error.cause.code, 'signature_domain_unreadable');
      assert.equal(error.cause.cause.code, 'os_denomination_required');
      return true;
    });
    assert.equal(await journal.readSignedProjection(input), null);
  }
  info = network({ activated: true });
  await assert.rejects(journal.anchorEvidence(input), error => error === reachedSigner);
  assert.equal(calls, 1);
  assert.equal(reads, 5);
});

test('an unconfirmed denomination leaves a seller receipt undecided', async () => {
  for (const info of [network({ activated: false }), network(undefined), network({ activated: 1 }), null]) {
    const checker = createAnchorProjectionChecker({ readsNode: true, readNetworkInfo: async () => info });
    await assert.rejects(checker.readCurrentDomain(), { code: 'indeterminate' });
    assert.equal(await checker.verifyReceiptProjection({}), 'indeterminate');
  }
});
