import assert from 'node:assert/strict';

// The fresh and packed children embed this function beside their own Map and assert import.
export function paymentPairWriter(rows, nativeWalletLaneKey, missing, locks) {
  return async (lane, key, value, expected) => {
    const tx = value.signedTransaction;
    if (locks) assert.ok(locks.has(lane));
    assert.equal(tx.content.type, 'native');
    assert.equal(tx.hash, value.hash);
    assert.equal(tx.content.nonce, value.nonce);
    assert.equal(key, 'devnet/native-transfer/' + tx.hash);
    assert.equal(lane, nativeWalletLaneKey(value.networkBinding, tx.content.from));
    if (expected === undefined) {
      assert.ok(['broadcast-accepted', 'broadcast-answered'].includes(value.stage));
      assert.equal(value.closing, undefined);
      const started = { ...value, stage: 'broadcast-started' };
      expected = JSON.stringify({ lane: started, intent: started });
    }
    assert.equal(JSON.stringify({ lane: rows.get(lane) ?? missing, intent: rows.get(key) ?? missing }), expected);
    // Finish both copies before changing either entry, with no await between the changes.
    const wallet = structuredClone(value), intent = structuredClone(value);
    rows.set(lane, wallet);
    rows.set(key, intent);
  };
}
