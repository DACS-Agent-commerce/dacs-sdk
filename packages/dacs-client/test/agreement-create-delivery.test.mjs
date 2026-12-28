import test from 'node:test';
import assert from 'node:assert/strict';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '@kynesyslabs/dacs';
import { nodeHistoryPage, nodeStorageAnswer, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const CLAIM = 'protocol_wallet_anchor_claimed', RELEASE = 'protocol_wallet_anchor_not_issued';

async function prepared(t, stop, delivery) {
  let image, reads = 0;
  const w = agreementCreateWorld(t, {
    onAgreementCreateClaimed({ operationId, requestHash, request }) {
      w.db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?)').run(operationId, requestHash, JSON.stringify(request), 'issued');
    },
    readAgreementDelivery: delivery === 'unconfigured' ? undefined : ({ operationId }) => {
      reads += 1;
      assert.equal(inTransaction(w.db), true);
      if (delivery === 'unreadable') throw new Error('delivery unavailable');
      const row = w.db.prepare('SELECT state, hash AS requestHash FROM requests WHERE id = ?').get(operationId);
      return { operationId, complete: true, delivery: row ? { ...row } : null };
    },
  });
  w.db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, hash TEXT, body TEXT, state TEXT)');
  const id = w.purchase();
  w.onPut = (_, plan) => {
    if (plan.stage !== 'handoff-issued') return;
    if (stop) image = w.image();
    throw new Error('journal unavailable');
  };
  await w.submit(id);
  w.onPut = undefined;
  if (stop) assert.ok(image);
  w.reopen(image);
  const { body, hash } = w.db.prepare('SELECT body, hash FROM requests WHERE id = ?').get(id);
  const [claim] = w.events(id, CLAIM);
  assert.deepEqual([claim.requestHash, (await w.planOf(id)).stage, w.wallet.requests], [hash, 'prepared', 0]);
  let signed;
  if (delivery === 'claimed') {
    w.db.prepare("UPDATE requests SET state = 'claimed' WHERE id = ?").run(id);
    signed = w.signCreate(JSON.parse(body).params[0].transaction.content);
    assert.equal(signed.content.nonce, claim.nonce);
  }
  if (delivery === 'missing') w.db.exec('DELETE FROM requests');
  return { w, id, claim, signed, reads: () => reads };
}

for (const stop of [true, false]) for (const close of ['cancel', 'expiry']) {
  for (const delivery of ['claimed', 'issued', 'unreadable']) {
    test(`a saved request with delivery ${delivery} after ${stop ? 'a stop' : 'a failed handoff write'}, restart and ${close}`, async t => {
      const { w, id, claim, signed, reads } = await prepared(t, stop, delivery);
      if (close === 'cancel') await w.cancel(id);
      else w.passWindow(id);
      w.reopen();
      const next = w.purchase();
      await w.submit(next);
      const released = delivery === 'issued';
      assert.equal(w.row(id).status, close === 'cancel' ? 'cancelled' : 'expired');
      assert.equal(reads(), 1);
      assert.equal((await w.planOf(id)).stage, released ? 'denied-unsigned' : 'prepared');
      assert.deepEqual(w.events(id, RELEASE).map(event => event.reason), released ? ['request-not-fetched'] : []);
      assert.equal(w.wallet.requests, Number(released));
      assert.equal(w.node.broadcasts, Number(released));
      const signatures = [signed, ...w.node.created].filter(Boolean).filter(tx => tx.content.nonce === claim.nonce);
      assert.equal(signatures.length, Number(delivery !== 'unreadable'));
      if (!released) {
        assert.match(w.row(next).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
        await assert.rejects(w.retire(id), { code: signed ? 'agreement_handoff_issued' : 'agreement_delivery_unproven' });
      }
    });
  }
}

test('each submission reads the delivery of a held plan once, and the next one reads it again', async t => {
  const { w, id, reads } = await prepared(t, true, 'unreadable'), next = w.purchase();
  await w.cancel(id);
  for (const count of [1, 2, 3]) {
    await w.submit(next);
    assert.equal(reads(), count);
  }
  assert.deepEqual([(await w.planOf(id)).stage, w.events(id, RELEASE), w.wallet.requests, w.node.broadcasts], ['prepared', [], 0, 0]);
});

for (const delivery of ['missing', 'unconfigured']) {
  test(`a prepared claim with ${delivery} delivery evidence keeps its wallet`, async t => {
    const { w, id } = await prepared(t, true, delivery);
    await w.cancel(id);
    await assert.rejects(w.retire(id), { code: 'agreement_delivery_unproven' });
    assert.deepEqual([(await w.planOf(id)).stage, w.events(id, RELEASE)], ['prepared', []]);
  });
}

test('retirement rechecks delivery after the purchase records non-fetch and the journal stays prepared', async t => {
  const { w, id, reads } = await prepared(t, false, 'issued');
  await w.cancel(id);
  w.onPut = (_, plan) => { if (plan.stage === 'denied-unsigned') throw new Error('journal unavailable'); };
  await assert.rejects(w.retire(id));
  w.onPut = undefined;
  w.reopen();
  w.db.exec("UPDATE requests SET state = 'claimed'");
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  assert.deepEqual([reads(), w.events(id, RELEASE).length, (await w.planOf(id)).stage], [2, 1, 'prepared']);
});

test('an open prepared claim reads the included request after restart without another handoff', async t => {
  const { w, id, signed, claim } = await prepared(t, true, 'claimed');
  const calls = w.sellerCalls;
  w.node.take(signed);
  w.reopen();
  w.node.listed = false;
  await w.submit(id);
  assert.ok(w.node.calls.includes('getTxByHash'));
  assert.equal((await w.planOf(id)).stage, 'prepared');
  w.node.listed = true;
  assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), { txHash: signed.hash, nonce: claim.nonce });
  assert.equal((await w.planOf(id)).stage, 'prepared');
  await w.submit(id);
  assert.equal(w.sellerCalls, calls);
  assert.equal(w.row(id).state.protocol.agreement.anchorReceipt.transactionRef.value, signed.hash);
  assert.deepEqual([(await w.planOf(id)).stage, w.wallet.requests, w.node.broadcasts, w.events(id, CLAIM).length], ['verified', 0, 1, 1]);
});

