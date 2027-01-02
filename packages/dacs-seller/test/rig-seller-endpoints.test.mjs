import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { createQualificationObserverSource, tp1AuthorityLabel } from '@kynesyslabs/dacs-client/node-wallet';
import { fakeHttpsRigNode, fakeNode, silentStderr } from './helpers/rig-test-fixture.mjs';
import { postDirectoryHint } from '../src/cli/directory-hint.mjs';
import { readPackagedListingEvidence, sellerNodeConnection, sellerPublicationAuthority } from '../src/cli/seller-composition.mjs';
import { openDoctorNode } from '../src/devnet-demo/doctor-node.mjs';
import {
  QUALIFIED_NODE_BUILDS,
  assertQualifiedDeployment,
  assertReleaseQualification,
  createVerifiedDeploymentEvidenceReader,
  readPackagedDeploymentRecord,
  readQualificationObservation,
} from '../src/devnet-demo/deployment-qualification.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../src/dacs/demos-sr2-adapter.mjs';
import { createPassiveListingReader } from '../src/devnet-demo/passive-listing-reader.mjs';

const silentErr = silentStderr;
const SELLER_CLAIM = `did:demos:agent:${'1'.repeat(64)}`;
const LISTING_ADDR = `stor-${'a'.repeat(40)}`;

function makeNetworkInfoWithValues(base, targetCount) {
  // Count JSON values (each object/array/primitive counts as 1).
  const countValues = (v) => {
    if (v === null || typeof v !== 'object') return 1;
    if (Array.isArray(v)) return 1 + v.reduce((n, x) => n + countValues(x), 0);
    return 1 + Object.values(v).reduce((n, x) => n + countValues(x), 0);
  };
  const copy = structuredClone(base);
  copy.extraFields = {};
  let i = 0;
  while (countValues(copy) < targetCount) copy.extraFields[`k${i++}`] = 1;
  assert.equal(countValues(copy), targetCount);
  return copy;
}

test('directory-hint enforces exact rig directoryOrigins and forbids writes in recovery', async (t) => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });

  const dirOrigin = `http://127.0.0.1:${server.address().port}`;
  const node = await fakeNode(t, { directoryOrigins: [dirOrigin] });
  const hint = { primaryClaim: SELLER_CLAIM, displayName: 'Shop', listingAnchors: [LISTING_ADDR] };

  // Without a profile, http loopback directory origin stays refused.
  await assert.rejects(() => postDirectoryHint({ directoryOrigin: dirOrigin, hint }), (err) => err.code === 'directory_hint_failed' && err.cause === 'input-invalid');
  assert.equal(hits.length, 0);

  await withRigProfile(node.options.out, async () => {
    // Prefix, DNS, and other port are refused before any HTTP send.
    await assert.rejects(() => postDirectoryHint({ directoryOrigin: `${dirOrigin}/extra`, hint }), (err) => err.code === 'directory_hint_failed' && err.cause === 'input-invalid');
    await assert.rejects(() => postDirectoryHint({ directoryOrigin: 'http://localhost:' + server.address().port, hint }), (err) => err.code === 'directory_hint_failed' && err.cause === 'input-invalid');
    await assert.rejects(() => postDirectoryHint({ directoryOrigin: 'http://127.0.0.1:9', hint }), (err) => err.code === 'directory_hint_failed' && err.cause === 'input-invalid');
    assert.equal(hits.length, 0);

    // Exact listed origin succeeds.
    const result = await postDirectoryHint({ directoryOrigin: dirOrigin, hint });
    assert.deepEqual(result, { outcome: 'registered', status: 200 });
    assert.equal(hits.length, 1);
  }, silentErr());

  // Recovery mode refuses before sending.
  await withRigRecovery(node.options.out, async () => {
    await assert.rejects(() => postDirectoryHint({ directoryOrigin: dirOrigin, hint }), (err) => err.code === 'rig_profile_invalid' && err.reason === 'read_only');
    assert.equal(hits.length, 1);
  }, silentErr());
});

