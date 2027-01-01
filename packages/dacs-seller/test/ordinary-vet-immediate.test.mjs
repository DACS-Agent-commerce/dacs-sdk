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

test('ordinary compensation returns the withheld Vet slot on the first attempt, before any sweep', async t => {
  const f = await contextHostFixture(t);
  const vet = await withheldVet({ writer: seller.claim, logicalAddress: ADDRESS.seller });
  const anchor = { ...f.native };
  vet.register(anchor, undefined, async (_, { logicalAddress }) =>
    logicalAddress === ADDRESS.buyer ? provenUnsignedAbsence('no buyer Vet') : null);
  const read = () => {
    const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
    try {
      return db.prepare(`SELECT c.state AS admission, a.state AS allocation, a.rev
        FROM kit_context_admissions c JOIN kit_allocations a USING(jobId) WHERE c.jobId=?`).get(JOB);
    } finally { db.close(); }
  };
  const host = await f.start({ artifactAnchor: anchor, demDeliveryContext: contextCapability({
    resolveBuyer: async () => { throw new Error('interrupted after seller Vet'); },
  }) });
  const buyer = await f.buyerFor(host);
  assert.equal((await buyer.requestContext(JOB)).status, 503);
  assert.equal(vet.source.rows.get(vet.transfer)?.vetClose?.hash, vet.hash);
  const released = read();
  assert.equal(released.admission, 'aborted');
  assert.equal(released.allocation, 'released');
  await host.close();

  const next = await f.buyerFor(await f.start({ artifactAnchor: anchor }));
  assert.deepEqual(read(), released);
  const answer = await next.requestContext(JOB.slice(0, -1) + 'B');
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(read(), released);
  assert.equal(vet.history().filter(row => row.state === 'signed').length, 1);
  assert.equal(vet.history().filter(row => row.state === 'dispatch-started').length, 0);
  assert.equal(vet.sent.broadcasts.length, 0);
});