test('preparedProjection bounds every source read to 1 MiB and 10 s joined with the caller signal', async () => {
  const { preparedProjection } = await import('../src/dacs/agreement-create-delivery.mjs');
  const { reads } = JSON.parse(readFileSync(new URL('../../../test/substrate/fixtures/demos-node-replies/transactions/kit-listing.json', import.meta.url), 'utf8'));
  const { storageProgram, getTxByHash: tx } = reads;
  const pins = { network: storageProgram.metadata.networkBinding.network, chainIdentity: storageProgram.metadata.networkBinding.chainIdentity };
  const plan = { nativeAddress: storageProgram.storageAddress, owner: storageProgram.owner };
  const seen = [];
  const source = {
    pins,
    async readRpc(path, body, options) {
      seen.push({ path, maxBytes: options?.maxBytes, signal: options?.signal });
      if (path.startsWith('/storage-program/')) return { ...storageProgram, createdByTx: tx.hash };
      return { result: 200, response: tx };
    },
  };
  const caller = new AbortController();
  assert.equal((await preparedProjection(source, plan, caller.signal)).hash, tx.hash);
  assert.deepEqual(seen.map(entry => entry.maxBytes), [1048576, 1048576]);
  for (const entry of seen) assert.ok(entry.signal instanceof AbortSignal && entry.signal.aborted === false);
  caller.abort(new Error('TEST caller stop'));
  await assert.rejects(preparedProjection(source, plan, caller.signal), { code: 'source-read-timeout' });
});

test('a slow node ends prepared readback at the read limit as indeterminate', async () => {
  const { preparedProjection } = await import('../src/dacs/agreement-create-delivery.mjs');
  const plan = { nativeAddress: `stor-${'a'.repeat(40)}` }, started = Date.now();
  const keepAlive = setTimeout(() => {}, 15_000);
  const source = {
    readRpc: (_path, _body, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    }),
  };
  try {
    await assert.rejects(preparedProjection(source, plan), { code: 'source-read-timeout' });
  } finally {
    clearTimeout(keepAlive);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 9_000 && elapsed < 15_000, `expected timeout near 10 s, got ${elapsed} ms`);
});

