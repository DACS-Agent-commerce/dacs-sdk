import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { buyer } from './helpers/protocol-fixture.mjs';
import { COMPOSITION_JOURNAL, T0, fixtureClaim, jsonResponse, sellerPublications } from './helpers/seller-node-wallet-world.mjs';
import { PAST_LEASE_MS, assertWithheld, resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { APPROVAL_LEDGER } from './helpers/seller-wallet-session-world.mjs';
import { storeOver } from './helpers/suspension-world.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';

// This helper imports the host and its wallet statically. Link it only after
// the windowed deployment and purchase admission hooks have been installed.
const { seamedSellerHost } = await import('./helpers/delegated-custody-fixture.mjs');
const { withOwnKeyObject } = await import('./helpers/agent-signing.mjs');
const { PAYMENT_SUSPENSION } = await import('../src/dacs/payment-suspension.mjs');
const { composeSellerApproval, createExactOperatorApproval } = await import('../src/devnet-demo/operator-approval.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const limited = { timeout: 300_000 };

// The replay node defaults to a heightless miss. Only the absent original gets
// rc.33's two answers through the current head. Let every other read reach the node.
function reportMissingCreate(r, hash) {
  r.world.addReply(({ body }) => {
    const call = body.params?.[0], checkedThroughBlock = r.node.head;
    if (call?.data?.hash !== hash || r.node.applied.has(hash)) return undefined;
    if (call.message === 'getTransactionStatus') return jsonResponse({ result: 404, require_reply: false,
      response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' } });
    if (call.message === 'getTxByHash') return jsonResponse({ result: 404, require_reply: false,
      response: null, extra: { reason: 'not_found', checkedThroughBlock } });
    return undefined;
  });
}

// Put KILL in place at the stop read after the transport durably claimed the broadcast, before its request.
async function stopAtSend(t, r, jobId, address, stop) {
  const stat = fs.lstatSync;
  let stopped = false;
  const hook = t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (!stopped && path === stop && r.confirms(jobId, address).length) {
      const db = new DatabaseSync(join(r.files.dataDirectory, COMPOSITION_JOURNAL), { readOnly: true });
      try {
        const key = 'devnet/native-transfer/' + r.confirms(jobId, address)[0].hash;
        const row = db.prepare('SELECT value FROM records WHERE key = ?').get(key);
        if (row && JSON.parse(row.value).stage === 'broadcast-started') {
          fs.writeFileSync(stop, '', { flag: 'wx' });
          stopped = true;
        }
      } finally { db.close(); }
    }
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  try { await r.pay(jobId); } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    if (stopped) fs.unlinkSync(stop);
  }
  assert.equal(stopped, true);
  assert.deepEqual(r.broadcasts(jobId, address), []);
  assert.ok((await r.history(jobId, address)).some(({ state }) => state === 'dispatch-withheld'));
}

for (const mode of ['late report', 'seller recovery', 'stop in force']) {
  test(`a paid Deliverable held at the last send check follows the current stop on ${mode} after restart`, limited, async (t) => {
    let agent;
    const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
    const jobId = resumeJob(601), address = deliverableAddress(jobId);
    // Only the seller recovery case expects a signed direct suspension. The
    // packaged role refuses its extra cause field. Use the seller's test key
    // only for that answer, after checking this job's withholding evidence.
    function withSuspensionKey(built) {
      async function readOnlyAnswerSigner(request) {
        if (request.purpose !== 'refusal' || !isDeepStrictEqual(JSON.parse(request.body), PAYMENT_SUSPENSION)) {
          return built.signer.readOnlyAnswerSigner(request);
        }
        assert.equal(await r.eligibility(jobId, address), 'never-transmitted');
        const { hash } = await r.scope(jobId, address);
        assert.deepEqual(r.confirms(jobId, address).map(tx => tx.hash), [hash]);
        assert.deepEqual(r.broadcasts(jobId, address), []);
        return withOwnKeyObject(built).signer.readOnlyAnswerSigner(request);
      }
      return { ...built, signer: { ...built.signer, readOnlyAnswerSigner } };
    }
    const r = await resumeHostWorld(t, { deployment: windowDeployment(t), startHost: host.startSellerHost,
      keyed: mode === 'seller recovery' ? withSuspensionKey : undefined });
    const stop = join(r.files.dataDirectory, 'KILL');
    if (mode === 'seller recovery') await assertWithheld(r, jobId, await r.pay(jobId, { withhold: address }), address);
    else await stopAtSend(t, r, jobId, address, stop);
    const [signed] = r.confirms(jobId, address), includedBefore = r.clock.now() + 10_000;
    const report = { jobId, txHash: r.job(jobId).txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, includedBefore, claimable: () => true };
    r.clock.advance(PAST_LEASE_MS + 600_000);
    await r.restart();
    const ask = () => mode === 'seller recovery' ? agent.resume({ jobId }) : agent.submitLatePayment(report);
    if (mode === 'stop in force') {
      fs.writeFileSync(stop, '', { flag: 'wx' });
      try { await ask().catch(() => {}); } finally { fs.unlinkSync(stop); }
      assert.deepEqual(r.confirms(jobId, address), [signed]);
      assert.deepEqual(r.broadcasts(jobId, address), []);
      r.clock.advance(PAST_LEASE_MS);
    }
    await ask();
    assert.deepEqual(r.broadcasts(jobId, address), [signed]);
    assert.deepEqual(r.confirms(jobId, address), [signed, signed]);
    assert.equal((await r.signatures(jobId, address)).resumed, 0);
    assert.equal((await r.world.port.artifactAnchor.readRetained({ logicalAddress: address, artifactKind: 'Deliverable' })).status, 'present');
    const before = r.effects();
    await ask();
    assert.deepEqual(r.effects(), before);
    // Blocks report whole seconds. Date the next commitment at the new
    // Agreement so its deadline fits the Listing's window after finality.
    r.clock.advance(1_000 - r.clock.now() % 1_000);
    r.node.blockAt = r.clock.now();
    const next = resumeJob(602);
    assert.equal((await r.pay(next)).status, 200);
    assert.equal(r.broadcasts(next, deliverableAddress(next)).length, 1);
  });
}

for (const addressFor of [deliverableAddress, deliveryEvidenceAddress]) {
  test(`a paid claim continues the signed ${addressFor.name} after a confirmation outage`, limited, async (t) => {
    const r = await resumeHostWorld(t, { deployment: windowDeployment(t) }), jobId = resumeJob(603), address = addressFor(jobId);
    const remove = r.world.addReply(({ body }) => {
      const call = body.params?.[0];
      if (call?.extra === 'confirmTx' && call.data.content.data[1].metadata?.logicalAddress === address) throw new Error('TEST no confirmation');
    });
    try { await r.pay(jobId); } finally { remove(); }
    const [signed] = r.confirms(jobId, address);
    assert.ok(signed);
    assert.deepEqual(r.broadcasts(jobId, address), []);
    r.clock.advance(PAST_LEASE_MS);
    await r.restart();
    const waiting = [r.effects(), r.approvals()];
    await r.payment(jobId);
    assert.deepEqual([r.effects(), r.approvals()], waiting);
    r.clock.advance(PAST_LEASE_MS);
    assert.equal((await r.payment(jobId)).status, 200);
    assert.deepEqual(r.confirms(jobId, address), [signed, signed]);
    assert.deepEqual(r.broadcasts(jobId, address), [signed]);
    const before = r.effects();
    assert.equal((await r.payment(jobId)).status, 200);
    assert.deepEqual(r.effects(), before);
  });
}

test('a stop before confirmation holds the signed Deliverable for a scoped resume', limited, async (t) => {
  const r = await resumeHostWorld(t, { deployment: windowDeployment(t) }), jobId = resumeJob(604), address = deliverableAddress(jobId);
  const stop = join(r.files.dataDirectory, 'KILL'), stat = fs.lstatSync;
  let signed;
  const hook = t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (!signed && path === stop && fs.existsSync(join(r.files.dataDirectory, COMPOSITION_JOURNAL))) {
      const db = new DatabaseSync(join(r.files.dataDirectory, COMPOSITION_JOURNAL), { readOnly: true });
      try {
        const rows = db.prepare("SELECT value FROM records WHERE key LIKE 'eb/%' ORDER BY seq DESC LIMIT 2").all().map(({ value }) => JSON.parse(value));
        if (rows[0]?.state === 'confirm-started' && rows[1]?.state === 'signed' && rows[1].operationId === rows[0].operationId) {
          const tx = JSON.parse(Buffer.from(rows[1].bytes, 'base64').toString('utf8'));
          if (tx.content.data[1]?.metadata?.logicalAddress === address) {
            signed = tx;
            fs.writeFileSync(stop, '', { flag: 'wx' });
          }
        }
      } finally { db.close(); }
    }
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  try { await r.pay(jobId); } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    if (signed) fs.unlinkSync(stop);
  }
  assert.ok(signed);
  r.clock.advance(PAST_LEASE_MS + 600_000);
  await r.payment(jobId);
  assert.deepEqual([r.confirms(jobId, address), r.broadcasts(jobId, address)], [[], []]);
  assert.equal((await r.history(jobId, address)).at(-1).state, 'confirm-withheld');
  r.clock.advance(PAST_LEASE_MS + 600_000);
  await r.payment(jobId, { resume: true, address });
  assert.deepEqual(r.confirms(jobId, address), [signed]);
  assert.deepEqual(r.broadcasts(jobId, address), [signed]);
});

for (const mode of ['late report', 'seller recovery']) {
  test(`an ordinary claim between a withheld stop and ${mode} still delivers the replacement once after the window`, limited, async (t) => {
    let agent, sweep;
    const every = globalThis.setInterval;
    t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
      if (ms === 60_000) sweep = callback;
      return every(callback, ms, ...args);
    });
    const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
    const r = await resumeHostWorld(t, { deployment: windowDeployment(t), startHost: host.startSellerHost });
    const jobId = resumeJob(mode === 'late report' ? 605 : 606), address = deliverableAddress(jobId);
    const stop = join(r.files.dataDirectory, 'KILL');
    await stopAtSend(t, r, jobId, address, stop);
    const [signed] = r.confirms(jobId, address), includedBefore = r.clock.now() + 10_000;
    const report = { jobId, txHash: r.job(jobId).txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, includedBefore, claimable: () => true };
    const closing = signed.content.reference_block + 11;
    r.node.head = closing;
    r.clock.advance(PAST_LEASE_MS + 600_000);
    await r.restart();
    reportMissingCreate(r, signed.hash);
    // First pass after the window saves the closing block; after the proof window the ordinary claim records an unsigned replacement.
    await r.payment(jobId);
    assert.deepEqual(r.broadcasts(jobId, address), []);
    r.node.head = closing + 16;
    r.clock.advance(PAST_LEASE_MS);
    const ordinary = await r.payment(jobId);
    assert.notEqual(ordinary.body?.delivery?.status, 'delivered');
    assert.deepEqual(r.broadcasts(jobId, address), []);
    const ask = () => mode === 'seller recovery' ? agent.resume({ jobId }) : agent.submitLatePayment(report);
    await ask();
    const sent = r.broadcasts(jobId, address);
    assert.equal(sent.length, 1);
    assert.notEqual(sent[0].hash, signed.hash);
    assert.equal((await r.world.port.artifactAnchor.readRetained({ logicalAddress: address, artifactKind: 'Deliverable' })).status, 'present');
    const before = r.effects();
    await ask();
    assert.deepEqual(r.effects(), before);
    r.clock.advance(PAST_LEASE_MS);
    const paid = await r.payment(jobId);
    assert.equal(paid.status, 200);
    const after = r.effects();
    r.clock.advance(3_600_001);
    // With spare room, readiness alone has no reason to retire an old order.
    await sweep();
    const ready = await fetchAsHost({ authority: new URL(r.world.listing.seller.publicEndpoint).host })(r.world.url + '/ready');
    assert.equal(ready.status, 200, await ready.text());
    const { readDurableWalletJournalUsage } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
    const { rows } = readDurableWalletJournalUsage({
      path: join(r.files.dataDirectory, COMPOSITION_JOURNAL), describe: (_, value) => value,
    });
    for (const tx of [signed, sent[0]]) {
      const saved = rows.find(row => row.key === 'devnet/native-transfer/' + tx.hash);
      assert.equal(saved.archived, true);
      assert.deepEqual(saved.facts.signedTransaction, tx);
      const history = rows.find(row => row.history && row.facts.state === 'signed'
        && row.facts.lane.startsWith('devnet/native-wallet/') && JSON.parse(Buffer.from(row.facts.bytes, 'base64')).hash === tx.hash);
      const records = rows.filter(row => row.history && row.facts.artifactHash === history.facts.artifactHash);
      assert.ok(records.length && records.every(row => row.archived));
    }
    assert.deepEqual((await r.payment(jobId)).body, paid.body);
    assert.deepEqual(r.effects(), after);
  });
}

