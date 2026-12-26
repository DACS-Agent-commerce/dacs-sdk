import test from 'node:test';
import assert from 'node:assert/strict';
import { sweepCommitments, trackCommitments } from '../src/devnet-demo/commitment-close.mjs';
import { deliverableAddress } from '../src/dacs/purchase-protocol.mjs';
import { resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';

// Supply old admissions through a journal view sharing the running seller's
// locks. The unpaid reader models a stalled node and then complete proofs.
test('one seller commits, takes payment and delivers while 200 unpaid orders await proof', async t => {
  const backlog = new Map(), closed = new Set(), entered = Promise.withResolvers();
  for (let i = 0; i < 200; i++) {
    const jobId = resumeJob(1000 + i);
    backlog.set('demo/artifact/' + jobId, {
      stage: 'verified', input: { artifactKind: 'FinalityCommitmentRecord', artifact: { jobId } },
    });
  }
  let journal, answering = false, reads = 0;
  const r = await resumeHostWorld(t, {
    afterFinalize({ session }, members) {
      journal = { ...session.artifactJournal, entries: async () => [...backlog], get: async key => backlog.get(key) };
      trackCommitments({ session: { address: session.address, transport: session.transport, artifactJournal: journal },
        stateLock: { held: () => true } });
      return members;
    },
  });
  const reader = {
    begin() {}, report() {},
    async check({ key, row }, turn) {
      if (row.unpaidClose?.digest) return;
      await turn.read(async () => {
        reads++;
        if (!answering) {
          entered.resolve();
          await new Promise(() => {});
        }
      });
      turn.check();
      row.unpaidClose = { digest: key };
      closed.add(key);
      turn.progress();
    },
  };
  const stop = new AbortController();
  const pass = sweepCommitments(journal, reader, false, stop.signal);
  const job = resumeJob(1201);
  try {
    await Promise.race([entered.promise, pass.then(() => assert.fail('an unpaid read must start'))]);
    assert.equal(journal.inspectLocks().some(({ key }) => backlog.has(key)), false);
    assert.equal((await r.pay(job)).status, 200);
    assert.equal(r.broadcasts(job).length, 1);
    assert.equal(r.broadcasts(job, deliverableAddress(job)).length, 1);
  } finally {
    stop.abort();
    await pass;
  }
  assert.equal(closed.size, 0);
  assert.equal(reads, 1);
  answering = true;
  let time = performance.now();
  const steady = t.mock.method(performance, 'now', () => time);
  try {
    for (let tick = 1; tick <= 13; tick++) {
      time += 60_000;
      await sweepCommitments(journal);
      assert.equal(closed.size, Math.min(tick * 16, 200));
    }
  } finally { steady.mock.restore(); }
  assert.equal(reads, 201);
  assert.equal(r.broadcasts(job, deliverableAddress(job)).length, 1);
});
