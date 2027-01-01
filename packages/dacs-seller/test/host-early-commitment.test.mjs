// Early commitment (`commitments/signature`) through the shipped `startSellerHost`: the host's `commitOnSignature` setting, a member
// of the capability factory's result, reaches the purchase capacity, the seller agent and the HTTP handler. Every request is signed by
// the buyer and every signed answer is verified over its exact bytes.
import './helpers/signature-commitment-host.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { signatureCommitmentAnchor } from '../src/dacs/commit-on-signature.mjs';
const { startSellerHost } = await import('../src/host.mjs');
import { agreementCreateProjection } from './helpers/agreement-create-projection.mjs';
const { allocationSlots, durableSession, earlyHostWorld } = await import('./helpers/early-commitment-host-world.mjs');
import { JOB, buyer, fixtureRecord } from './helpers/protocol-fixture.mjs';

// The host's journal lease (host.mjs KIT_JOURNAL_LEASE_MS) and one millisecond: a request sent after it reaches recovery.
const PAST_LEASE_MS = 300_001;
const HOST_TEST = { timeout: 240_000 };
const BASE_ROUTES = [PATHS.commitments, PATHS.context, PATHS.proposals, PATHS.payments].sort();
const EARLY_ROUTES = [...BASE_ROUTES, PATHS.commitmentSignature].sort();
// What a refused start leaves out: the lock is released, and no state of the host's own exists.
const HOST_STATE = ['seller-state.lock', 'kit-format.json', 'seller', 'transport', 'wire-journal', 'effects'];
const NOT_BOOLEAN = [null, 'true', 'false', 'on', '1', '', 0, 1, NaN, {}, [], () => true];
const UNMOUNTED = { status: 404, body: { error: 'not_found' }, signed: false };
const INVALID_EARLY = { code: 'signature_agreement_invalid', status: 422 };

/** The seller's commitment signatures, the commitment writes handed to the anchor and the buyer Agreement reads. */
const effects = (w) => ({ signatures: w.commitmentSignatures(), publishes: w.counts.publishes, agreementReads: w.counts.agreementReads });
const NONE = { signatures: 0, publishes: 0, agreementReads: 0 };
const ONE_EACH = { signatures: 1, publishes: 1, agreementReads: 0 };
const delta = (w, before) => Object.fromEntries(Object.entries(effects(w)).map(([name, value]) => [name, value - before[name]]));
const earlyBody = (job, signedProjection = job.signedCreate) => ({ jobId: job.jobId, agreement: job.agreement, signedProjection });
const label = (value) => (typeof value === 'function' ? 'a function' : JSON.stringify(value) ?? String(value));
const label404 = (answer) => ({ status: answer.status, body: answer.body, signed: answer.signed });
/** Another job id beside the fixture's, its last character the `index`-th of B, C, D, E and F. */
const jobNumbered = (index) => `${JOB.slice(0, -1)}${'BCDEF'[index]}`;

/** Anchors the job's Agreement in the fixture's buyer readback, as the buyer's own write would. */
const anchorAgreement = (w, job) => {
  w.f.controls.agreement = fixtureRecord(core.fixedPriceAgreementLogicalAddress(job.jobId), job.agreement, buyer);
};

/** Asserts a refused start left no state of the host's own and released the lock. */
const assertNoHostState = async (directory, message) => {
  assert.deepEqual(readdirSync(directory).filter((name) => HOST_STATE.includes(name)), [], message);
};

test('the host leaves the early commitment route unmounted when the setting is unset or false', HOST_TEST, async (t) => {
  const answers = [];
  for (const setting of [{}, { commitOnSignature: false }]) {
    const w = await earlyHostWorld(t), host = await w.start(setting), job = await w.agree(host), before = effects(w);
    const answer = await w.rawEarly(host, job, earlyBody(job));
    assert.deepEqual(label404(answer), UNMOUNTED, JSON.stringify(setting));
    assert.deepEqual(delta(w, before), NONE);
    await host.close();
    assert.deepEqual(allocationSlots(w.dataDirectory, job.jobId), BASE_ROUTES, 'four route slots: 68 units');
    answers.push(label404(answer));
  }
  assert.deepEqual(answers[0], answers[1], 'an unset and a false setting answer alike');
});

