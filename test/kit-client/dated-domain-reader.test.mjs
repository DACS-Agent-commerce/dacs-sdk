import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import './test-loader.mjs';

// Reader and admission contract only. No HTTP journal, signing service,
// Agreement or transfer. Use the same signed early release as the whole case.
register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete', early: true } });
const sdk = await import('@kynesyslabs/dacs');
const { RELEASE_BLOCKS } = await import('@kynesyslabs/dacs/evidence');
const { advanceStart } = await import('../../dist/substrate/evidence/start.js');
const { earlyRelease } = await import('./early-chain.mjs');
const { buyer, seller, JOB: jobId } = await import('../../packages/dacs-seller/test/helpers/protocol-fixture.mjs');
const { time } = await import('../../packages/dacs-seller/test/helpers/seller-checks-world.mjs');
const { FIXTURE_PROFILE } = await import('../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { inCodeSessionRegistry } = await import('../../packages/dacs-seller/test/helpers/session-registry-fixture.mjs');
const { signedListing } = await import('./dated-listing.mjs');
const { attachIdentityPresentation } = await import('../../packages/dacs-client/src/dacs/listing.mjs');
const { buyerReadOptions } = await import('../../packages/dacs-seller/src/dacs/buyer-credential-read.mjs');
const { domainProof, prepareBuyerAnswer, readCredentials } = await import('./dated-domain.mjs');
const { openAdmission, checkDate } = await import('./dated-commitment.mjs');

test('the signed presentation and proven source bind an admission deadline but cannot supply a missing Vet result', async t => {
  t.mock.method(Date, 'now', () => time);
  const account = buyer.address.slice(2);
  domainProof(account, buyer.signBytes(Buffer.from('dacs-domain:v1:buyer.example.com:' + account)).toString('hex'));
  const directory = mkdtempSync(join(tmpdir(), 'dated-reader-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const listing = signedListing(seller, time), demand = listing.buyerRequirement;
  const session = { job: jobId, parties: { seller: seller.claim, buyer: buyer.claim } };
  const requirements = { sellerAboutBuyer: demand, buyerAboutSeller: sdk.BASE_REQUIREMENT };
  const evaluation = sdk.expectedEvaluations(session, requirements).evaluations.sellerAboutBuyer;
  const release = RELEASE_BLOCKS.find(r => r.genesisHash === earlyRelease().genesisHash);
  let presented;
  const w = openAdmission({ directory, listing, jobId }, time, {
    ...session.parties, profile: FIXTURE_PROFILE, openingDigest: release.approvedPolicyDigest,
    present(job, nonce) {
      const challenge = { sessionNonce: nonce, expiresAt: time + 60_000 };
      const answer = prepareBuyerAnswer({}, { job, evaluation, issuer: seller.claim, challenge, address: buyer.address,
        time: { now: time, uncertainty: 17 }, claims: [] });
      const bundle = attachIdentityPresentation(answer.patch.identity, buyer.signBytes(Buffer.from(answer.message)).toString('hex'));
      const question = { for: evaluation, nonce, until: challenge.expiresAt };
      assert.equal(sdk.checkPresentation(bundle, question).ok, true);
      presented = { for: evaluation, challenge: sdk.challengeDigest(question), bundle };
      return bundle;
    },
  });
  let answer;
  try {
    w.wire.agent.ownList.add(buyer.claim, time);
    await w.begin(jobId);
    const input = { jobId, bundle: presented.bundle, checkedBy: seller.claim, signedBy: account,
      ...buyerReadOptions(demand), earlier: null, evaluatedAt: time, acceptInCode: false };
    answer = await readCredentials(input, { savedPass: () => null, listedLinks: assert.fail });
    const [link] = answer.read.credentials;
    assert.equal(link.decision, 'pass');
    assert.equal(link.controlled, true);
    assert.equal(link.reason, 'authenticated');
    assert.equal(link.countsUntil, time + 60_000);
    assert.ok(link.validUntil > link.countsUntil);
    assert.equal(answer.keep.length, 1);
    const own = sdk.createOwnRecord('sellerAboutBuyer', {
      rows: { update: (_key, change) => change(null) }, mark: { read: () => null, keep: assert.fail },
      jobOpen: id => assert.equal(id, jobId), allowed: id => assert.equal(id, jobId), now: () => time,
      sign: assert.fail, write: assert.fail, recover: assert.fail,
    });
    const registry = await inCodeSessionRegistry(jobId);
    await assert.rejects(own.decide({ session, requirements, presented, registry }, assert.fail),
      /party Vet attempts must cover every verifiable requirement path/);
    assert.equal(w.row(jobId).vetOperationId, null);
    // Seed only the release checkpoint for this guard test. No invented heights.
    const { genesisHash, height, hash } = release;
    const block = advanceStart({ chain: { genesisHash }, checkpoint: { height, hash } }, [{ number: height, hash }]);
    w.db.prepare('INSERT INTO checked_blocks VALUES (?, ?, ?, ?, ?)').run(genesisHash, height, hash, time, JSON.stringify(block));
  } finally { w.close(); }
  await checkDate({ directory, listing, jobId, answer, until: time + 60_000 }, release.height);
});
