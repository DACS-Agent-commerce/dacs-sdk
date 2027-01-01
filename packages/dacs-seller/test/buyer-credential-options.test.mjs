import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buyerReadOptions } from '../src/dacs/buyer-credential-read.mjs';
import { host } from './helpers/buyer-credential-host.mjs';
import { answerFor, hash, listing, next } from './helpers/buyer-credential-world.mjs';
import { jobId, time } from './helpers/seller-checks-world.mjs';

const [domain, lei] = listing.buyerRequirement.required;
const short = { ...domain, maxAge: 60 };
const long = { ...domain, maxAge: 86400 };
const other = { ...short, parameters: { verificationMethod: 'other' } };
const demand = (oneOf, required = []) => ({ requirementVersion: '1', required, oneOf });

// Model the SDK reader's cap on a checked pass, before the seller tests each member.
function answer(id, bundleHash, limits, age) {
  const result = answerFor(id, bundleHash);
  const [proof] = result.read.credentials;
  const verifiedAt = time - age * 1000;
  result.read.credentials = [{ ...proof, verifiedAt, limitSec: limits.domain,
    countsUntil: Math.min(proof.validUntil, verifiedAt + limits.domain * 1000) }];
  result.keep = [];
  return result;
}

async function legacy(t, buyerRequirement) {
  const directory = mkdtempSync(join(tmpdir(), 'buyer-options-'));
  let current;
  t.after(() => { current?.close(); rmSync(directory, { recursive: true, force: true }); });
  const restart = reread => {
    current?.close();
    current = host(directory, { listing: { ...listing, buyerRequirement }, reread });
    return current;
  };
  async function purchase(w, id) {
    const decision = await w.begin(id);
    const { bundleHash } = decision.body;
    decision.answer = answer(id, bundleHash, buyerReadOptions(buyerRequirement).limits, 0);
    await w.route.directedVet.decide(decision, w.route.credentials.save);
    return bundleHash;
  }
  const first = restart();
  const bundleHash = await purchase(first, jobId);
  const attempt = await first.admission.reserveContext(jobId, async () =>
    ({ state: 'new', attempt: 0, operationId: hash('context operation') }));
  const ref = tag => ({ vetRecordRef: { anchor: { kind: 'storage-program', locator: tag }, contentHash: hash(tag) } });
  const input = { jobId, buyer: ref('buyer'), seller: ref('seller') };
  await attempt.complete({ status: 200, text: JSON.stringify({ disposition: 'present', value: { scope: 'context', input } }) });
  const row = first.row();
  assert.equal(row.contextOutcome, 'success');
  delete row.buyerCheck;
  first.replace(row);
  return { restart, purchase, bundleHash, operation: row.vetOperationId, allotted: first.capacity.capacityReport().allotted };
}

for (const [name, groups, age, expired] of [
  ['a wider alternative is current', [[short, long]], 120, false],
  ['the wider limit is inclusive', [[long, short]], 86400, false],
  ['neither alternative is current', [[short, long]], 86401, true],
  ['separate groups must both pass', [[short], [long]], 120, true],
]) {
  test(name, async t => {
    const { restart, purchase, bundleHash, operation, allotted } = await legacy(t, demand(groups));
    let reads = 0;
    const w = restart(async input => {
      reads++;
      return answer(input.jobId, bundleHash, input.limits, age);
    });
    assert.throws(() => w.wire.agent.beforeSigning(jobId, bundleHash), { status: 503 });
    await w.drain();
    for (const reopen of [false, true]) {
      const current = reopen ? restart() : w;
      assert.equal(current.row().vetOperationId, operation);
      assert.equal(current.row().buyerCheckEnd, expired ? 'expired' : undefined);
      assert.ok(allotted > 0);
      assert.equal(current.capacity.capacityReport().allotted, expired ? 0 : allotted);
      const sign = () => current.wire.agent.beforeSigning(jobId, bundleHash);
      for (let i = 0; i < 2; i++) {
        if (expired) assert.throws(sign, { status: 409 });
        else {
          assert.equal(current.admission.credentialRead(jobId).countsUntil, time + (86400 - age) * 1000);
          sign();
        }
      }
      if (reopen) {
        current.wire.agent.beforeSigning(next, await purchase(current, next));
        assert.equal(current.admission.credentialRead(next).countsUntil, time + groups[0][0].maxAge * 1000);
      }
    }
    assert.equal(reads, 1);
  });
}

test('read options ignore mixed groups and keep the supported method past a bare or incompatible member', () => {
  const mixed = [other, { scheme: 'did', verificationRequired: false }];
  const bare = { scheme: 'domain', verificationRequired: true };
  for (const requirement of [demand([mixed, [long]]), demand([[other, long]]), demand([[long]], [bare])]) {
    assert.deepEqual(buyerReadOptions(requirement, { domain: 30, lei: 90 }),
      { requiredDomainMethod: 'demos-gcr-domain', limits: { domain: 86400, lei: 90 } });
  }
  assert.equal(buyerReadOptions(demand([[other]])).requiredDomainMethod, 'other');
});

test('each scheme keeps its own widest usable age, including the default for an unbounded member', () => {
  const bare = { scheme: 'domain', verificationRequired: true };
  const requirement = demand([[short, bare], [{ ...lei, maxAge: 10 }, lei]]);
  assert.deepEqual(buyerReadOptions(requirement, { domain: 300, lei: 30 }).limits, { domain: 300, lei: 86400 });
});
