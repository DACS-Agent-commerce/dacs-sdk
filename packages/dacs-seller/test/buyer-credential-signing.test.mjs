import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transportOutcome } from '../src/dacs/seller-agent.mjs';
import { host } from './helpers/buyer-credential-host.mjs';
import { answerFor, hash, listing, next, until } from './helpers/buyer-credential-world.mjs';
import { jobId, time } from './helpers/seller-checks-world.mjs';

function open(t) {
  const directory = mkdtempSync(join(tmpdir(), 'buyer-check-'));
  let current;
  t.after(() => { current?.close(); rmSync(directory, { force: true, recursive: true }); });
  const restart = options => { current?.close(); current = host(directory, options); return current; };
  return { directory, restart };
}

test('3. at the last millisecond one process starts commitment, the next refuses before signing and explains the new check', async t => {
  const { directory, restart } = open(t);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/buyer-credential-child.mjs', import.meta.url)), directory], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr.slice(-1100));
  const { height, bundleHash } = JSON.parse(child.stdout);
  assert.equal(height, 100);
  const w = restart({ now: until });
  w.wire.agent.beforeSigning(jobId, bundleHash);
  w.state.now++;
  let signed = 0;
  const sign = () => { w.wire.agent.beforeSigning(jobId, bundleHash); signed++; };
  assert.throws(sign, error => {
    const outcome = transportOutcome('/dacs/v1/commitments', { error }, { retained: false });
    assert.equal(outcome.status, 409);
    assert.match(outcome.value.message, /read your credentials again/i);
    return error.code === 'PROFILE-JOB-MISSING';
  });
  await w.drain();
  assert.throws(sign);
  assert.equal(signed, 0);
  assert.equal(w.row().state, 'aborted');
  const again = restart();
  const fresh = await again.check(next);
  again.wire.agent.beforeSigning(next, fresh);
});

test('4. absent, unreadable and pre-date evidence refuses before signing, ends unpaid, and allows a new check', async t => {
  for (const edit of [r => { delete r.buyerCheck; }, r => { r.buyerCheck = '{'; }, r => { delete r.buyerCheck.countsUntil; }]) {
    const { restart } = open(t);
    const initial = restart();
    const bundleHash = await initial.check();
    const row = initial.row();
    edit(row);
    initial.replace(row);
    const w = restart();
    assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503, code: 'PROFILE-JOB-HELD' });
    await w.drain();
    assert.equal(w.row().state, 'aborted');
    assert.equal(w.capacity.capacityReport().allotted, 0);
    const another = restart();
    assert.throws(() => another.wire.agent.beforeSigning(jobId, bundleHash));
    const hash = await another.check(next);
    const fresh = restart();
    fresh.wire.agent.beforeSigning(next, hash);
    assert.equal(fresh.admission.credentialRead(next).countsUntil, until);
  }
});

test('5. a commitment survives the buyer deadline, and paid work never reopens the check', async t => {
  const { restart } = open(t);
  const first = restart(), bundleHash = await first.check();
  await first.warm();
  assert.equal(first.wire.agent.commitmentStart(jobId, bundleHash).height, 100);
  const w = restart({ now: until + 1, paid: true, committed: true });
  assert.equal(w.admission.credentialRead(jobId).countsUntil, until);
  assert.equal(w.wire.admission.paymentExposed(jobId), true);
  assert.equal(w.row().state, 'admitted');
});

for (const member of [{ scheme: 'did', verificationRequired: false }, { scheme: 'domain', verificationRequired: true }]) {
  test(`6. a Listing without a time limit for ${member.scheme} requires no saved date after restart`, async t => {
    const { restart } = open(t);
    const item = { ...listing, buyerRequirement: { requirementVersion: '1', required: [member] } };
    const first = restart({ listing: item });
    const hash = await first.check();
    const w = restart({ listing: item, now: time + 1 });
    assert.equal(w.admission.credentialRead(jobId), null);
    w.wire.agent.beforeSigning(jobId, hash);
    w.wire.agent.beforeSigning(jobId, hash);
    await w.warm();
    assert.equal(w.wire.agent.commitmentStart(jobId, hash).height, 100);
    assert.equal(w.row().buyerCheck, undefined);
  });
}

