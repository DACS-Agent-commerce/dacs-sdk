// The seller session host world opens its production port and its writable Vet store only inside the host's capability
// factory, after the host holds the data directory's state lock, and the host closes both on every start outcome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ENDPOINT, T0, privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';
import { shippedEvidenceReader } from './helpers/shipped-build-evidence.mjs';
import { createSellerSessionHostWorld } from './helpers/seller-session-host-world.mjs';

const { isSellerWalletSession } = await import('../src/devnet-demo/seller-wallet-session.mjs');
const { SELLER_STATE_LOCK_FILE, acquireSellerStateLock } = await import('../src/devnet-demo/seller-state-lock.mjs');

const VET_STORE_FILE = 'party-vet.sqlite';
const lockPresent = (directory) => existsSync(join(directory, SELLER_STATE_LOCK_FILE));

/** A world over its own directories; `opened` records, for each factory entry that got that far, the lease, the port and the Vet store and whether the lock was held then;
 *  `entries` and `ports` count the factory entries and the ports opened (each with whether the lock was held), including those of starts that raced the first. */
async function sessionWorld(t, options = {}) {
  const files = { dataDirectory: privateDataDirectory(t), vetDirectory: privateDataDirectory(t), journalMode: 'create' }, opened = [], entries = [], ports = [];
  const readDeploymentEvidence = shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } });
  const beforeProvider = async ({ lease, port, vetStore }) => {
    opened.push({ lease, port, vetStore, lockHeld: lockPresent(lease.dataDirectory) });
    await options.beforeProvider?.();
  };
  const onLease = async (hooks) => {
    entries.push({ lockHeld: lockPresent(hooks.lease.dataDirectory) });
    await options.onLease?.(hooks);
  };
  const onPortOpen = async (hooks) => {
    ports.push({ port: hooks.port, lockHeld: lockPresent(hooks.lease.dataDirectory) });
    await options.onPortOpen?.(hooks);
  };
  const start = () => createSellerSessionHostWorld(t, { ...options, files, readDeploymentEvidence, beforeProvider, onLease, onPortOpen });
  return { files, opened, entries, ports, start };
}

/** Asserts that the host closed the port and the Vet store the factory opened, and released the lock. */
async function assertDisposed(label, { files, opened }) {
  const [{ port, vetStore }] = opened;
  await assert.rejects(port.artifactAnchor.read({}), { code: 'wallet_session_closed' }, `${label}: the port is closed`);
  assert.throws(() => vetStore.usage(), `${label}: the Vet store is closed`);
  assert.equal(lockPresent(files.dataDirectory), false, `${label}: the lock is released`);
}

test('the seller session host world opens its port and Vet store only under its own host lease and disposes them on every start outcome', async (t) => {
  await t.test('a start opens one port and one Vet store, each after the lock is held, and the host closes both', async (row) => {
    const w = await sessionWorld(row), world = await w.start();
    assert.equal(w.opened.length, 1, 'one factory entry');
    const [{ lease, port, lockHeld }] = w.opened;
    assert.deepEqual([lockHeld, lease.dataDirectory, Object.isFrozen(lease)], [true, w.files.dataDirectory, true], 'the factory ran under the lock, on the locked directory');
    assert.deepEqual([world.port, isSellerWalletSession(port)], [port, true], 'the host was given the registered production port the factory opened');
    assert.match(world.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    await world.close();
    await assertDisposed('a closed host', w);
  });

  await t.test('a start on a held directory is refused before its factory opens either resource', async (row) => {
    const w = await sessionWorld(row), holder = await acquireSellerStateLock(w.files.dataDirectory);
    row.after(() => holder.release());
    await assert.rejects(w.start(), { code: 'seller_state_locked' });
    assert.deepEqual([w.opened.length, existsSync(join(w.files.vetDirectory, VET_STORE_FILE)), holder.held()], [0, false, true], 'no factory, port or Vet store, and the holder keeps its lock');
  });

  await t.test('a construction error after both resources opened closes them before the lock is released', async (row) => {
    const constructionError = new Error('TEST provider construction failed');
    const w = await sessionWorld(row, { beforeProvider: () => { throw constructionError; } });
    await assert.rejects(w.start(), (error) => error === constructionError);
    await assertDisposed('a failed factory', w);
  });

  await t.test('a returned result the host refuses has both resources closed by the host', async (row) => {
    const w = await sessionWorld(row, { receiptFeeCeilings: null });
    await assert.rejects(w.start(), { name: 'TypeError', message: 'the seller host requires receiptFeeCeilings' });
    await assertDisposed('a refused result', w);
  });

  await t.test('a start that races the running one inside its factory is refused before it opens a port or a Vet store', async (row) => {
    let race = null;
    const w = await sessionWorld(row, { onLease: async ({ startAnother }) => {
      if (race !== null) return;
      race = { ports: w.ports.length, error: null };
      // The first start holds the lock and has opened nothing yet: a second start now must be turned away at the lock.
      race.error = await startAnother().then(() => null, (error) => error);
    } });
    const world = await w.start();
    assert.equal(race.error?.code, 'seller_state_locked', 'the racing start was refused the lock');
    assert.equal(race.ports, 0, 'it was refused before the first start opened its port');
    assert.deepEqual([w.entries.length, w.ports.length, w.opened.length], [1, 1, 1], 'one factory entry, one port and one Vet store opened in all');
    assert.deepEqual([w.entries[0].lockHeld, w.ports[0].lockHeld], [true, true], 'the factory and the port opened under the lock');
    await world.close();
    await assertDisposed('a closed host', w);
  });

  await t.test('a second start on the running host\'s directory opens no port, and once the host stops exactly one more port opens under the lock', async (row) => {
    const w = await sessionWorld(row), world = await w.start();
    await assert.rejects(world.startAnother(), { code: 'seller_state_locked' });
    assert.deepEqual([w.entries.length, w.ports.length, lockPresent(w.files.dataDirectory)], [1, 1, true], 'the refused start ran no factory and opened no port; the host keeps its lock');
    await world.stopHost();
    await assertDisposed('a stopped host', w);
    const another = await world.startAnother();
    assert.deepEqual([w.entries.length, w.ports.length, w.ports[1].lockHeld, lockPresent(w.files.dataDirectory)], [2, 2, true, true], 'the next start took the lock first and opened one port');
    assert.notEqual(w.ports[1].port, w.ports[0].port, 'it opened a fresh port');
    await another.close();
    await assert.rejects(w.ports[1].port.artifactAnchor.read({}), { code: 'wallet_session_closed' }, 'the second host closed its port');
    assert.equal(lockPresent(w.files.dataDirectory), false, 'the lock is released');
  });
});