// The commitment fixture projects an unpaid order. Here the policy must see the
// buyer's included transfer and the same Agreement after the driver restarts.
async function paidPolicyWorld(t, startHost) {
  const seller = await fixtureClaim(), purchases = new Map(), hashes = new Map();
  let r, currentPolicy;
  const approval = (directory) => {
    const sourceBinding = {};
    let pin = null;
    const policy = createExactOperatorApproval({ now: () => r?.clock.now() ?? T0, maxTotalOs: '50000000000',
      evidencePath: join(directory, APPROVAL_LEDGER), sellerApproval: { mode: 'policy' },
      policy: { seller, address: '0x' + seller.slice('did:demos:agent:'.length), sourceBinding,
        artifactAuthority: sellerPublications().demoArtifactPublication.authority, listingPin: () => pin,
        paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: (id) => hashes.get(id) ?? null,
        resolvePurchase: async (jobId) => {
          const state = r?.world.driver.state(jobId);
          if (state?.agreement) purchases.set(jobId, state);
          const order = purchases.get(jobId);
          if (!order) return null;
          const { agreement, agreementHash, amountOs, txHash } = order;
          const { listingId, version, contentHash } = agreement.listingRef;
          pin = { listingId, version, contentHash };
          const transfer = txHash && new Map(r.snapshot().paid.payments.transfers).get(txHash);
          return { jobId, seller, buyer: buyer.claim, listingPin: pin, sourceBinding: { ...sourceBinding },
            verifiedAgreementBinding: { ...sourceBinding }, agreementHash, amountOs, paymentObserved: Boolean(transfer),
            paymentTxRef: transfer ? { kind: 'demos', txHash, blockNumber: transfer.blockNumber } : null, prePaymentOpen: true };
        } } });
    currentPolicy = policy;
    t.after(() => policy.stop());
    const composed = composeSellerApproval({ mode: 'policy', policy, manual: async () => true });
    const approve = Object.assign(async (request) => {
      if (!Object.keys(sourceBinding).length) Object.assign(sourceBinding, request.content.networkBinding);
      const accepted = await composed(request);
      if (accepted === true && request.content.artifactKind === 'Deliverable') hashes.set(request.content.jobId, request.content.deliveryBinding.payloadHash);
      return accepted;
    }, composed);
    return { approve, approvalMode: 'policy' };
  };
  r = await resumeHostWorld(t, { deployment: windowDeployment(t), approval, startHost });
  // Each restart gives the new policy the wallet's proof reader at finalization.
  return { r, reconcile: () => currentPolicy.reconcile() };
}

