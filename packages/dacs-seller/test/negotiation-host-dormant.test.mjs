import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startSellerHost } from '../src/host.mjs';
import { admitCapabilityNames, admitFinalizedCapabilities } from '../src/dacs/host-start-options.mjs';
import { contextHostFixture } from './helpers/host-context-client.mjs';
import { events, faults, importSpiedHost, records, resetSpies } from './helpers/host-start-spies.mjs';

test('the negotiation runtime is local, null without a talk and never taken from caller input', async () => {
  const source = startSellerHost.toString();
  // The talk host starts as null. Only the host's own opening sets it, and only a range with its group opens one.
  assert.match(source, /\btalkHost = null;/);
  assert.deepEqual(source.match(/\btalkHost = [^;]{0,80}/g).map(text => text.slice(0, 84)),
    ['talkHost = null', "talkHost = await startup.step('negotiation', openSellerNegotiation(hostTalkParts({ lease, config:"].map(text => text.slice(0, 84)));
  assert.match(source, /if \(negotiation\) talkHost = await/);
  assert.match(source, /finishOpenPayments\(\);\s+if \(talkHost !== null\) startTalk\(talkHost, lease, resumeJobs\);/);
  assert.doesNotMatch(source, /\btalkRuntime\b/);

  const input = { get talkRuntime() { return assert.fail('read a runtime from input'); } };
  await assert.rejects(startSellerHost(input), /not beside it: talkRuntime/);
  for (const productionPort of [false, true]) {
    assert.throws(() => admitCapabilityNames(input, { productionPort }), /unknown seller host option: talkRuntime/);
    assert.throws(() => admitFinalizedCapabilities(input, { productionPort }), /unknown afterFinalize member: talkRuntime/);
  }
});

test('after listen the host only schedules and owns its usual sweep', async t => {
  const { startSellerHost: startHost } = await importSpiedHost();
  const { start, dataDirectory } = await contextHostFixture(t, { startHost });
  t.after(resetSpies);
  const files = () => ['.', ...readdirSync(dataDirectory, { recursive: true }).sort()].map(name =>
    [name, lstatSync(join(dataDirectory, name), { bigint: true }).mtimeNs]);
  const listeners = () => getEventListeners(records.hostLeases.at(-1).manualApprovalSignal, 'abort');

  // Observe the real host between listen resolving and startSellerHost returning.
  let atListen, interval, timeout;
  faults.afterStep = step => {
    if (step !== 'listen') return;
    atListen = { files: files(), listeners: listeners() };
    interval = t.mock.method(globalThis, 'setInterval');
    timeout = t.mock.method(globalThis, 'setTimeout');
  };
  const host = await start();
  assert.equal(host.phase(), 'running');
  assert.deepEqual(events.slice(events.indexOf('listen')), ['listen', 'adopt:sweep']);
  assert.deepEqual(interval.mock.calls.map(call => call.arguments[1]), [60_000]);
  assert.equal(timeout.mock.callCount(), 0);
  assert.deepEqual(listeners(), atListen.listeners);
  assert.deepEqual(files(), atListen.files);
  await host.drain();
  await host.close();
  assert.equal(host.phase(), 'closed');
  assert.equal(events.at(-1), 'release:state-lock');
});
