// Deliverable size and schema checks before commitment, operator diagnostics for committed orders,
// signing-bytes binding, agreement-mismatch diagnostics, and schema-unavailable classification.
import './helpers/signature-commitment-host.mjs';
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';
import { withCommitmentOnSignature } from './helpers/signature-commitment-host.mjs';
installFactoryStandIns();

const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { hostBuyer } = await import('./helpers/host-context-client.mjs');
const { wireBuyer } = await import('./helpers/wire-buyer.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { proposalAdmissionFixture } = await import('./helpers/proposal-admission-fixture.mjs');
const { buyer, JOB, NOW } = await import('./helpers/protocol-fixture.mjs');
const { FIXTURE_MNEMONIC, T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { completeConfig } = await import('./helpers/listing-publish-world.mjs');
const { deriveWalletIdentity } = await import('../src/cli/node-identity.mjs');
const { resolveServiceReportSize } = await import('../src/cli/service-producer.mjs');
const { deliverableAddress, finalityCommitmentAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { deadRefusedCreate, provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { railSteward } = await import('./helpers/rail-authority-fixture.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const sellerAgentMod = await import('../src/dacs/seller-agent.mjs');

const { claim: SELLER_CLAIM } = await deriveWalletIdentity(FIXTURE_MNEMONIC);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commit-report-size-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureDiagnosticLines(t) {
  const lines = [];
  const { write } = fs;
  t.mock.method(fs, 'write', (fd, ...rest) => {
    if (fd !== 2) return write.call(fs, fd, ...rest);
    const [line, done] = rest;
    lines.push(String(line));
    if (typeof done === 'function') setImmediate(done);
  });
  return lines;
}

function broadcastsAt(world, logicalAddress) {
  return world.node.broadcasts.filter((tx) => tx.content?.data?.[1]?.metadata?.logicalAddress === logicalAddress);
}

const protocolSignatures = (f) => f.signed.filter((text) => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length;

// Longer than an open order's report check waits before it starts, and the time one check stands for later requests.
const AFTER_OPEN_CHECK_MS = 2_500, OPEN_CHECK_EVERY_MS = 5 * 60_000;

async function waitForDiagnostic(lines, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (lines.some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createSwitchableModule(dir) {
  const statePath = join(dir, 'mode.json');
  const modulePath = join(dir, 'switchable-service.mjs');
  writeFileSync(statePath, JSON.stringify({ badJobs: [], text: 'normal-report-body' }));
  writeFileSync(
    modulePath,
    `import { readFileSync } from 'node:fs';\n` +
      `export default ({ agreement }) => {\n` +
      `  const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));\n` +
      `  if (state.badJobs.includes(agreement.jobId)) {\n` +
      `    if (state.throwSecret) throw new Error(state.throwSecret);\n` +
      `    return state.badText ?? 'normal-report-body-longer-size';\n` +
      `  }\n` +
      `  return state.text;\n` +
      `};\n`,
  );
  return {
    modulePath,
    setState(next) {
      writeFileSync(statePath, JSON.stringify({ badJobs: [], text: 'normal-report-body', ...next }));
    },
  };
}

async function createWireHttpClient(world, started) {
  let active = started;
  const clock = () => T0 + world.wall.offsetMs;
  const host = { url: active.host.url, listingPin: active.host.listingPin };
  const http = await hostBuyer(host, world.listing, { buyer, seller: world.signer, clock });
  const evidence = new Map();
  const wire = await wireBuyer({
    buyer: { claim: buyer.claim, sign: buyer.signBytes },
    seller: { claim: world.signer.claim, sign: world.signer.signBytes },
    listingPin: host.listingPin,
    clock,
    publicEndpoint: world.listing.seller.publicEndpoint,
    readCommitmentReceipt: Object.assign(
      (...args) => active.walletSession.readCommitmentReceipt(...args),
      { chainIdentity: active.walletSession.readCommitmentReceipt.chainIdentity },
    ),
    evidenceFor: async (path, jobId) => (path === PATHS.payments ? evidence.get(jobId) : {}),
  });
  return {
    moveTo(nextStarted) {
      active = nextStarted;
      host.url = nextStarted.host.url;
    },
    async postCommit(job) {
      const signed = await wire.signRequest(
        PATHS.commitments,
        { jobId: job.jobId, signedProjection: job.signedProjection },
        { jobId: job.jobId, agreementHash: job.agreementHash },
      );
      return http.post(PATHS.commitments, signed);
    },
    async postCommitOnSignature(job) {
      const signed = await wire.signRequest(
        PATHS.commitmentSignature,
        { jobId: job.jobId, agreement: job.agreement, signedProjection: job.signedProjection },
        { jobId: job.jobId, agreementHash: job.agreementHash },
      );
      return http.post(PATHS.commitmentSignature, signed);
    },
    async postPayment(job, { txHash = null } = {}) {
      const logicalAddress = finalityCommitmentAddress(job.jobId);
      const read = await active.walletSession.artifactAnchor.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' });
      if (read.status !== 'present') throw new Error(`TEST commitment does not read back: ${read.status}`);
      const created = world.node.broadcasts.find((tx) => tx.content?.data?.[1]?.metadata?.logicalAddress === logicalAddress);
      const anchorTxRef = { kind: 'demos', txHash: created.hash, blockNumber: Number(read.receipt.blockRef.height) };
      evidence.set(job.jobId, {
        commitment: Buffer.from(JSON.stringify({ record: read.artifact, nativeAddress: read.receipt.nativeAddress, anchorTxRef, anchorReceipt: read.receipt })),
        agreement: Buffer.from(JSON.stringify(job.agreement)),
        signedListing: Buffer.from(JSON.stringify(world.listing)),
      });
      const finalizedAt = read.receipt.blockRef.timestamp;
      const [payout] = job.agreement.terms.payoutBindings;
      job.txHash = txHash ?? world.transfers.include({
        payee: payout.payeeAddress,
        amountOs: job.amountOs,
        includedAt: Math.max(T0, Math.ceil(finalizedAt / 1000) * 1000),
      });
      const signed = await wire.signRequest(
        PATHS.payments,
        { jobId: job.jobId, txHash: job.txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE },
        { jobId: job.jobId, agreementHash: job.agreementHash },
      );
      return http.post(PATHS.payments, signed);
    },
  };
}

const withStableRail = (railAuthority) => ({
  afterFactory: (caps) => {
    const orig = caps.afterFinalize;
    caps.afterFinalize = async (...args) => ({ ...(await orig(...args)), railAuthority });
  },
});

test('ordinary commitment after restart with differing module size is refused before signing or writing, and succeeds once corrected', async (t) => {
  const dir = tempDir(t);
  const mod = createSwitchableModule(dir);
  const lines = captureDiagnosticLines(t);
  const size = await resolveServiceReportSize(
    { ...completeConfig('/x'), service: { kind: 'text-module', modulePath: mod.modulePath } },
    SELLER_CLAIM,
    1,
  );
  const withRail = withStableRail(railSteward().railAuthority());
  const world = await purchaseWorld(t, {
    keepChain: true,
    config: (config) => ({ ...config, service: { kind: 'text-module', modulePath: mod.modulePath, expectedSizeBytes: size } }),
  });
  const started = await world.start(withRail);
  const job = await started.buyer.agree(started.buyer.newJobId());

  // Restart with the module producing a different size for this job.
  mod.setState({ badJobs: [job.jobId], badText: 'normal-report-body-extra-bytes' });
  await started.close();
  const started2 = await world.start(withRail);
  const client = await createWireHttpClient(world, started2);

  const broadcastsBefore = world.node.broadcasts.length;
  const refused = await client.postCommit(job);
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'deliverable_unavailable');
  assert.ok(!refused.text.includes('normal-report-body-extra-bytes'), 'no module text in buyer refusal');
  assert.equal(world.node.broadcasts.length, broadcastsBefore, 'no commitment broadcast on refusal');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, 0);
  assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 0);
  await assert.rejects(client.postPayment(job), /commitment does not read back/);
  assert.ok(
    lines.some((line) => line.includes('"code":"deliverable_unavailable"') && line.includes(`"jobId":"${job.jobId}"`) && line.includes('"detail":"size-mismatch"')),
    `expected size-mismatch diagnostic in ${JSON.stringify(lines)}`,
  );

  // Correct the module and restart: the same job commits, is paid, and delivers exactly once.
  mod.setState({ badJobs: [] });
  await started2.close();
  const started3 = await world.start(withRail);
  client.moveTo(started3);

  const committed = await client.postCommit(job);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(committed.body.status, 'committed');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, 1);

  const paid = await client.postPayment(job);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 1);
});

test('early commitment on signature after restart with differing module size is refused without reserving the buyer early slot, and succeeds once corrected', async (t) => {
  withCommitmentOnSignature(t);
  const dir = tempDir(t);
  const mod = createSwitchableModule(dir);
  const size = await resolveServiceReportSize(
    { ...completeConfig('/x'), service: { kind: 'text-module', modulePath: mod.modulePath } },
    SELLER_CLAIM,
    1,
  );
  const withRail = withStableRail(railSteward().railAuthority());
  const world = await purchaseWorld(t, {
    keepChain: true,
    config: (config) => ({ ...config, service: { kind: 'text-module', modulePath: mod.modulePath, expectedSizeBytes: size } }),
  });
  const started = await world.start(withRail);
  const job1 = await started.buyer.agree(started.buyer.newJobId());
  const job2 = await started.buyer.agree(started.buyer.newJobId());

  // Restart with a differing module size only for job1.
  mod.setState({ badJobs: [job1.jobId], badText: 'shorter' });
  await started.close();
  const started2 = await world.start(withRail);
  const client = await createWireHttpClient(world, started2);

  const broadcastsBefore = world.node.broadcasts.length;
  const refused = await client.postCommitOnSignature(job1);
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error, 'deliverable_unavailable');
  assert.ok(!refused.text.includes('shorter'), 'no module text in buyer refusal');
  assert.equal(world.node.broadcasts.length, broadcastsBefore, 'no commitment broadcast on early refusal');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job1.jobId)).length, 0);

  // No reservation of the buyer's early slot stays behind: job2 by the same buyer can claim it.
  const job2Early = await client.postCommitOnSignature(job2);
  assert.equal(job2Early.status, 200, `expected early slot free for job2, got: ${JSON.stringify(job2Early.body)}`);
  assert.equal(job2Early.body.status, 'commitment-held');
  const job2Committed = await client.postCommit(job2);
  assert.equal(job2Committed.status, 200, JSON.stringify(job2Committed.body));

  // Correct the module and restart: job1 commits early, commits ordinarily, is paid, and delivers once.
  mod.setState({ badJobs: [] });
  await started2.close();
  const started3 = await world.start(withRail);
  client.moveTo(started3);

  const job1Early = await client.postCommitOnSignature(job1);
  assert.equal(job1Early.status, 200, JSON.stringify(job1Early.body));
  assert.equal(job1Early.body.status, 'commitment-held');
  const job1Committed = await client.postCommit(job1);
  assert.equal(job1Committed.status, 200, JSON.stringify(job1Committed.body));
  assert.equal(job1Committed.body.status, 'committed');
  const paid = await client.postPayment(job1);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(broadcastsAt(world, deliverableAddress(job1.jobId)).length, 1);
});

