import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { readIssuedWallet } from '../src/devnet-demo/issued-readback.mjs';
import { passiveNativeWorld } from './helpers/passive-native-world.mjs';

// The native payment retained by the released client, with its signed reference block.
const file = new URL('../../../test/kit-client/released-purchase.json.br', import.meta.url);
const { chain } = JSON.parse(brotliDecompressSync(readFileSync(file)));
const { hash, content, signature } = chain.find(tx => tx.content.type === 'native');

for (const reader of ['passive', 'issued']) {
  test(`the ${reader} reader holds a released payment until its signature domain is readable and sends nothing`, async t => {
    let readable = false;
    const world = passiveNativeWorld({ onFetch(message, _signal, data) {
      if (message !== 'getNetworkInfo') return;
      assert.deepEqual(data, {});
      if (!readable) return Response.json({ result: 200, response: { forks: {} } });
    } });
    const { source, journal, calls, writes } = world;
    t.after(() => source.close());
    world.transaction = nodeTransactionAnswer({ hash, content, signature }, { blockNumber: 7 });
    world.block.content.ordered_transactions = [hash];
    await journal.put(`devnet/native-transfer/${hash}`, {
      hash, nonce: content.nonce, stage: 'broadcast-accepted', signedTransaction: { hash, content, signature },
      networkBinding: await source.observeBinding(),
    });
    const before = await journal.entries();
    writes.length = calls.length = 0;
    const observe = async () => {
      if (reader === 'passive') return source.chainReader().observePassiveTransfer(hash);
      const issued = await readIssuedWallet({ sourceCapability: source, address: content.from, hash });
      assert.equal(issued.status, 'readback-only');
      assert.equal(issued.noResend, true);
      return issued.observation;
    };

    assert.equal((await observe()).status, 'unavailable');
    assert.ok(calls.includes('getNetworkInfo'));
    assert.deepEqual(await journal.entries(), before);
    readable = true;
    const payment = await observe();
    assert.equal(payment.status, 'included');
    assert.equal(payment.execution, 'executed');
    assert.equal(payment.txHash, hash);
    assert.equal(payment.nonce, content.nonce);
    assert.equal(payment.amountOs, content.amount);
    if (reader === 'passive') assert.equal(payment.sourceDisposition, 'included');
    assert.deepEqual(await journal.entries(), before);
    assert.deepEqual(writes, []);
    assert.ok(calls.every(message => ['getTransactionStatus', 'getTxByHash', 'getBlockByNumber', 'getNetworkInfo'].includes(message)));
  });
}
