// Report size sampling, pre-sign deliverable verification, and replay isolation in the purchase world.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';
installFactoryStandIns();
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { hostBuyer } = await import('./helpers/host-context-client.mjs');
const { wireBuyer } = await import('./helpers/wire-buyer.mjs');
const { buyer } = await import('./helpers/protocol-fixture.mjs');
const { FIXTURE_MNEMONIC, T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { completeConfig, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { deriveWalletIdentity } = await import('../src/cli/node-identity.mjs');
const { resolveServiceReportSize } = await import('../src/cli/service-producer.mjs');
const { deliverableAddress, finalityCommitmentAddress, paymentEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { sellerDiagnostic } = await import('../src/seller-diagnostics.mjs');

const { claim: SELLER_CLAIM } = await deriveWalletIdentity(FIXTURE_MNEMONIC);

function tempModuleDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-report-size-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function compareStructure(sample, real, path = '$', diffs = []) {
  if (sample === null || real === null || typeof sample !== 'object' || typeof real !== 'object') {
    if (typeof sample !== typeof real) {
      diffs.push(`${path}: type sample=${typeof sample} real=${typeof real}`);
    } else if (String(sample).length !== String(real).length) {
      diffs.push(`${path}: length sample=${String(sample).length} (${JSON.stringify(sample)}) real=${String(real).length} (${JSON.stringify(real)})`);
    }
    return diffs;
  }
  if (Array.isArray(sample) !== Array.isArray(real)) {
    diffs.push(`${path}: array mismatch sample=${Array.isArray(sample)} real=${Array.isArray(real)}`);
    return diffs;
  }
  if (Array.isArray(sample)) {
    if (sample.length !== real.length) {
      diffs.push(`${path}: array length sample=${sample.length} real=${real.length}`);
      return diffs;
    }
    for (let i = 0; i < sample.length; i += 1) compareStructure(sample[i], real[i], `${path}[${i}]`, diffs);
    return diffs;
  }
  const sampleKeys = Object.keys(sample);
  const realKeys = Object.keys(real);
  if (JSON.stringify(sampleKeys) !== JSON.stringify(realKeys)) {
    diffs.push(`${path}: keys/order sample=${JSON.stringify(sampleKeys)} real=${JSON.stringify(realKeys)}`);
  }
  for (const key of new Set([...sampleKeys, ...realKeys])) {
    if (!Object.hasOwn(sample, key)) diffs.push(`${path}.${key}: absent in sample, present in real`);
    else if (!Object.hasOwn(real, key)) diffs.push(`${path}.${key}: present in sample, absent in real`);
    else compareStructure(sample[key], real[key], `${path}.${key}`, diffs);
  }
  return diffs;
}

async function createProposalClient(world, started) {
  const clock = () => T0 + world.wall.offsetMs;
  const host = { url: started.host.url, listingPin: started.host.listingPin };
  const http = await hostBuyer(host, world.listing, { buyer, seller: world.signer, clock });
  const wire = await wireBuyer({
    buyer: { claim: buyer.claim, sign: buyer.signBytes },
    seller: { claim: world.signer.claim, sign: world.signer.signBytes },
    listingPin: host.listingPin,
    clock,
    publicEndpoint: world.listing.seller.publicEndpoint,
    readCommitmentReceipt: started.walletSession.readCommitmentReceipt,
  });
  return {
    moveTo(nextStarted) {
      host.url = nextStarted.host.url;
    },
    async buildProposal(job) {
      const { input } = job.context;
      const plan = createFixedPriceAgreementSigningPlan(deriveFixedPriceAgreement(input));
      const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes });
      const material = { proposalVersion: '1', plan, buyerContribution };
      const proposal = { ...material, proposalHash: sha256Hex(canonicalize(material)) };
      const transportIdentity = { jobId: job.jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: buyer.claim, seller: world.signer.claim, proposalHash: proposal.proposalHash };
      return {
        plan,
        buyerContribution,
        agreementHash: plan.agreementHash,
        body: { proposal, buyerIdentityBundle: input.buyer.identityBundle, transportIdentity },
      };
    },
    async postProposal(jobId, built) {
      const signed = await wire.signRequest(PATHS.proposals, built.body, { jobId, agreementHash: built.agreementHash });
      const answer = await http.post(PATHS.proposals, signed);
      return { status: answer.status, body: answer.body, text: answer.text };
    },
    async postCommit(jobId, agreementHash, signedProjection) {
      const signed = await wire.signRequest(PATHS.commitments, { jobId, signedProjection }, { jobId, agreementHash });
      const answer = await http.post(PATHS.commitments, signed);
      return { status: answer.status, body: answer.body, text: answer.text };
    },
    async postPayment(jobId, agreementHash, txHash) {
      const signed = await wire.signRequest(PATHS.payments, { jobId, txHash, payerPayingKey: buyer.claim }, { jobId, agreementHash });
      const answer = await http.post(PATHS.payments, signed);
      return { status: answer.status, body: answer.body, text: answer.text };
    },
  };
}

function broadcastsAt(world, logicalAddress) {
  return world.node.broadcasts.filter((tx) => tx.content?.data?.[1]?.metadata?.logicalAddress === logicalAddress);
}

test('sample purchase input matches member names, member order and value lengths of a real purchase, and the two samples differ in every per-purchase value', async (t) => {
  const dir = tempModuleDir(t);
  const sampleLog = join(dir, 'sample-inputs.jsonl');
  const realLog = join(dir, 'real-inputs.jsonl');
  const sampleMod = join(dir, 'sample-recording.mjs');
  const realMod = join(dir, 'real-recording.mjs');
  writeFileSync(sampleMod, `import { appendFileSync } from 'node:fs';\nexport default (input) => { appendFileSync(${JSON.stringify(sampleLog)}, JSON.stringify(input) + '\\n'); return 'hello'; };\n`);
  writeFileSync(realMod, `import { appendFileSync } from 'node:fs';\nexport default (input) => { appendFileSync(${JSON.stringify(realLog)}, JSON.stringify(input) + '\\n'); return 'hello'; };\n`);

  const baseConfig = { ...completeConfig('/x'), service: { kind: 'text-module', modulePath: sampleMod } };
  const resolvedSize = await resolveServiceReportSize(baseConfig, SELLER_CLAIM, 1);

  const world = await purchaseWorld(t, {
    config: (config) => ({ ...config, service: { kind: 'text-module', modulePath: realMod, expectedSizeBytes: resolvedSize } }),
  });
  const started = await world.start();
  const job = await started.buyer.agree(started.buyer.newJobId());
  const committed = await started.buyer.commit(job.jobId);
  assert.equal(committed.status, 200);
  const paid = await started.buyer.pay(job.jobId);
  assert.equal(paid.status, 200);
  assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 1);

  const sampleInputs = readFileSync(sampleLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const realInputs = readFileSync(realLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(sampleInputs.length >= 2, 'at least two sample inputs were recorded');
  const [sampleA, sampleB] = sampleInputs.slice(-2);
  const realInput = realInputs.at(-1);

  const diffsA = compareStructure(sampleA, realInput);
  assert.deepEqual(diffsA, [], `sample 1 differs from real purchase:\n${diffsA.join('\n')}`);
  const diffsB = compareStructure(sampleB, realInput);
  assert.deepEqual(diffsB, [], `sample 2 differs from real purchase:\n${diffsB.join('\n')}`);

  // Every per-purchase value must differ between the two samples.
  assert.notEqual(sampleA.agreement.jobId, sampleB.agreement.jobId);
  assert.notEqual(sampleA.agreement.parties[0].primaryClaim, sampleB.agreement.parties[0].primaryClaim);
  assert.notEqual(sampleA.agreement.parties[0].bundleHash, sampleB.agreement.parties[0].bundleHash);
  assert.notEqual(sampleA.agreement.parties[0].vetRecordRef.anchor.locator, sampleB.agreement.parties[0].vetRecordRef.anchor.locator);
  assert.notEqual(sampleA.agreement.parties[0].vetRecordRef.contentHash, sampleB.agreement.parties[0].vetRecordRef.contentHash);
  assert.notEqual(sampleA.agreement.parties[1].vetRecordRef.anchor.locator, sampleB.agreement.parties[1].vetRecordRef.anchor.locator);
  assert.notEqual(sampleA.agreement.parties[1].vetRecordRef.contentHash, sampleB.agreement.parties[1].vetRecordRef.contentHash);
  assert.notEqual(sampleA.agreement.generatedAt, sampleB.agreement.generatedAt);
  assert.notEqual(sampleA.agreement.terms.deadline, sampleB.agreement.terms.deadline);
  assert.notEqual(sampleA.agreement.listingRef.contentHash, sampleB.agreement.listingRef.contentHash);
  assert.notEqual(sampleA.agreement.signatures[0].value, sampleB.agreement.signatures[0].value);
  assert.notEqual(sampleA.agreement.signatures[1].value, sampleB.agreement.signatures[1].value);
  assert.notEqual(sampleA.listing.seller.identity.presentedAt, sampleB.listing.seller.identity.presentedAt);
  assert.notEqual(sampleA.listing.seller.identity.sessionNonce, sampleB.listing.seller.identity.sessionNonce);
  assert.notEqual(sampleA.listing.validity.notBefore, sampleB.listing.validity.notBefore);
  assert.notEqual(sampleA.listing.validity.notAfter, sampleB.listing.validity.notAfter);
  assert.notEqual(sampleA.listing.signature.value, sampleB.listing.signature.value);
  assert.notEqual(sampleA.settlementId, sampleB.settlementId);
});

test('a report that holds the seller\'s identity is sized by the published Listing\'s identity: one with a session nonce adds its member, and the seller starts and delivers one Deliverable', async (t) => {
  const modulePath = join(tempModuleDir(t), 'identity.mjs'), sessionNonce = 'ab'.repeat(32), service = { kind: 'text-module', modulePath };
  writeFileSync(modulePath, 'export default ({ listing }) => JSON.stringify(listing.seller.identity);\n');
  const config = { ...completeConfig('/x'), service }, sizeWithout = await resolveServiceReportSize(config, SELLER_CLAIM, 1, { identity: {} });
  const size = await resolveServiceReportSize(config, SELLER_CLAIM, 1, { identity: { sessionNonce } });
  assert.equal(size - sizeWithout, JSON.stringify(`"sessionNonce":"${sessionNonce}",`).length - 2, 'the escaped member');
  assert.equal(await resolveServiceReportSize(config, SELLER_CLAIM, 1), size, 'a new Listing is sized with its nonce');
  // seller.json declares the size only while the Listing is made; the start measures it.
  const world = await purchaseWorld(t, { listingSessionNonce: sessionNonce, config: (initial) => ({ ...initial, service: { ...service, expectedSizeBytes: size } }) });
  delete world.config.service.expectedSizeBytes;
  writeConfig(world.dataDirectory, world.config);
  const started = await world.start(), job = await started.buyer.agree(started.buyer.newJobId());
  assert.equal((await started.buyer.commit(job.jobId)).status, 200);
  assert.equal((await started.buyer.pay(job.jobId)).status, 200);
  assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 1);
});

test('whole purchases with vet record addresses and agreed deliverable hash deliver one Deliverable, and an async module with a declared size is refused before start', async (t) => {
  const dir = tempModuleDir(t);

  await t.test('vet record addresses deliver exactly one Deliverable', async (tt) => {
    const modulePath = join(dir, 'vet-addresses.mjs');
    writeFileSync(modulePath, `export default ({ agreement }) => agreement.parties.map((p) => p.role + ' ' + p.vetRecordRef.anchor.locator).join('\\n');\n`);
    const size = await resolveServiceReportSize({ ...completeConfig('/x'), service: { kind: 'text-module', modulePath } }, SELLER_CLAIM, 1);
    const world = await purchaseWorld(tt, { config: (config) => ({ ...config, service: { kind: 'text-module', modulePath, expectedSizeBytes: size } }) });
    const started = await world.start();
    const job = await started.buyer.agree(started.buyer.newJobId());
    const committed = await started.buyer.commit(job.jobId);
    assert.equal(committed.status, 200);
    const paid = await started.buyer.pay(job.jobId);
    assert.equal(paid.status, 200);
    assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 1);
  });

  await t.test('agreed deliverable hash delivers exactly one Deliverable', async (tt) => {
    const modulePath = join(dir, 'deliverable-hash.mjs');
    writeFileSync(modulePath, `export default ({ agreement }) => 'Spec ' + agreement.terms.deliverable.hash;\n`);
    const size = await resolveServiceReportSize({ ...completeConfig('/x'), service: { kind: 'text-module', modulePath } }, SELLER_CLAIM, 1);
    const world = await purchaseWorld(tt, { config: (config) => ({ ...config, service: { kind: 'text-module', modulePath, expectedSizeBytes: size } }) });
    const started = await world.start();
    const job = await started.buyer.agree(started.buyer.newJobId());
    const committed = await started.buyer.commit(job.jobId);
    assert.equal(committed.status, 200);
    const paid = await started.buyer.pay(job.jobId);
    assert.equal(paid.status, 200);
    assert.equal(broadcastsAt(world, deliverableAddress(job.jobId)).length, 1);
  });

  await t.test('async module with a declared size is refused before start and publish', async (tt) => {
    const modulePath = join(dir, 'async-module.mjs');
    writeFileSync(modulePath, `export default async () => 'hello';\n`);
    await assert.rejects(
      resolveServiceReportSize({ ...completeConfig('/x'), service: { kind: 'text-module', modulePath, expectedSizeBytes: 595 } }, SELLER_CLAIM, 1),
      (error) => error?.code === 'service_module_async',
      'publish sizing refuses an async module even with service.expectedSizeBytes set',
    );
    const world = await purchaseWorld(tt, { config: (config) => ({ ...config, service: { kind: 'text-module', modulePath, expectedSizeBytes: 595 } }) });
    await assert.rejects(
      world.start(),
      (error) => error?.code === 'service_module_async',
      'start refuses an async module even with service.expectedSizeBytes set',
    );
    assert.equal(world.node.broadcasts.length, 0, 'nothing broadcast when start refuses');
  });
});