test('already committed job after restart with differing module size keeps byte-identical answer, logs operator diagnostic once, accepts payment, and delivers once after correction', async (t) => {
  const dir = tempDir(t);
  const mod = createSwitchableModule(dir);
  const lines = captureDiagnosticLines(t);
  const size = await resolveServiceReportSize(
    { ...completeConfig('/x'), service: { kind: 'text-module', modulePath: mod.modulePath } },
    SELLER_CLAIM,
    1,
  );
  const withRail = withStableRail(railSteward().railAuthority());
  const world = await purchaseWorld(t, {
    keepChain: true,
    config: (config) => ({ ...config, service: { kind: 'text-module', modulePath: mod.modulePath, expectedSizeBytes: size } }),
  });
  const started = await world.start(withRail);
  const client = await createWireHttpClient(world, started);
  const job = await started.buyer.agree(started.buyer.newJobId());
  const firstCommit = await client.postCommit(job);
  assert.equal(firstCommit.status, 200, JSON.stringify(firstCommit.body));
  assert.equal(firstCommit.body.status, 'committed');

  // Switch module to produce a differing size for this committed job, then restart.
  mod.setState({ badJobs: [job.jobId], badText: 'normal-report-body-shifted' });
  await started.close();
  const started2 = await world.start(withRail);
  client.moveTo(started2);
  lines.length = 0;

  // Repeated commitment requests after restart return byte-for-byte identical commitment answers.
  const afterRestart1 = await client.postCommit(job);
  assert.equal(afterRestart1.status, 200, JSON.stringify(afterRestart1.body));
  assert.equal(afterRestart1.text, firstCommit.text, 'first readback after restart is byte-for-byte identical');
  const afterRestart2 = await client.postCommit(job);
  assert.equal(afterRestart2.status, 200, JSON.stringify(afterRestart2.body));
  assert.equal(afterRestart2.text, firstCommit.text, 'second readback after restart is byte-for-byte identical');
  const afterRestart3 = await client.postCommit(job);
  assert.equal(afterRestart3.status, 200, JSON.stringify(afterRestart3.body));
  assert.equal(afterRestart3.text, firstCommit.text, 'third readback after restart is byte-for-byte identical');

  await waitForDiagnostic(
    lines,
    (line) => line.includes(`"jobId":"${job.jobId}"`) && line.includes('"detail":"size-mismatch"'),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const jobDiagnostics = lines.filter(
    (line) => line.startsWith('seller-deliverable:') && line.includes(`"jobId":"${job.jobId}"`) && line.includes('"detail":"size-mismatch"'),
  );
  assert.equal(jobDiagnostics.length, 1, `operator diagnostic must appear once per state, got: ${JSON.stringify(jobDiagnostics)}`);
  assert.match(jobDiagnostics[0], /restore-published-service/);
  assert.match(jobDiagnostics[0], new RegExp(`"declaredBytes":${size}`));
  assert.match(jobDiagnostics[0], /"measuredBytes":\d+/);

  // Payment is accepted even while the module is still broken (delivery holds until corrected).
  const paidWhileBroken = await client.postPayment(job);
  assert.equal(paidWhileBroken.status, 200, JSON.stringify(paidWhileBroken.body));
  assert.equal(paidWhileBroken.body.status, 'payment-evidenced');
  assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 0);
  const openOrderLines = () => lines.filter((line) => line.startsWith('seller-deliverable: open order') && line.includes(`"jobId":"${job.jobId}"`));
  assert.equal(openOrderLines().length, 1, 'the held delivery finds the same problem, which is not reported again');

  // After another restart, no commitment is asked for: the held delivery itself tells the operator, once.
  await started2.close();
  const startedHeld = await world.start(withRail);
  client.moveTo(startedHeld);
  lines.length = 0;
  for (let claim = 0; claim < 2; claim += 1) {
    const held = await client.postPayment(job, { txHash: job.txHash });
    assert.equal(held.body.delivery?.status, 'held', JSON.stringify(held.body));
  }
  await waitForDiagnostic(lines, () => openOrderLines().length > 0);
  await new Promise((resolve) => setTimeout(resolve, AFTER_OPEN_CHECK_MS));
  assert.equal(openOrderLines().length, 1);
  assert.match(openOrderLines()[0], /"detail":"size-mismatch"/);
  assert.match(openOrderLines()[0], /restore-published-service/);

  // Correct the module, restart, and retry payment claim: delivers exactly one Deliverable.
  mod.setState({ badJobs: [] });
  await startedHeld.close();
  const started3 = await world.start(withRail);
  client.moveTo(started3);

  const paidAfterFix = await client.postPayment(job, { txHash: job.txHash });
  assert.equal(paidAfterFix.status, 200, JSON.stringify(paidAfterFix.body));
  assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 1);

  // Once the report is sent, a module that answers differently is no longer reported for this job.
  mod.setState({ badJobs: [job.jobId], badText: 'normal-report-body-shifted' });
  await started3.close();
  const started4 = await world.start(withRail);
  client.moveTo(started4);
  lines.length = 0;
  const afterDelivery = await client.postCommit(job);
  assert.equal(afterDelivery.status, 200, JSON.stringify(afterDelivery.body));
  await new Promise((resolve) => setTimeout(resolve, AFTER_OPEN_CHECK_MS));
  assert.deepEqual(lines.filter((line) => line.startsWith('seller-deliverable:')), []);
});