test('4. a completed context with a legacy pass can check the same authenticated buyer again without a new signature', async t => {
  const { restart, row, bundleHash } = await legacy(t);
  let reads = 0;
  const w = restart({ reread: async input => {
    reads++;
    assert.equal(input.jobId, jobId);
    assert.equal(input.bundle.sessionNonce, row.nonce);
    assert.equal(input.limits.lei, 86400);
    return answerFor(jobId, bundleHash);
  } });
  assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503 });
  await w.drain();
  assert.equal(reads, 1);
  const recovered = restart();
  assert.equal(recovered.admission.vetOperation(jobId), row.vetOperationId);
  assert.equal(recovered.admission.credentialRead(jobId).countsUntil, until);
  recovered.wire.agent.beforeSigning(jobId, bundleHash);
  recovered.wire.agent.beforeSigning(jobId, bundleHash);
});

for (const fault of ['backward clock', 'invalid clock', 'database read', 'changed listing', 'policy unavailable']) {
  test(`an admitted buyer survives a temporary ${fault}, repeat, restart and the next order`, async t => {
    const { restart } = open(t);
    const first = restart(), bundleHash = await first.check();
    const before = first.row(), allotted = first.capacity.capacityReport().allotted;
    const w = restart();
    if (fault === 'backward clock') w.state.now--;
    if (fault === 'invalid clock') w.state.now = NaN;
    if (fault === 'changed listing') w.wire.admission.buyerCredentials.listing.listingVersion++;
    if (fault === 'policy unavailable') w.wire.admission.buyerCredentials.policyDigest = 'a'.repeat(64);
    if (fault === 'database read') {
      const prepare = w.db.prepare.bind(w.db);
      w.db.prepare = sql => {
        if (sql.startsWith('SELECT policy_digest FROM kit_saved_requests')) throw new Error('busy');
        return prepare(sql);
      };
    }
    for (let count = 0; count < 2; count++) {
      assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503, code: 'PROFILE-JOB-HELD' });
      await w.drain();
      assert.deepEqual(w.row(), before);
      assert.equal(w.capacity.capacityReport().allotted, allotted);
    }
    const restored = restart();
    restored.wire.agent.beforeSigning(jobId, bundleHash);
    restored.wire.agent.beforeSigning(next, await restored.check(next));
  });
}

async function legacy(t, options = {}) {
  const { restart } = open(t);
  const old = restart(options), bundleHash = await old.check();
  const attempt = await old.admission.reserveContext(jobId, async () => ({ state: 'new', attempt: 0, operationId: hash('context operation') }));
  const ref = tag => ({ vetRecordRef: { anchor: { kind: 'storage-program', locator: tag }, contentHash: hash(tag) } });
  const input = { jobId, buyer: ref('buyer'), seller: ref('seller') };
  await attempt.complete({ status: 200, text: JSON.stringify({ disposition: 'present', value: { scope: 'context', input } }) });
  const row = old.row();
  assert.equal(row.contextOutcome, 'success');
  delete row.buyerCheck;
  old.replace(row);
  return { restart, row, bundleHash };
}

