import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { engageFixtureDeploymentSeam, FIXTURE_EVIDENCE_KEYS, openFixtureDeploymentAdmission } from './helpers/fixture-deployment-seam.mjs';
import { initialize, load } from './helpers/fixture-deployment-seam-hook.mjs';

const kit = fileURLToPath(new URL('../', import.meta.url));
const seamUrl = new URL('./helpers/fixture-deployment-seam.mjs', import.meta.url).href;
const original = new URL('../src/devnet-demo/deployment-qualification.mjs', import.meta.url).href;
const served = original + '?fixture-deployment-seam';
engageFixtureDeploymentSeam({ kit });

const { T0, spyTransactionSignatures, jsonResponse, ok } = await import('./helpers/seller-node-wallet-world.mjs');
const { inSessionPass, walletSessionWorld } = await import('./helpers/seller-wallet-session-world.mjs');
const { createSellerSessionHostWorld } = await import('./helpers/seller-session-host-world.mjs');
const { shippedEvidenceReader } = await import('./helpers/shipped-build-evidence.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { agreementRequest } = await import('../../dacs-client/test/helpers/tp1-node-fixture.mjs');

const digest = label => createHash('sha256').update('TEST-' + label).digest('hex');
const endpoint = 'https://127.0.0.1:8443/';
const launch = Object.freeze({ authority: 'fixture', endpoint, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
  runId: digest('run').slice(0, 32), nodePublicKey: digest('node'), tlsCertificateSha256: digest('certificate') });
const reviewed = shippedEvidenceReader({ endpoint, clock: { now: () => T0 } });
const open = (expected = launch, readDeploymentEvidence = () => expected) => openFixtureDeploymentAdmission({ expected, readDeploymentEvidence });
function admit(t, ...inputs) {
  const admission = open(...inputs);
  t.after(admission.close);
  return admission;
}

// Count actual transaction signatures separately from the node's two receipts.
async function sessionFor(t, { readDeploymentEvidence }, nodeScript) {
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await walletSessionWorld(t, { options: { endpoint, readDeploymentEvidence }, nodeScript });
  const { session } = await world.finalize();
  const effects = count => assert.deepEqual([signatures.length, world.node.confirms.length, world.node.broadcasts.length], [count, count, count]);
  const publish = () => world.port.artifactAnchor.publish({ logicalAddress: 'dacs1:listing:fixture-report:1', artifact: fixtureListing(world.signer, { now: T0 }),
    artifactKind: 'Listing', operationClass: 'job-create', currentAuthorization: () => true });
  const refused = async (details, code) => {
    await assert.rejects(publish(), error => {
      assert.equal(error.code, 'deployment_unqualified');
      assert.equal(error.details, details);
      if (code) {
        assert.ok(error.cause instanceof Error);
        assert.equal(error.cause.code, code);
      }
      return true;
    });
    effects(0);
  };
  const write = async () => {
    const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
    const answer = await inSessionPass(session, wallet, await agreementRequest({ session: { wallet }, node: world.node }));
    assert.equal(answer.success, true, JSON.stringify(answer));
    effects(1);
  };
  return { world, session, write, refused, effects };
}

test("over the production host and wallet session on a loopback node endpoint, an admitted six-key fixture reader lets a job commit through the seller's own writes, and the host's close closes the admission", async (t) => {
  const admission = admit(t);
  const world = await createSellerSessionHostWorld(t, { endpoint, readDeploymentEvidence: admission.readDeploymentEvidence,
    onLease: ({ lease }) => lease.register(admission.close) });
  const { outcome } = await world.job.runTo('commitment');
  assert.equal(outcome.body.status, 'committed', JSON.stringify(outcome.body));
  assert.ok(world.node.broadcasts.length > 0);
  await world.stopHost();
  await assert.rejects(admission.readDeploymentEvidence({}), { code: 'fixture_admission_closed' });
});

test("over the real wallet session on a loopback node endpoint, an admitted six-key fixture reader qualifies the node and one CREATE is signed, confirmed and broadcast once", async (t) => {
  const expected = { ...launch };
  let reads = 0;
  const admission = admit(t, expected, ({ signal }) => {
    assert.equal(signal.aborted, false);
    reads++;
    return launch;
  });
  expected.runId = digest('other').slice(0, 32);
  await (await sessionFor(t, admission)).write();
  assert.equal(reads, 3);
});

test("with the seam engaged, a reader that was never admitted takes the live check: eight-key reviewed-build evidence still writes and the six-key fixture evidence is refused node_build_unverified with nothing signed or sent", async (t) => {
  await t.test('a reviewed build qualifies', async (t) => {
    await (await sessionFor(t, { readDeploymentEvidence: reviewed })).write();
  });
  await t.test('a plain fixture reader is refused', async (t) => {
    await (await sessionFor(t, { readDeploymentEvidence: () => launch })).refused('node_build_unverified');
  });
});

const without = key => Object.fromEntries(Object.entries(launch).filter(([name]) => name !== key));
const invalid = code => ({ name: 'TypeError', code, message: new RegExp('^' + code) });

test("openFixtureDeploymentAdmission refuses fixture_admission_input_invalid for a missing, extra or malformed expected field, a label other than fixture, a non-loopback or non-canonical endpoint, or a reader that is not a function", async (t) => {
  const rejects = invalid('fixture_admission_input_invalid');
  assert.deepEqual(FIXTURE_EVIDENCE_KEYS, Object.keys(launch).sort());
  assert.ok(Object.isFrozen(FIXTURE_EVIDENCE_KEYS));
  for (const key of FIXTURE_EVIDENCE_KEYS) assert.throws(() => open(without(key)), rejects);
  for (const key of ['chainIdentity', 'runId', 'nodePublicKey', 'tlsCertificateSha256']) {
    for (const value of [launch[key].toUpperCase(), launch[key].slice(1)]) assert.throws(() => open({ ...launch, [key]: value }), rejects);
  }
  for (const value of ['https://rpc.example.invalid/', 'http://127.0.0.1:8443/', 'https://127.0.0.1:0/', 'https://127.0.0.1:65536/',
    'https://127.0.0.1:08443/', 'https://127.0.0.1:8443']) assert.throws(() => open({ ...launch, endpoint: value }), rejects);
  for (const value of [null, [], { ...launch, extra: true }, { ...launch, authority: 'live' }]) assert.throws(() => open(value), rejects);
  assert.throws(() => open(launch, null), rejects);
  assert.ok(Object.isFrozen(admit(t)));
});

test("openFixtureDeploymentAdmission refuses fixture_admission_open while another admission is open in the process, and opens again once that admission is closed", async (t) => {
  const admission = admit(t);
  assert.throws(() => open(null), invalid('fixture_admission_input_invalid'));
  assert.throws(() => open(), { code: 'fixture_admission_open' });
  await admission.close();
  assert.deepEqual(await admit(t).readDeploymentEvidence({}), launch);
  await assert.rejects(admission.readDeploymentEvidence({}), { code: 'fixture_admission_closed' });
});

test("in a process that never engaged the seam, openFixtureDeploymentAdmission refuses fixture_seam_not_engaged", () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { openFixtureDeploymentAdmission } from '${seamUrl}';
    assert.throws(() => openFixtureDeploymentAdmission({}), { code: 'fixture_seam_not_engaged' });
  `], { env: {}, stdio: 'pipe' });
});

test("engageFixtureDeploymentSeam refuses fixture_seam_input_invalid for a relative path or a directory without the seller wallet and qualification modules, and fixture_seam_engaged once the process is engaged", () => {
  for (const path of ['.', kit + 'test', kit + 'absent']) assert.throws(() => engageFixtureDeploymentSeam({ kit: path }), invalid('fixture_seam_input_invalid'));
  assert.throws(() => engageFixtureDeploymentSeam({ kit }), { code: 'fixture_seam_engaged' });
});

test("the seam hook serves the qualification module with exactly its four anchor lines changed, leaves every other module unchanged, and refuses fixture_seam_anchor_missing when an anchor line is absent or appears twice", async () => {
  initialize({ served, seamUrl });
  const source = readFileSync(new URL(original), 'utf8');
  const next = { format: 'module', source };
  for (const url of [original, original + '?other', seamUrl]) assert.equal(await load(url, {}, () => next), next);
  const lines = source.split('\n');
  const [header, ...changed] = (await load(served, {}, () => next)).source.split('\n');
  assert.equal(header, `import { fixtureRouteFor as seamRouteFor, fixtureBuildOf as seamBuildOf, fixtureOrderEnd as seamOrderEnd, assertFixtureAdmissionOpen as seamStillOpen } from '${seamUrl}';`);
  const anchors = lines.filter(line => /const problem = deploymentEvidenceProblem\(evidence\);|const build = reviewedBuildOf|if \(version !== build.reportedVersion|const authorityClass = authorityClassOf/.test(line));
  assert.equal(anchors.length, 4);
  const [orders, review, version, authority] = anchors;
  lines.splice(lines.indexOf(orders), 0, '  if (seamRouteFor(readDeploymentEvidence)) return seamOrderEnd(readDeploymentEvidence, evidence, refusal);');
  lines[lines.indexOf(review)] = review.replace('reviewedBuildOf', 'seamRouteFor(readDeploymentEvidence) ? seamBuildOf(readDeploymentEvidence, evidence, binding, refusal) : reviewedBuildOf');
  lines[lines.indexOf(version)] = version.replace('version !==', 'build.fixture !== true && version !==');
  lines.splice(lines.indexOf(authority) + 1, 0, '      if (build.fixture === true) seamStillOpen(readDeploymentEvidence, refusal);');
  assert.deepEqual(changed, lines);
  for (const anchor of anchors) {
    for (const broken of [source.replace(anchor, ''), source + '\n' + anchor]) {
      await assert.rejects(load(served, {}, () => ({ ...next, source: broken })), error =>
        error.code === 'fixture_seam_anchor_missing' && error.message.includes(served) && error.message.includes(anchor.trim()));
    }
  }
});

test("an admitted reader whose answer changes one of the six fields, adds or drops a key, or carries the eight live keys is refused node_build_unverified with cause fixture_evidence_mismatch, and nothing is signed or sent", async (t) => {
  let answer;
  const { refused } = await sessionFor(t, admit(t, launch, () => answer));
  const changed = { authority: 'live', endpoint: 'https://127.0.0.1:8444/', runId: digest('foreign').slice(0, 32),
    chainIdentity: digest('foreign'), nodePublicKey: digest('other node'), tlsCertificateSha256: digest('other certificate') };
  const variations = FIXTURE_EVIDENCE_KEYS.flatMap(key => [without(key), { ...launch, [key]: changed[key] }]);
  for (answer of [...variations, { ...launch, extra: true }, [], await reviewed()]) {
    await refused('node_build_unverified', 'fixture_evidence_mismatch');
  }
});

test("the seller factory's last order time has no end for an admitted reader's own launch; a changed or live answer, a closed admission and a reader that was never admitted are refused", async (t) => {
  const { lastNewOrderAt } = await import(served);
  const last = readDeploymentEvidence => lastNewOrderAt({ readDeploymentEvidence, deadlineSecAfterCommit: 3600 });
  const refused = (read, details, cause) => assert.rejects(last(read), error =>
    error.code === 'deployment_unqualified' && error.details === details && (cause === undefined || error.cause.code === cause));
  let answer = launch;
  const admission = admit(t, launch, () => answer);
  assert.equal(await last(admission.readDeploymentEvidence), undefined);
  for (answer of [without('runId'), { ...launch, runId: digest('foreign').slice(0, 32) }, { ...launch, extra: true }, await reviewed()]) {
    await refused(admission.readDeploymentEvidence, 'node_build_unverified', 'fixture_evidence_mismatch');
  }
  await admission.close();
  await refused(admission.readDeploymentEvidence, 'node_build_unavailable');
  await refused(async () => launch, 'node_build_unverified');
  assert.equal(typeof await last(reviewed), 'number');
});

test("an admission whose expected endpoint or chain identity is not the session binding's is refused node_build_unverified with cause fixture_binding_mismatch, and nothing is signed or sent", async (t) => {
  for (const change of [{ endpoint: 'https://127.0.0.1:8444/' }, { chainIdentity: digest('another chain') }]) {
    await t.test(Object.keys(change)[0], async (t) => {
      await (await sessionFor(t, admit(t, { ...launch, ...change }))).refused('node_build_unverified', 'fixture_binding_mismatch');
    });
  }
});

test("a closed admission refuses before its evidence read, node_build_unavailable with cause fixture_admission_closed, and nothing is signed or sent", async (t) => {
  let calls = 0;
  const admission = admit(t, launch, () => { calls++; return launch; });
  await admission.close();
  await (await sessionFor(t, admission)).refused('node_build_unavailable', 'fixture_admission_closed');
  assert.equal(calls, 0);
});

test("closing an admission during its awaited evidence read refuses that qualification with cause fixture_admission_closed, ignores the late answer, and resolves close once the read settled; a second close returns the same promise", async (t) => {
  const started = Promise.withResolvers(), held = Promise.withResolvers();
  const admission = admit(t, launch, ({ signal }) => {
    started.resolve(signal);
    return held.promise;
  });
  const { refused } = await sessionFor(t, admission);
  const pending = refused('node_build_unavailable', 'fixture_admission_closed');
  const signal = await started.promise;
  const closing = admission.close();
  assert.equal(admission.close(), closing);
  assert.equal(signal.aborted, true);
  await closing;
  await pending;
  held.resolve(launch);
  await assert.rejects(admission.readDeploymentEvidence({}), { code: 'fixture_admission_closed' });
});

const versionReply = version => jsonResponse(ok({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
  chainId: 1, nodeVersion: { version } }));
const networkScript = respond => row => row.body?.params[0]?.message === 'getNetworkInfo' ? respond() : undefined;

test("closing an admission while the node version read is pending refuses that qualification after the read with cause fixture_admission_closed, and nothing is signed or sent", async (t) => {
  const started = Promise.withResolvers(), held = Promise.withResolvers();
  let qualifying = false;
  const admission = admit(t, launch, () => { qualifying = true; return launch; });
  const { refused } = await sessionFor(t, admission, networkScript(() => {
    if (!qualifying) return;
    started.resolve();
    return held.promise;
  }));
  const pending = refused('node_build_unavailable', 'fixture_admission_closed');
  await started.promise;
  await admission.close();
  held.resolve(versionReply('fixture'));
  await pending;
});

test("on the fixture route a connection that changes during the read refuses node_build_drift, and nothing is signed or sent", async (t) => {
  const admission = admit(t);
  const { session, world, effects } = await sessionFor(t, admission);
  const { binding } = world.stages;
  let local = binding.local;
  world.node.reply = networkScript(() => {
    local = { ...local, connectionId: local.connectionId + '-changed' };
    return versionReply('fixture');
  });
  // Supply a changing connection to the wallet's copy of the gate without replacing the session's fenced owner.
  const { assertQualifiedDeployment } = await import(served);
  await assert.rejects(assertQualifiedDeployment({ phase: 'sign', binding, observer: session.observer, source: session.transport,
    currentLocal: () => local, readDeploymentEvidence: admission.readDeploymentEvidence, clock: { now: () => T0 } }),
  { code: 'deployment_unqualified', details: 'node_build_drift' });
  assert.notEqual(local.connectionId, binding.local.connectionId);
  effects(0);
});

test("on the fixture route a node with no version answer refuses node_build_unverified, and nothing is signed or sent", async (t) => {
  const { refused } = await sessionFor(t, admit(t), networkScript(() => versionReply(undefined)));
  await refused('node_build_unverified');
});

test("on the fixture route a node reporting a version other than the reviewed build is admitted and its write is sent", async (t) => {
  const { write } = await sessionFor(t, admit(t), networkScript(() => versionReply('fixture')));
  await write();
});

test('a failed host start releases its registered admission and the next launch can open one', async (t) => {
  const admission = admit(t);
  const stopped = new Error('stop during construction');
  await assert.rejects(createSellerSessionHostWorld(t, { endpoint, readDeploymentEvidence: admission.readDeploymentEvidence,
    onLease: ({ lease }) => { lease.register(admission.close); throw stopped; } }), error => error === stopped);
  await assert.rejects(admission.readDeploymentEvidence({}), { code: 'fixture_admission_closed' });
  assert.deepEqual(await admit(t).readDeploymentEvidence({}), launch);
});

test('concurrent reads forward independent caller signals and close drains both without waiting for the inner reader', async (t) => {
  const signals = [], both = Promise.withResolvers();
  const admission = admit(t, launch, ({ signal }) => {
    signals.push(signal);
    if (signals.length === 2) both.resolve();
    return new Promise(() => {});
  });
  const caller = new AbortController();
  const completed = [];
  const read = signal => admission.readDeploymentEvidence({ signal }).then(() => assert.fail('unexpected evidence'), error => completed.push(error.code));
  const pending = [read(caller.signal), read()];
  await both.promise;
  caller.abort();
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false]);
  await admission.close();
  assert.deepEqual(completed, ['fixture_admission_closed', 'fixture_admission_closed']);
  assert.ok(signals[1].aborted);
  await Promise.all(pending);
});