test('deployment qualification reads 320 values with and without a rig profile and refuses build or chain drift', async (t) => {
  // 1. Unselected: 320 values passes, 321 values is refused.
  const tp1Build = QUALIFIED_NODE_BUILDS[0];
  const tp1RecordBytes = readFileSync(new URL('../vectors/testnet-records/deployment-record.json', import.meta.url));
  const tp1Payload = JSON.parse(tp1RecordBytes.toString('utf8')).payload;
  const tp1Clock = { now: () => tp1Payload.observedAt + 1000 };
  const tp1ReadEvidence = createVerifiedDeploymentEvidenceReader({ recordBytes: tp1RecordBytes, evidenceMaxAgeMs: 2_592_000_000, clock: tp1Clock });

  const rc35 = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false, artifactSha256: '3'.repeat(64) };
  const makeTp1Inputs = async (infoValues, nodeVersion = { version: tp1Build.reportedVersion }) => {
    const info = makeNetworkInfoWithValues({ chainId: 1, nodeVersion, forks: { osDenomination: { activated: true } } }, infoValues);
    const fakeFetch = async (_url, opts) => {
      const { message, data } = JSON.parse(opts.body).params[0];
      let body;
      if (message === 'getNetworkInfo') body = { result: 200, response: info, require_reply: false, extra: '' };
      else if (message === 'getBlockByNumber' && data?.blockNumber === 0) body = { result: 200, response: { number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }, require_reply: false, extra: null };
      else body = { result: 400, response: 'error', require_reply: false, extra: null };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const doctorNode = openDoctorNode({ rpcUrl: tp1Payload.endpoint, sellerClaim: SELLER_CLAIM, fetchImpl: fakeFetch });
    t.after(() => doctorNode.close());
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: doctorNode.owner.currentLocal(), readAuthority: doctorNode.readAuthority });
    const { observer, source, currentLocal } = await createQualificationObserverSource({ owner: doctorNode.owner, binding, clock: tp1Clock });
    return { binding, currentLocal, observer, readDeploymentEvidence: tp1ReadEvidence, source, clock: tp1Clock };
  };

  const unselectedObs320 = await readQualificationObservation(await makeTp1Inputs(320));
  assert.equal(unselectedObs320.reportedVersion, tp1Build.reportedVersion);
  const tp1Inputs321 = await makeTp1Inputs(321);
  await assert.rejects(() => readQualificationObservation(tp1Inputs321), (err) => err.code === 'deployment_unqualified' && err.details === 'node_build_unverified');

  const unlisted = await makeTp1Inputs(261, rc35);
  await assert.rejects(() => readQualificationObservation(unlisted),
    err => err.code === 'deployment_unqualified' && err.details === 'node_build_drift' && /another version than the reviewed build/.test(err.message));

  // 2. Under a rig profile: 320 values passes, 321 refused; commit/dirty/chainId 1 drift refused; recovery forbids write.
  const node = await fakeHttpsRigNode(t, {}, rc35);
  const other = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });

  let savedObs320, savedPayload, savedClock;
  await withRigProfile(node.httpsProfilePath, async (rig) => {
    const recordBytes = await readPackagedDeploymentRecord();
    const clock = { now: () => rig.deployment.payload.observedAt + 1000 };
    savedClock = clock;
    savedPayload = rig.deployment.payload;
    const readDeploymentEvidence = createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: 2_592_000_000, clock });
    const doctorNode = openDoctorNode({ rpcUrl: `${node.httpsRpc}/`, sellerClaim: SELLER_CLAIM, fetchImpl: node.fetchImpl });
    t.after(() => doctorNode.close());
    const binding = await bindTp1Profile({
      record: rig.record,
      local: doctorNode.owner.currentLocal(),
      readAuthority: async ({ local, sessionId, participants }) => ({
        local,
        chainIdentity: rig.chain.genesisHash,
        provenance: `rig-test:${rig.recordDigest.slice(0, 16)}`,
        sessionId,
        participants,
      }),
    });
    const { observer, source, currentLocal } = await createQualificationObserverSource({ owner: doctorNode.owner, binding, clock });

    // 320 values accepted under rig.
    const info320 = makeNetworkInfoWithValues(node.info, 320);
    node.setHandler((message, _data, res) => {
      if (message !== 'getNetworkInfo') return false;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: info320, require_reply: false, extra: '' }));
      return true;
    });
    const obs320 = await readQualificationObservation({ binding, currentLocal, observer, readDeploymentEvidence, source, clock });
    assert.equal(obs320.commit, rig.deployment.payload.commit);
    savedObs320 = obs320;

    assert.equal(obs320.commit, rc35.commit);
    assert.equal(obs320.artifactSha256, rc35.artifactSha256);
    let artifactReads = 0;
    node.setHandler((message, _data, res) => {
      if (message !== 'getNetworkInfo') return false;
      res.setHeader('content-type', 'application/json');
      const response = ++artifactReads === 1 ? node.info : { ...node.info, nodeVersion: { ...rc35, artifactSha256: '4'.repeat(64) } };
      res.end(JSON.stringify({ result: 200, response, require_reply: false, extra: '' }));
      return true;
    });
    await assert.rejects(() => readQualificationObservation({ binding, currentLocal, observer, readDeploymentEvidence, source, clock }),
      err => err.code === 'deployment_unqualified' && err.details === 'node_build_drift');

    assert.equal(artifactReads, 2);
    // A mismatch on the very first answer must also fail the connection check.
    await assert.rejects(() => readQualificationObservation({ binding, currentLocal, observer, readDeploymentEvidence, source, clock }),
      err => err.code === 'deployment_unqualified' && err.details === 'node_build_unavailable');

    // 321 values refused under rig.
    const info321 = makeNetworkInfoWithValues(node.info, 321);
    node.setHandler((message, _data, res) => {
      if (message !== 'getNetworkInfo') return false;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: info321, require_reply: false, extra: '' }));
      return true;
    });
    await assert.rejects(() => readQualificationObservation({ binding, currentLocal, observer, readDeploymentEvidence, source, clock }),
      (err) => err.code === 'deployment_unqualified' && err.details === 'node_build_unverified');

    // Changed commit refused (both on immediate drift and on second-call drift during readServingBuild).
    let infoCalls = 0;
    node.setHandler((message, _data, res) => {
      if (message !== 'getNetworkInfo') return false;
      infoCalls += 1;
      const reply = infoCalls === 1 ? node.info : { ...structuredClone(node.info), nodeVersion: { ...node.info.nodeVersion, commit: 'f'.repeat(40) } };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: reply, require_reply: false, extra: '' }));
      return true;
    });
    await assert.rejects(() => assertQualifiedDeployment({ phase: 'sign', binding, currentLocal, observer, readDeploymentEvidence, source, clock }),
      (err) => err.code === 'deployment_unqualified' && err.details === 'node_build_drift');

    // Changed dirty flag refused with node_build_drift when it drifts between observe and readNodeInfo.
    infoCalls = 0;
    node.setHandler((message, _data, res) => {
      if (message !== 'getNetworkInfo') return false;
      infoCalls += 1;
      const reply = infoCalls === 1 ? node.info : { ...structuredClone(node.info), nodeVersion: { ...node.info.nodeVersion, dirty: true } };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: reply, require_reply: false, extra: '' }));
      return true;
    });
    await assert.rejects(() => assertQualifiedDeployment({ phase: 'sign', binding, currentLocal, observer, readDeploymentEvidence, source, clock }),
      (err) => err.code === 'deployment_unqualified' && err.details === 'node_build_drift');

    // Node reporting chainId 1 refused.
    node.setHandler((message, _data, res) => {
      if (message !== 'getNetworkInfo') return false;
      const drifted = structuredClone(node.info);
      drifted.chainId = 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: drifted, require_reply: false, extra: '' }));
      return true;
    });
    await assert.rejects(() => assertQualifiedDeployment({ phase: 'sign', binding, currentLocal, observer, readDeploymentEvidence, source, clock }),
      (err) => ['deployment_unqualified', 'rig_profile_invalid', 'rig_chain_refused'].includes(err.code));
    node.setHandler(null);
  }, silentErr());

  // Observation made under rig A is refused under rig B.
  await withRigProfile(other.options.out, async () => {
    assert.throws(() => assertReleaseQualification(savedObs320, savedPayload, { clock: savedClock }), (err) => err.code === 'network_profile_mismatch');
  }, silentErr());
});