test('a paid delivery held by a module that fails or returns an unusable report tells the operator once, also after a restart, and delivers once after the correction', async (t) => {
  const lines = captureDiagnosticLines(t);
  const mod = createSwitchableModule(tempDir(t));
  const service = { kind: 'text-module', modulePath: mod.modulePath };
  const size = await resolveServiceReportSize({ ...completeConfig('/x'), service }, SELLER_CLAIM, 1);
  const withRail = withStableRail(railSteward().railAuthority());
  const world = await purchaseWorld(t, { keepChain: true, config: (config) => ({ ...config, service: { ...service, expectedSizeBytes: size } }) });
  let started = await world.start(withRail);
  const client = await createWireHttpClient(world, started);
  const cases = [
    ['throws', { throwSecret: 'TEST module text' }, 'producer-failed', false],
    ['too large', { badText: 'x'.repeat(17_000) }, 'report-invalid', false],
    ['empty', { badText: '' }, 'report-invalid', false],
    ['throws after a restart', { throwSecret: 'TEST module text' }, 'producer-failed', true],
  ];
  for (const [label, state, detail, restart] of cases) {
    const job = await started.buyer.agree(started.buyer.newJobId());
    assert.equal((await client.postCommit(job)).body.status, 'committed', label);
    mod.setState({ badJobs: [job.jobId], ...state });
    if (restart) {
      await started.close();
      started = await world.start(withRail);
      client.moveTo(started);
    }
    lines.length = 0;
    const toOperator = () => lines.filter((line) => line.startsWith('seller-deliverable:') && line.includes(`"jobId":"${job.jobId}"`));
    for (let claim = 0; claim < 2; claim += 1) {
      const held = await client.postPayment(job, claim === 0 ? {} : { txHash: job.txHash });
      assert.equal(held.body.delivery?.status, 'held', `${label}: ${JSON.stringify(held.body)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(toOperator().length, 1, `${label}: ${JSON.stringify(toOperator())}`);
    assert.match(toOperator()[0], new RegExp(`open order deliverable check failed.*"detail":"${detail}"`), label);
    assert.ok(!toOperator()[0].includes('TEST module text'), 'the module\'s own text is not logged');
    mod.setState({});
    const done = await client.postPayment(job, { txHash: job.txHash });
    assert.equal(done.status, 200, `${label}: ${JSON.stringify(done.body)}`);
    assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 1, label);
  }
});

test('a first commitment whose deliverable check ends after the Agreement deadline is refused and leaves no commitment work', async (t) => {
  const f = await commitmentFixture(t);
  let onVerify = () => {};
  f.config.deliverySchemaVerifier = { schemaUrl: f.listing.offering.deliverable.schemaUrl, verify: () => { onVerify(); return { disposition: 'valid' }; } };
  const { agent, agreement } = await f.prepare();
  let verified = 0;
  onVerify = () => { verified += 1; f.advance(agreement.terms.deadline - NOW); };
  const signaturesBefore = protocolSignatures(f);
  await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'agreement_deadline_passed' && error.status === 409);
  assert.equal(verified, 1);
  assert.equal(agent.retainsCommitmentWork(JOB), false);
  assert.equal(protocolSignatures(f), signaturesBefore);
  assert.equal(f.local.writes.length, 0);
});

test('repeated requests for an open order check its report after the answer and at most once in five minutes', async (t) => {
  const f = await commitmentFixture(t);
  let calls = 0;
  const origProducer = f.config.deliverableProducer;
  f.config.deliverableProducer = (input) => { calls += 1; return origProducer(input); };
  const { agent } = await f.prepare();
  await agent.commit({ jobId: JOB });
  agent.close();
  const reopened = await f.open();
  const settled = () => new Promise((resolve) => setTimeout(resolve, AFTER_OPEN_CHECK_MS));
  calls = 0;
  for (let request = 0; request < 3; request += 1) await reopened.commit({ jobId: JOB });
  assert.equal(calls, 0, 'no answer waits for the module');
  await settled();
  assert.equal(calls, 1, 'three requests share one check');
  await reopened.commit({ jobId: JOB });
  await settled();
  assert.equal(calls, 1, 'a later request within five minutes starts none');
  f.advance(OPEN_CHECK_EVERY_MS);
  await reopened.commit({ jobId: JOB });
  await settled();
  assert.equal(calls, 2);
  reopened.close();
});

test('a commitment CREATE asked for with an unknown outcome stays readback-only and is not refused by the deliverable check', async (t) => {
  const lines = captureDiagnosticLines(t);
  let publishCalls = 0;
  let producerExtra = null;
  let readMode = 'unknown';
  const f = await commitmentFixture(t);
  const origProducer = f.config.deliverableProducer;
  f.config.deliverableProducer = (input) => {
    const report = origProducer(input);
    return producerExtra !== null ? { ...report, extra: producerExtra } : report;
  };
  const origRead = f.native.readRetained;
  f.native.readRetained = async (query) => {
    if (readMode === 'unknown') return { status: 'absent' };
    return origRead(query);
  };
  f.native.publish = async () => {
    publishCalls++;
    throw new Error('TEST commitment broadcast outcome unknown');
  };

  const { agent } = await f.prepare();
  await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'commitment_failed');
  assert.equal(publishCalls, 1);
  agent.close();

  // Restart with a differing module size while outcome remains unknown.
  producerExtra = 'extra-unknown-outcome';
  lines.length = 0;
  const reopened = await f.open();
  const sigsBefore = protocolSignatures(f);
  await assert.rejects(
    reopened.commit({ jobId: JOB }),
    (error) => error.code === 'commitment_failed' && error.code !== 'deliverable_unavailable',
  );
  await assert.rejects(
    reopened.commit({ jobId: JOB }),
    (error) => error.code === 'commitment_failed' && error.code !== 'deliverable_unavailable',
  );
  assert.equal(protocolSignatures(f), sigsBefore, 'no new signature while outcome is unknown');
  assert.equal(publishCalls, 1, 'no second publish while outcome is unknown');

  await waitForDiagnostic(lines, (line) => line.includes(`"jobId":"${JOB}"`) && line.includes('"detail":"size-mismatch"'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const emitted = lines.filter((line) => line.startsWith('seller-deliverable:') && line.includes(`"jobId":"${JOB}"`));
  assert.equal(emitted.length, 1, `expected one operator diagnostic for unknown outcome, got ${JSON.stringify(emitted)}`);

  // A different measured size is a new state and emits once more at the next check, not on repeats.
  f.advance(OPEN_CHECK_EVERY_MS);
  producerExtra = 'extra-unknown-outcome-changed-length';
  await assert.rejects(reopened.commit({ jobId: JOB }), (error) => error.code === 'commitment_failed');
  await assert.rejects(reopened.commit({ jobId: JOB }), (error) => error.code === 'commitment_failed');
  await waitForDiagnostic(lines, () => lines.filter((line) => line.startsWith('seller-deliverable:') && line.includes(`"jobId":"${JOB}"`)).length >= 2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const afterChange = lines.filter((line) => line.startsWith('seller-deliverable:') && line.includes(`"jobId":"${JOB}"`));
  assert.equal(afterChange.length, 2, `expected one additional diagnostic for the new state, got ${JSON.stringify(afterChange)}`);
  reopened.close();
});

test('a commitment retry with proof that nothing was signed is refused while module size differs and succeeds once corrected', async (t) => {
  for (const mode of ['proven-unsigned', 'dead-refused-create']) {
    let publishCalls = 0;
    let failFirstPublish = true;
    let producerBroken = false;
    const f = await commitmentFixture(t);
    const origProducer = f.config.deliverableProducer;
    f.config.deliverableProducer = (input) => {
      const report = origProducer(input);
      return producerBroken ? { ...report, extra: 'extra-retry-size' } : report;
    };
    const origPublish = f.native.publish;
    const origRead = f.native.readRetained;
    f.native.readRetained = async (query) => {
      const row = await origRead(query);
      if (row.status === 'present') return row;
      if (mode === 'dead-refused-create') {
        return deadRefusedCreate({ status: 'rejected', reason: 'TEST refused create nonce passed' });
      }
      return provenUnsignedAbsence({ status: 'absent', reason: 'TEST no signed CREATE' });
    };
    f.native.publish = async (input) => {
      publishCalls++;
      if (failFirstPublish) {
        failFirstPublish = false;
        throw new Error('TEST stopped before signing CREATE');
      }
      return origPublish(input);
    };

    const { agent } = await f.prepare();
    await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'commitment_failed');
    assert.equal(publishCalls, 1);
    agent.close();

    // Retry with differing size: must be refused before any new signature or publish.
    producerBroken = true;
    const reopened = await f.open();
    const sigsBefore = protocolSignatures(f);
    await assert.rejects(
      reopened.commit({ jobId: JOB }),
      (error) => error.code === 'deliverable_unavailable' && error.status === 503 && error.detail === 'size-mismatch',
      `${mode}: retry must refuse deliverable_unavailable while size differs`,
    );
    assert.equal(protocolSignatures(f), sigsBefore, `${mode}: no commitment signature on refused retry`);
    assert.equal(publishCalls, 1, `${mode}: no commitment publish on refused retry`);

    // After correcting the module, the retry succeeds.
    producerBroken = false;
    const committed = await reopened.commit({ jobId: JOB });
    assert.equal(committed.status, 'committed', `${mode}: corrected retry commits`);
    assert.equal(publishCalls, 2);
    reopened.close();
  }
});

// A job whose commitment CREATE was signed and withheld before any broadcast, over an anchor that keeps it. `anchor.failedReads` is how
// many of the next reads of the withheld CREATEs fail, and `anchor.withheld` whether a good read lists the kept one; `resumeRetained`
// makes that read too, and sends the kept CREATE only when it lists it. `resume(wrongReport)` sends a commitment request that carries the
// one explicit resume of this world (`anchor.taken`: how often it was used), with a report of another size when `wrongReport`.
async function withheldCommitment(t) {
  const f = await commitmentFixture(t), anchor = { kept: null, withheld: true, failedReads: 0, sent: 0, taken: 0 };
  const { deliverableProducer } = f.config, { publish } = f.native;
  let wrong = false, agent = (await f.prepare()).agent;
  f.config.deliverableProducer = (input) => ({ ...deliverableProducer(input), ...(wrong ? { extra: 'extra-resume-size' } : {}) });
  f.native.withheldCreates = async () => {
    if (anchor.failedReads > 0) { anchor.failedReads -= 1; throw new Error('TEST the withheld CREATEs cannot be read'); }
    return anchor.withheld ? [{ logicalAddress: anchor.kept.logicalAddress, artifactKind: anchor.kept.artifactKind }] : [];
  };
  f.native.publish = async (input) => {
    assert.equal(anchor.kept, null, 'one commitment CREATE is signed');
    anchor.kept = input;
    throw new Error('TEST withheld before the broadcast');
  };
  f.native.resumeRetained = async ({ logicalAddress, currentAuthorization }) => {
    assert.equal(currentAuthorization(), true);
    const listed = (await f.native.withheldCreates()).some((candidate) => candidate.logicalAddress === logicalAddress);
    if (!listed) throw Object.assign(new Error('TEST the kept CREATE is not proven withheld'), { code: 'resume_not_eligible' });
    anchor.sent += 1;
    anchor.withheld = false;
    return publish(anchor.kept);
  };
  const admitResume = async () => { anchor.taken += 1; return Object.freeze({ jobId: JOB }); };
  const request = (options) => agent.commit({ jobId: JOB }, { transport: { path: PATHS.commitments, check() {} }, ...options });
  const reopen = async () => { agent.close(); agent = await f.open(); };
  await reopen();
  await assert.rejects(request(), (error) => error.code === 'seller_stopped' && error.cause === 'explicit_resume_required');
  const signatures = protocolSignatures(f);
  return { anchor, reopen, resume: (wrongReport) => { wrong = wrongReport; return request({ admitResume }); },
    assertUnsent: (taken) => assert.deepEqual([anchor.sent, anchor.taken, protocolSignatures(f)], [0, taken, signatures], `nothing was signed or sent, and the resume was used ${taken} times`),
    assertSentOnce: () => assert.deepEqual([anchor.sent, anchor.taken, protocolSignatures(f)], [1, 1, signatures], 'the resume was used once, and the kept CREATE was sent once and not signed again') };
}
const resumeRefusedForReport = (error) => error.code === 'seller_stopped' && error.status === 503 && error.cause === 'deliverable_unavailable'
  && error.message.startsWith('explicit_resume_refused: deliverable_unavailable: ');
// The operator lines of refused requests, and those of an open order's report, which the seller's own later check of it writes too.
const linesStarting = (lines, start) => lines.filter((line) => line.startsWith(start) && line.includes(`"jobId":"${JOB}"`));
const refusalLines = (lines) => linesStarting(lines, 'seller-deliverable: {'), openOrderLines = (lines) => linesStarting(lines, 'seller-deliverable: open order ');

test('a commitment resume is refused while the report is wrong and the withheld CREATEs cannot be read: nothing is signed or sent and the resume stays unused; once the report is right the same resume sends the kept CREATE once', async (t) => {
  const lines = captureDiagnosticLines(t), w = await withheldCommitment(t);
  w.anchor.failedReads = 1;
  await assert.rejects(w.resume(true), resumeRefusedForReport);
  assert.equal(w.anchor.failedReads, 0, 'the read failed once; the next one is good');
  w.assertUnsent(0);
  await waitForDiagnostic(lines, () => refusalLines(lines).length > 0);
  assert.equal(refusalLines(lines).length, 1, 'the operator is told of the refusal once');
  assert.match(refusalLines(lines)[0], /"detail":"size-mismatch"/);

  assert.equal((await w.resume(false)).status, 'committed');
  w.assertSentOnce();
  assert.equal((await w.resume(false)).status, 'committed');
  w.assertSentOnce();
});

test('a failed read of the withheld CREATEs refuses a commitment resume only together with a wrong report: with the right report the resume sends the kept CREATE once', async (t) => {
  const w = await withheldCommitment(t);
  w.anchor.failedReads = 1;
  await assert.rejects(w.resume(true), resumeRefusedForReport);
  w.assertUnsent(0);
  w.anchor.failedReads = 1;
  assert.equal((await w.resume(false)).status, 'committed');
  assert.equal(w.anchor.failedReads, 0, 'the read failed before the resume went on');
  w.assertSentOnce();
});

test('for a commitment CREATE that may have been sent, a wrong report refuses the resume while the read fails; a read that lists nothing withheld only tells the operator, and the resume goes on to the anchor, which sends nothing', async (t) => {
  const lines = captureDiagnosticLines(t), w = await withheldCommitment(t);
  w.anchor.withheld = false;
  w.anchor.failedReads = 1;
  await assert.rejects(w.resume(true), resumeRefusedForReport);
  w.assertUnsent(0);
  await assert.rejects(w.resume(true), (error) => error.code === 'resume_not_eligible');
  w.assertUnsent(1);
  await waitForDiagnostic(lines, () => openOrderLines(lines).length > 0);
  assert.equal(refusalLines(lines).length, 1, 'only the request whose read failed was refused for the report');
  assert.equal(openOrderLines(lines).length, 1, 'the operator is told of the open order\'s report once');
  assert.match(openOrderLines(lines)[0], /deliverable check failed; correct the service module.*"detail":"size-mismatch"/);
});

test('across restarts, a commitment resume stays refused and unused while the report is wrong and the withheld CREATEs cannot be read, and goes through once after the report is right', async (t) => {
  const w = await withheldCommitment(t);
  for (let start = 0; start < 2; start += 1) {
    w.anchor.failedReads = 1;
    await assert.rejects(w.resume(true), resumeRefusedForReport);
    w.assertUnsent(0);
    await w.reopen();
  }
  assert.equal((await w.resume(false)).status, 'committed');
  w.assertSentOnce();
  await w.reopen();
  assert.equal((await w.resume(false)).status, 'committed');
  w.assertSentOnce();
});

test('agreement hash or buyer signature mismatch refuses before signing and emits agreement-mismatch diagnostic', async (t) => {
  for (const kind of ['hash-mismatch', 'bad-buyer-signature']) {
    const lines = captureDiagnosticLines(t);
    const f = await proposalAdmissionFixture(t, { assembled: true });
    let producerCalls = 0;
    const origProducer = f.config.deliverableProducer;
    f.config.deliverableProducer = (input) => {
      producerCalls++;
      return origProducer(input);
    };
    const agent = await f.open();
    const request = await f.proposal(agent, JOB);

    if (kind === 'hash-mismatch') {
      const changed = structuredClone(f.contexts.get(JOB).input);
      changed.buyer.vetRecordRef.contentHash = 'f'.repeat(64);
      const altPlan = core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(changed));
      const altBuyer = await core.createFixedPriceAgreementSignatureContribution(altPlan, 'buyer', {
        party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes,
      });
      const mat = { proposalVersion: '1', plan: altPlan, buyerContribution: altBuyer };
      request.proposal = { ...mat, proposalHash: core.sha256Hex(core.canonicalize(mat)) };
      request.transportIdentity = {
        ...request.transportIdentity,
        planHash: altPlan.planHash,
        agreementHash: altPlan.agreementHash,
        proposalHash: request.proposal.proposalHash,
      };
    } else if (kind === 'bad-buyer-signature') {
      const badSig = Buffer.alloc(64, 0xaa).toString('base64url');
      const tampered = structuredClone(request.proposal.buyerContribution);
      tampered.signature.value = badSig;
      const mat = { proposalVersion: '1', plan: request.proposal.plan, buyerContribution: tampered };
      request.proposal = { ...mat, proposalHash: core.sha256Hex(core.canonicalize(mat)) };
      request.transportIdentity = { ...request.transportIdentity, proposalHash: request.proposal.proposalHash };
    }

    const sigsBefore = protocolSignatures(f);
    const answer = await agent.receiveProposal(request);
    assert.equal(answer.disposition, 'rejected', `${kind}: must refuse`);
    assert.equal(protocolSignatures(f), sigsBefore, `${kind}: zero signatures`);
    assert.equal(producerCalls, 0, `${kind}: producer not called on mismatch`);
    assert.equal(agent.durableSessions().length, 0, `${kind}: no durable session retained`);
    await waitForDiagnostic(lines, (line) => line.includes('"detail":"agreement-mismatch"'));
    assert.ok(
      lines.some((line) => line.includes('"code":"deliverable_unavailable"') && line.includes(`"jobId":"${JOB}"`) && line.includes('"detail":"agreement-mismatch"')),
      `${kind}: expected agreement-mismatch diagnostic, got ${JSON.stringify(lines)}`,
    );
    agent.close();
  }
});

test('first signature for unchecked bytes is refused by the signing guard while already-complete signatures replay without rechecking', async (t) => {
  // Unit check of the synchronous signing-bytes guard used by signUnderPin and commit.
  assert.equal(typeof sellerAgentMod.assertDeliverableChecked, 'function', 'signing guard helper is exported');
  const expected = 'a'.repeat(64);
  assert.throws(
    () => sellerAgentMod.assertDeliverableChecked(null, expected),
    (error) => error.code === 'deliverable_unavailable' && error.status === 503,
    'unchecked null hash is refused',
  );
  assert.throws(
    () => sellerAgentMod.assertDeliverableChecked('b'.repeat(64), expected),
    (error) => error.code === 'deliverable_unavailable' && error.status === 503,
    'mismatched hash is refused',
  );
  assert.doesNotThrow(() => sellerAgentMod.assertDeliverableChecked(expected, expected));

  // Integration check: an already-complete signature in durable state replays without calling the producer,
  // even when the producer is broken by then.
  const f = await proposalAdmissionFixture(t, { assembled: true });
  let producerBroken = false;
  let producerCalls = 0;
  const origProducer = f.config.deliverableProducer;
  f.config.deliverableProducer = (input) => {
    producerCalls++;
    const report = origProducer(input);
    return producerBroken ? { ...report, extra: 'broken-after-sign' } : report;
  };
  const agent = await f.open();
  const request = await f.proposal(agent, JOB);
  const first = await agent.receiveProposal(request);
  assert.equal(first.disposition, 'complete');
  assert.equal(producerCalls, 1);
  agent.close();

  // Replay with broken producer succeeds without rechecking.
  producerBroken = true;
  const reopened = await f.open();
  const replay = await reopened.receiveProposal(request);
  assert.equal(replay.disposition, 'complete');
  assert.equal(producerCalls, 1, 'already-complete signature replays without calling producer');
  reopened.close();
});

test('unavailable, timed-out, or malformed schema verifier refuses with schema-unavailable and keeps thrown cause, distinct from schema-invalid', async (t) => {
  const cases = [
    { name: 'throws', expectedDetail: 'schema-unavailable', throwsErr: new Error('TEST schema service unreachable') },
    { name: 'timeout', expectedDetail: 'schema-unavailable', verify: () => new Promise(() => {}) },
    { name: 'malformed-valid', expectedDetail: 'schema-unavailable', verify: () => ({ disposition: 'valid', extra: true }) },
    { name: 'malformed-null', expectedDetail: 'schema-unavailable', verify: () => null },
    { name: 'indeterminate', expectedDetail: 'schema-unavailable', verify: () => ({ disposition: 'indeterminate', reason: 'TEST backend down' }) },
    { name: 'invalid', expectedDetail: 'schema-invalid', verify: () => ({ disposition: 'invalid', reason: 'TEST report missing field' }) },
  ];

  for (const c of cases) {
    const lines = captureDiagnosticLines(t);
    const f = await proposalAdmissionFixture(t, { assembled: true });
    const schemaUrl = f.listing.offering.deliverable.schemaUrl;
    f.config.deliverySchemaVerifier = {
      schemaUrl,
      timeoutMs: 80,
      verify: c.throwsErr ? () => { throw c.throwsErr; } : c.verify,
    };
    const agent = await f.open();
    const request = await f.proposal(agent, JOB);
    const sigsBefore = protocolSignatures(f);

    let caught = null;
    try { await agent.receiveProposal(request); } catch (error) { caught = error; }
    assert.ok(caught, `${c.name}: must refuse`);
    assert.equal(caught.code, 'deliverable_unavailable', `${c.name}: refusal code`);
    assert.equal(caught.status, 503, `${c.name}: refusal status`);
    assert.equal(caught.detail, c.expectedDetail, `${c.name}: detail must be ${c.expectedDetail}, got ${caught.detail}`);
    if (c.throwsErr) assert.equal(caught.cause, c.throwsErr, `${c.name}: original error preserved as cause`);
    assert.equal(protocolSignatures(f), sigsBefore, `${c.name}: nothing signed`);
    await waitForDiagnostic(lines, (line) => line.includes(`"detail":"${c.expectedDetail}"`));
    assert.ok(
      lines.some((line) => line.includes('"code":"deliverable_unavailable"') && line.includes(`"jobId":"${JOB}"`) && line.includes(`"detail":"${c.expectedDetail}"`)),
      `${c.name}: expected diagnostic detail ${c.expectedDetail}, got ${JSON.stringify(lines)}`,
    );
    agent.close();
  }
});

test('pre-signing deliverable check refuses more than thirty marks in title, content text, and extra content fields as report-invalid', async (t) => {
  const over = '\u0315'.repeat(31);
  const cases = [
    ['title', (base) => ({ ...base, title: over })],
    ['content.text', (base) => ({ ...base, content: { ...base.content, text: over } })],
    ['content.extraKey', (base) => ({ ...base, content: { ...base.content, [over]: 'ok' } })],
    ['content.extraValue', (base) => ({ ...base, content: { ...base.content, extra: over } })],
  ];
  for (const [name, mutate] of cases) {
    const f = await proposalAdmissionFixture(t, { assembled: true });
    f.config.deliverableProducer = ({ agreement, settlementId }) => mutate({
      reportVersion: '1',
      kind: 'dacs-chatgpt-plugin/devnet-purchased-report',
      jobId: agreement.jobId,
      agreementHash: core.contentHash(agreement),
      listing: agreement.listingRef,
      title: 'Title',
      settlementId,
      producer: SELLER_CLAIM,
      content: { mediaType: 'text/plain; charset=utf-8', text: 'ok' },
    });
    const agent = await f.open();
    const request = await f.proposal(agent, JOB);
    await assert.rejects(
      agent.receiveProposal(request),
      (error) => error.code === 'deliverable_unavailable' && error.status === 503 && error.detail === 'report-invalid',
      `${name} should refuse as report-invalid before signing`,
    );
    agent.close();
  }
});

test('an order agreed with thirty-one marks in its report title commits, retries after proven unsigned absence, and resumes a withheld CREATE once across restarts', async (t) => {
  const over = '\u0315'.repeat(31);
  // The report with that title, padded to the exact size its Listing declares.
  const titled = (report) => {
    const value = { ...report, title: over }, size = (item) => Buffer.byteLength(core.canonicalize(item), 'utf8');
    return { ...value, '': report[''].slice(size(value) - size(report)) };
  };
  // First commitment and retry after proven unsigned absence skip only the combining-mark check.
  for (const mode of ['first', 'retry-unsigned']) {
    const f = await commitmentFixture(t);
    const { deliverableProducer } = f.config;
    let overMarks = false;
    let oversize = false;
    f.config.deliverableProducer = (input) => {
      const report = deliverableProducer(input);
      if (oversize) return { ...report, extra: 'x'.repeat(17_000) };
      return overMarks ? titled(report) : report;
    };
    let failFirst = mode === 'retry-unsigned';
    const origPublish = f.native.publish;
    const origRead = f.native.readRetained;
    f.native.readRetained = async (query) => {
      const row = await origRead(query);
      if (row.status === 'present' || mode !== 'retry-unsigned') return row;
      return provenUnsignedAbsence({ status: 'absent', reason: 'TEST no signed CREATE' });
    };
    f.native.publish = async (input) => {
      if (failFirst) { failFirst = false; throw new Error('TEST stopped before signing CREATE'); }
      return origPublish(input);
    };
    const { agent } = await f.prepare();
    if (mode === 'retry-unsigned') {
      await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'commitment_failed');
      agent.close();
    }
    const active = mode === 'retry-unsigned' ? await f.open() : agent;
    // Other deliverable checks still refuse while the report is invalid.
    oversize = true;
    await assert.rejects(
      active.commit({ jobId: JOB }),
      (error) => error.code === 'deliverable_unavailable' && error.status === 503 && error.detail === 'size-mismatch',
      `${mode}: oversize report must still refuse`,
    );
    oversize = false;
    overMarks = true;
    const committed = await active.commit({ jobId: JOB });
    assert.equal(committed.status, 'committed', `${mode}: agreed order with 31-mark title commits`);
    active.close();
  }

  // Withheld commitment CREATE resumes once with a 31-mark report title across restarts.
  const f = await commitmentFixture(t);
  const anchor = { kept: null, withheld: true, sent: 0, taken: 0 };
  const { deliverableProducer } = f.config;
  const { publish } = f.native;
  let oversize = false;
  let agent = (await f.prepare()).agent;
  f.config.deliverableProducer = (input) => {
    const report = deliverableProducer(input);
    return oversize ? { ...report, extra: 'x'.repeat(17_000) } : titled(report);
  };
  f.native.withheldCreates = async () => (anchor.withheld ? [{ logicalAddress: anchor.kept.logicalAddress, artifactKind: anchor.kept.artifactKind }] : []);
  f.native.publish = async (input) => {
    assert.equal(anchor.kept, null, 'one commitment CREATE is signed');
    anchor.kept = input;
    throw new Error('TEST withheld before the broadcast');
  };
  f.native.resumeRetained = async ({ logicalAddress, currentAuthorization }) => {
    assert.equal(currentAuthorization(), true);
    const listed = (await f.native.withheldCreates()).some((candidate) => candidate.logicalAddress === logicalAddress);
    if (!listed) throw Object.assign(new Error('TEST the kept CREATE is not proven withheld'), { code: 'resume_not_eligible' });
    anchor.sent += 1;
    anchor.withheld = false;
    return publish(anchor.kept);
  };
  const admitResume = async () => { anchor.taken += 1; return Object.freeze({ jobId: JOB }); };
  const request = (options) => agent.commit({ jobId: JOB }, { transport: { path: PATHS.commitments, check() {} }, ...options });
  const reopen = async () => { agent.close(); agent = await f.open(); };
  await reopen();
  await assert.rejects(request(), (error) => error.code === 'seller_stopped' && error.cause === 'explicit_resume_required');
  const signatures = protocolSignatures(f);
  oversize = true;
  await assert.rejects(request({ admitResume }), resumeRefusedForReport);
  assert.deepEqual([anchor.sent, anchor.taken, protocolSignatures(f)], [0, 0, signatures]);
  oversize = false;
  await reopen();
  assert.equal((await request({ admitResume })).status, 'committed');
  assert.deepEqual([anchor.sent, anchor.taken, protocolSignatures(f)], [1, 1, signatures]);
  await reopen();
  assert.equal((await request({ admitResume })).status, 'committed');
  assert.deepEqual([anchor.sent, anchor.taken, protocolSignatures(f)], [1, 1, signatures]);
  agent.close();
});

test('commitment refuses a chain Agreement with thirty-one marks before normalizing it unless it matches the saved Agreement', async (t) => {
  const over = '\u0315'.repeat(31);
  const f = await commitmentFixture(t);
  const { agent, agreement } = await f.prepare();
  const bad = { ...structuredClone(agreement), extra: over };
  f.controls.read = async () => ({
    disposition: 'present',
    artifact: bad,
    ref: { anchor: { kind: 'storage-program', locator: core.fixedPriceAgreementLogicalAddress(agreement.jobId) }, contentHash: '0'.repeat(64) },
    native: { source: 'TEST-native-agreement', evidenceMode: 'TEST-writer-proof', nativeAddress: 'stor-1', txRef: { kind: 'fixture-sr2-write', value: '0'.repeat(64) } },
  });
  const normalize = t.mock.method(String.prototype, 'normalize');
  await assert.rejects(
    agent.commit({ jobId: JOB }),
    (error) => error.code === 'agreement_anchor_invalid' && error.status === 422,
  );
  assert.equal(normalize.mock.calls.some((call) => String(call.this) === over), false);
  // Restoring the exact Agreement proceeds to commit.
  f.controls.read = null;
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  agent.close();
});
