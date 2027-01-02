import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { admission } from '../src/dacs/negotiation-authority.mjs';
import { talkWindow } from '../src/dacs/negotiation-clock.mjs';
import { createNegotiationGate } from '../src/dacs/negotiation-gate.mjs';
import { account, jobId, localHost, savedJob } from './helpers/negotiation-gate.mjs';
import { now } from './helpers/negotiation-limits.mjs';

test('Admission binds each saved purchase fact and requires both current signed passes', async () => {
  const { facts: { talk }, live } = await savedJob();
  const check = () => admission(talk, live, account, jobId, now);
  assert.equal(check(), null);
  for (const section of ['binding', 'limits', 'consent']) {
    const saved = live[section];
    for (const field of Object.keys(saved)) {
      live[section] = { ...saved, [field]: 'other' };
      assert.equal(check(), 'changed', field);
    }
    live[section] = saved;
  }
  for (const field of ['verifiedListing', 'buyer', 'seller', 'selectedRail', 'payoutBindings']) {
    const { authority } = live.binding;
    const saved = authority[field];
    authority[field] = null;
    assert.equal(check(), 'changed', field);
    authority[field] = saved;
  }
  for (const field of Object.keys(live).filter(name => live[name] === true || live[name] === 'pass')) {
    const saved = live[field];
    live[field] = saved === true ? false : 'not-performed';
    assert.equal(check(), 'denied', field);
    live[field] = saved;
  }
});

test('Admission checks each expiry, the exact price budget and the verified range profile', async () => {
  const example = await savedJob();
  for (const field of ['localCheckEnd', 'reverseCheckEnd', 'sessionEnd', 'approvalEnd', 'delegationEnd', 'commandKeyEnd', 'capOs']) {
    const { facts: { talk }, live } = structuredClone(example);
    live.binding[field] = talk.binding[field] = field === 'capOs' ? '9500000001' : now;
    assert.ok(admission(talk, live, account, jobId, now), field);
  }
  const { facts: { talk }, live } = example;
  live.availableOs = '9500000001';
  assert.equal(admission(talk, live, account, jobId, now), 'budget');
  live.availableOs = '9500000002';
  const { listing, pin } = talk.binding.authority.verifiedListing;
  listing.terms.transcriptDisclosurePolicy = 'encrypted-anchored-required';
  pin.contentHash = contentHash(listing);
  live.binding = structuredClone(talk.binding);
  assert.equal(admission(talk, live, account, jobId, now), 'transcript');
});

function setUntil(talk, until) {
  talk.limits.until = until;
  Object.assign(talk, talkWindow(talk.terms, until));
  for (const field of ['sessionEnd', 'approvalEnd', 'delegationEnd', 'commandKeyEnd']) talk.binding[field] = talk.sessionEnd;
}

test('Admission reports late after either talk limit and requires timely closure for commitment', async () => {
  for (const until of [now + 600_000, now + 7_200_000]) {
    const saved = await savedJob();
    const { talk } = saved.facts;
    setUntil(talk, until);
    talk.binding.localCheckEnd = talk.binding.reverseCheckEnd = talk.sessionEnd;
    saved.live.binding = structuredClone(talk.binding);
    saved.live.limits = structuredClone(talk.limits);
    const host = localHost(saved);
    const allowed = () => createNegotiationGate(host).talkAllowed(jobId);
    host.now = talk.end;
    assert.deepEqual(await allowed(), { ok: true, value: null });
    host.now++;
    assert.deepEqual(await allowed(), { ok: false, code: 'late' });
    talk.purchase = { jobId, operationId: talk.operationId, agreementHash: 'approved' };
    for (const at of [undefined, now - 1, talk.end + 1]) {
      talk.closedAt = at;
      assert.deepEqual(await allowed(), { ok: false, code: 'denied' });
    }
    talk.closedAt = talk.end;
    assert.deepEqual(await allowed(), { ok: true, value: null });
    saved.facts.lifecycle.failure = { class: 'timeout', recordedAt: now };
    assert.deepEqual(await allowed(), { ok: false, code: 'denied' });
  }
});