test('seller composition, passive reader, and SR-2 adapter follow the active profile and refuse cross-network calls', async (t) => {
  const node = await fakeHttpsRigNode(t);
  const other = await fakeNode(t, { sellerOrigins: ['http://127.0.0.1:8797'] });

  let rigAdapter;
  let rigPassive;
  await withRigProfile(node.httpsProfilePath, async (rig) => {
    const conn = sellerNodeConnection({ rpcUrl: `${node.httpsRpc}/` });
    assert.equal(conn.endpoint, `${node.httpsRpc}/`);
    assert.throws(() => sellerNodeConnection({ rpcUrl: 'http://127.0.0.1:9/' }), (err) => err.code === 'transport_mismatch');
    assert.equal(sellerPublicationAuthority(), tp1AuthorityLabel({ recordDigest: rig.recordDigest }));

    const evidence = await readPackagedListingEvidence();
    assert.equal(evidence.railAuthority.rail.railId, 'demos-native:DEM');
    assert.equal(evidence.railAuthority.stewardClaim, rig.railRecord.stewardClaim);
    assert.equal(typeof evidence.readDeploymentEvidence, 'function');

    rigAdapter = createDemosSr2Adapter({
      rpcUrl: `${node.httpsRpc}/`,
      journal: createInMemoryDemosSr2Journal(),
      fetchImpl: node.fetchImpl,
      identityRecord: rig.record,
      observeIdentity: async () => rig.chain.genesisHash,
    });
    rigPassive = createPassiveListingReader({ endpoint: `${node.httpsRpc}/`, fetchImpl: node.fetchImpl });
    t.after(() => rigPassive.close());
  }, silentErr());

  // Objects created under one profile refuse when called outside or under another profile.
  await assert.rejects(() => rigAdapter.read('dacs4:listing:x', { expectedWriter: SELLER_CLAIM }), (err) => err.code === 'network_profile_mismatch');
  await assert.rejects(() => rigPassive.readPublishedListing({ logicalAddress: 'dacs4:listing:x', writer: SELLER_CLAIM }), (err) => err.code === 'network_profile_mismatch');
  await withRigProfile(other.options.out, async () => {
    await assert.rejects(() => rigAdapter.read('dacs4:listing:x', { expectedWriter: SELLER_CLAIM }), (err) => err.code === 'network_profile_mismatch');
  }, silentErr());
});