for (const why of ['expired', 'unavailable', 'missing record']) {
  test(`the settled legacy check ends when ${why}, survives restart and allows another order`, async t => {
    const { restart, row, bundleHash } = await legacy(t);
    const now = why === 'expired' ? until + 1 : time + 3_600_000;
    const reread = async () => {
      if (why !== 'expired') throw new Error('reader unavailable');
      const answer = answerFor(jobId, bundleHash);
      answer.read.judgedAt = now;
      return answer;
    };
    const w = restart({ now, reread });
    if (why === 'missing record') w.wire.admission.buyerCredentials.saved = async () => null;
    assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503 });
    await w.drain();
    assert.equal(w.row().state, 'settled');
    assert.equal(w.row().contextOutcome, 'success');
    assert.equal(w.row().vetOperationId, row.vetOperationId);
    assert.equal(w.capacity.capacityReport().allotted, 0);
    for (const reopen of [false, true]) {
      const host = reopen ? restart({ now }) : w;
      for (let i = 0; i < 2; i++) {
        assert.throws(() => host.wire.agent.beforeSigning(jobId, bundleHash), error => {
          const outcome = transportOutcome('/dacs/v1/commitments', { error }, { retained: false });
          assert.equal(outcome.status, 409);
          assert.match(outcome.value.message, /start a new purchase/i);
          assert.match(outcome.value.message, why === 'expired' ? /expired/i : /could not be verified/i);
          return error.code === 'PROFILE-JOB-MISSING';
        });
      }
    }
    const another = restart();
    another.wire.agent.beforeSigning(next, await another.check(next));
  });
}

test('a brief legacy reader outage retries and recovers without ending the order', async t => {
  const { restart, bundleHash } = await legacy(t);
  const w = restart({ reread: async () => { throw new Error('try later'); } });
  assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503 });
  await w.drain();
  const fresh = restart({ reread: async () => answerFor(jobId, bundleHash) });
  assert.throws(() => fresh.wire.agent.beforeSigning(jobId, bundleHash), { status: 503 });
  await fresh.drain();
  fresh.wire.agent.beforeSigning(jobId, bundleHash);
});

test('legacy failures cannot close a job with payment exposure or a clock that moved back during the read', async t => {
  for (const fault of ['paid', 'committed', 'clock']) {
    const { restart, bundleHash } = await legacy(t);
    const w = restart({ now: until + 1, reread: async () => {
      if (fault === 'clock') w.state.now--;
      else w.state[fault] = true;
      throw new Error('reader unavailable');
    } });
    const row = w.row(), allotted = w.capacity.capacityReport().allotted;
    assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503 });
    await w.drain();
    assert.deepEqual(w.row(), row);
    assert.equal(w.capacity.capacityReport().allotted, allotted);
  }
});

test('the selected credential counts through its own last millisecond and no later', async t => {
  const { restart } = open(t);
  const old = restart(), decision = await old.begin();
  const pass = decision.answer.read.credentials[0];
  pass.limitSec = 86460;
  pass.countsUntil = time + 60_000;
  const bundleHash = decision.body.bundleHash;
  await old.route.directedVet.decide(decision, old.route.credentials.save);
  const w = restart({ now: pass.countsUntil });
  w.wire.agent.beforeSigning(jobId, bundleHash);
  w.state.now++;
  assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 409 });
  await w.drain();
  assert.equal(w.row().state, 'aborted');
  const another = restart();
  another.wire.agent.beforeSigning(next, await another.check(next));
});

test('legacy verification requests the domain method and per-scheme limits inside oneOf', async t => {
  const item = { ...listing, buyerRequirement: { requirementVersion: '1', required: [], oneOf: [listing.buyerRequirement.required] } };
  const { restart, bundleHash } = await legacy(t, { listing: item });
  let input;
  const w = restart({ listing: item, reread: async value => { input = value; return answerFor(jobId, bundleHash); } });
  assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503 });
  await w.drain();
  assert.equal(input.requiredDomainMethod, 'demos-gcr-domain');
  assert.deepEqual(input.limits, { domain: 172800, lei: 86400 });
  const again = restart({ listing: item });
  again.wire.agent.beforeSigning(jobId, bundleHash);
  again.wire.agent.beforeSigning(next, await again.check(next));
});

test('a missing saved Vet decision reports a controlled hold on a fresh recheck', async t => {
  const { restart, bundleHash } = await legacy(t);
  const w = restart();
  w.wire.admission.buyerCredentials.saved = async () => null;
  await assert.rejects(w.admission.recheckBuyer(jobId, bundleHash), { code: 'PROFILE-JOB-HELD', status: 503 });
});
