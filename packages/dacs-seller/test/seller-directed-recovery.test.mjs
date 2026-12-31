import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compositeVerificationAddress, signedRecord } from '@kynesyslabs/dacs';
import { buyer, JOB as jobId } from './helpers/protocol-fixture.mjs';
import { signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { openJoin } from './helpers/seller-directed-join.mjs';

const logicalAddress = compositeVerificationAddress(jobId, buyer.claim);
const checkRead = (_, input, options) => {
  assert.equal(input.logicalAddress, logicalAddress);
  assert.equal(input.fresh, true);
  assert.equal(options.resend, false);
};

async function worker(dir, cut) {
  let reads = 0, publishes = 0;
  const w = await openJoin(dir, 'open', {
    sign: () => assert.fail('the retained signature must be reused'),
    read(...args) { checkRead(...args); reads++; },
    publish({ logicalAddress: address }) { assert.equal(address, logicalAddress); publishes++; },
  });
  const saved = await w.saved();
  assert.equal(saved.writing, false);
  assert.ok(saved.signature);
  const pause = async event => {
    const resume = once(process, 'message');
    process.send(event);
    await resume;
  };
  w.native.controls.approval = async () => {
    assert.equal(publishes, 1);
    // The intent is durable and approval is outside the wallet locks.
    await pause({ at: 'approval' });
  };
  w.native.controls.request = async ({ transaction, logicalAddress: address }) => {
    assert.equal(address, logicalAddress);
    const signedTransaction = await signSdkCreate(transaction);
    const { hash } = signedTransaction;
    assert.deepEqual(signedTransaction.content.data[1].data, signedRecord(saved));
    // The isolated wallet's broadcast journal survives loss of its answer.
    await w.native.sourceJournal.put('TEST/' + hash, { hash, signedTransaction, stage: 'broadcasted' });
    await pause({ at: 'sent', hash });
    assert.fail('the process must stop before returning the wallet answer');
  };
  await pause({ at: 'ready' });
  const row = await w.finish();
  assert.equal(cut, 'race');
  assert.equal(publishes, 0);
  assert.equal(reads, 1);
  assert.equal(row.receipt, null);
  assert.equal(row.writing, true);
  w.close();
  process.send({ at: 'read only' });
}

async function stop(dir, cut) {
  const workers = [], events = [];
  let writer, readerDone = false;
  const count = cut === 'race' ? 2 : 1;
  const children = Array.from({ length: count }, () => {
    const child = fork(new URL(import.meta.url), [dir, cut], { execArgv: [], timeout: 60000 });
    workers.push(child);
    child.on('message', event => {
      events.push(event);
      if (event.at === 'ready' && events.length === count) workers.forEach(p => p.send('start'));
      if (event.at === 'approval') writer = child;
      if (event.at === 'read only') readerDone = true;
      if (event.at === 'sent' || (cut === 'before' && event.at === 'approval')) child.kill('SIGKILL');
      else if (writer && (count === 1 || readerDone)) {
        writer.send('continue');
        writer = undefined;
      }
    });
    return once(child, 'exit');
  });
  const exits = await Promise.all(children);
  assert.equal(exits.filter(([code, signal]) => code === null && signal === 'SIGKILL').length, 1, JSON.stringify(events));
  assert.equal(exits.filter(([code]) => code === 0).length, count - 1);
  assert.equal(events.filter(e => e.at === 'approval').length, 1);
  assert.equal(events.filter(e => e.at === 'read only').length, count - 1);
  const sent = events.filter(e => e.at === 'sent');
  assert.equal(sent.length, Number(cut !== 'before'));
  return sent[0]?.hash;
}

if (process.send && process.argv[3]) {
  await worker(process.argv[2], process.argv[3]);
} else {
  test('seller restarts around a send and two simultaneous finishers share one write claim', async t => {
    for (const cut of ['before', 'after', 'race']) {
      const dir = mkdtempSync(join(tmpdir(), 'seller-recovery-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const savedSignature = new Error('signature saved');
      let signatures = 0, stopAtSignature = true;
      const first = await openJoin(dir, 'create', {
        sign() { signatures++; },
        saved(row) { if (stopAtSignature && row?.signature) throw savedSignature; },
      });
      let signed;
      try {
        await first.decide();
        await assert.rejects(first.finish(), error => error === savedSignature);
        stopAtSignature = false;
        signed = await first.saved();
        assert.equal(signatures, 1);
        assert.equal(signed.writing, false);
      } finally { first.close(); }

      const hash = await stop(dir, cut);
      const lookups = [];
      let reads = 0;
      const next = await openJoin(dir, 'open', {
        sign: assert.fail, publish: assert.fail,
        read(...args) { checkRead(...args); reads++; },
      });
      try {
        // Observe the hash selected by the real anchor, without claiming finality.
        next.native.source.binding = async request => {
          lookups.push(request.hash);
          return { disposition: 'pending', hash: request.hash, noResend: true };
        };
        next.native.controls.request = assert.fail;
        const row = await next.finish();
        assert.equal(reads, 1);
        assert.equal(row.writing, true);
        assert.equal(row.receipt, null);
        assert.deepEqual(signedRecord(row), signedRecord(signed));
        assert.equal(next.admission.vetOperation(jobId), signed.operationId);
        assert.equal(next.admission.admissionRecord(jobId).state, 'running');
        assert.deepEqual(lookups, hash ? [hash] : []);
        assert.equal(next.native.captured.length, 0);
        const issued = (await next.native.sourceJournal.entries()).filter(([, entry]) => entry.signedTransaction);
        assert.equal(issued.length, Number(Boolean(hash)));
        if (hash) assert.deepEqual(issued[0][1].signedTransaction.content.data[1].data, signedRecord(signed));
      } finally { next.close(); }
    }
  });
}
