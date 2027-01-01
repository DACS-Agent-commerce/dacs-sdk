// In a two-sided build an anchor whose caller names no Vet mode holds an unanswered write too: leaving the mode out never gives the ordinary rule.
import '../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
const { anchorFixture } = await import('./helpers/anchor-isolated-fixture.mjs');
const { seller } = await import('./helpers/protocol-fixture.mjs');
const { listingRecord } = await import('./helpers/wallet-journal-room-world.mjs');

test('a two-sided build holds a Listing whose wallet request never answered when no Vet mode is named', async () => {
  assert.notEqual(TP1_PROFILE_REVISION, 'TP-1');
  const input = listingRecord(seller), w = await anchorFixture({ artifactKinds: ['Listing'] });
  let asked = 0;
  w.controls.request = () => { asked += 1; throw new Error('TEST the process ended'); };
  await assert.rejects(w.open().publish(input), /TEST the process ended/);
  const [, row] = (await w.journal.entries()).find(([, value]) => value.input?.logicalAddress === input.logicalAddress);
  assert.deepEqual([row.stage, row.requestState], ['intent', 'entered']);
  const { status, reason } = await w.open().publish(input);
  assert.equal(status, 'indeterminate');
  assert.match(reason, /did not answer for Listing/);
  assert.equal(asked, 1, 'the key is not asked again');
});
