// A seller that is closed, not killed, while it writes its commitment. The close waits for the write that is out, and the next start
// answers from what was kept: one signature and one CREATE, and the purchase goes on to its ordinary commitment.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import './helpers/signature-commitment-host.mjs';
const { earlyHostWorld } = await import('./helpers/early-commitment-host-world.mjs');
import { buyer, fixtureRecord } from './helpers/protocol-fixture.mjs';

// The host's journal lease and one millisecond: a request sent after it reaches recovery.
const PAST_LEASE_MS = 300_001;
const ON = { commitOnSignature: true };

for (const lost of [false, true]) {
  test(`a seller closed while it writes its commitment${lost ? ', whose write then gives no answer,' : ''} writes it once and commits after a restart`, { timeout: 240_000 }, async (t) => {
    const w = await earlyHostWorld(t);
    const host = await w.start(ON);
    const job = await w.agree(host);
    const signatures = w.commitmentSignatures();
    const writtenOnce = (label) => assert.deepEqual([w.commitmentSignatures() - signatures, w.counts.publishes], [1, 1], label);
    w.anchor.loseAcknowledgement = lost;
    const writing = w.anchor.holdPublish();
    const ask = (client) => client.commitOnSignature(job.jobId, job.agreement, job.signedCreate).then(({ status }) => status, ({ code }) => code);
    const asked = ask(job.client);
    await writing;
    let closed = false;
    const closing = host.close().then(() => { closed = true; });
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(closed, false, 'the close waits for the write that is out');
    w.anchor.releasePublish();
    await closing;
    assert.equal(await asked, lost ? 'seller_unavailable' : 'commitment-held');
    writtenOnce('before the restart');
    assert.ok(w.f.local.rows.has(core.finalityCommitmentAddress(job.jobId)), 'the commitment is on the chain');
    const client = w.clientFor(await w.start(ON), job);
    w.f.advance(PAST_LEASE_MS);
    assert.equal(await ask(client), 'commitment-held', 'the restarted seller answers the repeated request');
    writtenOnce('after the repeated request');
    w.f.controls.agreement = fixtureRecord(core.fixedPriceAgreementLogicalAddress(job.jobId), job.agreement, buyer);
    assert.equal((await client.commit(job.jobId)).status, 'committed', 'the purchase goes on once the Agreement is visible');
    writtenOnce('after the ordinary commitment');
  });
}