test('a module that returns a report that cannot be published is refused before publish and start, also with a declared size', async (t) => {
  const dir = tempModuleDir(t);
  const configFor = (config, modulePath, declared) => ({ ...config, service: { kind: 'text-module', modulePath, ...(declared ? { expectedSizeBytes: 592 } : {}) } });
  const refused = (error) => error?.code === 'service_report_invalid' && error.field === 'service.modulePath' && !/expectedSizeBytes/.test(error.message);
  const refuses = "if (agreement.jobId.endsWith('000001')) throw new Error('TEST refuses the first sample');";
  const cases = { large: "return 'x'.repeat(17_000);", 'one-byte-over': "return 'x'.repeat(16_384);", empty: "return '';", number: 'return 7;', nothing: '', second: `${refuses} return 'x'.repeat(17_000);` };
  for (const [name, body] of Object.entries(cases)) {
    const modulePath = join(dir, `${name}.mjs`);
    writeFileSync(modulePath, `export default ({ agreement }) => { ${body} };\n`);
    for (const declared of [true, false]) {
      await assert.rejects(resolveServiceReportSize(configFor(completeConfig('/x'), modulePath, declared), SELLER_CLAIM, 1), refused, `${name}, declared size: ${declared}`);
    }
  }
  const world = await purchaseWorld(t, { config: (config) => configFor(config, join(dir, 'large.mjs'), true) });
  await assert.rejects(world.start(), (error) => refused(error) && error.hint === 'restore-published-service');
  assert.equal(world.node.broadcasts.length, 0, 'nothing broadcast when start refuses');

  // Publish names a module it cannot load as `start` does.
  await assert.rejects(resolveServiceReportSize(configFor(completeConfig('/x'), join(dir, 'missing.mjs'), true), SELLER_CLAIM, 1),
    (error) => error?.code === 'seller_capability_unavailable' && error.capability === 'deliverableProducer');

  // The declared size still counts when the module itself refuses the samples.
  const refusing = join(dir, 'refusing.mjs');
  writeFileSync(refusing, "export default () => { throw new Error('TEST refuses every sample'); };\n");
  assert.equal(await resolveServiceReportSize(configFor(completeConfig('/x'), refusing, true), SELLER_CLAIM, 1), 592);
});

