import { prove, rowsOf } from './helpers/used-number-node.mjs';
// Committed-inclusion and failed-result readback through the native transport,
// including broadcast polling, contradicting answers, supersession, and restart
// from the durable journal. No network, chain or funds.
import { timeForPayment } from './helpers/payment-time.mjs';
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nodeInclusionAnswer, nodeInclusionForms, nodeTransactionAnswer, unreadableInclusions } from '../../../test/helpers/node-transaction-answer.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { createDevnetAgreementTransport, DEVNET_NATIVE_BINDING_PATH } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { createWorld, JOB_IDS } from './helpers/native-create-world.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';
import { PAYEE } from './helpers/passive-native-world.mjs';
import { assertHeld, assertReleased, block, BLOCK as OTHER_BLOCK, envelope, LATE_BLOCK, released, sentCreate, usedNumber } from './helpers/used-number-node.mjs';

const BLOCK = 7;
const OWNER = 'TEST-committed-inclusion-owner';
const ORIGIN = 'https://wallet.test';
const PINS = { network: 'testnet', chainIdentity: 'c'.repeat(64), pinVersion: BOUND_PIN_VERSION, endpoint: 'https://rpc.invalid/', transportAuthority: OWNER };
const CONTEXT = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: OWNER, connectionId: 'TEST-connection' };
const sha = (value) => createHash('sha256').update(value).digest('hex');
const ok = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });
const jsonResponse = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const UNREADABLE_STATUSES = (blockNumber) => [
  ...Object.entries(unreadableInclusions(blockNumber)),
  ['missing checkedThroughBlock', { state: 'included', blockNumber, resultCommittedInBlock: blockNumber + 1 }],
  ['extra member', nodeInclusionAnswer({ blockNumber }, { extra: true })],
  ['block zero with resultCommittedInBlock', nodeInclusionAnswer({ blockNumber: 0 })],
  ['negative blockNumber', { state: 'included', blockNumber: -1 }],
];

const UNVERIFIED_FAILED_STATUSES = (blockNumber) => [
  ['uncommitted result', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: null }],
  ['no result past next block', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: null }],
  ['result past checkedThroughBlock', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: blockNumber + 1 }],
  ['result in same block', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber }],
  ['resultCommittedInBlock without blockNumber', { state: 'failed', resultCommittedInBlock: null }],
  ['extra member', { state: 'failed', extra: true }],
  ['a code without a message', { state: 'failed', blockNumber, code: 'TX_FAILED', checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1 }],
  ['a code and message before the recorded result', { state: 'failed', blockNumber, code: 'TX_FAILED', message: 'reverted', checkedThroughBlock: blockNumber, resultCommittedInBlock: null }],
  ['a code and message with no result past the next block', { state: 'failed', blockNumber, code: 'TX_FAILED', message: 'reverted', checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: null }],
];

