// Committed-inclusion and failed-result readback through the native transport,
// including broadcast polling, contradicting answers, supersession, and restart
// from the durable journal. No network, chain or funds.
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nodeInclusionAnswer, nodeInclusionForms, nodeTransactionAnswer, unreadableInclusions } from '../../../test/helpers/node-transaction-answer.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetNativeWalletTransport, createSdkWalletSession } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { createDevnetNativeTransport, DEVNET_NATIVE_BINDING_PATH } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { createWorld, JOB_IDS } from './helpers/native-create-world.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';
import { PAYEE } from './helpers/passive-native-world.mjs';
import { assertHeld, block, BLOCK as OTHER_BLOCK, envelope, LAST_RUN, LATE_BLOCK, OVER, prove, PROVEN, released, rowsOf, sentCreate, usedNumber } from './helpers/used-number-node.mjs';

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
  const makeTransport = (activeJournal) => createDevnetNativeTransport({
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
    async sign(tx, { nonce }) {
      const c = structuredClone(tx.content);
      const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
      Object.assign(c, {
        from: address, from_ed25519_address: address, nonce,
        transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null },
        gcr_edits: [edit('balance', 'remove', address, c.amount), edit('balance', 'add', c.to, c.amount), edit('balance', 'remove', address, '1000000000'), edit('nonce', 'add', address, 1)],
      });
      const hash = sha(JSON.stringify(c));
      return { content: c, signature: { type: 'ed25519', data: signText(hash) }, hash, status: '', blockNumber: null };
    }
    async confirm(signed) { return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, sdkAuth()); }
    async broadcast(confirmed) { broadcastAnswer = await transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, sdkAuth()); return broadcastAnswer; }
  }
  const wallet = createSdkWalletSession({
    DemosCtor: TestDemos,
    isDacsProof,
    transactionTransport: createDevnetNativeWalletTransport(transport.profile(ORIGIN)),
    approve: async () => true,
  });
  await wallet.create();
  const payload = buildNativeTransferPayload({ from: address, to: PAYEE, amountOs: '2500000000', nonce: 1, timestamp: Date.now(), encoding: 'os-string' });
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

test('listed inclusion without a recorded result stays pending across polling and readback, holds the wallet nonce, and settles once when committed', async (t) => {
  const forms = nodeInclusionForms(BLOCK);
  const w = await nativeTransportWorld(t, { inclusionWaitMs: 3, statusResponder: () => ok(forms.pending) });
  const sent = await w.send();
  assert.equal(sent.success, true);
  const { hash } = sent.data;
  assert.equal(w.node.statusPolls, 3);
  assert.equal(w.broadcastAnswer().writeProof, undefined);
  assert.equal(w.node.bodyReads, 0);
  assert.equal((await w.lane()).stage, 'broadcast-accepted');
  assert.equal(w.node.broadcasts.length, 1);

  const pending = await w.readback(hash);
  assert.deepEqual(pending, { disposition: 'pending', hash, nonce: 1, noResend: true });
  assert.equal(w.node.bodyReads, 0);
  assert.equal((await w.lane()).stage, 'broadcast-accepted');
  await assert.rejects(() => w.tryNewLease(), { code: 'outcome_unknown' });
  assert.equal(w.node.broadcasts.length, 1);

  w.node.statusAnswer = () => ok(forms.committed);
  const settled = await w.readback(hash);
  assert.equal(settled.disposition, 'included');
  assert.equal(settled.receipt.hash, hash);
  assert.equal(settled.receipt.blockNumber, BLOCK);
  assert.equal((await w.lane()).stage, 'observed');
  assert.equal(w.node.bodyReads, 1);
  assert.equal(w.node.broadcasts.length, 1);
});

test('broadcast inclusion wait settles once when a later poll carries the recorded block result', async (t) => {
  const forms = nodeInclusionForms(BLOCK);
  const w = await nativeTransportWorld(t, {
    inclusionWaitMs: 5,
    statusResponder: (poll) => ok(poll <= 2 ? forms.pending : forms.committed),
  });
  const sent = await w.send();
  assert.equal(sent.success, true);
  assert.equal(w.node.statusPolls, 3);
  assert.equal(w.broadcastAnswer().writeProof?.disposition, 'included');
  assert.equal(w.broadcastAnswer().writeProof?.receipt.blockNumber, BLOCK);
  assert.equal(w.node.bodyReads, 1);
  assert.equal(w.node.broadcasts.length, 1);
});

