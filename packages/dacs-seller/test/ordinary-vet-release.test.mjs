import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import '../../dacs-client/test/helpers/effect-boundary-fixture.mjs';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { contextHostFixture, contextCapability } from './helpers/host-context-client.mjs';
import { ADDRESS } from './helpers/host-context-vet-fixture.mjs';
import { withheldVet } from './helpers/withheld-vet.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';

test('a withheld seller Vet and unsigned buyer Vet release once across restarts, then the buyer can start again', async t => {
  const f = await contextHostFixture(t);
  const vet = await withheldVet({ writer: seller.claim, logicalAddress: ADDRESS.seller });
  const anchor = { ...f.native };
  let clear = false;
  vet.register(anchor, undefined, async (_, { logicalAddress }) =>
    clear && logicalAddress === ADDRESS.buyer ? provenUnsignedAbsence('no buyer Vet') : null);
  const start = () => f.start({ artifactAnchor: anchor });
  const state = () => {
    const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
    try {
      return db.prepare('SELECT c.state AS admission, a.state AS allocation, a.rev FROM kit_context_admissions c JOIN kit_allocations a USING(jobId) WHERE c.jobId=?').get(JOB);
    } finally { db.close(); }
  };
  const host = await f.start({ artifactAnchor: anchor, demDeliveryContext: contextCapability({
    resolveBuyer: async () => { throw new Error('interrupted after seller Vet'); },
  }) });
  const buyer = await f.buyerFor(host);
  assert.equal((await buyer.requestContext(JOB)).status, 503);
  assert.equal(vet.source.rows.get(vet.transfer)?.vetClose?.hash, vet.hash);
  const { rev } = state();
  assert.deepEqual(state(), { admission: 'compensating', allocation: 'live', rev });
  await host.close();

  clear = true;
  const restarted = await start();
  const released = { admission: 'aborted', allocation: 'released', rev: rev + 1 };
  assert.deepEqual(state(), released);
  await restarted.close();
  const next = await f.buyerFor(await start());
  assert.deepEqual(state(), released);
  const answer = await next.requestContext(JOB.slice(0, -1) + 'B');
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(state(), released);
  assert.equal(vet.history().filter(r => r.state === 'signed').length, 1);
  assert.equal(vet.history().filter(r => r.state === 'dispatch-started').length, 0);
  assert.equal(vet.sent.broadcasts.length, 0);
});
