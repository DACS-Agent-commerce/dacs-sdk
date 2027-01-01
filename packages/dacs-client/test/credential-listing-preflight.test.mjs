import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_REQUIREMENT } from '@kynesyslabs/dacs';
import { accountId, now, world } from './helpers/unpaid-world.mjs';
import { join, seller, second } from './helpers/two-sided-orders.mjs';

test('CRED.require 11/12/20: check the named Listing before preparing a job or contacting the seller', async t => {
  const w = world(t);
  const finra = { scheme: 'finra-crd', verificationRequired: true };
  const presence = { scheme: 'cci-web2', verificationRequired: false };
  const demand = member => ({ ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, member] });
  const start = ({ joined }, buyerRequirement) => joined.prepareTerms(accountId, seller, { buyerRequirement });
  const first = await join(w);
  first.list.add(seller, now());
  for (const host of [first, first, await join(w)]) {
    await assert.rejects(start(host, demand(finra)), {
      message: "This seller asks for finra-crd. This program can't show that.",
    });
    for (const bad of [
      null, { ...BASE_REQUIREMENT, oneOf: [[]] }, demand({ ...finra, verificationRequired: 'yes' }),
      demand({ ...presence, maxAge: 7776000 }), demand({ ...presence, recipeVersion: 1 }),
    ]) {
      await assert.rejects(start(host, bad), { code: 'REQUIREMENT-MALFORMED',
        message: "This offer asks for something in a form that can't be read. Nothing was started." });
    }
  }
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  const next = await start(await join(w), { ...BASE_REQUIREMENT, oneOf: [[finra, BASE_REQUIREMENT.required[0]]] });
  assert.equal(next.terms.partyCheck, 'two-sided');
  assert.equal(next.forJob(second).versionAdmission.jobId, second);
});

test('CRED.require 7: an unclear check waits for known nonpayment and closes without blame', async t => {
  const { closeUnpaid, closingText } = await import('../src/dacs/unpaid-closing.mjs');
  const { job } = await import('./helpers/two-sided-orders.mjs');
  const w = world(t);
  const { list, prepare } = await join(w);
  list.add(seller, now());
  const { id } = await prepare(job);
  const close = holds => closeUnpaid(w, {
    accountId, id, why: 'check-unclear', holds, journal: w.journal, claimsKey: w.claimsKey, now,
  });
  assert.equal(close(() => false).closed, false);
  assert.equal(w.ops.get(accountId, id).status, 'agreement_pending');
  assert.equal(close(() => true).closed, true);
  assert.equal(close(() => true).closed, false);
  const { status, state } = w.ops.get(accountId, id);
  assert.equal(status, 'cancelled');
  assert.equal(state.protocol.session, 'vet-failed');
  assert.match(closingText(state.protocol), /This says nothing against the seller\. Nothing was paid\./);
});
