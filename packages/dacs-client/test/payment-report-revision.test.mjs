import assert from 'node:assert/strict';
import test from 'node:test';
import { privateModule } from '../../dacs-seller/test/helpers/private-module.mjs';
import { claimForAddress } from '../src/signatures.mjs';

// Exercise the read used by submitPayment without starting a session or providing a signer.
const { readReport, approvalDigest } = await privateModule(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url),
  ['approvalDigest'], source => source + `
  export function readReport(operation, admission, coordinates, observeTransferReadOnly, feeLimits) {
    const sourceCapability = {}, walletConfig = null;
    const buyerClaim = row => claimForAddress(row.terms.buyer.wallet);
    ${source.match(/ {2}async function readPaidAgain\(operation\) \{[\s\S]*?\n {2}\}/)[0]}
    return readPaidAgain(operation);
  }
`);

const txHash = 'a'.repeat(64), wallet = '0x' + 'bb'.repeat(32), payee = '0x' + 'cc'.repeat(32);
const feeLimits = { feeCeilingOs: '7', receiptFeeCeilings: null, buyerMandateCapOs: null }, termsHash = 'e'.repeat(64);
const seen = { status: 'included', txHash, blockNumber: 34, payer: wallet, payee, amountOs: '100' };

function paid(revision, current, local = 'original') {
  const profile = { revision }, binding = { profile, local: 'original' };
  const signed = { payload: { profile, buyer: claimForAddress(wallet) }, signature: 'saved' };
  const terms = { buyer: { wallet }, seller: { payee }, price: { amountOs: '100' },
    protocol: { wireProfile: profile, ...(revision === 'TP-1' ? {} : { partyCheck: 'two-sided' }) } };
  const approvalSnapshot = { bindingDigest: approvalDigest(binding), signedRev: approvalDigest(signed), valuesDigest: approvalDigest({ terms, termsHash, feeLimits }) };
  const protocol = { sessionBegin: { approvalSnapshot }, sessionDelegation: signed, transfer: { txHash, blockNumber: 34 } };
  const order = { id: 'purchase', terms, termsHash, status: 'settled_verified', state: { protocol } };
  const reads = [];
  const coordinates = { get(id) { reads.push(id); return { verifiedAt: 12, reportedTxHash: txHash }; } };
  const read = (answer = seen) => readReport(order, { binding: { profile: { revision: current }, local } }, coordinates,
    async ({ hash }) => { reads.push(hash); return answer; }, feeLimits);
  return { order, read, reads };
}

test('a later revision rereads only the verified payment and leaves the signed terms intact', async () => {
  const { order, read, reads } = paid('TP-2', 'TP-3');
  const before = structuredClone(order);
  assert.equal(await read(), txHash);
  assert.deepEqual(reads, [order.id, txHash]);
  for (const change of [{ txHash: 'd'.repeat(64) }, { blockNumber: 35 }, { amountOs: '101' }, { payee: wallet }, { payer: payee }]) {
    await assert.rejects(read({ ...seen, ...change }), { code: 'approval_scope_changed' });
  }
  assert.deepEqual(order, before);
});

test('ordinary TP-1 reports with the same revision do no extra work, including on reconnection', async () => {
  for (const local of ['original', 'other']) {
    const { order, read, reads } = paid('TP-1', 'TP-1', local);
    const before = structuredClone(order);
    assert.equal(await read(), undefined);
    assert.deepEqual(reads, []);
    assert.deepEqual(order, before);
  }
});
