import './helpers/seller-node-wallet-world.mjs';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compositeVerificationAddress } from '@kynesyslabs/dacs';
import { approverCalls, installFactoryStandIns, resolutions, resolverBuilds } from './helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { until } = await import('./helpers/approval-channel-world.mjs');
const { approvalIdOfName, approvalPaths, parseAskSummary } = await import('../src/cli/approval-files.mjs');
const { sellerRecordsPurchaseResolver } = await import('../src/devnet-demo/seller-purchase-source.mjs');

function resolverOptions() {
  const options = resolverBuilds.at(-1);
  assert.equal(options.sessionOf, approverCalls().at(-1).args[0].sellerSessions.durableSessionOf);
  return options;
}

async function stopAtFirstVet(t) {
  const world = await purchaseWorld(t);
  world.manual.watch = false;
  const started = await world.start(), jobId = started.buyer.newJobId();
  const options = resolverOptions(), sessionOf = options.sessionOf;
  // Record the real call and its result inside the resolver, before the operator can answer.
  const read = t.mock.method(options, 'sessionOf'), before = resolutions.length;
  const { pending } = approvalPaths(world.dataDirectory);
  const admission = started.buyer.admit(jobId).then(() => null, error => error);
  try {
    const id = await until(() => existsSync(pending) && readdirSync(pending).map(approvalIdOfName).find(Boolean), 'first Vet ask');
    const ask = parseAskSummary(readFileSync(join(pending, `${id}.json`)));
    const hold = world.ledger().lines.find(line => line.policyReason);
    const { content } = JSON.parse(hold.requestBytes);
    assert.deepEqual([content.jobId, content.artifactKind, content.logicalAddress],
      [jobId, 'CompositeVerificationRecord', compositeVerificationAddress(jobId, world.signer.claim)]);
    assert.deepEqual([hold.approvalHash, hold.decision, hold.policyReason], [ask.approvalHash, 'rejected', 'seller-record-missing']);
    const first = resolutions[before];
    assert.equal(first.sessionOf, read);
    assert.deepEqual([first.jobId, first.purchase, first.observations], [jobId, null, []]);
    assert.deepEqual(read.mock.calls[0].arguments, [jobId]);
    assert.equal(read.mock.calls[0].result, null);
  } finally {
    await started.host.drain();
    await started.close();
  }
  assert.match((await admission)?.message ?? '', /context request was refused/);
  assert.deepEqual([world.signatures.length, world.node.confirms.length, world.node.broadcasts.length], [0, 0, 0]);
  return { world, jobId, sessionOf };
}

test('the first Vet approval reads no seller record for the accepted context', async t => {
  await stopAtFirstVet(t);
});

test('restarting at the unanswered first Vet still gives no record for that job', async t => {
  const { world, jobId, sessionOf } = await stopAtFirstVet(t);
  await world.start();
  const restored = resolverOptions();
  assert.notEqual(restored.sessionOf, sessionOf);
  // Recheck the same job with the reopened host's resolver inputs, without resubmitting the Vet.
  assert.equal(await sellerRecordsPurchaseResolver(restored)(jobId), null);
  assert.equal(restored.sessionOf(jobId), null);
  assert.deepEqual([world.signatures.length, world.node.confirms.length, world.node.broadcasts.length], [0, 0, 0]);
});
