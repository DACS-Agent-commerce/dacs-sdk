import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import '../../packages/dacs-seller/test/helpers/kit-guard-fixture.mjs';
import { recordCalls } from '../../packages/dacs-seller/test/helpers/cli-start-hooks.mjs';

register('./whole-purchase-mode.mjs', import.meta.url);
register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete' } });
const { PROVEN_NETWORK_RELEASE } = await import('./proven-chain.mjs');
const target = '/src/dacs/two-sided-host.mjs';
const bindings = recordCalls({ target, from: '/src/cli/testnet-capabilities.mjs', name: 'bindSellerProvider' });
const hosts = recordCalls({ target, from: '/src/host.mjs', name: 'wireTwoSidedHost' });
const decisionPorts = recordCalls({ target: '/src/dacs/buyer-credential-read.mjs', from: target, name: 'buyerDecisionPorts' });
const directedVets = recordCalls({ target: '/src/dacs/seller-directed-vet.mjs', from: '/src/dacs/two-sided-parts.mjs', name: 'createSellerDirectedVet' });
const { callbackSink, fixtureIdentity, hostStarts, runStart, runStartOver, startEvidence } =
  await import('../../packages/dacs-seller/test/helpers/cli-start-run.mjs');
const { newDataDirectory, purchaseWorld } = await import('../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs');
const { walletSessionCalls } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
const { writeConfig } = await import('../../packages/dacs-seller/test/helpers/listing-publish-world.mjs');
const { createSellerCapabilityFactory } = await import('../../packages/dacs-seller/src/cli/seller-composition.mjs');
const { parseSellerConfig, sellerApprovalFromConfig, SELLER_SESSION_KEY_FILE } = await import('../../packages/dacs-seller/src/cli/config.mjs');