test('Admission checks matching records against the Listing, relay and time rules', async () => {
  const saved = await savedJob();
  for (const change of [
    ({ binding }) => { binding.authority.payoutBindings[0].payeeAddress = 'other'; },
    ({ binding }) => { binding.relay.l2psUid = 'elsewhere'; },
    ({ binding }) => { binding.authority.buyer.vetRecordRef = null; },
    ({ binding }) => { binding.authority.seller.vetRecordRef = null; },
    ({ binding, limits }) => { binding.item = limits.item = 'other'; },
    ({ binding }) => { binding.authority.verifiedListing.listing.validity.notBefore = now + 1; },
    ({ terms }) => { terms.timeoutSec++; },
    talk => { talk.signBy++; },
    talk => { talk.terms.preparedAt++; },
    talk => setUntil(talk, now + 86_400_001),
    ({ consent }) => { consent.oneAgreement = false; },
    ...['https://relay.example', 'wss://Relay.example', 'wss://user@relay.example', 'wss://relay.example/',
      'wss://relay.example?q', 'wss://relay.example.', 'wss://relay.example:443', 'wss://relay.example:0444']
      .map(origin => ({ binding }) => { binding.relay.origin = origin; }),
  ]) {
    const { facts: { talk }, live } = structuredClone(saved);
    change(talk);
    const { listing, pin } = talk.binding.authority.verifiedListing;
    pin.contentHash = contentHash(listing);
    talk.limits.listing = structuredClone(pin);
    for (const name of ['binding', 'limits', 'consent']) live[name] = structuredClone(talk[name]);
    assert.ok(admission(talk, live, account, jobId, now), change.toString());
  }
});

test('Admission budgets the ceiling and Pay fee for a private Agreement', async () => {
  const { facts: { talk }, live } = await savedJob();
  talk.binding.anchorFeeCeilingOs = live.binding.anchorFeeCeilingOs = '1';
  assert.equal(admission(talk, live, account, jobId, now), null);
  live.availableOs = '9500000001';
  assert.equal(admission(talk, live, account, jobId, now), 'budget');
});

test('Admission reads the job again for entry, opening, retry, adoption and commitment', async () => {
  for (const step of ['entry', 'opening', 'retry', 'adoption', 'commitment']) {
    const saved = await savedJob();
    const { talk } = saved.facts;
    if (step === 'entry' || step === 'opening') {
      delete talk.openedAt;
      delete talk.channelId;
      saved.facts.lifecycle = null;
    }
    if (step === 'adoption' || step === 'commitment') talk.closedAt = now;
    if (step === 'commitment') talk.purchase = { jobId, operationId: talk.operationId, agreementHash: 'approved' };
    const host = localHost(saved);
    if (step === 'commitment') host.now = talk.end + 1;
    const gate = createNegotiationGate(host);
    assert.deepEqual(await gate.talkAllowed(jobId), { ok: true, value: null });
    for (const field of Object.keys(saved.live.binding)) {
      const current = saved.live.binding[field];
      delete saved.live.binding[field];
      assert.deepEqual(await gate.talkAllowed(jobId), { ok: false, code: 'changed' }, step + ' ' + field);
      saved.live.binding[field] = current;
    }
    saved.live.unpaid = false;
    assert.equal((await gate.talkAllowed(jobId)).ok, false);
    assert.ok(host.events.every(event => event === 'read'));
    if (step === 'commitment') {
      saved.facts.payment = 'committed';
      const count = host.events.length;
      assert.equal((await gate.talkAllowed(jobId)).ok, false);
      assert.equal(host.events.length, count);
    }
    delete host.readAdmission;
    assert.deepEqual(await gate.talkAllowed(jobId), { ok: false, code: 'runtime' });
  }
});