async function nativeTransportWorld(t, { inclusionWaitMs = 0, statusResponder, blockNumber = BLOCK } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'committed-inclusion-native-'));
  const path = join(dir, 'journal.sqlite');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = '0x' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const signText = (message) => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex');
  let stamp = Date.now() + 60_000, clock = 0;
  const sdkAuth = () => {
    const identity = `ed25519:${address}`, timestamp = String(stamp++);
    return { identity, timestamp, signature: signText(sha(`${identity}:${timestamp}`)) };
  };
  const node = { nonce: 0, broadcasts: [], statusPolls: 0, bodyReads: 0, applied: new Map(), statusAnswer: statusResponder };
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body), call = body.params[0];
    if (body.method === 'nodeCall') {
      const { message, data } = call;
      if (message === 'getBlockByNumber') {
        return jsonResponse(ok(data.blockNumber === 0
          ? { number: 0, status: 'confirmed', hash: PINS.chainIdentity, content: {} }
          : { number: data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [...node.applied.keys()] } }));
      }
      if (message === 'getAddressNonce') return jsonResponse(ok(node.nonce));
      if (message === 'getNetworkInfo') return jsonResponse(ok(networkInfo()));
      if (message === 'getNetworkParameters') return jsonResponse(ok({ networkFee: 1, rpcFee: 1, additionalFee: 0 }));
      if (message === 'getTransactionStatus') {
        node.statusPolls += 1;
        const custom = node.statusAnswer?.(node.statusPolls, data.hash, node);
        if (custom !== undefined) return jsonResponse(custom);
        return jsonResponse(ok(nodeInclusionForms(blockNumber).committed));
      }
      if (message === 'getTxByHash') {
        node.bodyReads += 1;
        return jsonResponse(node.applied.has(data.hash)
          ? ok(nodeTransactionAnswer(node.applied.get(data.hash), { blockNumber }))
          : { result: 400, response: 'error', require_reply: false, extra: null });
      }
      throw new Error(`unexpected node read ${message}`);
    }
    if (call.extra === 'confirmTx') return jsonResponse(ok({ data: { valid: true, gas_operation: null, transaction: call.data } }));
    const tx = call.data.response.data.transaction;
    node.broadcasts.push(tx.hash);
    node.applied.set(tx.hash, structuredClone(tx));
    node.nonce = tx.content.nonce;
    return jsonResponse({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: blockNumber + 1, lastBlockNumber: blockNumber, published: true, hash: tx.hash, disposition: 'mempool' } });
  };

  let journal = openDurableWalletJournal({ path, mode: 'create' });
  const journalId = journal.journalId;
  const transportOwner = { getContext: () => ({ ...CONTEXT }), acquireConnectionFence: () => ({ context: { ...CONTEXT }, release() {} }) };
  const makeTransport = (activeJournal) => createDevnetAgreementTransport({
    expected: PINS,
    journal: activeJournal,
    fetchImpl,
    inclusionWaitMs,
    inclusionPollMs: 1,
    monotonicNow: () => clock,
    sleep: async (ms) => { clock += ms; },
    boundary: writingBoundary({ owner: transportOwner, journal: activeJournal }),
    transportOwner,
  });
  let transport = makeTransport(journal);
  const saved = { location: globalThis.location, fetch: globalThis.fetch };
  globalThis.location = new URL(ORIGIN + '/');
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).pathname, DEVNET_NATIVE_BINDING_PATH);
    try { return Response.json(await transport.walletBinding(JSON.parse(init.body), init.headers)); }
    catch (error) { return Response.json({ error: error.code ?? 'internal_error' }, { status: 409 }); }
  };
  t.after(async () => { Object.assign(globalThis, saved); await transport.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });

  let broadcastAnswer = null;
  class TestDemos {
    rpc_url = null;
    newMnemonic() { return 'TEST stand-in'; }
    async connectWallet() {}
    getAddress() { return address; }
    disconnect() {}
    async signMessage(message) { return { type: 'ed25519', data: signText(message) }; }
    async connect(url) { this.rpc_url = url; }
    async nodeCall(message, data) {
      const answer = await transport.rpc({ method: 'nodeCall', params: [{ message, data }] }, {});
      return answer?.result === 200 ? answer.response : null;
    }
    async sign(tx, { nonce, finalContent }) {
      const c = structuredClone(tx.content);
      const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
      Object.assign(c, {
        from: address, from_ed25519_address: address, nonce,
        transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null },
        gcr_edits: [edit('balance', 'remove', address, c.amount), edit('balance', 'add', c.to, c.amount), edit('balance', 'remove', address, '1000000000'), edit('nonce', 'add', address, 1)],
      });
      finalContent(c);
      const hash = sha(JSON.stringify(c));
      return { content: c, signature: { type: 'ed25519', data: signText(hash) }, hash, status: '', blockNumber: null };
    }
    async confirm(signed) { return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, sdkAuth()); }
    async broadcast(confirmed) { broadcastAnswer = await transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, sdkAuth()); return broadcastAnswer; }
  }
  const wallet = createSdkWalletSession({
    DemosCtor: TestDemos,
    isDacsProof,
    anchorJournal: journal,
    transactionTransport: createDevnetAgreementWalletTransport(transport.profile(ORIGIN)),
    approve: async () => true,
  });
  await wallet.create();
  const payload = buildNativeTransferPayload({ from: address, to: PAYEE, amountOs: '2500000000', nonce: 1, timestamp: Date.now(), encoding: 'os-string' });
  await timeForPayment(journal, payload);
  const lane = async () => (await journal.entries()).find(([key]) => key.startsWith('devnet/native-wallet/'))?.[1];
  const tryNewLease = async () => {
    const { binding } = await transport.binding({ phase: 'bind', address });
    return transport.binding({ phase: 'signature', address, binding });
  };
  return {
    node, address,
    send: () => wallet.request({ method: 'sendTransaction', params: [payload] }),
    broadcastAnswer: () => broadcastAnswer,
    readback: (hash) => transport.binding({ phase: 'readback', address, hash }),
    lane,
    tryNewLease,
    async restart() {
      await transport.close();
      journal.close();
      journal = openDurableWalletJournal({ path, mode: 'open', expectedJournalId: journalId });
      transport = makeTransport(journal);
    },
  };
}

