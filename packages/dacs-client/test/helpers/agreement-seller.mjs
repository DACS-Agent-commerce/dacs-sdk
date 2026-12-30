// A buyer-only update leaves the seller on the original program. Share the fixture chain before and after commitment.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mock } from 'node:test';
import { useTP2 } from './next-profile.mjs';

function sync(node, state) {
  node.restore({ ...state, applied: state.applied.slice(node.applied.length) });
}

export async function connectSeller(t, b, options, commitments) {
  await b.native.host().close();
  const child = fork(new URL(import.meta.url), ['seller'], { serialization: 'advanced' });
  const exit = once(child, 'exit');
  t.after(async () => { if (child.connected) child.disconnect(); assert.deepEqual(await exit, [0, null]); });
  async function exchange(message) {
    child.send(message);
    const [answer] = await Promise.race([once(child, 'message'), exit.then(() => { throw new Error('the seller stopped'); })]);
    return answer;
  }
  const url = await exchange(options);
  b.native.host = () => ({ url });
  const { node, takeAgreement, takeBuyerBundle } = b.native;
  let agreement, bundle;
  b.native.takeBuyerBundle = (...args) => { bundle = args; return takeBuyerBundle(...args); };
  b.native.takeAgreement = (...args) => { agreement = args; return takeAgreement(...args); };
  const publish = async () => {
    if (!agreement) return b.beforeConnect(publish);
    await exchange({ agreement, bundle, node: node.retain() });
  };
  b.beforeConnect(publish);
  b.changeNext(commitments, async (answer) => {
    sync(node, await exchange('read'));
    return answer;
  });
}

async function serve() {
  const start = once(process, 'message');
  useTP2();
  await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
  const { paidDelegatedHostWorld } = await import('../../../dacs-seller/test/helpers/delegated-host.mjs');
  const { FIXTURE_PROFILE } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
  assert.equal(FIXTURE_PROFILE.revision, 'TP-2');
  const cleanups = [], t = { mock, after: (fn) => cleanups.push(fn) };
  const [{ sourceBinding, now, railAuthority, directories, chain }] = await start;
  const { native } = await paidDelegatedHostWorld(t, { sourceBinding, vettedContext: 'seller', deadlineSecAfterCommit: 3600,
    capabilities: (built) => ({ ...built, railAuthority }), nativeOptions: { directories, retained: chain } });
  native.setClock(now);
  process.on('message', async (message) => {
    if (message === 'read') return process.send(native.node.retain());
    native.takeBuyerBundle(...message.bundle);
    await native.takeAgreement(...message.agreement);
    sync(native.node, message.node);
    process.send('published');
  });
  process.send(native.host().url);
  await once(process, 'disconnect');
  for (const cleanup of cleanups.reverse()) await cleanup();
}
if (process.argv[2] === 'seller') await serve();
