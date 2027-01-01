import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ageLimits, BASE_REQUIREMENT, DEFAULT_AGES, requiredStanding, requirementHash } from '@kynesyslabs/dacs';
import { admitParticipant, expectParticipant, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { partyCheck, twoSidedProfile, vettedProtocol } from './two-sided-order.mjs';
import { createOwnListStore, OWN_LIST_TABLE } from '../../src/host/own-list-store.mjs';

// Seed admission before hashing the terms or saving the approval. Reopening a
// database reads the original admission and list, even after a clock change.
export function payOrder(db, accountId) {
  db.exec(OWN_LIST_TABLE);
  const list = createOwnListStore({ db, accountId });
  const question = terms => ({ jobId: terms.protocol.jobId, party: terms.seller.claim, role: 'seller' });
  const entries = () => list.read(accountId);
  const pin = party => entries().find(entry => entry.party === party)?.pin;
  function seed(terms, state, time) {
    const ask = question(terms);
    if (!pin(ask.party)) list.add(ask.party, time);
    const expected = expectParticipant(entries(), pin(ask.party), ask);
    assert.ok(expected.ok);
    const answer = admitParticipant(expected.value, ask, time);
    assert.ok(answer.ok);
    Object.assign(terms.protocol, {
      wireProfile: twoSidedProfile(terms.protocol.wireProfile),
      ...partyCheck, requirement: BASE_REQUIREMENT, requirementHash: requirementHash(BASE_REQUIREMENT),
      credentialLimits: ageLimits(DEFAULT_AGES),
    });
    state.protocol.versionAdmission = answer.value;
    state.protocol.attempts ??= [];
    state.protocol.session ??= 'settle-pending';
    state.protocol.recipeSnapshotHash ??= null;
  }
  function admission(row) {
    const ask = question(row.terms);
    const answer = stillAdmitted(row.state.protocol.versionAdmission, entries(), pin(ask.party), ask);
    return { status: answer.ok ? 'ok' : 'ended' };
  }
  return { seed, admission };
}

export function timedHost({ db, transaction, accountId, provenUnpaid, identity, startHeight = () => 6 }) {
  const { seed, admission } = payOrder(db, accountId);
  const unused = () => assert.fail('unexpected vet or closing action');
  const checks = {
    admission, provenUnpaid, requiredCredentials: (row, time) => requiredStanding(row.terms.protocol.requirement, null, time),
    walletFactsSync: () => ({ signed: 'none', claim: 'none' }), closeUnpaid: unused, closingText: () => null,
    proofStart() {
      const height = startHeight(), hash = 'c'.repeat(64), refreshBlocks = [];
      const digest = createHash('sha256').update(JSON.stringify(['dacs-saved-start-v1', identity, height, hash, refreshBlocks])).digest('hex');
      return { height, hash, genesisHash: identity, refreshBlocks, digest };
    },
    provePayment: () => ({ state: 'not-checked', reason: 'evidence-unavailable' }),
  };
  let clock;
  const methods = {
    ...vettedProtocol, usePaymentClock(fn) { clock = fn; },
    refreshCredentials: (row, { signal }) => !signal.aborted && checks.requiredCredentials(row, clock()) === 'current',
    twoSidedStep: (row, save, { signal }) => transaction(db, () => {
      signal.throwIfAborted();
      assert.equal(checks.provenUnpaid(row), true);
      assert.equal(checks.admission(row).status, 'ok');
      assert.equal(checks.requiredCredentials(row, clock()), 'current');
      return save();
    }),
  };
  return { seed, checks, methods };
}