for (const target of ['storage-program', 'getTxByHash']) {
  test(`a prepared readback ${target} reply over 1 MiB is refused as indeterminate`, async t => {
    const { w, id, signed } = await prepared(t, true, 'claimed');
    w.node.take(signed);
    const originalFetch = w.node.fetch;
    w.node.fetch = async (url, options = {}) => {
      const message = options.body ? JSON.parse(options.body).params[0].message : 'storage-program';
      if (message === target) {
        const body = target === 'storage-program'
          ? { success: true, storageAddress: signed.content.to, createdByTx: signed.hash, padding: 'x'.repeat(1048576) }
          : { result: 200, response: { ...signed, padding: 'x'.repeat(1048576) }, require_reply: false, extra: null };
        return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(url, options);
    };
    w.reopen();
    await assert.rejects(w.protocol.readClaimedCreate(w.row(id), { signal: new AbortController().signal }), { code: 'source-read-over-limit' });
    await w.submit(id);
    assert.deepEqual([(await w.planOf(id)).stage, w.row(id).status, w.row(id).state.protocol.agreement], ['prepared', 'agreement_pending', undefined]);
  });
}

function signWalletCreate(w, approved, { referenceBlock = 5, change = () => {}, by = w.buyer } = {}) {
  const account = w.buyer.address, create = approved.data[1];
  const edit = (type, operation, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
  const members = JSON.parse(JSON.stringify({
    ...approved,
    amount: '0',
    transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null },
  }));
  const exclude = referenceBlock === undefined ? [] : ['from_ed25519_address'];
  const sorted = Object.fromEntries(Object.keys(members).filter(k => !exclude.includes(k)).sort().map(k => [k, members[k]]));
  const content = {
    ...sorted,
    ...(referenceBlock === undefined ? {} : { from_ed25519_address: account }),
    gcr_edits: [edit('balance', 'remove', '1000000000'),
      { type: 'storageProgram', target: approved.to, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: account, data: { variables: create, metadata: create.metadata } } },
      edit('balance', 'remove', '1000000000'), edit('nonce', 'add', 1)],
    ...(referenceBlock === undefined ? {} : { reference_block: referenceBlock }),
  };
  change(content);
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, content, signature: { type: 'ed25519', data: by.signHex(hash) } };
}