test('a date-dependent module whose size differs at proposal time is refused before signing the Agreement', async (t) => {
  const dir = tempModuleDir(t);
  const modulePath = join(dir, 'date-size.mjs');
  writeFileSync(modulePath, `export default ({ agreement }) => 'Ordered on day ' + new Date(agreement.generatedAt).getUTCDate();\n`);
  const size = await resolveServiceReportSize({ ...completeConfig('/x'), service: { kind: 'text-module', modulePath } }, SELLER_CLAIM, 1);
  const world = await purchaseWorld(t, { keepChain: true, config: (config) => ({ ...config, service: { kind: 'text-module', modulePath, expectedSizeBytes: size } }) });
  // Advance five days from T0 to land on a single-digit UTC day (1 byte shorter).
  world.wall.offsetMs = 5 * 24 * 3600_000;
  const started = await world.start();
  const client = await createProposalClient(world, started);
  const jobId = started.buyer.newJobId();
  const job = await started.buyer.admit(jobId);
  const built = await client.buildProposal(job);
  const broadcastsBefore = world.node.broadcasts.length;

  const refused = await client.postProposal(jobId, built);
  assert.equal(refused.status, 503);
  assert.equal(refused.body.error, 'deliverable_unavailable');
  assert.equal(world.node.broadcasts.length, broadcastsBefore, 'no chain write after refusal');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(jobId)).length, 0);
  assert.equal(broadcastsAt(world, paymentEvidenceAddress(jobId, 'demos-native:DEM', 2)).length, 0);
  assert.equal(broadcastsAt(world, deliverableAddress(jobId)).length, 0);

  // Committing and paying are impossible because no Agreement was signed or retained.
  const commitRefused = await client.postCommit(jobId, built.agreementHash, { hash: '0'.repeat(64) });
  assert.notEqual(commitRefused.status, 200);
  assert.equal(commitRefused.body.error, 'peer_unknown_job');
  await assert.rejects(client.postPayment(jobId, built.agreementHash, 'a'.repeat(64)), /continuation_commitment_invalid/);

  // After a restart, no retained state is read as a signed Agreement.
  await started.close();
  const world2 = await purchaseWorld(t, { dataDirectory: world.dataDirectory, keepChain: true });
  world2.wall.offsetMs = world.wall.offsetMs;
  const started2 = await world2.start();
  client.moveTo(started2);
  const commitAfterRestart = await client.postCommit(jobId, built.agreementHash, { hash: '0'.repeat(64) });
  assert.notEqual(commitAfterRestart.status, 200);
  assert.equal(commitAfterRestart.body.error, 'peer_unknown_job');

  // Diagnostics allow-list the code with declared and measured bytes.
  assert.deepEqual(
    sellerDiagnostic('deliverable_unavailable', { jobId, detail: 'size-mismatch', declaredBytes: size, measuredBytes: size - 1 }),
    { code: 'deliverable_unavailable', jobId, detail: 'size-mismatch', declaredBytes: size, measuredBytes: size - 1 },
  );
});