const { main } = await import('../../packages/dacs-seller/src/cli/main.mjs');
const { canonicalize, expectedEvaluations, identityBundleHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { inCodeSessionRegistry } = await import('../../packages/dacs-seller/test/helpers/session-registry-fixture.mjs');
const { buyer } = await import('../../packages/dacs-seller/test/helpers/protocol-fixture.mjs');
const { createOwnListStore } = await import('../../packages/dacs-seller/src/dacs/own-list-store.mjs');

const bounds = { clockUncertaintyMs: 17, maxFutureSkewMs: 21 };
for (const [field, code] of [['clockUncertaintyMs', 'two_sided_clock_bound_missing'], ['maxFutureSkewMs', 'two_sided_future_skew_missing']]) {
  test(field + ' must be a nonnegative safe whole number before the seller opens anything', async t => {
    const { dataDirectory, config } = await newDataDirectory(t, value => ({ ...value, ...bounds }));
    const starts = hostStarts.length, wallets = walletSessionCalls().length, loads = startEvidence.loads.length;
    const failure = { code, field };
    // A read of the deliberately absent session key would give a different refusal.
    config.delegatedSessions = { encryptionKeyPath: join(dataDirectory, SELLER_SESSION_KEY_FILE) };
    for (const token of [undefined, 'null', 'true', '"3"', '{}', '[]', '-1', '0.5', '9007199254740992', '1e500',
      '1.00000000000000001', '1e-500', '9007199254740990.9']) {
      const raw = JSON.stringify({ ...config, [field]: token === undefined ? undefined : 'TOKEN' });
      writeFileSync(join(dataDirectory, 'seller.json'), raw.replace('"TOKEN"', () => token));
      await assert.rejects(runStart({ dataDirectory, identity: fixtureIdentity, stdout: callbackSink() }), failure, String(token));
    }
    const stderr = callbackSink();
    assert.equal(await main(['start', '--data-dir', dataDirectory], { identity: fixtureIdentity, stderr, stdout: callbackSink() }), 1);
    assert.deepEqual(JSON.parse(stderr.text), failure);
    assert.equal(startEvidence.loads.length, loads);
    assert.equal(hostStarts.length, starts);
    assert.equal(walletSessionCalls().length, wallets);
    // The factory can also be constructed directly, before a lease is available.
    const parsed = parseSellerConfig(Buffer.from(JSON.stringify(config)));
    const factory = value => createSellerCapabilityFactory({ ...parsed, sellerApproval: sellerApprovalFromConfig(parsed), [field]: value },
      { now: Date.now, enrollmentSourceFactory() {} });
    for (const value of [undefined, null, false, '3', -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => factory(value), failure);
    }
    for (const value of [0, Number.MAX_SAFE_INTEGER]) assert.equal(typeof factory(value), 'function');
  });
}

test('clock values outside the approved policy are refused in one sentence before the seller opens anything', async t => {
  const { dataDirectory, config } = await newDataDirectory(t, value => ({ ...value, ...bounds }));
  const starts = hostStarts.length, wallets = walletSessionCalls().length, loads = startEvidence.loads.length;
  for (const [field, value, sentence] of [
    ['clockUncertaintyMs', 18, 'The setting clockUncertaintyMs is larger than the clock error in the approved policy.\n'],
    ['maxFutureSkewMs', 20, 'The approved policy and this seller have different values for maxFutureSkewMs.\n'],
    ['maxFutureSkewMs', 22, 'The approved policy and this seller have different values for maxFutureSkewMs.\n'],
  ]) {
    writeConfig(dataDirectory, { ...config, [field]: value });
    await assert.rejects(runStart({ dataDirectory, identity: fixtureIdentity, stdout: callbackSink() }), { code: 'two_sided_policy_value_differs', part: field });
    const stderr = callbackSink();
    assert.equal(await main(['start', '--data-dir', dataDirectory], { identity: fixtureIdentity, stderr, stdout: callbackSink() }), 1);
    assert.equal(stderr.text, sentence);
  }
  assert.deepEqual([hostStarts.length, walletSessionCalls().length, startEvidence.loads.length], [starts, wallets, loads]);
});

// Stop between durable admission and the first wire attempt. Use the host's challenge
// ledger and acceptance transaction so the open job owns a real purchase allocation.
async function openJob({ run, inputs }) {
  const { db, store, seller, profile, agent, admission } = inputs;
  const jobId = run.started.buyer.newJobId(), listingPin = run.host.listingPin;
  const now = Date.now(), challengeScopeHash = sha256Hex('clock test challenge');
  createOwnListStore({ db }).add(buyer.claim, now);
  const { sessionNonce } = store.challenges.issue({ jobId, buyer: buyer.claim }, challengeScopeHash);
  const base = { bundleVersion: '1', presentedBy: buyer.claim, presentedAt: now - 1000, sessionNonce, claims: [{ ref: buyer.claim }] };
  const buyerBundleHash = identityBundleHash(base);
  const signature = buyer.signBytes(Buffer.from('dacs-bundle-presentation:v1:' + buyerBundleHash)).toString('base64url');
  const bundle = { ...base, presentation: { kind: 'per-claim', signatures: [{ ref: buyer.claim, signature }] } };
  const buyerBundleText = canonicalize(bundle), presentationHash = sha256Hex(buyerBundleText);
  const attempt = store.challenges.attempt({ path: 'context', nonce: sessionNonce, jobId, buyer: buyer.claim, challengeScopeHash, presentationHash });
  const admitted = await agent.admitSessionPresentation({ jobId, bundle, nonce: sessionNonce });
  await admission().begin({ jobId, buyer: buyer.claim, seller, listingPin, purchaseProfile: profile, sellerBundlePresentedBy: seller,
    contextScopeHash: sha256Hex('clock test scope'), delegationExpiresAt: null, nonce: sessionNonce, presentationHash, owner: attempt.owner,
    accepted: { buyerBundleText, buyerBundleHash, admission: admitted,
      firstAdmission: { challengeExpiresAt: store.challenges.retained(sessionNonce).expiresAt, generatedAt: now, checkedAt: now } } });
  // A missing decision is an interrupted job, which recovery must compensate.
  // Save the request with its admission, then the unsigned pass through the host's own check, as a running seller does.
  const saved = Buffer.from(canonicalize({ TEST: jobId }));
  db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)').run(jobId, saved, sha256Hex(saved.toString()),
    bindings.at(-1).args[1].policyDigest, canonicalize(hosts.at(-1).result.buyerAdmission.admitted(jobId, buyer.claim, now)), now);
  const session = { job: jobId, parties: { buyer: buyer.claim, seller }, profile: sha256Hex('profile'), chain: profile.chainIdentity };
  const requirements = { buyerAboutSeller: { requirementVersion: '1', required: [] }, sellerAboutBuyer: inputs.listing.buyerRequirement };
  const evaluation = expectedEvaluations(session, requirements).evaluations.sellerAboutBuyer;
  const { row } = await directedVets.at(-1).result.decide({ session, requirements, registry: await inCodeSessionRegistry(jobId),
    presented: { for: evaluation, challenge: challengeScopeHash, bundle } }, ({ requirementHash }) => decisionPorts.at(-1).result.credentials.save({
    checkedBy: seller, requirementHash, answer: { read: { jobId, bundleHash: buyerBundleHash, judgedAt: now, credentials: [], notGiven: [] },
      keep: [], drop: [], reused: [] } }));
  assert.equal(row.body.overallDecision, 'pass');
  assert.equal(row.signature, null);
  return jobId;
}