// A native transfer that was sent and whose node now calls its body failed, in the confirmed block `answers` names.
async function failedTransferWorld(t, networkInfoAnswer = releaseNetworkInfo) {
  const dir = mkdtempSync(join(tmpdir(), 'committed-inclusion-native-fail-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const answers = {};
  let bodyReads = 0;
  const world = createWorld({
    journal,
    answer: (message, call) => {
      if (message === 'getTxByHash') bodyReads += 1;
      return answers[message]?.(call);
    },
  });
  const content = {
    type: 'native', from: world.wallet.address, from_ed25519_address: world.wallet.address,
    to: `0x${'d'.repeat(64)}`, amount: '5', nonce: 1, timestamp: 1_900_000_000_000,
    data: ['native', { nativeOperation: 'send', args: [`0x${'d'.repeat(64)}`, '5'] }],
    transaction_fee: { network_fee: '0', rpc_fee: '0', additional_fee: '0', rpc_address: null },
  };
  const hash = sha(JSON.stringify(content));
  const tx = { hash, content, signature: { type: 'ed25519', data: world.wallet.signHex(hash) } };
  await world.retain(tx, 'broadcast-accepted');
  const failedBody = nodeTransactionAnswer(tx, { blockNumber: BLOCK, status: 'failed' });
  const confirmedWith = (...hashes) => (call) => (call.data?.blockNumber === BLOCK
    ? ok({ number: BLOCK, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: hashes } }, '') : undefined);
  answers.getTxByHash = () => ok(failedBody, '');
  answers.getBlockByNumber = confirmedWith(tx.hash);
  answers.getNetworkInfo = () => ok(networkInfoAnswer());
  const freeNonce = () => world.capability.binding({ phase: 'readback', address: world.wallet.address, hash: tx.hash, failedNonceFence: 0 });
  return { journal, answers, world, tx, hash, confirmedWith, freeNonce, bodyReads: () => bodyReads };
}




test('a payment that the node calls failed in a named block settles by its body and that block, and stays held at the saved fence', async (t) => {
  for (const [label, status] of [
    ['with its block', { state: 'failed', blockNumber: BLOCK }],
    ['with the recorded result', { state: 'failed', blockNumber: BLOCK, checkedThroughBlock: BLOCK + 1, resultCommittedInBlock: BLOCK + 1 }],
  ]) {
    const { journal, answers, world, tx, hash, confirmedWith, freeNonce } = await failedTransferWorld(t, networkInfo), failedBody = answers.getTxByHash;
    const held = { disposition: 'pending', hash, nonce: 1, noResend: true };
    answers.getTransactionStatus = () => ok(status, '');
    for (const [body, answer] of [['confirmed', ok(nodeTransactionAnswer(tx, { blockNumber: BLOCK }), '')], ['absent', ok(null, '')]]) {
      answers.getTxByHash = () => answer;
      assert.deepEqual([await world.readback(tx.hash), await freeNonce()], [held, held], `${label}: body ${body}`);
    }
    answers.getTxByHash = () => ok(nodeTransactionAnswer(tx, { blockNumber: BLOCK + 1, status: 'failed' }), '');
    await assert.rejects(freeNonce(), { code: 'readback_unverified' }, `${label}: body of another block`);
    answers.getTxByHash = failedBody;
    answers.getBlockByNumber = confirmedWith('e'.repeat(64));
    assert.deepEqual(await freeNonce(), held, `${label}: not in the block`);
    assert.deepEqual(await world.readback(tx.hash), held, `${label}: a plain read, not in the block`);
    answers.getAddressNonce = () => ok(1, '');
    assert.deepEqual(await freeNonce(), held, `${label}: not in the block, the number already used`);
    answers.getAddressNonce = () => ok(0, '');
    answers.getBlockByNumber = (call) => { if (call.data?.blockNumber === BLOCK) throw new Error('TEST block read down'); };
    assert.deepEqual(await world.readback(tx.hash), held, `${label}: a plain read, block not readable`);
    assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted', label);

    answers.getBlockByNumber = confirmedWith(tx.hash);
    assert.deepEqual(await world.readback(tx.hash), { ...held, disposition: 'failed', resolved: false }, label);
    assert.deepEqual(await freeNonce(), { ...held, disposition: 'failed', resolved: false }, label);
    assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted', label);
  }
});

test('withheld payment bytes remain unresolved on an unknown answer and pending without a block result', async (t) => {
  const { journal, answers, world, tx, hash } = await failedTransferWorld(t);
  for (const key of [world.laneKey, `devnet/native-transfer/${hash}`]) await journal.put(key, { ...await journal.get(key), stage: 'failed', failure: { withheld: true } });
  const held = { disposition: 'pending', hash, nonce: 1, noResend: true };
  for (const [label, status, expected] of [
    ['unknown', { state: 'unknown' }, { ...held, disposition: 'failed', resolved: false }],
    ['listed without result', nodeInclusionForms(BLOCK).pending, held],
    ['failed without result', { state: 'failed', blockNumber: BLOCK, checkedThroughBlock: BLOCK, resultCommittedInBlock: null }, held],
  ]) {
    answers.getTransactionStatus = () => ok(status, '');
    assert.deepEqual(await world.readback(tx.hash), expected, label);
  }
});

test('another transaction at the number leaves a storage write pending until its own closing window is proven', async (t) => {
  const c = await boundedCreateWorld(t);
  const tx = await sentCreate(c);
  const before = await rowsOf(c, tx);
  const otherForms = nodeInclusionForms(OTHER_BLOCK);

  for (const [label, status] of [['listed without result', otherForms.pending], ...UNREADABLE_STATUSES(OTHER_BLOCK)]) {
    const node = usedNumber(c);
    node.status = status;
    assert.equal((await prove(c, tx, node.hash)).disposition, 'pending', label);
    assert.deepEqual(await rowsOf(c, tx), before, label);
  }

  const node = usedNumber(c);
  node.status = otherForms.committed;
  await assertReleased(c, tx, node, 'its own blocks are confirmed');

  // Once released, a failed record for the write requires a committed status too.
  node.head = LATE_BLOCK;
  node.late = block(LATE_BLOCK, [tx.hash]);
  node.ownBody = envelope(200, { hash: tx.hash, status: 'failed', blockNumber: LATE_BLOCK, content: structuredClone(tx.content), signature: tx.signature }, null);
  const lateForms = nodeInclusionForms(LATE_BLOCK);
  for (const [label, status] of [['listed without result', lateForms.pending], ...UNREADABLE_STATUSES(LATE_BLOCK), ...UNVERIFIED_FAILED_STATUSES(LATE_BLOCK)]) {
    node.ownStatus = envelope(200, status, '');
    assert.equal((await c.world.readback(tx.hash)).disposition, 'pending', `released: ${label}`);
  }
  node.ownStatus = envelope(200, lateForms.committed, '');
  assert.deepEqual(await c.world.readback(tx.hash), released(tx));
});
