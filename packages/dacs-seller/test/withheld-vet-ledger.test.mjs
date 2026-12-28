import assert from 'node:assert/strict';
import test from 'node:test';
import { lostDeployment } from './helpers/lost-write-release-world.mjs';
import { JOBS, killedSeller, openLines, openSignLineWorld, proveSavedVetUnused, sellerFiles, signLines } from './helpers/open-sign-line-world.mjs';
import { vetCleanupReader } from '../src/devnet-demo/vet-cleanup-read.mjs';

for (const cut of ['saved', 'recorded']) {
  test(`policy Vet cleanup after ${cut} releases its asked line only on proof of withholding`, { timeout: 300_000 }, async t => {
    const files = sellerFiles(t);
    await killedSeller(t, files, cut, 'buyerVet', { windowed: cut === 'recorded' });
    const [line] = openLines(files.directory);
    assert.equal(line.walletAsked, true);
    const seller = await openSignLineWorld(t, files, { open: true, deployment: lostDeployment(t), script: node => lostDeployment(t, node) });
    const anchor = seller.world.port.artifactAnchor, jobId = JOBS[0];
    const { buyerVet, sellerVet } = await seller.records(jobId);
    const row = { jobId, seller: anchor.writer, state: 'compensating',
      vetAddresses: { buyer: buyerVet.logicalAddress, seller: sellerVet.logicalAddress } };
    const cleanup = vetCleanupReader(anchor, () => row);
    const before = [seller.node.confirms.length, seller.node.broadcasts.length];
    assert.deepEqual(openLines(files.directory).map(entry => entry.reservationId), [line.reservationId]);
    if (cut === 'saved') await proveSavedVetUnused(seller, line);
    for (let pass = 0; pass < 2; pass++) {
      const result = await cleanup.readRetained(buyerVet);
      if (cut === 'saved') {
        assert.equal(result.status, 'never-dispatched');
        assert.deepEqual(openLines(files.directory), []);
        assert.deepEqual(signLines(files.directory).ended, [
          { reservationId: line.reservationId, outcome: 'released', reason: 'never-executed' },
        ]);
      } else {
        assert.notEqual(result.status, 'never-dispatched');
        assert.deepEqual(openLines(files.directory).map(entry => entry.reservationId), [line.reservationId]);
        assert.deepEqual(signLines(files.directory).ended, []);
      }
      assert.deepEqual([seller.node.confirms.length, seller.node.broadcasts.length], before);
    }
  });
}