test('the host mounts the early commitment route and allots five route slots per purchase when the setting is true', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), job = await w.agree(host), before = effects(w);
  // The signed client verifies the answer's wire signature before it returns it.
  const answer = await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate);
  assert.equal(answer.status, 'commitment-held');
  assert.deepEqual(delta(w, before), ONE_EACH);
  await host.close();
  assert.deepEqual(allocationSlots(w.dataDirectory, job.jobId), EARLY_ROUTES, 'five route slots: 85 units');
});

test('a setting that is not exactly true or false is refused at start with commit_on_signature_invalid before the host opens its own state', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t);
  for (const value of NOT_BOOLEAN) {
    const runs = w.counts.factoryRuns, registered = w.counts.registeredCloses, ports = w.counts.portCloses;
    await assert.rejects(w.start({ commitOnSignature: value }), (error) => {
      assert.equal(error.constructor, TypeError, label(value));
      assert.deepEqual({ code: error.code, message: error.message }, { code: 'commit_on_signature_invalid', message: 'commitOnSignature must be boolean' }, label(value));
      return true;
    });
    await assertNoHostState(w.dataDirectory, `${label(value)}: the lock is released and no state of the host's own exists`);
    assert.equal(w.counts.factoryRuns, runs + 1, `${label(value)}: the factory ran once`);
    assert.ok(w.counts.registeredCloses > registered, `${label(value)}: the factory's journal is closed`);
    assert.ok(w.counts.portCloses > ports, `${label(value)}: the wallet-session port is closed`);
  }
  // The lock was released: a valid setting starts on the same directory, and on TP-1 an undefined one starts with the route unmounted.
  await (await w.start({ commitOnSignature: true })).close();
  if (TP1_PROFILE_REVISION === 'TP-1') {
    const unset = await w.start({ commitOnSignature: undefined }), job = await w.agree(unset);
    assert.deepEqual(label404(await w.rawEarly(unset, job, earlyBody(job))), UNMOUNTED);
    await unset.close();
  } else {
    const kept = await w.start({ commitOnSignature: undefined }), keptJob = await w.agree(kept);
    assert.equal((await keptJob.client.commitOnSignature(keptJob.jobId, keptJob.agreement, keptJob.signedCreate)).status, 'commitment-held');
    await kept.close();
    await assert.rejects(w.start({ commitOnSignature: false }), { code: 'commit_on_signature_invalid' });
    const unset = await w.start({ dataDirectory: await w.emptyDirectory(), commitOnSignature: undefined }), job = await w.agree(unset);
    assert.deepEqual(label404(await w.rawEarly(unset, job, earlyBody(job))), UNMOUNTED);
    await unset.close();
  }
  // Given beside the factory instead of in its result, the setting is refused before the lock, and the factory never runs.
  const directory = await w.emptyDirectory(), runs = w.counts.factoryRuns;
  await assert.rejects(startSellerHost({ dataDirectory: directory, buildCapabilities: w.buildCapabilities, commitOnSignature: true }), { code: 'host_capability_factory_required' });
  assert.equal(w.counts.factoryRuns, runs);
  assert.deepEqual(readdirSync(directory), []);
});

