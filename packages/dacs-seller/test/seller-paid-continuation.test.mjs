import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buyer } from './helpers/protocol-fixture.mjs';
import { COMPOSITION_JOURNAL } from './helpers/seller-node-wallet-world.mjs';
import { PAST_LEASE_MS, assertWithheld, resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { seamedSellerHost } from './helpers/delegated-custody-fixture.mjs';

const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const limited = { timeout: 300_000 };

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
    const r = await resumeHostWorld(t, { startHost: host.startSellerHost });
    const jobId = resumeJob(601), address = deliverableAddress(jobId);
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
    assert.equal((await r.pay(resumeJob(602))).status, 200);
  });
}

for (const addressFor of [deliverableAddress, deliveryEvidenceAddress]) {
  test(`a paid claim continues the signed ${addressFor.name} after a confirmation outage`, limited, async (t) => {
    const r = await resumeHostWorld(t), jobId = resumeJob(603), address = addressFor(jobId);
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
  const r = await resumeHostWorld(t), jobId = resumeJob(604), address = deliverableAddress(jobId);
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
    let agent;
    const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
    const r = await resumeHostWorld(t, { startHost: host.startSellerHost });
    const jobId = resumeJob(mode === 'late report' ? 605 : 606), address = deliverableAddress(jobId);
    const stop = join(r.files.dataDirectory, 'KILL');
    await stopAtSend(t, r, jobId, address, stop);
    const [signed] = r.confirms(jobId, address), includedBefore = r.clock.now() + 10_000;
    const report = { jobId, txHash: r.job(jobId).txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, includedBefore, claimable: () => true };
    const closing = signed.content.reference_block + 11;
    r.node.head = closing;
    r.clock.advance(PAST_LEASE_MS + 600_000);
    await r.restart();
    // First pass after the window saves the closing block; after the proof window the ordinary claim records an unsigned replacement.
    await r.payment(jobId);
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
  });
}

for (const mode of ['late report', 'seller recovery']) {
  test(`an ordinary claim after an unwithheld stop ends its approval lets ${mode} clear the suspension and deliver once`, limited, async (t) => {
    let agent;
    const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
    const r = await resumeHostWorld(t, { approval: 'policy', startHost: host.startSellerHost });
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
    try { await r.pay(jobId); } finally {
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
    await r.world.port.artifactAnchor.reconcileApprovals();
    r.node.head = closing + 16;
    await r.world.port.artifactAnchor.reconcileApprovals();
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
    const before = r.effects();
    await ask();
    assert.deepEqual(r.effects(), before);
  });
}