test('contradicting and unreadable inclusion answers stay pending and keep the wallet nonce held until a committed result arrives', async (t) => {
  const forms = nodeInclusionForms(BLOCK);
  const contradicting = unreadableInclusions(BLOCK)['no result although the next block is checked'];
  const w = await nativeTransportWorld(t, { inclusionWaitMs: 2, statusResponder: () => ok(contradicting) });
  const sent = await w.send();
  assert.equal(sent.success, true);
  const { hash } = sent.data;
  assert.equal(w.broadcastAnswer().writeProof, undefined);
  assert.equal(w.node.bodyReads, 0);

  for (const [label, status] of UNREADABLE_STATUSES(BLOCK)) {
    w.node.statusAnswer = () => ok(status);
    assert.deepEqual(await w.readback(hash), { disposition: 'pending', hash, nonce: 1, noResend: true }, label);
    assert.equal((await w.lane()).stage, 'broadcast-accepted', label);
    assert.equal(w.node.bodyReads, 0, label);
    await assert.rejects(() => w.tryNewLease(), { code: 'outcome_unknown' }, label);
  }

  w.node.statusAnswer = () => ok(forms.committed);
  const settled = await w.readback(hash);
  assert.equal(settled.disposition, 'included');
  assert.equal((await w.lane()).stage, 'observed');
  assert.equal(w.node.broadcasts.length, 1);
});

test('a node that omits resultCommittedInBlock settles on inclusion unchanged', async (t) => {
  for (const legacyStatus of nodeInclusionForms(BLOCK).withoutResult) {
    const w = await nativeTransportWorld(t, { inclusionWaitMs: 2, statusResponder: () => ok(legacyStatus) });
    const sent = await w.send();
    assert.equal(sent.success, true);
    assert.equal(w.broadcastAnswer().writeProof?.disposition, 'included');
    const settled = await w.readback(sent.data.hash);
    assert.equal(settled.disposition, 'included');
    assert.equal((await w.lane()).stage, 'observed');
  }
});

test('a failed storage CREATE settles as failed only when the recorded result is committed in the confirmed block listing it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'committed-inclusion-storage-fail-'));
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
  const tx = await world.makeCreate(JOB_IDS[0], 1);
  await world.retain(tx, 'broadcast-accepted');
  const failedBody = nodeTransactionAnswer(tx, { blockNumber: BLOCK, status: 'failed', attrs: { code: 'TX_FAILED', message: 'reverted' } });
  const confirmedWith = (...hashes) => (call) => (call.data?.blockNumber === BLOCK
    ? ok({ number: BLOCK, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: hashes } }, '') : undefined);
  answers.getTxByHash = () => ok(failedBody, '');
  answers.getBlockByNumber = confirmedWith(tx.hash);

  const forms = nodeInclusionForms(BLOCK);
  const heldCases = [
    ['listed without result', forms.pending],
    ...UNREADABLE_STATUSES(BLOCK),
    ...UNVERIFIED_FAILED_STATUSES(BLOCK),
  ];
  for (const [label, status] of heldCases) {
    answers.getTransactionStatus = () => ok(status, '');
    assert.equal((await world.readback(tx.hash)).disposition, 'pending', label);
    assert.equal(bodyReads, 0, `${label}: body not read`);
    await assert.rejects(world.lease(), { code: 'outcome_unknown' }, label);
  }

  // Committed status with a block that omits the write still stays pending.
  answers.getTransactionStatus = () => ok(forms.committed, '');
  answers.getBlockByNumber = confirmedWith('d'.repeat(64));
  assert.equal((await world.readback(tx.hash)).disposition, 'pending');

  // Committed inclusion status and confirmed block listing the write settles as failed.
  answers.getBlockByNumber = confirmedWith(tx.hash);
  const fromIncluded = await world.readback(tx.hash);
  assert.equal(fromIncluded.disposition, 'failed');
  assert.equal(fromIncluded.failure.blockNumber, BLOCK);

  // Committed failed status and confirmed block listing the write settles as failed.
  answers.getTransactionStatus = () => ok({ state: 'failed', blockNumber: BLOCK, checkedThroughBlock: BLOCK + 1, resultCommittedInBlock: BLOCK + 1 }, '');
  const fromFailed = await world.readback(tx.hash);
  assert.equal(fromFailed.disposition, 'failed');
  assert.equal(fromFailed.failure.blockNumber, BLOCK);

  // The confirmed body supplies the failure details with either form of the status.
  answers.getTransactionStatus = () => ok({ ...forms.committed, state: 'failed', code: 'TX_STORAGE_FAILED', message: 'write failed' }, '');
  assert.deepEqual(await world.readback(tx.hash), fromFailed);
  assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

// A native transfer that was sent and whose node now calls its body failed, in the confirmed block `answers` names.
async function failedTransferWorld(t) {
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
  answers.getNetworkInfo = () => ok(releaseNetworkInfo());
  const freeNonce = () => world.capability.binding({ phase: 'readback', address: world.wallet.address, hash: tx.hash, failedNonceFence: 0 });
  return { journal, answers, world, tx, hash, confirmedWith, freeNonce, bodyReads: () => bodyReads };
}