test('real two-sided starts read the operator clock afresh and preserve a live unpaid order until an explicit abort', async t => {
  const world = await purchaseWorld(t, { config: value => ({ ...value, ...bounds }) });
  async function start(expected) {
    const run = await runStartOver(t, world);
    if (!run.host) throw (await run.outcome).error;
    const { args: [context, { recordProof }] } = bindings.at(-1);
    const { args: [inputs], result } = hosts.at(-1);
    assert.equal(inputs.context, context);
    assert.ok(result);
    assert.deepEqual(recordProof.clock(), { evaluatedAtMs: Date.now(), clockUncertaintyMs: expected.clockUncertaintyMs });
    assert.equal(recordProof.maxFutureSkewMs, expected.maxFutureSkewMs);
    assert.equal(recordProof.finalResultFrom, PROVEN_NETWORK_RELEASE.finalResultFrom);
    return { run, inputs };
  }
  const first = await start(bounds);
  world.wall.offsetMs++;
  assert.equal(bindings.at(-1).args[1].recordProof.clock().evaluatedAtMs, Date.now());
  const job = await openJob(first);
  const snapshot = ({ inputs }, id = job) => ({
    row: inputs.admission().admissionRecord(id),
    allocation: inputs.db.prepare('SELECT * FROM kit_allocations WHERE jobId = ?').get(id),
    broadcasts: world.node.broadcasts.length,
  });
  const open = snapshot(first);
  assert.equal(open.row.state, 'admitted');
  assert.equal(open.allocation.state, 'live');
  assert.deepEqual(await first.run.stop(), { error: null });
  const second = await start(bounds);
  assert.deepEqual(snapshot(second), open);
  assert.deepEqual(await second.run.stop(), { error: null });
  const changed = { clockUncertaintyMs: 0, maxFutureSkewMs: bounds.maxFutureSkewMs };
  writeConfig(world.dataDirectory, { ...world.config, ...changed });
  const third = await start(changed);
  assert.deepEqual(snapshot(third), open);
  // An explicit operator abort with evidence of no effects ends this job.
  await third.inputs.admission().compensate(job, 'd');
  assert.equal(snapshot(third).row.state, 'aborted');
  assert.equal(snapshot(third).allocation.state, 'released');
  assert.equal(snapshot(third).broadcasts, open.broadcasts);
  // The restarted fixture buyer repeats its first job ID before issuing a fresh one.
  await assert.rejects(openJob(third), { code: 'context_job_closed' });
  const next = await openJob(third);
  assert.notEqual(next, job);
  assert.equal(snapshot(third, next).row.state, 'admitted');
  assert.equal(snapshot(third, next).allocation.state, 'live');
  await third.inputs.admission().compensate(next, 'd');
  assert.equal(snapshot(third, next).row.state, 'aborted');
  assert.equal(snapshot(third, next).allocation.state, 'released');
  assert.equal(snapshot(third).allocation.state, 'released');
  assert.equal(snapshot(third).broadcasts, open.broadcasts);
  assert.deepEqual(await third.run.stop(), { error: null });
});
