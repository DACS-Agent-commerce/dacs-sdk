import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import '../../dacs-client/test/helpers/effect-boundary-fixture.mjs';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { contextHostFixture, contextCapability } from './helpers/host-context-client.mjs';
import { ADDRESS } from './helpers/host-context-vet-fixture.mjs';
import { withheldVet } from './helpers/withheld-vet.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';
import { buyerAdmission } from './helpers/two-sided-order.mjs';

for (const [kind, held] of [['ordinary', false], ['two-sided', true], ['damaged', true]]) {
  test(`${kind === 'ordinary' ? 'an ordinary' : 'a ' + kind} opening ${held ? 'bars' : 'allows'} ordinary Vet cleanup for this job`, async t => {
    const f = await contextHostFixture(t);
    const vet = await withheldVet({ writer: seller.claim, logicalAddress: ADDRESS.seller });
    const anchor = { ...f.native };
    vet.register(anchor, undefined, async (_, { logicalAddress }) =>
      logicalAddress === ADDRESS.buyer ? provenUnsignedAbsence('no buyer Vet') : null);
    const path = join(f.dataDirectory, 'transport', 'transport.sqlite');
    const host = await f.start({ artifactAnchor: anchor, demDeliveryContext: contextCapability({
      resolveBuyer: async () => {
        const db = new Database(path);
        const bytes = Buffer.from('retained opening');
        try {
          const row = JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId=?').get(JOB).record);
          let admission = null;
          if (kind === 'two-sided') {
            admission = canonicalize(buyerAdmission.admitted(JOB, row.buyer, row.admittedAt));
            db.prepare('UPDATE kit_context_admissions SET record=? WHERE jobId=?')
              .run(JSON.stringify({ ...row, vetOperationId: vet.key }), JOB);
          }
          db.prepare('INSERT INTO kit_saved_requests VALUES (?,?,?,?,?,?)')
            .run(JOB, bytes, kind === 'damaged' ? '0'.repeat(64) : sha256Hex(bytes), 'a'.repeat(64), admission, row.admittedAt);
        } finally { db.close(); }
        throw new Error('interrupted after seller Vet');
      },
    }) });
    const buyer = await f.buyerFor(host);
    assert.equal((await buyer.requestContext(JOB)).status, 503);
    assert.equal(vet.source.rows.get(vet.transfer)?.vetClose?.hash, vet.hash);
    const db = new Database(path, { readonly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM kit_saved_requests WHERE job=?').get(JOB).n, 1);
      assert.equal(db.prepare('SELECT state FROM kit_context_admissions WHERE jobId=?').get(JOB).state, held ? 'compensating' : 'aborted');
      assert.equal(db.prepare('SELECT state FROM kit_allocations WHERE jobId=?').get(JOB).state, held ? 'live' : 'released');
    } finally { db.close(); }
    assert.equal(vet.sent.broadcasts.length, 0);
  });
}