test('a module that throws for one buyer with service.expectedSizeBytes set is refused before signing, and succeeds once corrected', async (t) => {
  const dir = tempModuleDir(t);
  const modulePath = join(dir, 'buyer-throw.mjs');
  const flagPath = join(dir, 'should-throw.txt');
  writeFileSync(flagPath, 'throw');
  writeFileSync(modulePath, `import { readFileSync } from 'node:fs';
export default ({ agreement }) => {
  const mode = readFileSync(${JSON.stringify(flagPath)}, 'utf8').trim();
  if (mode === 'throw' && agreement.parties.some((p) => p.role === 'buyer' && p.primaryClaim === ${JSON.stringify(buyer.claim)})) {
    throw new Error('SECRET_INTERNAL_MODULE_FAILURE_TEXT');
  }
  return 'hello';
};\n`);

  const size = await resolveServiceReportSize({ ...completeConfig('/x'), service: { kind: 'text-module', modulePath } }, SELLER_CLAIM, 1);
  const world = await purchaseWorld(t, {
    keepChain: true,
    config: (config) => ({ ...config, service: { kind: 'text-module', modulePath, expectedSizeBytes: size } }),
  });
  const started = await world.start();
  const client = await createProposalClient(world, started);
  const jobId = started.buyer.newJobId();
  const job = await started.buyer.admit(jobId);
  const built = await client.buildProposal(job);

  const refused = await client.postProposal(jobId, built);
  assert.equal(refused.status, 503);
  assert.equal(refused.body.error, 'deliverable_unavailable');
  assert.equal(JSON.stringify(refused.body).includes('SECRET_INTERNAL_MODULE_FAILURE_TEXT'), false, 'buyer never receives module error text');

  // Correct the module's behaviour and retry the exact same proposal while still in time.
  writeFileSync(flagPath, 'ok');
  const accepted = await client.postProposal(jobId, built);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.disposition, 'complete');

  // A new purchase also completes and delivers one Deliverable.
  const fresh = await started.buyer.agree(started.buyer.newJobId());
  const committed = await started.buyer.commit(fresh.jobId);
  assert.equal(committed.status, 200);
  const paid = await started.buyer.pay(fresh.jobId);
  assert.equal(paid.status, 200);
  assert.equal(broadcastsAt(world, deliverableAddress(fresh.jobId)).length, 1);
});

