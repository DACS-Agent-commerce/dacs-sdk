import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobId, time } from './helpers/seller-checks-world.mjs';
import { sellerWorld, next, until, mark, listing } from './helpers/buyer-credential-world.mjs';

function open(t) {
  const directory = mkdtempSync(join(tmpdir(), 'buyer-credentials-'));
  let current;
  t.after(() => { current?.close(); rmSync(directory, { force: true, recursive: true }); });
  return options => { current?.close(); current = sellerWorld(directory, options); return current; };
}

test('1. the passed check, cache and earliest Listing deadline commit once and survive restart', async t => {
  const restart = open(t);
  let w = restart();
  const check = await w.begin();
  check.answer.countsUntil = time + 1;
  check.answer.read.credentials[0].maxAge = 1;
  w.db.exec(`CREATE TRIGGER stop_mark BEFORE UPDATE OF record ON kit_context_admissions
    WHEN json_extract(NEW.record,'$.vetOperationId') IS NOT NULL BEGIN SELECT RAISE(ABORT,'cut'); END`);
  assert.throws(() => w.save(check), /cut/);
  w = restart();
  assert.equal(w.admission.vetOperation(jobId), null);
  assert.equal(w.db.prepare('SELECT * FROM credential_passes').get(), undefined);
  assert.equal(w.row().buyerCheck, undefined);
  w.db.exec('DROP TRIGGER stop_mark');
  w.save(check);
  const expected = { jobId, bundleHash: check.body.bundleHash, countsUntil: until };
  w = restart();
  assert.equal(w.admission.vetOperation(jobId), mark(check.body));
  assert.deepEqual(w.admission.credentialRead(jobId), expected);
  assert.equal(w.db.prepare("SELECT json_extract(pass, '$.readFor') AS job FROM credential_passes").get().job, jobId);
  assert.throws(() => w.save(check), { code: 'context_admission_closed' });
  assert.deepEqual(w.admission.credentialRead(jobId), expected);
  const other = await w.begin(next);
  w.save(other);
  w = restart();
  assert.deepEqual(w.admission.credentialRead(next), { ...expected, jobId: next, bundleHash: other.body.bundleHash });
  assert.deepEqual(w.admission.credentialRead(jobId), expected);
});

test('2. the deadline belongs to the exact decision, admitted buyer, Listing and policy on disk', async t => {
  const restart = open(t);
  let w = restart();
  const check = await w.begin();
  w.save(check);
  const other = await w.begin(next);
  w.save(other);
  w = restart();
  const original = w.row();
  const valid = { jobId, bundleHash: check.body.bundleHash, countsUntil: until };
  assert.deepEqual(w.admission.credentialRead(jobId), valid);
  for (const edit of [
    row => { row.buyer = row.seller; },
    row => { row.vetOperationId = mark(other.body); },
    row => { row.listingPin.version++; },
    row => { row.buyerCheck = w.row(next).buyerCheck; },
    row => { row.buyerCheck.body.requirementHash = 'f'.repeat(64); },
    row => { row.buyerCheck.countsUntil++; },
    row => { row.buyerCheck.policyDigest = 'f'.repeat(64); },
  ]) {
    const changed = structuredClone(original);
    edit(changed);
    w.replace(changed);
    w = restart();
    assert.equal(w.admission.credentialRead(jobId), null);
    assert.equal(w.admission.credentialRead(next).countsUntil, until);
  }
  w.replace(original);
  w.db.prepare('UPDATE kit_saved_requests SET policy_digest = ? WHERE job = ?').run('d'.repeat(64), jobId);
  w = restart();
  assert.equal(w.admission.credentialRead(jobId), null);
  w.db.prepare('UPDATE kit_saved_requests SET policy_digest = ? WHERE job = ?').run('c'.repeat(64), jobId);
  w = restart({ policyDigest: 'a'.repeat(64) });
  assert.equal(w.admission.credentialRead(jobId), null);
  w = restart({ listing: { ...listing, listingVersion: 2 } });
  assert.equal(w.admission.credentialRead(jobId), null);
  w = restart();
  assert.deepEqual(w.admission.credentialRead(jobId), valid);
});

for (const scenario of ['shorter countsUntil', 'unused oneOf', 'extra claim', 'other recipe', 'ended first choice']) {
  test(`only the selected credentials set the inclusive deadline after restart: ${scenario}`, async t => {
    const restart = open(t);
    const [domain, lei] = listing.buyerRequirement.required;
    const oneOf = scenario === 'unused oneOf' || scenario === 'ended first choice';
    const item = { ...listing, buyerRequirement: { requirementVersion: '1',
      required: oneOf ? [] : [domain], ...(oneOf && { oneOf: [[domain, lei]] }) } };
    const first = restart({ listing: item });
    const check = await first.begin();
    const [used] = check.answer.read.credentials;
    const short = time + 1000;
    if (scenario === 'shorter countsUntil') used.countsUntil = short;
    if (scenario === 'ended first choice') used.countsUntil = time - 1;
    if (scenario === 'extra claim' || scenario === 'other recipe') {
      const other = { ...used, claim: 'domain:other.example', countsUntil: short, validUntil: short };
      if (scenario === 'other recipe') other.rules = { ...used.rules, version: 2 };
      check.answer.read.credentials.push(other);
    }
    first.save(check);
    const expected = scenario === 'shorter countsUntil' ? short : scenario === 'ended first choice' ? until : time + 86_400_000;
    const again = restart({ listing: item });
    for (let n = 0; n < 2; n++) assert.equal(again.admission.credentialRead(jobId).countsUntil, expected);
    const another = await again.begin(next);
    again.save(another);
    assert.equal(again.admission.credentialRead(next).countsUntil, time + 86_400_000);
    assert.equal(again.admission.credentialRead(jobId).countsUntil, expected);
  });
}

test('a sole expired or wrong-recipe pass cannot save a timed decision', async t => {
  for (const edit of [c => { c.countsUntil = time - 1; }, c => { c.rules.version++; }]) {
    const w = open(t)();
    const check = await w.begin();
    edit(check.answer.read.credentials[0]);
    assert.throws(() => w.save(check), { status: 503 });
    assert.equal(w.row().buyerCheck, undefined);
    assert.equal(w.admission.vetOperation(jobId), null);
  }
});

for (const group of [false, true]) {
  test(`a timed Listing keeps verified members without an explicit age ${group ? 'in oneOf' : 'in required'}`, async t => {
    const restart = open(t);
    const [domain, lei] = structuredClone(listing.buyerRequirement.required);
    delete domain.maxAge;
    const item = { ...listing, buyerRequirement: { requirementVersion: '1',
      required: group ? [] : [domain, lei], ...(group && { oneOf: [[domain, lei]] }) } };
    const w = restart({ listing: item });
    const check = await w.begin();
    check.answer.read.credentials[0].countsUntil = time + 500;
    if (group) check.answer.read.credentials[1].countsUntil = time - 1;
    w.save(check);
    const again = restart({ listing: item });
    for (let n = 0; n < 2; n++) assert.equal(again.admission.credentialRead(jobId).countsUntil, time + 500);
    const another = await again.begin(next);
    another.answer.read.credentials[0].countsUntil = time + 900;
    again.save(another);
    assert.equal(again.admission.credentialRead(next).countsUntil, time + 900);
  });
}
