// A paid job's payments-route CREATE stopped by KILL: one signed and never sent resumes once on the buyer's explicit request after
// restart, and one stopped before its signature has no retained candidate and goes on with the buyer's next claim.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import DatabaseSync from 'better-sqlite3';
import { sha256Hex } from '@kynesyslabs/dacs';

const { storeOver } = await import('./helpers/suspension-world.mjs');
const { PAST_LEASE_MS, resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { manualApprovalFor } = await import('./helpers/seller-wallet-session-world.mjs');
const { suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { SUSPENSIONS_ROOT } = await import('../src/dacs/effect-history.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');

const RESUME_TEST = { timeout: 300_000 };
const LANES = Object.freeze({
  Deliverable: { address: deliverableAddress, artifactKind: 'Deliverable' },
  SettlementEvidence: { address: deliveryEvidenceAddress, artifactKind: 'SettlementEvidence' },
});
// The job's buyer hold row and capacity allocation rows in the host's transport store, and the node's transaction nonce.
function holdState(r, jobId) {
  const db = new DatabaseSync(join(r.files.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try {
    return { holds: db.prepare('SELECT * FROM kit_job_holds WHERE jobId = ?').all(jobId),
      allocations: db.prepare('SELECT jobId, allocationId, state FROM kit_allocations WHERE jobId = ?').all(jobId), nonce: r.node.nonce };
  } finally { db.close(); }
}
const states = (dataDirectory, operationId) => {
  const directory = join(dataDirectory, ...SUSPENSIONS_ROOT, sha256Hex(operationId));
  return readdirSync(directory).sort().map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')));
};

// A paid job whose payments CREATE at `address` observes KILL as the node answers its first confirmTx: signed, never sent. KILL is
// removed and the host restarts. Resolves the CREATE's scope, its suspended record and the retained CREATE.
async function stoppedPaymentCreate(r, jobId, address) {
  const kill = join(r.files.dataDirectory, 'KILL');
  let stopped = false;
  r.world.addReply((row) => {
    const call = row.body?.params?.[0];
    if (!stopped && call?.extra === 'confirmTx' && call.data?.content?.data?.[1]?.metadata?.logicalAddress === address) { stopped = true; writeFileSync(kill, ''); }
    return undefined;
  });
  const answer = await r.pay(jobId);
  assert.equal(stopped, true, `KILL was written at the CREATE's confirmation: ${JSON.stringify(answer.body)}`);
  const scope = await r.scope(jobId, address), suspended = await storeOver(r.files.dataDirectory).latest(scope.operationId);
  assert.equal(suspended?.state, 'suspended', 'the stop is recorded under the CREATE\'s operation id');
  assert.deepEqual([r.broadcasts(jobId, address), await r.eligibility(jobId, address)], [[], 'never-transmitted']);
  const retained = r.withheldTransaction(jobId, address);
  rmSync(kill);
  await r.restart();
  r.clock.advance(PAST_LEASE_MS);
  return { scope, suspended, retained };
}

async function resumesOnce(t, artifactKind, suffix) {
  const r = await resumeHostWorld(t, { deployment: windowDeployment(t) }), jobId = resumeJob(suffix), address = LANES[artifactKind].address(jobId);
  const { scope, suspended, retained } = await stoppedPaymentCreate(r, jobId, address);
  const ordinary = await r.payment(jobId);
  assert.notEqual(ordinary.status, 200, `${artifactKind}: an ordinary retry is not the resume`);
  assert.deepEqual(r.broadcasts(jobId, address), [], `${artifactKind}: it sends nothing`);
  r.clock.advance(PAST_LEASE_MS);
  const sent = await r.payment(jobId, { resume: { ...scope }, address });
  assert.equal(sent.status, 200, `${artifactKind}: ${JSON.stringify(sent.body)}`);
  assert.deepEqual(r.broadcasts(jobId, address), [retained], `${artifactKind}: one broadcast of the identical retained CREATE`);
  const lane = () => states(r.files.dataDirectory, scope.operationId).map(({ state, of, requestHash }) => [state, of, requestHash]);
  assert.deepEqual(lane(), [['suspended', undefined, undefined], ['resumed', suspended.seq, sent.requestHash]], `${artifactKind}: one resumed record with the request's hash`);
  const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: address, artifactKind });
  assert.equal(read.status, 'present', `${artifactKind}: the paid job's CREATE reads back present`);
  // A repeat and two concurrent explicit resumes send nothing and append nothing.
  r.clock.advance(PAST_LEASE_MS);
  await r.payment(jobId, { resume: { ...scope }, address });
  r.clock.advance(PAST_LEASE_MS);
  await Promise.all([r.payment(jobId, { resume: { ...scope }, address }), r.payment(jobId, { resume: { ...scope }, address })]);
  assert.deepEqual([r.broadcasts(jobId, address).length, lane().length], [1, 2], `${artifactKind}: nothing more was sent or appended`);
}

test('a stopped paid Deliverable CREATE resumes through the payments route once after restart; repeat and concurrent explicit resumes send nothing', RESUME_TEST, async (t) => {
  await resumesOnce(t, 'Deliverable', 61);
});

test('with delivery evidence enabled, a stopped paid SettlementEvidence CREATE resumes through the payments route once after restart; repeat and concurrent explicit resumes send nothing', RESUME_TEST, async (t) => {
  await resumesOnce(t, 'SettlementEvidence', 62);
});

test('a paid Deliverable or enabled SettlementEvidence CREATE stopped before its first signature goes on once after KILL lifts and one restart: the next claim clears its suspension, signs once and sends once, and takes no new buyer hold or allocation', RESUME_TEST, async (t) => {
  let suffix = 70;
  for (const artifactKind of Object.keys(LANES)) {
    let r = null, armed = true;
    // The operator answers yes; KILL appears as it approves this CREATE, so the CREATE's own pass sees it before any signature.
    const operator = async (ask) => {
      const content = typeof ask?.request === 'string' ? JSON.parse(ask.request).content : ask?.request?.content;
      if (armed && content?.artifactKind === artifactKind && content.logicalAddress === address) { armed = false; writeFileSync(join(r.files.dataDirectory, 'KILL'), ''); }
      return true;
    };
    const approval = (dataDirectory) => ({ approvalMode: 'manual', approve: manualApprovalFor({ t, directory: dataDirectory, now: () => r.clock.now(), operator }).approve });
    r = await resumeHostWorld(t, { approval });
    const jobId = resumeJob(++suffix), address = LANES[artifactKind].address(jobId);
    const paid = await r.pay(jobId);
    assert.equal(armed, false, `${artifactKind}: KILL was written at its approval: ${JSON.stringify(paid.body)}`);
    assert.deepEqual(await r.world.port.artifactAnchor.withheldCreates({ jobId }), [], `${artifactKind}: nothing was signed, so no CREATE is retained`);
    // The stop is recorded before any signature, under the pass that saw it.
    const suspended = (await suspensionState(r.files.dataDirectory)).filter((item) => item.state === 'suspended' && item.boundary === 'EB2');
    assert.ok(suspended.length >= 1 && suspended.every((item) => item.acknowledged), `${artifactKind}: suspended before the signature: ${JSON.stringify(suspended)}`);
    const before = r.effects();
    rmSync(join(r.files.dataDirectory, 'KILL'));
    await r.restart();
    r.clock.advance(PAST_LEASE_MS);
    const kept = holdState(r, jobId);
    assert.equal(kept.holds.length, 1, `${artifactKind}: the job's one buyer hold is kept`);
    assert.ok(kept.allocations.length === 1 && kept.allocations[0].state === 'live', `${artifactKind}: the job's one allocation is live: ${JSON.stringify(kept.allocations)}`);
    const retry = await r.payment(jobId);
    assert.deepEqual([retry.status, retry.body?.delivery?.status], [200, 'delivered'], `${artifactKind}: ${JSON.stringify(retry.body)}`);
    // The delivery evidence CREATE follows the Deliverable's. Each signature is confirmed and sent, so one of each per CREATE is one signature.
    const creates = artifactKind === 'Deliverable' ? 2 : 1;
    assert.deepEqual(r.effects(), { confirmTx: before.confirmTx + creates, broadcastTx: before.broadcastTx + creates }, `${artifactKind}: each CREATE left is signed once and sent once`);
    assert.equal(r.broadcasts(jobId, address).length, 1, `${artifactKind}: the stopped CREATE is sent once`);
    assert.deepEqual(holdState(r, jobId), { holds: kept.holds, allocations: [{ ...kept.allocations[0], state: 'released' }], nonce: kept.nonce + creates },
      `${artifactKind}: the retry took no new hold or allocation and one nonce per CREATE, and its delivery released the job's allocation`);
    assert.equal(suspended.length, 1, `${artifactKind}: only this CREATE was suspended`);
    assert.deepEqual(states(r.files.dataDirectory, suspended[0].operationId).map(({ state, unsigned }) => [state, unsigned]), [['suspended', true], ['resumed', true]], `${artifactKind}: cleared as unsigned`);
    assert.ok(JSON.stringify(r.snapshot().paid).includes(jobId), `${artifactKind}: the completed native payment stays recorded`);
  }
});