test('a replayed proposal after the seller signed, including across a restart, returns the same contribution without calling the producer for the check', async (t) => {
  const dir = tempModuleDir(t);
  const logPath = join(dir, 'calls.jsonl');
  const modulePath = join(dir, 'counting.mjs');
  writeFileSync(modulePath, `import { appendFileSync } from 'node:fs';
export default ({ agreement, settlementId }) => {
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ jobId: agreement.jobId, settlementId }) + '\\n');
  return 'hello';
};\n`);

  const size = await resolveServiceReportSize({ ...completeConfig('/x'), service: { kind: 'text-module', modulePath } }, SELLER_CLAIM, 1);
  const world1 = await purchaseWorld(t, {
    keepChain: true,
    config: (config) => ({ ...config, service: { kind: 'text-module', modulePath, expectedSizeBytes: size } }),
  });
  const started1 = await world1.start();
  const client = await createProposalClient(world1, started1);
  const jobId = started1.buyer.newJobId();
  const job = await started1.buyer.admit(jobId);
  const built = await client.buildProposal(job);

  writeFileSync(logPath, '');
  const first = await client.postProposal(jobId, built);
  assert.equal(first.status, 200);
  assert.equal(first.body.disposition, 'complete');
  const callsFirst = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(callsFirst.length, 1, 'producer called once before the first signature');
  assert.equal(callsFirst[0].jobId, jobId);

  // Replay on the same host with a fresh wire nonce: same bytes, producer not called.
  writeFileSync(logPath, '');
  const replaySameHost = await client.postProposal(jobId, built);
  assert.equal(replaySameHost.status, 200);
  assert.equal(canonicalize(replaySameHost.body.contribution), canonicalize(first.body.contribution));
  assert.equal(existsSync(logPath) ? readFileSync(logPath, 'utf8').trim() : '', '', 'replay on same host did not call producer');

  // Restart the host on the same data directory and replay again: same bytes, producer not called for the proposal check.
  await started1.close();
  const world2 = await purchaseWorld(t, { dataDirectory: world1.dataDirectory, keepChain: true });
  const started2 = await world2.start();
  // Clear calls made during startup's sample check.
  writeFileSync(logPath, '');
  client.moveTo(started2);
  const replayAfterRestart = await client.postProposal(jobId, built);
  assert.equal(replayAfterRestart.status, 200);
  assert.equal(canonicalize(replayAfterRestart.body.contribution), canonicalize(first.body.contribution));
  assert.equal(readFileSync(logPath, 'utf8').trim(), '', 'replay after restart did not call producer');
});
