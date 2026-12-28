import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { QUALIFIED_LEGACY_ROOM1_COMMIT } from '@kynesyslabs/dacs/substrate';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';

// Supply the local deployment profile only to the window reader. The transport
// and its journal use the same testnet fixture for both profiles.
const selection = 'data:text/javascript,export let profile = {}; export const activeRig = () => profile';
const hook = registerHooks({ resolve(name, context, next) {
  if (name === '../util/network-selection.mjs' && context.parentURL?.endsWith('/reference-block-window.mjs')) {
    return { shortCircuit: true, url: selection };
  }
  return next(name, context);
} });
const { profile } = await import(selection);
const { boundedCreateWorld } = await import('./helpers/native-create-boundary.mjs');
const { JOB_IDS, NOW } = await import('./helpers/native-create-world.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');
hook.deregister();

for (const legacy of [true, false]) test(legacy
  ? 'a qualified legacy CREATE can reopen at its signed height'
  : 'an unknown deployment retains the CREATE height limit', async t => {
  const commit = legacy ? QUALIFIED_LEGACY_ROOM1_COMMIT : 'e'.repeat(40);
  Object.assign(profile, { readOnly: false, deployment: { payload: { dirty: false, commit } } });
  const grants = createReopenGrants();
  let requests = 0;
  const stamps = { next: () => NOW + c.elapsedMs + ++requests };
  const c = await boundedCreateWorld(t, { reopenGrants: { consume: grants.consume }, stamps });
  const { wallet } = c.world;
  const chain = createReferenceBlockNode({ head: 5, room10: true, address: wallet.address, signHex: wallet.signHex });
  chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 0
    ? { result: 200, response: { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, require_reply: false, extra: null }
    : undefined;
  c.answer = (message, call) => ['confirmTx', 'broadcastTx'].includes(message) ? undefined
    : chain.handle({ method: 'nodeCall', params: [call] });
  c.referenceBlock = 5;
  const made = await c.world.makeCreate(JOB_IDS[0], 1);
  const tx = { ...made, ...signedTransaction(signedCreateContent(made.content, { referenceBlock: 5 }), wallet.signHex) };
  c.putFault = (_key, value) => {
    if (value?.stage === 'broadcast-started') c.stopped = true;
    return value?.stage === 'failed';
  };
  const lease = await c.world.lease();
  await assert.rejects(c.world.confirm(tx).then(confirmation => c.world.broadcast(lease, confirmation, tx.hash)), { code: 'writes_stopped' });
  c.stopped = false;
  c.putFault = null;
  c.elapsedMs = 86_400_000;
  if (!legacy) chain.head = 16;
  const [{ operationId }] = await c.records(tx);
  const capability = grants.register({ operationId, lane: c.world.laneKey, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  const result = c.world.capability.reopenWithheldBroadcast({ capability, signRpc: async message => wallet.signHex(message) });
  if (legacy) assert.equal((await result).result, 200);
  else await assert.rejects(result, { code: 'native_confirmation_required' });
  assert.equal(c.calls.broadcastTx, legacy ? 1 : 0);
});