function serveRecordedAnswers(w, signed, { withProvenance = true, historyRows = [] } = {}) {
  const originalFetch = w.node.fetch;
  w.node.fetch = async (url, options = {}) => {
    if (!options.body) {
      if (String(url).endsWith(`/storage-program/${signed.content.to}`)) {
        const extra = withProvenance ? { createdByTx: signed.hash, interactionTxs: [signed.hash] } : {};
        return new Response(JSON.stringify(nodeStorageAnswer(signed, extra)), { headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(url, options);
    }
    const { message, data } = JSON.parse(options.body).params[0];
    if (message === 'getTxByHash' && data?.hash === signed.hash) {
      return new Response(JSON.stringify({ result: 200, response: nodeTransactionAnswer(signed, { blockNumber: 7 }), require_reply: false, extra: null }),
        { headers: { 'content-type': 'application/json' } });
    }
    if (message === 'getTransactionHistory') {
      return new Response(JSON.stringify({ result: 200, response: nodeHistoryPage(historyRows, data), require_reply: false, extra: null }),
        { headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(url, options);
  };
  w.reopen();
}

for (const file of ['kit-listing.json', 'plain-listing.json']) {
  for (const withProvenance of [true, false]) {
    test(`preparedProjection rebuilds ${file} signed content ${withProvenance ? 'with' : 'without'} program provenance`, async () => {
      const { preparedProjection } = await import('../src/dacs/agreement-create-delivery.mjs');
      const { reads } = JSON.parse(readFileSync(new URL(`../../../test/substrate/fixtures/demos-node-replies/transactions/${file}`, import.meta.url), 'utf8'));
      const { storageProgram, getTxByHash: tx, getTransactionHistory: history } = reads;
      const pins = storageProgram.metadata?.networkBinding
        ? { network: storageProgram.metadata.networkBinding.network, chainIdentity: storageProgram.metadata.networkBinding.chainIdentity }
        : { network: 'testnet', chainIdentity: 'f'.repeat(64) };
      const native = withProvenance ? { ...storageProgram, createdByTx: tx.hash, interactionTxs: [tx.hash] } : storageProgram;
      const source = {
        pins,
        async readRpc(path, body) {
          if (path.startsWith('/storage-program/')) return native;
          const { message, data } = body.params[0];
          if (message === 'getTransactionHistory') return { result: 200, response: nodeHistoryPage(history, data) };
          if (message === 'getTxByHash' && data.hash === tx.hash) return { result: 200, response: tx };
          return { result: 404, response: null };
        },
      };
      const projected = await preparedProjection(source, { nativeAddress: storageProgram.storageAddress, owner: storageProgram.owner });
      assert.ok(projected);
      assert.equal(projected.hash, tx.hash);
      assert.equal(sha256Hex(JSON.stringify(projected.content)), tx.hash);
      assert.deepEqual(projected.signature, tx.signature);
    });
  }
}

for (const withProvenance of [true, false]) {
  for (const referenceBlock of [5, undefined]) {
    test(`an open prepared claim verifies node-formatted replies ${withProvenance ? 'with' : 'without'} provenance and ${referenceBlock === undefined ? 'no' : 'a'} reference block`, async t => {
      const { w, id, claim } = await prepared(t, true, 'claimed');
      const { body } = w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id);
      const signed = signWalletCreate(w, JSON.parse(body).params[0].transaction.content, { referenceBlock });
      const foreign = nodeTransactionAnswer(signWalletCreate(w, JSON.parse(body).params[0].transaction.content, {
        referenceBlock,
        change: content => { const other = `stor-${'9'.repeat(40)}`; content.to = other; content.data[1].storageAddress = other; },
      }), { blockNumber: 6 });
      w.node.created.length = 0;
      w.node.take(signed);
      serveRecordedAnswers(w, signed, { withProvenance, historyRows: [foreign, nodeTransactionAnswer(signed, { blockNumber: 7 })] });
      assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), { txHash: signed.hash, nonce: claim.nonce });
      await w.submit(id);
      assert.deepEqual(w.row(id).state.protocol.agreement.signedProjection, signed);
      assert.equal(w.row(id).state.protocol.agreement.anchorReceipt.transactionRef.value, signed.hash);
      assert.deepEqual([(await w.planOf(id)).stage, w.wallet.requests], ['verified', 0]);
    });
  }
}

for (const [name, reply] of [
  ['foreign history only', (foreign) => ({ result: 200, response: [foreign] })],
  ['a page longer than asked', (foreign) => ({ result: 200, response: Array.from({ length: 50 }, (_, i) => ({ ...foreign, hash: sha256Hex(`TEST-page-${i}`) })) })],
  ['a malformed row', () => ({ result: 200, response: [{ hash: 'bad' }] })],
  ['a pending row', (foreign) => ({ result: 200, response: [{ ...foreign, status: 'pending' }] })],
  ['an unreadable answer', () => ({ result: 503, response: null })],
]) {
  test(`prepared readback without provenance treats ${name} as indeterminate`, async t => {
    const { w, id } = await prepared(t, true, 'claimed');
    const { body } = w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id);
    const signed = signWalletCreate(w, JSON.parse(body).params[0].transaction.content);
    const foreign = nodeTransactionAnswer(signWalletCreate(w, JSON.parse(body).params[0].transaction.content, {
      change: content => { const other = `stor-${'8'.repeat(40)}`; content.to = other; content.data[1].storageAddress = other; },
    }), { blockNumber: 6 });
    w.node.created.length = 0;
    w.node.take(signed);
    const originalFetch = w.node.fetch;
    w.node.fetch = async (url, options = {}) => {
      if (!options.body && String(url).endsWith(`/storage-program/${signed.content.to}`)) {
        return new Response(JSON.stringify(nodeStorageAnswer(signed)), { headers: { 'content-type': 'application/json' } });
      }
      if (options.body && JSON.parse(options.body).params[0].message === 'getTransactionHistory') {
        return new Response(JSON.stringify({ ...reply(foreign), require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(url, options);
    };
    w.reopen();
    assert.equal(await w.protocol.readClaimedCreate(w.row(id)), null);
    assert.deepEqual([(await w.planOf(id)).stage, w.row(id).status], ['prepared', 'agreement_pending']);
  });
}

for (const [name, buildReply] of [
  ['a page longer than asked', (trueRow, other) => ({ result: 200, response: [...Array.from({ length: 10 }, (_, i) => ({ ...other, hash: sha256Hex(`TEST-over-${i}`) })), trueRow] })],
  ['a non-200 status', (trueRow) => ({ result: 503, response: [trueRow] })],
  ['a pending row', (trueRow, other) => ({ result: 200, response: [{ ...other, status: 'pending' }, trueRow] })],
  ['a malformed row hash', (trueRow, other) => ({ result: 200, response: [{ ...other, hash: 'bad' }, trueRow] })],
  ['two CREATE candidates', (trueRow, _other, secondCreate) => ({ result: 200, response: [trueRow, secondCreate] })],
]) {
  test(`prepared readback without provenance refuses ${name} when the CREATE is in the same page`, async t => {
    const { w, id } = await prepared(t, true, 'claimed');
    const approved = JSON.parse(w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id).body).params[0].transaction.content;
    const signed = signWalletCreate(w, approved), trueRow = nodeTransactionAnswer(signed, { blockNumber: 7 });
    const other = nodeTransactionAnswer(signWalletCreate(w, approved, {
      change: content => { const to = `stor-${'8'.repeat(40)}`; content.to = to; content.data[1].storageAddress = to; },
    }), { blockNumber: 6 });
    const secondCreate = nodeTransactionAnswer(signWalletCreate(w, approved, {
      change: content => { content.timestamp += 1; },
    }), { blockNumber: 8 });
    w.node.created.length = 0;
    w.node.take(signed);
    const originalFetch = w.node.fetch;
    w.node.fetch = async (url, options = {}) => {
      if (!options.body && String(url).endsWith(`/storage-program/${signed.content.to}`)) {
        return new Response(JSON.stringify(nodeStorageAnswer(signed)), { headers: { 'content-type': 'application/json' } });
      }
      if (options.body && JSON.parse(options.body).params[0].message === 'getTransactionHistory') {
        return new Response(JSON.stringify({ ...buildReply(trueRow, other, secondCreate), require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(url, options);
    };
    w.reopen();
    assert.equal(await w.protocol.readClaimedCreate(w.row(id)), null);
    assert.deepEqual([(await w.planOf(id)).stage, w.row(id).status], ['prepared', 'agreement_pending']);
  });
}

for (const [name, partial] of [
  ['CREATE for the same program', false],
  ['row with a partial program target', true],
]) {
  test(`prepared readback without provenance ignores a foreign sender ${name}`, async t => {
    const { w, id, claim } = await prepared(t, true, 'claimed');
    const approved = JSON.parse(w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id).body).params[0].transaction.content;
    const signed = signWalletCreate(w, approved);
    const foreign = nodeTransactionAnswer(signWalletCreate(w, approved, {
      by: w.seller,
      change: content => {
        content.from = w.seller.address;
        content.from_ed25519_address = w.seller.address;
        if (partial) content.data[1].storageAddress = `stor-${'8'.repeat(40)}`;
      },
    }), { blockNumber: 6 });
    w.node.created.length = 0;
    w.node.take(signed);
    serveRecordedAnswers(w, signed, { withProvenance: false, historyRows: [foreign, nodeTransactionAnswer(signed, { blockNumber: 7 })] });
    assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), { txHash: signed.hash, nonce: claim.nonce });
  });
}

for (const [older, found, pages] of [[60, true, 7], [200, false, 20]]) {
  test(`a prepared claim behind ${older} later storage writes is ${found ? 'read back' : 'over the bound and stays open'}`, async t => {
    const { w, id, claim } = await prepared(t, true, 'claimed');
    const { body } = w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id);
    const approved = JSON.parse(body).params[0].transaction.content, signed = signWalletCreate(w, approved);
    const other = nodeTransactionAnswer(signWalletCreate(w, approved, {
      change: content => { const to = `stor-${'7'.repeat(40)}`; content.to = to; content.data[1].storageAddress = to; },
    }), { blockNumber: 8 });
    const later = Array.from({ length: older }, (_, i) => ({ ...other, hash: sha256Hex(`TEST-later-${i}`) }));
    w.node.created.length = 0;
    w.node.take(signed);
    serveRecordedAnswers(w, signed, { withProvenance: false, historyRows: [...later, nodeTransactionAnswer(signed, { blockNumber: 7 })] });
    const answered = w.node.fetch, starts = [];
    w.node.fetch = async (url, options = {}) => {
      const { message, data } = options.body ? JSON.parse(options.body).params[0] : {};
      if (message === 'getTransactionHistory') starts.push(data.start);
      return answered(url, options);
    };
    w.reopen();
    assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), found ? { txHash: signed.hash, nonce: claim.nonce } : null);
    assert.deepEqual(starts, Array.from({ length: pages }, (_, i) => i * 10));
  });
}

test('an unmarked claim is released on journal proof when a later run configures the hook', async t => {
  const w = agreementCreateWorld(t);
  const id = w.purchase();
  w.onPut = (_, plan) => { if (plan.stage === 'handoff-issued') throw new Error('journal unavailable'); };
  await w.submit(id);
  w.onPut = undefined;
  assert.equal(w.row(id).state.protocol.walletAnchorDelivery, undefined);
  assert.equal((await w.planOf(id)).stage, 'prepared');
  await w.cancel(id);
  w.reopen(w.directory, {
    onAgreementCreateClaimed() {},
    readAgreementDelivery: ({ operationId }) => ({ operationId, complete: true, delivery: null }),
  });
  const next = w.purchase();
  await w.submit(next);
  assert.equal((await w.planOf(id)).stage, 'denied-unsigned');
  assert.deepEqual(w.events(id, RELEASE).map(event => event.reason), ['handoff-not-issued']);
  assert.equal(w.wallet.requests, 1);
  assert.equal(w.node.broadcasts, 1);
});

test('a marked claim stays held with and without the hook across restarts', async t => {
  const { w, id } = await prepared(t, true, 'missing');
  assert.equal(w.row(id).state.protocol.walletAnchorDelivery, true);
  await w.cancel(id);
  await assert.rejects(w.retire(id), { code: 'agreement_delivery_unproven' });
  w.reopen(w.directory, { onAgreementCreateClaimed: undefined });
  const next = w.purchase();
  await w.submit(next);
  assert.equal((await w.planOf(id)).stage, 'prepared');
  assert.match(w.row(next).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  assert.equal(w.wallet.requests, 0);
  await assert.rejects(w.retire(id), { code: 'agreement_delivery_unproven' });
});

for (const winner of ['submit', 'settle']) {
  test(`concurrent readback after ${winner} saves leaves the saved Agreement and signedProjection unchanged byte for byte`, async t => {
    const { createPathOf, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
    const { w, id, signed } = await prepared(t, true, 'claimed');
    w.node.take(signed);
    let paused, release, markPaused;
    const reachedPause = new Promise(resolve => { markPaused = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const originalBridge = w.packagedBridge;
    w.bridgeFor = () => {
      const bridge = originalBridge(), path = createPathOf(bridge);
      return registerCreatePath({ ...bridge }, {
        ...path,
        async observe(...args) {
          const result = await path.observe(...args);
          if (!paused) { paused = true; markPaused(); await gate; }
          return result;
        },
      });
    };
    const slower = w.recheck(id);
    await reachedPause;
    if (winner === 'submit') {
      await w.submit(id);
      assert.ok(w.row(id).state.protocol.agreement?.anchorReceipt);
    } else {
      const settled = await w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id });
      assert.equal(settled.verification.outcome, 'verified');
    }
    const p = w.row(id).state.protocol;
    const signedProjection = { marker: 'TEST-signed-projection' };
    w.ops.transition(id, 'agreement_pending', 'agreement_pending', {
      state: { protocol: { ...p, stage: 'seller-committed', agreement: { ...p.agreement, signedProjection },
        revision: (p.revision ?? 0) + 1, progressGeneration: (p.progressGeneration ?? 0) + 1 } },
      event: 'protocol_agreement_public_projection_retained',
    });
    const beforeRow = JSON.stringify(w.row(id)), beforeEvents = JSON.stringify(w.ops.history(id));
    release();
    const returned = await slower;
    assert.equal(JSON.stringify(w.row(id)), beforeRow);
    assert.equal(JSON.stringify(w.ops.history(id)), beforeEvents);
    assert.deepEqual(returned.state.protocol.agreement.signedProjection, signedProjection);
    assert.deepEqual(w.row(id).state.protocol.agreement.signedProjection, signedProjection);
  });
}

test('a slower readback leaves a saved walletAnchorReceipt unchanged byte for byte', async t => {
  const { createPathOf, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { w, id, signed } = await prepared(t, true, 'claimed');
  w.node.take(signed);
  let paused, release, markPaused;
  const reachedPause = new Promise(resolve => { markPaused = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const originalBridge = w.packagedBridge;
  w.bridgeFor = () => {
    const bridge = originalBridge(), path = createPathOf(bridge);
    return registerCreatePath({ ...bridge }, {
      ...path,
      async observe(...args) {
        const result = await path.observe(...args);
        if (!paused) { paused = true; markPaused(); await gate; }
        return result;
      },
    });
  };
  const slower = w.recheck(id);
  await reachedPause;
  await w.cancel(id);
  await w.recheck(id);
  assert.ok(w.row(id).state.protocol.walletAnchorReceipt);
  const beforeRow = JSON.stringify(w.row(id)), beforeEvents = JSON.stringify(w.ops.history(id));
  release();
  await slower;
  assert.equal(JSON.stringify(w.row(id)), beforeRow);
  assert.equal(JSON.stringify(w.ops.history(id)), beforeEvents);
});

test('a paused readback refuses to overwrite newer progress on an open purchase', async t => {
  const { createPathOf, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { w, id, signed } = await prepared(t, true, 'claimed');
  w.node.take(signed);
  let paused, release, markPaused;
  const reachedPause = new Promise(resolve => { markPaused = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const originalBridge = w.packagedBridge;
  w.bridgeFor = () => {
    const bridge = originalBridge(), path = createPathOf(bridge);
    return registerCreatePath({ ...bridge }, {
      ...path,
      async observe(...args) {
        const result = await path.observe(...args);
        if (!paused) { paused = true; markPaused(); await gate; }
        return result;
      },
    });
  };
  const slower = w.recheck(id);
  await reachedPause;
  const p = w.row(id).state.protocol;
  w.ops.transition(id, 'agreement_pending', 'agreement_pending', {
    state: { protocol: { ...p, attempts: [...(p.attempts ?? []), { step: 'agreement', disposition: 'indeterminate', reason: 'TEST newer progress' }],
      revision: (p.revision ?? 0) + 1, progressGeneration: (p.progressGeneration ?? 0) + 1 } },
    event: 'TEST-newer-progress',
  });
  const beforeRow = JSON.stringify(w.row(id)), beforeEvents = JSON.stringify(w.ops.history(id));
  release();
  await assert.rejects(slower, { code: 'agreement_anchor_unproven' });
  assert.equal(JSON.stringify(w.row(id)), beforeRow);
  assert.equal(JSON.stringify(w.ops.history(id)), beforeEvents);
});

test('a paused readback that returns indeterminate after newer progress leaves the purchase unchanged without throwing', async t => {
  const { createPathOf, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { w, id } = await prepared(t, true, 'claimed');
  let paused, release, markPaused;
  const reachedPause = new Promise(resolve => { markPaused = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const originalBridge = w.packagedBridge;
  w.bridgeFor = () => {
    const bridge = originalBridge(), path = createPathOf(bridge);
    return registerCreatePath({ ...bridge }, {
      ...path,
      async observe() {
        if (!paused) { paused = true; markPaused(); await gate; }
        return { status: 'indeterminate', code: 'TEST-unseen' };
      },
    });
  };
  const slower = w.recheck(id);
  await reachedPause;
  const p = w.row(id).state.protocol;
  w.ops.transition(id, 'agreement_pending', 'agreement_pending', {
    state: { protocol: { ...p, attempts: [...(p.attempts ?? []), { step: 'agreement', disposition: 'indeterminate', reason: 'TEST newer progress' }],
      revision: (p.revision ?? 0) + 1, progressGeneration: (p.progressGeneration ?? 0) + 1 } },
    event: 'TEST-newer-progress',
  });
  const beforeRow = JSON.stringify(w.row(id));
  release();
  await slower;
  assert.equal(JSON.stringify(w.row(id)), beforeRow);
});

test('a paused readback saves the wallet receipt when the purchase is cancelled before saving', async t => {
  const { createPathOf, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { w, id, signed } = await prepared(t, true, 'claimed');
  w.node.take(signed);
  let paused, release, markPaused;
  const reachedPause = new Promise(resolve => { markPaused = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const originalBridge = w.packagedBridge;
  w.bridgeFor = () => {
    const bridge = originalBridge(), path = createPathOf(bridge);
    return registerCreatePath({ ...bridge }, {
      ...path,
      async observe(...args) {
        const result = await path.observe(...args);
        if (!paused) { paused = true; markPaused(); await gate; }
        return result;
      },
    });
  };
  const slower = w.recheck(id);
  await reachedPause;
  await w.cancel(id);
  assert.equal(w.row(id).state.protocol.walletAnchorReceipt, undefined);
  release();
  await slower;
  assert.equal(w.row(id).status, 'cancelled');
  assert.equal(w.row(id).state.protocol.agreement, undefined);
  assert.equal(w.row(id).state.protocol.walletAnchorReceipt.transactionRef.value, signed.hash);
});

test('a claimed prepared request stays held without a second CREATE when the hook is removed', async t => {
  const { w, id } = await prepared(t, true, 'claimed');
  assert.equal(w.row(id).state.protocol.walletAnchorDelivery, true);
  await w.cancel(id);
  w.reopen(w.directory, { onAgreementCreateClaimed: undefined });
  const next = w.purchase();
  await w.submit(next);
  assert.equal((await w.planOf(id)).stage, 'prepared');
  assert.deepEqual(w.events(id, RELEASE), []);
  assert.equal(w.wallet.requests, 0);
  assert.equal(w.node.broadcasts, 0);
  assert.match(w.row(next).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
});

for (const [name, sql] of [
  ['retired delivery', "UPDATE requests SET state = 'retired'"],
  ['mismatched requestHash', `UPDATE requests SET hash = '${'0'.repeat(64)}'`],
]) {
  test(`a prepared claim with ${name} is refused retirement`, async t => {
    const { w, id } = await prepared(t, true, 'issued');
    w.db.exec(sql);
    await w.cancel(id);
    await assert.rejects(w.retire(id), { code: 'agreement_delivery_unproven' });
    assert.deepEqual([(await w.planOf(id)).stage, w.events(id, RELEASE)], ['prepared', []]);
  });
}

test('a prepared claim with a key-called row is refused retirement', async t => {
  const { keyCallLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
  const { w, id, claim } = await prepared(t, true, 'issued');
  const { network, chainIdentity } = w.source.pins;
  const rowKey = walletLaneKey(keyCallLane({ network, chainIdentity, address: w.buyer.address, nativeAddress: claim.nativeAddress }));
  await w.journal.put(rowKey, { stage: 'key-called', requestHash: claim.requestHash, requestId: 'TEST-req', hash: 'a'.repeat(64), nonce: claim.nonce, referenceBlock: 1 });
  await w.cancel(id);
  await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
  assert.equal((await w.planOf(id)).stage, 'prepared');
});

test('a prepared claim with a signed record in dispatch history is refused retirement', async t => {
  const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const { w, id } = await prepared(t, true, 'issued');
  const { body } = w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id);
  const signed = w.signCreate(JSON.parse(body).params[0].transaction.content);
  const bytes = Buffer.from(JSON.stringify(signed));
  await createEffectHistory({ journal: w.journal }).append({
    operationId: `TEST-${signed.hash}`,
    lane: nativeWalletLaneKey(w.source.pins, w.buyer.address),
    kind: 'create',
    paidWrite: true,
    debitOs: '0',
    pinVersion: w.source.pins.pinVersion,
    artifactHash: sha256Hex(bytes),
    passId: 'p1',
    state: 'signed',
    bytes: bytes.toString('base64'),
  });
  await w.cancel(id);
  await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
  assert.equal((await w.planOf(id)).stage, 'prepared');
});

for (const [name, change] of [
  ['different plan content', content => { content.timestamp += 1; }],
  ['fee over the claimed ceiling', content => { content.transaction_fee.rpc_fee = '50000000000'; }],
  ['different storage fee edit', content => { content.gcr_edits[0].amount = '1000000001'; }],
]) {
  test(`a named candidate with ${name} is not accepted for prepared readback`, async t => {
    const { w, id } = await prepared(t, true, 'claimed');
    const { body } = w.db.prepare('SELECT body FROM requests WHERE id = ?').get(id);
    const signed = signWalletCreate(w, JSON.parse(body).params[0].transaction.content, { change });
    w.node.created.length = 0;
    w.node.take(signed);
    serveRecordedAnswers(w, signed, { withProvenance: true });
    assert.equal(await w.protocol.readClaimedCreate(w.row(id)), null);
    assert.equal((await w.planOf(id)).stage, 'prepared');
  });
}

test('a verified host-signed plan stopped before the purchase row save settles once without a wallet request', async t => {
  const { w, id, signed, claim } = await prepared(t, true, 'claimed');
  w.node.take(signed);
  w.reopen();
  w.db.exec(`CREATE TRIGGER stop_agreement_save BEFORE UPDATE ON operations
    WHEN NEW.id = '${id}' AND json_extract(NEW.state, '$.protocol.agreement') IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'TEST-stop-before-purchase-save'); END`);
  await assert.rejects(w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id }), /TEST-stop-before-purchase-save/);
  assert.equal((await w.planOf(id)).stage, 'verified');
  assert.equal(w.row(id).state.protocol.agreement, undefined);
  w.db.exec('DROP TRIGGER stop_agreement_save');
  w.reopen();
  assert.deepEqual(await w.protocol.readClaimedCreate(w.row(id)), { txHash: signed.hash, nonce: claim.nonce });
  const settled = await w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id });
  assert.equal(settled.verification.outcome, 'verified');
  assert.equal(w.row(id).state.protocol.agreement.anchorReceipt.transactionRef.value, signed.hash);
  assert.equal(w.wallet.requests, 0);
  const repeated = await w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id });
  assert.equal(repeated.verification.outcome, 'verified');
  assert.equal(w.wallet.requests, 0);
});

for (const [name, edit] of [
  ['missing authorizedTransaction', plan => { delete plan.authorizedTransaction; }],
  ['different transactionHash', plan => { plan.transactionHash = '0'.repeat(64); }],
  ['fee over the claimed ceiling', plan => { plan.authorizedTransaction.content.transaction_fee.rpc_fee = '50000000000'; }],
  ['different plan content', plan => { plan.authorizedTransaction.content.timestamp += 1; }],
]) {
  test(`a verified host-signed plan with ${name} and no dispatch record does not settle`, async t => {
    const { w, id, signed } = await prepared(t, true, 'claimed');
    w.node.take(signed);
    w.reopen();
    w.db.exec(`CREATE TRIGGER stop_agreement_save BEFORE UPDATE ON operations
      WHEN NEW.id = '${id}' AND json_extract(NEW.state, '$.protocol.agreement') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'TEST-stop-before-purchase-save'); END`);
    await assert.rejects(w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id }), /TEST-stop-before-purchase-save/);
    w.db.exec('DROP TRIGGER stop_agreement_save');
    const saved = await w.planOf(id);
    assert.equal(saved.stage, 'verified');
    edit(saved);
    await w.journal.put(`sr2/adapter/${saved.planId}`, saved);
    w.reopen();
    assert.equal(await w.protocol.readClaimedCreate(w.row(id)), null);
    assert.equal((await w.service.settleRetainedAgreement({ accountId: w.accountId, operationId: id })).verification.outcome, 'chain_unavailable');
    assert.equal(w.row(id).state.protocol.agreement, undefined);
    assert.equal(w.wallet.requests, 0);
  });
}
