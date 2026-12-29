import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOW, signPayment } from './helpers/native-payment-relay.mjs';
import { withheldPayments } from '../src/devnet-demo/payment-dispatch-proof.mjs';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { sender } from './helpers/signed-transfer.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';

for (const [stage, end] of [['broadcast-started', 'dispatch-acknowledged'], ['broadcast-started', 'dispatch-unknown'],
  ['broadcast-started', null], ['broadcast-answered', 'dispatch-acknowledged']]) {
  test(`a closed payment at ${stage} with ${end ?? 'an open start'} is proven only by a block that covers its references`, async () => {
    const address = sender.address, pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'TEST-pin' };
    const terms = { from: address, target: '0x' + '7'.repeat(64), amountOs: '1000000000', expectedNonce: 1 };
    const payload = buildNativeTransferPayload({ from: address, to: terms.target, amountOs: terms.amountOs, nonce: 1, timestamp: NOW, encoding: 'os-string' });
    const { hash, tx } = await signPayment({ coordinates: new Map([['TEST-payment', { ...terms, payload }]]), wallet: sender },
      { operationId: 'TEST-payment' }, { change: { reference_block: 5 } });
    const lane = nativeWalletLaneKey(pins, address), intent = 'devnet/native-transfer/' + hash, text = JSON.stringify(tx);
    for (const [references, last] of [[[5], 16], [[10, 5], 21], [[null, 5], null]]) {
      const records = new Map();
      const history = createEffectHistory({ journal: { entries: () => [...records], withOwnedOrAcquiredLane: (_lane, work) => work(),
        appendUnderLock: (_lane, key, record) => { records.set(key, record); } } });
      const append = (passId, state, more = {}) => history.append({ lane, artifactHash: sha256Hex(text), passId, state,
        operationId: 'TEST-payment', pinVersion: pins.pinVersion, ...more });
      const signed = passId => append(passId, 'signed', { bytes: Buffer.from(text).toString('base64') });
      for (const [index, reference] of references.entries()) {
        const id = 'p' + (index + 1), data = { valid: true, transaction: tx, ...(reference === null ? {} : { reference_block: reference }) };
        await signed(id);
        await append(id, 'confirm-started');
        await append(id, 'confirm-acknowledged', { confirmation: { result: 200, response: { data } } });
      }
      const dispatch = 'p' + (references.length + 1);
      await signed(dispatch);
      await append(dispatch, 'dispatch-started');
      if (end) await append(dispatch, end);
      const proven = async number => {
        const row = { hash, nonce: 1, signedTransaction: tx, networkBinding: pins, stage: 'failed',
          closing: { stage, build: '1.0.0-rc.33', block: { number, hash: 'e'.repeat(64) } }, failure: { blockNumber: number, nonceFence: 0 } };
        return (await withheldPayments({ rows: [...records], intents: [[intent, row]], laneRow: row }, pins, address)).has(hash);
      };
      for (const number of last === null ? [100] : [4, last - 1]) assert.equal(await proven(number), false, `${references} closed at ${number}`);
      if (last !== null) assert.equal(await proven(last), true, `${references} closed at ${last}`);
    }
  });
}
