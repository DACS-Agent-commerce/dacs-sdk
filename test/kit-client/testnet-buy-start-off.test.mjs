// The switch is off here: what the command shows is what it showed before the two-sided check came to the normal start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { revisionRefusalShown } from './testnet-buy-start-world.mjs';

test('with the switch off a refused profile revision adds no line to the screen, whatever the saved kind', async () => {
  assert.equal(TP1_PROFILE_REVISION, 'TP-1');
  for (const partyCheck of [undefined, 'two-sided']) {
    const { shown, record } = await revisionRefusalShown(partyCheck);
    assert.deepEqual(shown, [], String(partyCheck));
    assert.equal(record.stop.code, 'tp1_profile_revision_unknown');
  }
});