test('with the two-sided wire revision, an undefined setting keeps a saved true, false is refused, and a fresh directory stays unmounted', HOST_TEST, async () => {
  const privateProfileUrl = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
  const sigHostUrl = new URL('./helpers/signature-commitment-host.mjs', import.meta.url).href;
  const worldUrl = new URL('./helpers/early-commitment-host-world.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { request as httpRequest } from 'node:http';
    await import(${JSON.stringify(privateProfileUrl)});
    await import(${JSON.stringify(sigHostUrl)});
    const { DACS_SELLER_HTTP_PATHS, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
    assert.notEqual(TP1_PROFILE_REVISION, 'TP-1');
    const { earlyHostWorld } = await import(${JSON.stringify(worldUrl)});
    const cleanups = [];
    const w = await earlyHostWorld({ after: (fn) => cleanups.push(fn) });
    const markerOf = (dir) => JSON.parse(readFileSync(join(dir, 'kit-format.json'), 'utf8'));
    const probeRoute = (host) => new Promise((resolve, reject) => {
      const target = new URL(DACS_SELLER_HTTP_PATHS.commitmentSignature, host.url);
      const req = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST',
        headers: { host: new URL(w.f.listing.seller.publicEndpoint).host, 'content-type': 'application/json' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ status: res.statusCode, error: body?.error });
        });
      });
      req.on('error', reject);
      req.end('{}');
    });
    try {
      await (await w.start({ commitOnSignature: true })).close();
      assert.equal(markerOf(w.dataDirectory).commitOnSignature, true);
      const kept = await w.start({ commitOnSignature: undefined });
      assert.equal(markerOf(w.dataDirectory).commitOnSignature, true);
      const keptAnswer = await probeRoute(kept);
      assert.notDeepEqual(keptAnswer, { status: 404, error: 'not_found' }, 'saved true keeps the early commitment route mounted');
      await kept.close();
      await assert.rejects(w.start({ commitOnSignature: false }), { code: 'commit_on_signature_invalid' });
      const freshDir = await w.emptyDirectory();
      const unset = await w.start({ dataDirectory: freshDir, commitOnSignature: undefined });
      assert.equal(markerOf(freshDir).commitOnSignature, undefined);
      assert.deepEqual(await probeRoute(unset), { status: 404, error: 'not_found' });
      await unset.close();
    } finally {
      for (const fn of cleanups.reverse()) await fn();
    }
  `;
  const child = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', script], { encoding: 'utf8', timeout: HOST_TEST.timeout });
  assert.equal(child.status, 0, `${child.stderr}\n${child.stdout}`);
});

test('an early commitment signs and publishes while the buyer\'s Agreement is still not included, with no Agreement read first', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), job = await w.agree(host), before = effects(w);
  assert.equal(w.f.controls.agreement, null, 'the buyer\'s Agreement is not included');
  assert.equal((await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate)).status, 'commitment-held');
  assert.deepEqual(delta(w, before), ONE_EACH, 'one signature and one publish, and no Agreement read');
  assert.equal(w.f.controls.agreement, null);
  assert.equal(w.f.local.rows.has(core.fixedPriceAgreementLogicalAddress(job.jobId)), false, 'the seller never writes the buyer\'s Agreement');
});

test('an early commitment with changed Agreement bytes or a changed signature is refused before any signature or publication', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), before = effects(w);
  const changes = {
    'a replaced buyer signature': (agreement) => {
      agreement.signatures.find((entry) => entry.party === buyer.claim).value = buyer.signBytes(Buffer.from('another Agreement')).toString('base64url');
    },
    'a changed job id': (agreement) => { agreement.jobId = '00'.repeat(32); },
    'a changed Listing reference hash': (agreement) => { agreement.listingRef.contentHash = 'ff'.repeat(32); },
    'a changed price amount': (agreement) => { agreement.terms.price.amount = '2'; },
    'a changed first party': (agreement) => { agreement.parties[0].primaryClaim = w.f.listing.seller.identity.presentedBy; },
  };
  // Each change is refused on its own job, so one refusal cannot stand in for another.
  let job;
  for (const [index, [name, change]] of Object.entries(changes).entries()) {
    job = await w.agree(host, jobNumbered(index));
    const changed = structuredClone(job.agreement);
    change(changed);
    // The content hash leaves signatures out, so the re-signed Agreement differs from the exact one only in its buyer signature.
    if (index === 0) assert.equal(core.contentHash(changed), core.contentHash(job.agreement));
    await assert.rejects(job.client.commitOnSignature(job.jobId, changed, job.signedCreate), INVALID_EARLY, name);
    assert.deepEqual(delta(w, before), NONE, name);
  }
  // The refusal signed and published nothing, so the proposed job still holds its exact Agreement: it is committed once on the job
  // the last changed request named.
  assert.equal((await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate)).status, 'commitment-held');
  assert.deepEqual(delta(w, before), ONE_EACH, 'the exact Agreement is accepted once for the refused job');
});

test('a lost acknowledgement of an early commitment is reconciled by authenticated readback without a second signature or publication', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), job = await w.agree(host), before = effects(w);
  w.anchor.loseAcknowledgement = true;
  await assert.rejects(job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate), { name: 'SellerUnavailableError' });
  assert.deepEqual(delta(w, before), ONE_EACH, 'the CREATE was signed and stored; its acknowledgement was lost');
  // Inside the attempt's lease the operation is still pending: a fresh nonce is refused before any work.
  const pending = await w.rawEarly(host, job, earlyBody(job));
  assert.deepEqual({ status: pending.status, error: pending.body.error }, { status: 503, error: 'seller_effect_pending' });
  assert.deepEqual(delta(w, before), ONE_EACH);
  w.f.advance(PAST_LEASE_MS);
  const resumed = await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate);
  assert.deepEqual({ status: resumed.status, resumed: resumed.resumed }, { status: 'commitment-held', resumed: true });
  assert.deepEqual(delta(w, before), ONE_EACH, 'the readback adopts the CREATE already sent');
  assert.equal(durableSession(w.dataDirectory, job.jobId).commitment, undefined, 'the job holds no committed commitment');
});

test('a malformed early commitment request cannot fall through to the ordinary commitment', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), before = effects(w);
  const malformed = {
    'no Agreement': (job) => ({ jobId: job.jobId }),
    'no signed CREATE': (job) => ({ jobId: job.jobId, agreement: job.agreement }),
    'an extra member': (job) => ({ ...earlyBody(job), extra: true }),
    'a null Agreement': (job) => ({ ...earlyBody(job), agreement: null }),
  };
  // Each malformed request is the first early request of its own job.
  let job;
  for (const [index, [name, body]] of Object.entries(malformed).entries()) {
    job = await w.agree(host, jobNumbered(index));
    const answer = await w.rawEarly(host, job, body(job));
    assert.deepEqual({ status: answer.status, signed: answer.signed, error: answer.body.error }, { status: 422, signed: true, error: 'signature_agreement_invalid' }, name);
    assert.deepEqual(delta(w, before), NONE, name);
    const session = durableSession(w.dataDirectory, job.jobId);
    assert.deepEqual({ attempt: session.signatureCommitmentAttempt, commitment: session.commitment }, { attempt: undefined, commitment: undefined }, `${name}: the job is still only proposed`);
  }
  // The ordinary commitment of the last job still works once the buyer's Agreement is included.
  anchorAgreement(w, job);
  assert.equal((await job.client.commit(job.jobId)).status, 'committed');
  assert.equal(delta(w, before).publishes, 1);
});

test('after a restart a pre-signing unknown early attempt can only be read back and signs nothing', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), job = await w.agree(host), before = effects(w);
  w.anchor.readbackIndeterminate = true;
  const first = await w.rawEarly(host, job, earlyBody(job));
  assert.deepEqual({ status: first.status, error: first.body.error }, { status: 503, error: 'operation_uncertain' });
  assert.deepEqual(delta(w, before), NONE, 'nothing was signed or published');
  await host.close();
  assert.equal(durableSession(w.dataDirectory, job.jobId).signatureCommitmentAttempt, true, 'the unknown attempt is retained');
  const restarted = await w.start({ commitOnSignature: true });
  w.f.advance(PAST_LEASE_MS);
  const retry = await w.rawEarly(restarted, job, earlyBody(job));
  assert.deepEqual({ status: retry.status, error: retry.body.error }, { status: 503, error: 'operation_uncertain' });
  assert.deepEqual(delta(w, before), NONE, 'the retained attempt is read, not run again');
});

test('a repeated malformed early request signs and publishes nothing and leaves the job unchanged across a restart', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t);
  let host = await w.start({ commitOnSignature: true });
  const job = await w.agree(host);
  // Every other malformed shape, each agreed before the clock moves to the restart below.
  const malformed = {
    'no signed CREATE': (other) => ({ jobId: other.jobId, agreement: other.agreement }),
    'an extra member': (other) => ({ ...earlyBody(other), extra: true }),
    'a null Agreement': (other) => ({ ...earlyBody(other), agreement: null }),
  };
  const others = [];
  for (const [index, [name, shape]] of Object.entries(malformed).entries()) others.push({ name, shape, job: await w.agree(host, jobNumbered(index)) });
  const before = effects(w), body = { jobId: job.jobId };
  const stateRead = () => w.clientFor(host, job).agreementState(job.request.transportIdentity);
  const state = await stateRead();
  // A malformed request is refused before the transport reserves an effect, so a repeat is the same no-effect refusal, not a
  // recovery of the refusal before it.
  for (const { name, shape, job: other } of others) {
    for (const send of [0, 1]) {
      const answer = await w.rawEarly(host, other, shape(other));
      assert.deepEqual({ status: answer.status, signed: answer.signed, error: answer.body.error }, { status: 422, signed: true, error: 'signature_agreement_invalid' }, `${name}: send ${send}`);
      assert.deepEqual(delta(w, before), NONE, `${name}: send ${send}`);
      assert.equal(durableSession(w.dataDirectory, other.jobId).signatureCommitmentAttempt, undefined, `${name}: send ${send}: no early attempt exists`);
    }
  }
  // The same job's malformed request is refused on each send, immediately after one clean restart too.
  const expected = [[false, 422], [false, 422], [true, 422]];
  for (const [index, [restart, status]] of expected.entries()) {
    if (restart) {
      await host.close();
      host = await w.start({ commitOnSignature: true });
    }
    const answer = await w.rawEarly(host, job, body);
    assert.deepEqual({ status: answer.status, signed: answer.signed, error: answer.body.error }, { status, signed: true, error: 'signature_agreement_invalid' }, `request ${index}`);
    assert.deepEqual(delta(w, before), NONE, `request ${index}`);
    assert.equal(durableSession(w.dataDirectory, job.jobId).signatureCommitmentAttempt, undefined, `request ${index}: no early attempt exists`);
    assert.deepEqual(await stateRead(), state, `request ${index}: the public Agreement state is unchanged`);
  }
});

test('same-block inclusion keeps an early commitment held until the Agreement and commitment readbacks both verify', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), job = await w.agree(host), before = effects(w);
  // The buyer's Agreement is not yet readable, and the commitment lands in the Agreement's own block.
  w.f.controls.read = async () => ({ disposition: 'indeterminate', reason: 'TEST Agreement in the same block' });
  anchorAgreement(w, job);
  w.f.local.controls.timestamp = w.f.controls.agreement.receipt.blockRef.timestamp;
  assert.equal((await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate)).status, 'commitment-held');
  assert.deepEqual(delta(w, before), ONE_EACH, 'no Agreement read before signing or publishing');
  // The Agreement reads back present while the commitment does not: the ordinary commitment stays uncertain and the job held.
  w.f.controls.read = null;
  w.anchor.readbackIndeterminate = true;
  const oneSided = await w.post(host, job, PATHS.commitments, { jobId: job.jobId });
  assert.deepEqual({ status: oneSided.status, error: oneSided.body.error }, { status: 503, error: 'operation_uncertain' }, 'a one-sided readback leaves the outcome uncertain');
  const held = durableSession(w.dataDirectory, job.jobId);
  assert.deepEqual({ held: held.signatureCommitmentHeld, committed: held.commitment !== undefined }, { held: true, committed: false });
  // Both read back: the commitment is released with the commitment's own block, and nothing is published again.
  w.anchor.readbackIndeterminate = false;
  w.f.advance(PAST_LEASE_MS);
  const committed = await job.client.commit(job.jobId);
  assert.equal(committed.status, 'committed');
  const anchored = w.f.local.rows.get(core.finalityCommitmentAddress(job.jobId));
  assert.equal(committed.agreementAnchor.txRef.blockNumber, Number(anchored.receipt.blockRef.height));
  assert.equal(durableSession(w.dataDirectory, job.jobId).commitment !== undefined, true);
  assert.equal(delta(w, before).publishes, 1);
});

test('the host has no ephemeral mode: early commitment state is kept under the data directory and a durable-directory option is refused', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), elsewhere = await w.emptyDirectory();
  await assert.rejects(w.start({ commitOnSignature: true, durableDirectory: elsewhere }), { name: 'TypeError', message: 'unknown seller host option: durableDirectory' });
  await assertNoHostState(w.dataDirectory, 'the refusal opens no state of the host\'s own');
  assert.deepEqual(readdirSync(elsewhere), []);
  let host = await w.start({ commitOnSignature: true });
  const job = await w.agree(host), before = effects(w);
  const held = await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate);
  assert.equal(held.status, 'commitment-held');
  await host.close();
  const seller = join(w.dataDirectory, 'seller');
  assert.ok(existsSync(seller) && readdirSync(seller).length > 0, 'the agent keeps its state under the data directory');
  assert.equal(durableSession(w.dataDirectory, job.jobId).signatureCommitmentAttempt, true);
  host = await w.start({ commitOnSignature: true });
  assert.deepEqual(await w.clientFor(host, job).commitOnSignature(job.jobId, job.agreement, job.signedCreate), held, 'the restart reads the retained commitment');
  assert.deepEqual(delta(w, before), ONE_EACH);
});

test('a repeated early commitment request returns the held answer with one signature and one publication', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), job = await w.agree(host), before = effects(w);
  const publishing = w.anchor.holdPublish();
  const first = job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate);
  await publishing;
  const concurrent = await w.rawEarly(host, job, earlyBody(job));
  assert.deepEqual({ status: concurrent.status, error: concurrent.body.error }, { status: 503, error: 'seller_effect_pending' });
  w.anchor.releasePublish();
  const answer = await first;
  assert.equal(answer.status, 'commitment-held');
  assert.deepEqual(delta(w, before), ONE_EACH);
  for (let repeat = 0; repeat < 3; repeat++) {
    assert.deepEqual(await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate), answer, `repeat ${repeat}`);
    assert.deepEqual(delta(w, before), ONE_EACH, `repeat ${repeat}`);
  }
});

test('an early commitment with a changed signed CREATE and the exact Agreement is refused before any signature or publication', HOST_TEST, async (t) => {
  const w = await earlyHostWorld(t), host = await w.start({ commitOnSignature: true }), before = effects(w);
  // The buyer's CREATE of the same Agreement with another deadline: a self-consistent CREATE, correctly signed, of another payload.
  const otherCreate = (agreement) => {
    const changedAgreement = structuredClone(agreement);
    changedAgreement.terms.deadline += 1;
    return agreementCreateProjection(changedAgreement);
  };
  const changed = {
    'another CREATE\'s signature': (valid, other) => ({ ...structuredClone(valid), signature: other.signature }),
    'another CREATE\'s hash': (valid, other) => ({ ...structuredClone(valid), hash: other.hash }),
    'a signed CREATE of another payload': (_valid, other) => other,
  };
  // The Agreement is always the exact one; each changed CREATE is the first early request of its own job.
  for (const [index, [name, change]] of Object.entries(changed).entries()) {
    const job = await w.agree(host, jobNumbered(index)), signedProjection = change(job.signedCreate, otherCreate(job.agreement));
    await assert.rejects(job.client.commitOnSignature(job.jobId, job.agreement, signedProjection), (error) => {
      assert.deepEqual({ name: error.name, code: error.code, status: error.status }, { name: 'SellerRefusedError', ...INVALID_EARLY }, name);
      return true;
    });
    assert.deepEqual(delta(w, before), NONE, name);
    assert.equal(durableSession(w.dataDirectory, job.jobId).signatureCommitmentAttempt, undefined, `${name}: no early attempt is retained`);
  }
  const job = await w.agree(host);
  assert.equal((await job.client.commitOnSignature(job.jobId, job.agreement, job.signedCreate)).status, 'commitment-held');
  assert.deepEqual(delta(w, before), ONE_EACH);
});

test('an early commitment is signed and published while the buyer\'s Agreement write is still pending, and a host with the setting off starts no commitment', HOST_TEST, async (t) => {
  // On: the buyer's wrapper asks the host while the buyer's own Agreement write is held.
  const on = await earlyHostWorld(t), onHost = await on.start({ commitOnSignature: true }), job = await on.agree(onHost);
  let answered;
  const commitmentAnswered = new Promise((resolve) => { answered = resolve; });
  const bridge = { calls: 0, commitOnSignature: async (...args) => {
    bridge.calls++;
    const answer = await job.client.commitOnSignature(...args);
    on.events.push('commitment-answered');
    answered(answer);
    return answer;
  } };
  const held = on.heldAgreementAnchor(job.signedCreate);
  let settled = false;
  const writing = signatureCommitmentAnchor(held.anchor, bridge, true).anchorAgreement({ artifact: job.agreement }).finally(() => { settled = true; });
  const answer = await commitmentAnswered;
  assert.equal(answer.status, 'commitment-held');
  assert.deepEqual(on.events, ['agreement-write-started', 'commitment-write-started', 'commitment-write-completed', 'commitment-answered'],
    'both writes started before either completed');
  assert.equal(settled, false, 'the buyer\'s Agreement write is still pending');
  held.release();
  assert.deepEqual(await writing, { disposition: 'submitted' });
  assert.equal(on.events.at(-1), 'agreement-write-completed');
  assert.deepEqual({ signatures: on.commitmentSignatures(), publishes: on.counts.publishes, calls: bridge.calls }, { signatures: 1, publishes: 1, calls: 1 });

  // Off: the wrapper is the buyer's own anchor, unchanged, and the host is never asked.
  const off = await earlyHostWorld(t), offHost = await off.start({ commitOnSignature: false }), offJob = await off.agree(offHost);
  const offBridge = { calls: 0, commitOnSignature: async () => { offBridge.calls++; } };
  const offHeld = off.heldAgreementAnchor(offJob.signedCreate), unwrapped = signatureCommitmentAnchor(offHeld.anchor, offBridge, false);
  assert.equal(unwrapped, offHeld.anchor);
  const offWriting = unwrapped.anchorAgreement({ artifact: offJob.agreement });
  offHeld.release();
  assert.deepEqual(await offWriting, { disposition: 'submitted' });
  assert.deepEqual(off.events, ['agreement-write-started', 'agreement-write-completed']);
  assert.deepEqual({ signatures: off.commitmentSignatures(), publishes: off.counts.publishes, calls: offBridge.calls }, { signatures: 0, publishes: 0, calls: 0 });
  // A buyer that asks an off host anyway gets the unmounted route's unsigned 404.
  assert.deepEqual(label404(await off.rawEarly(offHost, offJob, earlyBody(offJob))), UNMOUNTED);
});

test('the public profile refuses early commitment before creating seller state', HOST_TEST, async t => {
  const w = await earlyHostWorld(t, { ownNetwork: false });
  await assert.rejects(w.start({ commitOnSignature: true }), { code: 'commit_on_signature_invalid' });
  await assertNoHostState(w.dataDirectory);
});

test('the public profile refuses switching an existing off folder to early commitment', HOST_TEST, async t => {
  const w = await earlyHostWorld(t, { ownNetwork: false });
  await (await w.start({ commitOnSignature: false })).close();
  await assert.rejects(w.start({ commitOnSignature: true }), { code: 'commit_on_signature_invalid', message: 'commitOnSignature requires an own-network profile' });
  assert.equal(JSON.parse(readFileSync(join(w.dataDirectory, 'kit-format.json'), 'utf8')).commitOnSignature, undefined);
});
