import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { buyer, seller } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { findIssuedNativeTransfer } from '../src/devnet-demo/issued-readback.mjs';
import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { buildNativeTransferPayload, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { purchaseCommitment, sellerCommitmentWitness } from '../src/dacs/retained-native-lane-proof.mjs';

const pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'test' };
const from = buyer.address, target = seller.address, amountOs = '100', expectedNonce = 6;
const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: 100, encoding: 'os-string' });
const intentKey = row => 'devnet/native-transfer/' + row.hash;

function issued(reference_block, chainId) {
  const content = { ...payload.content, from_ed25519_address: from, reference_block };
  const hash = sha256Hex(JSON.stringify(content));
  const message = chainId === undefined ? hash : 'demos-tx:v1:' + chainId + ':' + hash;
  const signature = { type: 'ed25519', data: buyer.signBytes(Buffer.from(message)).toString('base64url') };
  return { hash, networkBinding: pins, stage: 'broadcast-accepted', nonce: expectedNonce,
    ...(chainId === undefined ? {} : { signatureChainId: chainId }), signedTransaction: { content, signature, hash } };
}

function fixture({ two = true, multiple = false, single = false, chainId } = {}) {
  const intent = issued(95, chainId), lane = structuredClone(intent);
  const rows = [[intentKey(intent), intent]];
  if (!single) rows.push([nativeWalletLaneKey(pins, from), lane]);
  if (multiple) {
    const earlier = issued(91, chainId);
    rows.unshift([intentKey(earlier), earlier]);
  }
  const reads = [], transportBinding = { network: pins.network };
  const sourceCapability = { pins, transportBinding, journal: { entries() { reads.push('journal'); return structuredClone(rows); } },
    chainReader: () => ({ observePassiveTransfer(hash) {
      reads.push(hash);
      return { status: 'included', sourceDisposition: 'included', txHash: hash, payer: from, payee: target, amountOs,
        execution: 'executed', nonce: expectedNonce, blockNumber: 104, includedAt: hash === intent.hash ? 150 : 50 };
    } }) };
  const terms = { network: pins.network, rail: 'demos-native:DEM', domain: pins, buyer: { wallet: from }, seller: { payee: target }, price: { amountOs },
    listing: { listingId: 'item', version: 1, contentHash: 'b'.repeat(64) },
    protocol: { transportBinding, wireProfile: { revision: two ? 'TP-2' : 'TP-1' }, ...(two ? { partyCheck: 'two-sided' } : {}) } };
  const commitment = { committedAt: 100 }, agreement = { artifact: { terms: { deadline: 200 } } };
  const operation = { id: 'order', status: 'payment_handoff', terms, termsHash: contentHash(terms), state: { protocol: { commitment, agreement } } };
  const coordinates = { network: pins.network, from, target, amountOs, expectedNonce, nonceFence: 5, payload, payloadHash: payloadHash(payload) };
  const events = [{ type: 'payment_handoff', data: { expectedNonce, nonceFence: 5, payloadHash: coordinates.payloadHash,
    commitment: purchaseCommitment(operation), sellerCommitmentWitness: sellerCommitmentWitness(commitment) } }];
  return { intent, lane, rows, reads, read: expectedHash => findIssuedNativeTransfer({ sourceCapability, operation, coordinates, events, expectedHash }) };
}

test('consistent damage to both copies cannot identify an issued two-sided payment', async () => {
  for (const change of [
    row => { row.signedTransaction.signature.data = 'invalid'; },
    row => { row.signatureChainId = 8; },
    row => { delete row.signatureChainId; },
    row => { row.signedTransaction.content.reference_block++; },
  ]) {
    const { intent, lane, read, reads } = fixture({ chainId: 7 });
    change(intent);
    change(lane);
    await assert.rejects(read(), { code: 'payment_recovery_uncertain' });
    assert.deepEqual(reads, ['journal']);
  }
});

test('a different lane signing chain is refused even when the intent verifies', async () => {
  const { lane, read } = fixture({ chainId: 7 });
  lane.signatureChainId = 8;
  await assert.rejects(read(), { code: 'payment_recovery_uncertain' });
});

test('the existing multiple-intent selection also checks the chosen signing chain', async () => {
  const { intent, lane, read } = fixture({ multiple: true, chainId: 7 });
  assert.equal((await read()).hash, intent.hash);
  intent.signatureChainId = lane.signatureChainId = 8;
  await assert.rejects(read(), { code: 'payment_recovery_uncertain' });
});

test('ordinary TP-1 and intact two-sided payments retain a single journal read, bytes and stage', async () => {
  for (const options of [{ two: false }, {}, { chainId: 7 }]) {
    const { intent, read, reads } = fixture(options);
    assert.deepEqual(await read(), { status: 'issued', hash: intent.hash, signedTransaction: intent.signedTransaction, journalStage: intent.stage });
    assert.deepEqual(reads, ['journal']);
  }
});

test('ordinary TP-1 reads a lone intent by number with its original bytes and stage', async () => {
  const { intent, read, reads } = fixture({ two: false, single: true });
  assert.deepEqual(await read(), { status: 'issued', hash: intent.hash, signedTransaction: intent.signedTransaction, journalStage: intent.stage });
  assert.deepEqual(reads, ['journal']);
});

test('ordinary TP-1 still reads by number when given a different expected hash', async () => {
  const { intent, read, reads } = fixture({ two: false });
  assert.deepEqual(await read('f'.repeat(64)), { status: 'issued', hash: intent.hash, signedTransaction: intent.signedTransaction, journalStage: intent.stage });
  assert.deepEqual(reads, ['journal']);
});

test('two-sided hash lookup checks each signed copy and distinguishes absence from unreadable history', async () => {
  const { intent, rows, read, reads } = fixture({ chainId: 7 });
  const lane = nativeWalletLaneKey(pins, from);
  const signed = (tx, passId) => {
    const bytes = JSON.stringify(tx), artifactHash = sha256Hex(bytes);
    return [`eb/${encodeURIComponent(lane)}/${artifactHash}/${passId}/signed`,
      { lane, artifactHash, passId, state: 'signed', bytes: Buffer.from(bytes).toString('base64'), pinVersion: pins.pinVersion }];
  };
  rows.push(signed(intent.signedTransaction, 'p1'));
  assert.deepEqual(await read(intent.hash), { status: 'issued', hash: intent.hash, signedTransaction: intent.signedTransaction, journalStage: intent.stage });
  assert.deepEqual(reads, ['journal']);
  const other = 'f'.repeat(64);
  assert.deepEqual(await read(other), { status: 'none' });
  rows.push(signed({ ...intent.signedTransaction, extra: true }, 'p2'));
  await assert.rejects(read(intent.hash), { code: 'payment_recovery_uncertain' });
  rows.at(-1)[1].bytes = 'unreadable';
  await assert.rejects(read(other), { code: 'payment_recovery_uncertain' });
});
