import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { reopenedWalletWorld } from './helpers/kit-bootstrap-world.mjs';

const { context } = DACS_SELLER_HTTP_PATHS;

test('after a buyer restart on a new connection the seller session answers the Agreement context request without a new wallet signature', async (t) => {
  const { world, get, accept, plan, restart } = await reopenedWalletWorld(t);
  const signs = world.signatures(), { connectionId } = world.admission.binding.local;
  await restart();
  assert.notEqual(world.admission.binding.local.connectionId, connectionId);
  await accept();
  const accepted = get().state.protocol.contextAcceptance;
  assert.equal(accepted.resolved.disposition, 'present');
  const { operation } = await plan();
  assert.ok(operation.state.protocol.planned);
  assert.deepEqual(world.commandSends(context).map(({ requestId }) => requestId), [accepted.requestId]);
  assert.equal(world.signatures(), signs);
});

test('a connection that changes while the buyer program runs is refused and asks the seller for nothing', async (t) => {
  const { world, get, accept, reconnect, rebuild } = await reopenedWalletWorld(t);
  const { approvalSnapshot } = get().state.protocol.sessionBegin;
  await reconnect();
  await assert.rejects(accept(), { code: 'profile_not_admitted' });
  // The journal is still held, so a program built again over the new connection is not a restart either.
  rebuild();
  await assert.rejects(accept(), { code: 'approval_scope_changed' });
  assert.deepEqual(world.commandSends(context), []);
  assert.deepEqual(get().state.protocol.sessionBegin.approvalSnapshot, approvalSnapshot);
});
