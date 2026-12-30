import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

const digest = content => createHash('sha256').update(JSON.stringify(content)).digest('hex');
const network = { chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } };
const fee = { networkFee: 1, rpcFee: 0 };
const recipient = '0x' + '2'.repeat(64);
const native = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee'];
const tail = ['from_ed25519_address', 'gcr_edits'];
const approved = [...native].sort();
const withHeight = [...native, 'reference_block'].sort();

function recording(file) {
  const url = new URL('../../../test/substrate/fixtures/demos-node-replies/transactions/' + file + '.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

// Some nodes keep the signed content verbatim, including its reference block.
function originalAnswer(signed, blockNumber) {
  return nodeTransactionAnswer(signed, { blockNumber, content: structuredClone(signed.content) });
}

test('the node projects the signed native payment with its reference block in attrs', () => {
  const { reads, listRowContent } = recording('native-payment');
  const { hash, signature, blockNumber } = reads.getTxByHash;
  const content = JSON.parse(listRowContent);
  for (const edit of content.gcr_edits) {
    assert.equal(edit.txhash, hash);
    edit.txhash = '';
  }
  assert.equal(digest(content), hash);
  assert.deepEqual(Object.keys(content), [...native, ...tail, 'reference_block']);
  assert.deepEqual(nodeTransactionAnswer({ content, hash, signature }, { blockNumber }), reads.getTxByHash);
});

test('the node also returns the chain-ID payment with its original signed content', () => {
  const { reads } = recording('chain-id-signed');
  const { getTxByHash: tx } = Object.values(reads).find(row => row.getTxByHash.content.type === 'native');
  const { hash, signature, blockNumber } = tx;
  const content = tx.content;
  assert.equal(digest(content), hash);
  assert.deepEqual(Object.keys(content), [...withHeight, ...tail]);
  assert.deepEqual(originalAnswer({ content, hash, signature }, blockNumber), tx);
});

async function checkReadback(signed, order) {
  const { observePayDemTransferCore } = await import('@kynesyslabs/dacs/seller');
  const { hash, content } = signed;
  assert.deepEqual(Object.keys(content), order);
  assert.equal(digest(content), hash);
  const blockNumber = 2;
  const observe = answer => observePayDemTransferCore(hash, {
    getNetworkInfo: async () => network,
    getTransactionStatus: async () => ({ state: 'included', blockNumber }),
    getTxByHash: async () => answer,
    getBlockByNumber: async () => ({ number: blockNumber, status: 'confirmed', content: { timestamp: 1, ordered_transactions: [hash] } }),
  });
  for (const answer of [nodeTransactionAnswer(signed, { blockNumber }), originalAnswer(signed, blockNumber)]) {
    const result = await observe(answer);
    assert.equal(result.status, 'included', JSON.stringify(result));
    assert.equal(result.execution, 'executed');
    assert.equal(result.payer, content.from_ed25519_address.slice(2));
    assert.equal(result.payee, content.to.slice(2));
    assert.equal(result.amountOs, content.amount);
    assert.equal(result.nonce, content.nonce);
    answer.content.transaction_fee.network_fee++;
    assert.notEqual((await observe(answer)).status, 'included');
  }
}

for (const [form, order] of [
  ['native', [...native, ...tail, 'reference_block']],
  ['approved', [...approved, ...tail, 'reference_block']],
  ['approved with a prepared reference block', [...withHeight, ...tail]],
]) {
  test(`the buyer wallet's ${form} send reads back with its signed fee`, async t => {
    const { finalizedWorld } = await import('./helpers/finalized-node-world.mjs');
    const { inPlainPass, keystoreDir, keystoreOf, keystoreWorld } = await import('./helpers/keystore-world.mjs');
    const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
    const sdk = new Demos(), phrase = sdk.newMnemonic(256);
    const paid = form !== 'native';
    let w;
    if (paid) {
      await sdk.connectWallet(phrase, { algorithm: 'ed25519' });
      const expectedAddress = String(sdk.getAddress()).toLowerCase();
      sdk.disconnect();
      w = await keystoreWorld(t, keystoreDir(t).file(keystoreOf(phrase)), { expectedAddress });
    } else {
      w = await finalizedWorld(t, { input: { key: new TextEncoder().encode(phrase) } });
    }
    await w.build();
    // Capture the real wallet's signed request at the scripted confirmation, before broadcast.
    w.node.mode = 'confirm-refuse';
    const request = w.request();
    if (order.at(-1) !== 'reference_block') request.params[0].content.reference_block = w.node.head;
    let response;
    if (paid) {
      const view = w.session.wallet;
      const preview = await view.preparePaidWrite(request, { feeCeilingOs: w.options.feeCeilingOs });
      const paidApproval = await view.authorizePaidWrite(preview.prepared, preview.content);
      response = await inPlainPass(w, () => view.request(request, { paidApproval }));
    } else response = await w.send(request);
    assert.equal(response.error?.code, 'confirm_rejected');
    assert.equal(w.node.confirms.length, 1);
    assert.equal(w.node.broadcasts.length, 0);
    await checkReadback(w.node.confirms[0], order);
  });
}

test('the SDK native rail transfer reads back with its signed fee', async () => {
  const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
  const replies = { getNetworkInfo: network, getNetworkParameters: fee, getAddressNonce: 0, getLastBlockNumber: 1 };
  class OfflineDemos extends Demos {
    async _doPost(_url, request) {
      const { message } = request.params[0];
      assert.ok(Object.hasOwn(replies, message), message);
      return { data: { result: 200, response: replies[message] } };
    }
  }
  const sdk = new OfflineDemos();
  await sdk.connectWallet(sdk.newMnemonic(256), { algorithm: 'ed25519' });
  sdk.rpc_url = 'https://node.example.invalid/';
  sdk.connected = true;
  try {
    await checkReadback(await sdk.transfer(recipient, 2500000000n), [...native, ...tail, 'reference_block']);
  } finally { sdk.disconnect(); }
});

// The current paid pass requires a height. Exercise the earlier wire form with the provider's
// own final content projection and the SDK's Ed25519 signer, without opening a payment pass.
for (const sorted of [false, true]) {
  test(`the ${sorted ? 'approved' : 'native'} send without a signed reference block reads back with its signed fee`, async () => {
    const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
    const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
    const { projectPaidWrite, TRANSPORT_PROFILE } = await import('../src/public/portal/embedded-wallet/sdk-provider.mjs');
    const { canonicalize } = await import('@kynesyslabs/dacs');
    const sdk = new Demos();
    await sdk.connectWallet(sdk.newMnemonic(256), { algorithm: 'ed25519' });
    try {
      const address = String(sdk.getAddress()).toLowerCase();
      const payload = buildNativeTransferPayload({ from: address, to: recipient, amountOs: '2500000000', encoding: 'os-string', nonce: 1, timestamp: 1793102400000 });
      const transaction = sorted ? JSON.parse(canonicalize(payload)) : payload;
      const { signedContent } = await projectPaidWrite({
        request: { method: 'sendTransaction', params: [transaction] }, transaction, address, chainNonce: 1, fee, scopedPaidWrite: true,
        transactionTransport: { profile: TRANSPORT_PROFILE, network: 'test', rpcUrl: 'https://node.example.invalid/' },
      });
      const content = JSON.parse(JSON.stringify(signedContent));
      const hash = digest(content);
      const signature = await sdk.signMessage(hash, { algorithm: 'ed25519', raw: true });
      await checkReadback({ hash, content, signature }, [...(sorted ? approved : native), ...tail]);
    } finally { sdk.disconnect(); }
  });
}