test('a failed native transfer settles as failed only when its block result is committed and the confirmed block lists it', async (t) => {
  const { journal, answers, world, tx, hash, confirmedWith, freeNonce, bodyReads } = await failedTransferWorld(t);

  const forms = nodeInclusionForms(BLOCK);
  for (const [label, status] of [['listed without result', forms.pending], ...UNREADABLE_STATUSES(BLOCK), ...UNVERIFIED_FAILED_STATUSES(BLOCK), ['failed in no named block', { state: 'failed' }]]) {
    answers.getTransactionStatus = () => ok(status, '');
    assert.deepEqual(await world.readback(tx.hash), { disposition: 'pending', hash, nonce: 1, noResend: true }, label);
    assert.deepEqual(await freeNonce(), { disposition: 'pending', hash, nonce: 1, noResend: true }, `${label}: fence`);
    assert.equal(bodyReads(), 0, label);
    assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted', label);
  }

  // Committed status without the write in the confirmed block does not settle as failed.
  answers.getTransactionStatus = () => ok(forms.committed, '');
  answers.getBlockByNumber = confirmedWith('e'.repeat(64));
  assert.deepEqual(await world.readback(tx.hash), { disposition: 'pending', hash, nonce: 1, noResend: true });
  for (const number of [1, 0]) {
    answers.getAddressNonce = () => ok(number);
    assert.deepEqual(await freeNonce(), { disposition: 'pending', hash, nonce: 1, noResend: true }, `the node answers number ${number}`);
  }
  assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted');

  // Committed status with the confirmed block listing the write settles as failed. The wallet waits for the node to call the payment itself failed.
  answers.getBlockByNumber = confirmedWith(tx.hash);
  assert.deepEqual(await world.readback(tx.hash), { disposition: 'failed', hash, nonce: 1, noResend: true, resolved: false });
  assert.deepEqual(await freeNonce(), { disposition: 'failed', hash, nonce: 1, noResend: true, resolved: false });
  assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted');
  answers.getTransactionStatus = () => ok({ state: 'failed', blockNumber: BLOCK, checkedThroughBlock: BLOCK + 1, resultCommittedInBlock: BLOCK + 1 }, '');
  assert.deepEqual(await freeNonce(), { disposition: 'failed', hash, nonce: 1, noResend: true, resolved: true, usedByFailure: true });
  assert.equal((await journal.get(world.laneKey)).stage, 'failed');
});

test('a payment that the node calls failed in a named block settles by its body and that block, whatever account number the node answers', async (t) => {
  for (const [label, status] of [
    ['with its block', { state: 'failed', blockNumber: BLOCK }],
    ['with the recorded result', { state: 'failed', blockNumber: BLOCK, checkedThroughBlock: BLOCK + 1, resultCommittedInBlock: BLOCK + 1 }],
    ['with the recorded result, a code and a message', { state: 'failed', blockNumber: BLOCK, code: 'TX_FAILED', message: 'reverted', checkedThroughBlock: BLOCK + 1, resultCommittedInBlock: BLOCK + 1 }],
  ]) {
    const { journal, answers, world, tx, hash, confirmedWith, freeNonce } = await failedTransferWorld(t), failedBody = answers.getTxByHash;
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
    assert.deepEqual(await world.readback(tx.hash), held, `${label}: a plain read, not in the block`);
    for (const number of [1, 0]) {
      answers.getAddressNonce = () => ok(number, '');
      await assert.rejects(freeNonce(), { code: 'readback_unverified' }, `${label}: not in the block, the node answers number ${number}`);
    }
    answers.getBlockByNumber = (call) => { if (call.data?.blockNumber === BLOCK) throw new Error('TEST block read down'); };
    assert.deepEqual(await world.readback(tx.hash), held, `${label}: a plain read, block not readable`);
    assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted', label);

    answers.getBlockByNumber = confirmedWith(tx.hash);
    assert.deepEqual(await world.readback(tx.hash), { ...held, disposition: 'failed', resolved: false }, label);
    assert.deepEqual(await freeNonce(), { ...held, disposition: 'failed', resolved: true, usedByFailure: true }, label);
    assert.equal((await journal.get(world.laneKey)).stage, 'failed', label);
  }
});

