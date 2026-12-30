import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { register, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import './test-loader.mjs';

const [omit, change, only] = process.argv.slice(2);
register('./whole-purchase-mode.mjs', import.meta.url, { data: { only } });
if (omit !== 'network') register('./seller-release-fixture.mjs', import.meta.url, { data: { omit, change } });
const cleanup = [];
const t = { mock, after: fn => cleanup.push(fn) };
try {
  if (omit === 'complete' && change === undefined) {
    // Match the supplied order's first real start, through the CLI factory and wallet.
    const { installFactoryStandIns } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
    installFactoryStandIns();
    const { createPaidWorld } = await import('./paid-world.mjs');
    const { paidNetwork } = await import('./whole-purchase-network.mjs');
    const network = await paidNetwork(t);
    Object.assign(network.config, { clockUncertaintyMs: 17, maxFutureSkewMs: 21 });
    const world = await createPaidWorld(t, { seams: {}, network });
    process.send({ started: Boolean(world.started) });
  } else {
    const { startSellerHost } = await import('../../packages/dacs-seller/src/host.mjs');
    const dataDirectory = fs.mkdtempSync(join(tmpdir(), 'release-check-'));
    t.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));
    const events = [];
    const unexpected = name => () => { events.push(name); throw new Error(name); };
    mock.method(fs, 'openSync', unexpected('file'));
    mock.method(fs.promises, 'open', unexpected('file'));
    mock.method(crypto, 'sign', unexpected('sign'));
    mock.method(globalThis, 'fetch', unexpected('send'));
    syncBuiltinESMExports();
    const start = () => startSellerHost({ dataDirectory, buildCapabilities: unexpected('factory') }).then(
      () => assert.fail('a release is required'), error => ({ code: error.code, part: error.part, ...(change && { sentence: error.message }) }));
    const result = await start();
    assert.deepEqual(await start(), result);
    assert.deepEqual(events, []);
    assert.deepEqual(fs.readdirSync(dataDirectory), []);
    process.send(result);
  }
} finally {
  mock.restoreAll();
  syncBuiltinESMExports();
  for (const close of cleanup.reverse()) await close();
}
