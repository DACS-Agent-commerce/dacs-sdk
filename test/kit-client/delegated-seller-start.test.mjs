import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { initialize, load } from './delegated-seller-start-hook.mjs';

const modules = {
  start: 'cli/start.mjs',
  sessionAnswer: 'dacs/seller-session-answer.mjs',
  sellerKey: 'seller-key.mjs',
  adapter: 'dacs/demos-sr2-adapter.mjs',
};
const urls = Object.fromEntries(Object.entries(modules).map(([name, path]) =>
  [name, new URL(`../../packages/dacs-seller/src/${path}`, import.meta.url).href]));
await initialize(urls);

for (const name of ['sessionAnswer', 'sellerKey', 'adapter']) {
  test(`installed seller hook leaves ${name} unchanged`, async () => {
    const original = { format: 'module', source: await readFile(new URL(urls[name])) };
    assert.ok(await load(urls[name], {}, async () => original) === original, 'the loader result is returned unchanged');
  });
}

const startup = 'host = await startSellerHost({ dataDirectory, buildCapabilities, signal: startup.signal, abortDeadlineMs: START_DRAIN_DEADLINE_MS, beforeListen });';
const startupModule = (call) => `
  const dataDirectory = 'TEST-directory', buildCapabilities = () => {}, beforeListen = () => {};
  const startup = { signal: new AbortController().signal }, START_DRAIN_DEADLINE_MS = 123;
  const startSellerHost = async (options) => options;
  let host;
  ${call}
  export default host;
`;

test('installed seller hook enables delegated sessions without changing startup options', async () => {
  const original = { format: 'module', source: startupModule(startup), shortCircuit: true };
  const loaded = await load(urls.start, {}, async () => original);
  assert.equal(loaded.format, original.format);
  assert.equal(loaded.shortCircuit, original.shortCircuit);
  const { default: options } = await import(`data:text/javascript,${encodeURIComponent(loaded.source)}`);
  assert.equal(options.dataDirectory, 'TEST-directory');
  assert.equal(typeof options.buildCapabilities, 'function');
  assert.equal(typeof options.beforeListen, 'function');
  assert.equal(options.signal.aborted, false);
  assert.equal(options.abortDeadlineMs, 123);
  assert.deepEqual(options.delegatedSessions.encryptionKey, new TextEncoder().encode('TEST'.repeat(8)));
});

for (const [label, source] of [['missing', ''], ['duplicate', `${startup}\n${startup}`]]) {
  test(`installed seller hook rejects ${label} startup calls`, async () => {
    await assert.rejects(load(urls.start, {}, async () => ({ source })), /TEST-delegated-seller-start:start-call/u);
  });
}

test('installed seller hook leaves unrelated modules unchanged', async () => {
  const original = { format: 'module', source: startup };
  const context = { format: 'module' };
  const url = new URL('./unrelated.mjs', import.meta.url).href;
  assert.strictEqual(await load(url, context, async (actualUrl, actualContext) => {
    assert.equal(actualUrl, url);
    assert.strictEqual(actualContext, context);
    return original;
  }), original);
});

test('installed seller hook preserves loader errors', async () => {
  const error = new Error('TEST-loader-failure');
  await assert.rejects(load(urls.start, {}, async () => { throw error; }), (caught) => caught === error);
});

test('installed seller preload needs only the CLI start module', async (t) => {
  const app = await mkdtemp(join(tmpdir(), 'TEST-seller-preload-'));
  t.after(() => rm(app, { recursive: true, force: true }));
  const directory = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'src', 'cli');
  await mkdir(directory, { recursive: true });
  const start = join(directory, 'start.mjs');
  await writeFile(start, startupModule(startup));
  const script = `import options from ${JSON.stringify(pathToFileURL(start).href)};
    process.stdout.write(JSON.stringify([...options.delegatedSessions.encryptionKey]));`;
  const result = spawnSync(process.execPath, [
    '--import', new URL('./delegated-seller-start.mjs', import.meta.url).href,
    '--input-type=module', '--eval', script,
  ], { env: { ...process.env, DACS_SELLER_APP: app }, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [...new TextEncoder().encode('TEST'.repeat(8))]);
});
