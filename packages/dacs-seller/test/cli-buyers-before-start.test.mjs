// A new seller may fill the buyer list before its first start, and the list says what it does with two-sided purchases off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const { runStartOver } = await import('./helpers/cli-start-run.mjs');
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { sink } = await import('./helpers/listing-publish-world.mjs');
const { main } = await import('../src/cli/main.mjs');
const buyer = 'did:demos:agent:' + 'b'.repeat(64);

async function buyers(dir, args) {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', { configurable: true, value: Object.assign(Readable.from(['yes\n']), { isTTY: true }) });
  try {
    const stdout = sink(), stderr = sink();
    const status = await main(['buyers', ...args, '--data-dir', dir], { stdout, stderr });
    return { status, out: stdout.text, err: stderr.text };
  } finally { Object.defineProperty(process, 'stdin', stdin); }
}

test('a new seller that adds a buyer before its first start can start and keeps the buyer', async (t) => {
  const world = await purchaseWorld(t);
  const dir = world.dataDirectory;
  assert.equal(existsSync(join(dir, 'transport')), false);
  const added = await buyers(dir, ['add', buyer]);
  assert.equal(added.status, 0, added.err);
  const { host, outcome } = await runStartOver(t, world);
  if (!host) throw (await outcome).error;
  assert.match((await buyers(dir, ['list'])).out, new RegExp(`^${buyer} .+ same version\n$`));
});

test('an empty list does not say that nobody can buy while ordinary purchases do not read it', async (t) => {
  const { dataDirectory } = await purchaseWorld(t);
  assert.deepEqual(await buyers(dataDirectory, ['list']),
    { status: 0, out: 'Your list is empty. Ordinary purchases do not use this list.\n', err: '' });
});
