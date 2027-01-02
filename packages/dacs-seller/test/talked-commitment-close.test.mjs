// The commitment of a talked order that was never recorded ends by the same proof as a fixed price: the closing rule of the reviewed rc.35 build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { windowNetworkInfo } from './helpers/asked-line-world.mjs';
import { shop } from './helpers/commitment-close-world.mjs';

// Until its commitment is final, the session of a talked order holds the deadline of its adopted deal and no Agreement of its own.
const talked = (jobId) => ({ agreementHash: sha256Hex(jobId), rangeDeal: { agreementHash: sha256Hex(jobId), adopted: { deadline: 100_000 } } });
const { nodeVersion, forks } = windowNetworkInfo();
const without = (name) => Object.fromEntries(Object.entries(forks).filter(([fork]) => fork !== name));

for (const sent of [false, true]) {
  const last = sent ? 117 : 116, way = sent ? 'sent' : 'signed and not sent';
  for (const [name, change] of Object.entries({
    'another version': { versionInfo: { ...nodeVersion, version: '0.9.8' } },
    'changed sources': { versionInfo: { ...nodeVersion, dirty: true } },
    'no settlement fork': { forks: without('l2psSettlement') },
    'no reference block fork in its list': { forks: without('referenceBlockRoom10') },
  })) test(`a talked commitment that was ${way} stays held on a node with ${name} and ends on the reviewed build`, async () => {
    const s = shop(0, sent, 89, talked);
    Object.assign(s.node, change);
    await s.open()();
    s.node.head = last;
    await s.open()();
    assert.equal(s.held().state, 'held');
    assert.equal(s.released(), false);
    assert.equal(s.ended(), undefined);
    Object.assign(s.node, { versionInfo: undefined, forks: undefined, head: 100 });
    await s.open()();
    assert.equal(s.released(), false, 'the closing block waits for its whole window');
    s.node.head = last;
    await s.open()();
    assert.equal(s.released(), true);
    assert.equal(s.held().state, 'free');
    assert.equal(s.ended(), talked(s.first.intent.input.artifact.jobId).agreementHash);
  });
}

test('a talked commitment the node lists in a block is never ended', async () => {
  const s = shop(0, true, 89, talked);
  await s.open()();
  Object.assign(s.node, { listedAt: 95, head: 117 });
  await s.open()();
  assert.equal(s.released(), false);
  assert.equal(s.held().state, 'held');
});