test('a payment withheld at its last check stays unresolved while the node does not know it, and pending once the node shows it in a block', async (t) => {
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

test('a storage write stays held whatever inclusion another transaction has, and once released its readback requires committed inclusion', async (t) => {
  const c = await boundedCreateWorld(t);
  const tx = await sentCreate(c);
  const otherForms = nodeInclusionForms(OTHER_BLOCK);

  for (const [label, status] of [['listed without result', otherForms.pending], ...UNREADABLE_STATUSES(OTHER_BLOCK), ['committed', otherForms.committed]]) {
    const node = usedNumber(c);
    node.status = status;
    await assertHeld(c, tx, node.hash, label);
  }

  const node = usedNumber(c);
  node.status = otherForms.committed;
  await assertHeld(c, tx, node.hash, 'its own blocks are not confirmed');
  for (const head of [LAST_RUN, PROVEN - 1]) {
    node.head = head;
    assert.equal((await prove(c, tx, node.hash)).disposition, 'pending', `block ${head}`);
  }
  const askedAbout = () => node.requests.filter((name) => ['history', 'number', 'status other', 'body other'].includes(name));
  assert.deepEqual(askedAbout(), []);
  node.head = PROVEN;
  assert.equal((await prove(c, tx, node.hash)).disposition, 'pending', 'the history does not say who used the number');
  assert.deepEqual(askedAbout(), ['history', 'number']);
  node.requests.length = 0;
  node.history = envelope(200, [nodeTransactionAnswer(node.signed(), { blockNumber: OTHER_BLOCK })], null);
  assert.deepEqual(await prove(c, tx, node.hash), released(tx), 'its own blocks are confirmed');
  for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure, row.signedTransaction.hash], ['failed', OVER, tx.hash]);
  assert.deepEqual(askedAbout(), ['history', 'number', 'status other', 'body other']);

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

test('after a restart from saved journal bytes only, uncommitted and contradicting answers stay held and committed results settle once', async (t) => {
  const forms = nodeInclusionForms(BLOCK);
  const w = await nativeTransportWorld(t, { inclusionWaitMs: 0, statusResponder: () => ok(forms.pending) });
  const sent = await w.send();
  assert.equal(sent.success, true);
  const { hash } = sent.data;
  assert.equal(w.node.broadcasts.length, 1);

  await w.restart();

  assert.deepEqual(await w.readback(hash), { disposition: 'pending', hash, nonce: 1, noResend: true });
  await assert.rejects(() => w.tryNewLease(), { code: 'outcome_unknown' });
  assert.equal(w.node.bodyReads, 0);

  for (const [label, status] of UNREADABLE_STATUSES(BLOCK)) {
    w.node.statusAnswer = () => ok(status);
    assert.deepEqual(await w.readback(hash), { disposition: 'pending', hash, nonce: 1, noResend: true }, label);
    assert.equal((await w.lane()).stage, 'broadcast-accepted', label);
  }

  w.node.statusAnswer = () => ok(forms.committed);
  const settled = await w.readback(hash);
  assert.equal(settled.disposition, 'included');
  assert.equal(settled.receipt.hash, hash);
  assert.equal(settled.receipt.blockNumber, BLOCK);
  assert.equal((await w.lane()).stage, 'observed');
  assert.equal(w.node.bodyReads, 1);
  assert.equal(w.node.broadcasts.length, 1);

  // Failed storage write across restart from saved bytes only.
  const dir = mkdtempSync(join(tmpdir(), 'committed-inclusion-restart-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'journal.sqlite');
  const firstJournal = openDurableWalletJournal({ path, mode: 'create' });
  const journalId = firstJournal.journalId;
  const firstWorld = createWorld({ journal: firstJournal });
  const createTx = await firstWorld.makeCreate(JOB_IDS[0], 1);
  const lease = await firstWorld.lease();
  await firstWorld.broadcast(lease, await firstWorld.confirm(createTx), createTx.hash);
  await firstWorld.capability.close();
  firstJournal.close();

  const reopened = openDurableWalletJournal({ path, mode: 'open', expectedJournalId: journalId });
  t.after(() => reopened.close());
  const answers = {
    getTxByHash: () => ok(nodeTransactionAnswer(createTx, { blockNumber: BLOCK, status: 'failed', attrs: { code: 'TX_FAILED', message: 'reverted' } }), ''),
    getBlockByNumber: (call) => (call.data?.blockNumber === BLOCK
      ? ok({ number: BLOCK, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [createTx.hash] } }, '') : undefined),
  };
  const restarted = createWorld({ journal: reopened, answer: (message, call) => answers[message]?.(call) });
  t.after(() => restarted.capability.close());

  for (const [label, status] of [['listed without result', forms.pending], ...UNREADABLE_STATUSES(BLOCK), ...UNVERIFIED_FAILED_STATUSES(BLOCK)]) {
    answers.getTransactionStatus = () => ok(status, '');
    assert.equal((await restarted.readback(createTx.hash)).disposition, 'pending', `restart fail: ${label}`);
    await assert.rejects(restarted.lease(), { code: 'outcome_unknown' }, `restart lease: ${label}`);
  }
  answers.getTransactionStatus = () => ok(forms.committed, '');
  const failed = await restarted.readback(createTx.hash);
  assert.equal(failed.disposition, 'failed');
  assert.equal(failed.failure.blockNumber, BLOCK);
  assert.deepEqual(restarted.sent, { confirms: [], broadcasts: [] });
});
