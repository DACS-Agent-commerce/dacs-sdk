import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { resolverWorld } from './helpers/kit-bootstrap-world.mjs';

test('after a buyer restart the seller session answers the Agreement context request without a new wallet signature', async (t) => {
  const { world, get, accept, plan } = await resolverWorld(t);
  const signs = world.signatures();
  world.restart();
  await accept();
  const accepted = get().state.protocol.contextAcceptance;
  assert.equal(accepted.resolved.disposition, 'present');
  const { operation } = await plan();
  assert.ok(operation.state.protocol.planned);
  assert.deepEqual(world.commandSends(DACS_SELLER_HTTP_PATHS.context).map(({ requestId }) => requestId), [accepted.requestId]);
  assert.equal(world.signatures(), signs);
});