for (const mode of ['late report', 'seller recovery']) {
  test(`an ordinary claim after an unwithheld stop ends its approval lets ${mode} clear the suspension and deliver once`, limited, async (t) => {
    let agent;
    const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
    const { r, reconcile } = await paidPolicyWorld(t, host.startSellerHost);
    const jobId = resumeJob(mode === 'late report' ? 607 : 608), address = deliverableAddress(jobId);
    const stop = join(r.files.dataDirectory, 'KILL'), stat = fs.lstatSync;
    let saved = false;
    const hook = t.mock.method(fs, 'lstatSync', (path, ...args) => {
      if (!saved && path === stop && fs.existsSync(join(r.files.dataDirectory, COMPOSITION_JOURNAL))) {
        const db = new DatabaseSync(join(r.files.dataDirectory, COMPOSITION_JOURNAL), { readOnly: true });
        try {
          const rows = db.prepare("SELECT value FROM records WHERE key LIKE 'eb/%' ORDER BY seq DESC LIMIT 2").all().map(({ value }) => JSON.parse(value));
          if (rows[0]?.state === 'confirm-unknown' && rows[1]?.state === 'confirm-started') {
            fs.writeFileSync(stop, '', { flag: 'wx' });
            saved = true;
          }
        } finally { db.close(); }
      }
      return stat(path, ...args);
    });
    const remove = r.world.addReply(({ body }) => {
      const call = body.params?.[0];
      if (call?.extra === 'confirmTx' && call.data.content.data[1].metadata?.logicalAddress === address) throw new Error('TEST no confirmation');
    });
    syncBuiltinESMExports();
    let operationId;
    try {
      await r.pay(jobId);
      const history = await r.history(jobId, address);
      assert.equal(history.at(-1).state, 'confirm-unknown');
      operationId = history.at(-1).operationId;
      // A failed confirmation can end the first pass before its next stop read.
      // Enter the same operation under KILL so its real fence records the stop.
      await assert.rejects(r.world.port.runCreate({ operationId, lane: 'seller-wallet', operationClass: 'job-create',
        currentAuthorization: () => true }, () => assert.fail('the stopped pass ran')), { code: 'seller_stopped' });
      assert.equal((await storeOver(r.files.dataDirectory).latest(operationId)).state, 'suspended');
    } finally {
      remove();
      hook.mock.restore();
      syncBuiltinESMExports();
      if (saved) fs.unlinkSync(stop);
    }
    assert.equal(saved, true);
    assert.deepEqual(r.broadcasts(jobId, address), []);
    const [signed] = r.confirms(jobId, address), includedBefore = r.clock.now() + 10_000;
    const report = { jobId, txHash: r.job(jobId).txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, includedBefore, claimable: () => true };
    const closing = signed.content.reference_block + 11;
    r.node.head = closing;
    r.clock.advance(PAST_LEASE_MS + 600_000);
    await r.restart();
    reportMissingCreate(r, signed.hash);
    const { held } = await reconcile();
    const original = held.find(line => line.jobId === jobId && line.artifactKind === 'Deliverable');
    assert.equal(original?.openBecause, 'wallet-asked');
    r.node.head = closing + 16;
    const { released } = await reconcile();
    assert.deepEqual(released.map(line => line.reservationId), [original.reservationId]);
    // Ordinary claim replaces the ended unwithheld CREATE and refuses on the original suspension.
    const ordinary = await r.payment(jobId);
    assert.notEqual(ordinary.body?.delivery?.status, 'delivered');
    assert.deepEqual(r.broadcasts(jobId, address), []);
    const ask = () => mode === 'seller recovery' ? agent.resume({ jobId }) : agent.submitLatePayment(report);
    await ask();
    const sent = r.broadcasts(jobId, address);
    assert.equal(sent.length, 1);
    assert.notEqual(sent[0].hash, signed.hash);
    assert.equal((await r.world.port.artifactAnchor.readRetained({ logicalAddress: address, artifactKind: 'Deliverable' })).status, 'present');
    assert.equal((await storeOver(r.files.dataDirectory).latest(operationId)).state, 'resumed');
    const before = r.effects();
    await ask();
    assert.deepEqual(r.effects(), before);
  });
}
