// An own-network profile for the client's tests: a node on this machine, the signed profile that names it, and the scope of that profile
// held open from outside, so a test can end it or use another one between two steps. No other network, no funds.
import { AsyncLocalStorage } from 'node:async_hooks';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { fakeNode } from '../../../../test/rig/fake-node.mjs';

const quiet = { write() {} };
// What the profile's own node answers about its chain; every other read stays with the test's scripted node.
const CHAIN_READS = ['getChainIdentity', 'getNetworkInfo', 'getBlockByNumber'];

/**
 * Returns `{rig, endpoint, answers(message), authority, run(work), close()}` for a new profile that stays selected until `close()`:
 * `run(work)` runs `work` under it, also after `close()`, when its scope has ended. `authority` reads as the profile's own node would.
 * `file` is the profile and `options` what fakeNode takes: with recorded `replies` the node answers those alone.
 */
export async function ownNetwork(t, options = {}) {
  const node = await fakeNode(t, {}, options), file = node.options.out;
  node.info.forks.osDenomination = { activated: true };
  // Block zero, as a node answers it: its number and hash alone.
  if (!options.replies) node.setHandler((message, data, res) => {
    if (message !== 'getBlockByNumber' || Number(data?.blockNumber) !== 0) return false;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ result: 200, response: { number: 0, hash: node.chain.genesisHash }, require_reply: false, extra: '' }));
    return true;
  });
  let end, opened;
  const ended = new Promise(resolve => { end = resolve; }), selected = new Promise((resolve, reject) => { opened = { resolve, reject }; });
  const scope = withRigProfile(file, async rig => { opened.resolve({ rig, run: AsyncLocalStorage.snapshot() }); await ended; }, quiet);
  scope.catch(opened.reject);
  const { rig, run } = await selected;
  const close = async () => { end(); await scope; };
  t.after(close);
  return { rig, file, run, close, endpoint: `${node.options.rpc}/`, answers: message => CHAIN_READS.includes(message),
    authority: async scoped => ({ local: { ...scoped.local }, chainIdentity: rig.chain.genesisHash, provenance: 'TEST-own-network:1', sessionId: scoped.sessionId, participants: [] }) };
}
