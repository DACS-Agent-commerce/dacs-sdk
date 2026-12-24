// Unshipped test helper: the node a seller command runs against in tests, and the finalized production port over it. The node
// is the client's scripted TP-1 node (replayNode) at its fixture endpoint; it also serves the native SR-2 records a test adds,
// each as the readback fixture writes it, so a live adapter over the port's own transport reads them back. The port is the
// wallet-session world's, declaring the binding's own TP1- label, and is finalized under the real seller state lock.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeInclusionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { ENDPOINT, keyRecordBytes, replayNode } from './seller-node-wallet-world.mjs';

const { walletSessionWorld } = await import('./seller-wallet-session-world.mjs');
const { liveReadbackFixture, resign } = await import('./sr2-live-fixture.mjs');
const { railSteward } = await import('./rail-authority-fixture.mjs');
const { buyer } = await import('./protocol-fixture.mjs');
const { fixtureListing } = await import('../fixtures/listings.mjs');
const { deriveWalletIdentity, validateMnemonic } = await import('../../src/cli/node-identity.mjs');
const { openSellerKey, SELLER_KEY_FORMAT } = await import('../../src/seller-key.mjs');
const { createOperatorBuyerAccess } = await import('../../src/devnet-demo/buyer-access.mjs');
const { sellerPublicationAuthority, sellerPublications } = await import('../../src/cli/seller-composition.mjs');
const { connectionIdentityObserver } = await import('../../src/dacs/host-start-options.mjs');

// Served records sit in their own block, well past the identity blocks the port's authority reads.
const RECORD_BLOCK = 7;
const KEY_FILE = 'seller.key';
const answer = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

// The answer for a served record's storage or nodeCall read, or undefined for any other request. Records served for the same
// address answer from the newest one.
function servedAnswer(records, url, init) {
  const path = new URL(url).pathname;
  if (path.startsWith('/storage-program/')) {
    const served = records.findLast((f) => path === `/storage-program/${f.native.storageAddress}`);
    return served && answer(served.native);
  }
  const call = JSON.parse(init?.body ?? 'null')?.params?.[0];
  const served = records.findLast((f) => (['getTxByHash', 'getTransactionStatus'].includes(call?.message) && call.data?.hash === f.tx.hash)
    || (call?.message === 'searchStoragePrograms' && call.data?.query === f.native.programName) || (call?.message === 'getBlockByNumber' && call.data?.blockNumber === f.block.number));
  if (!served) return undefined;
  const values = { getTxByHash: served.tx, getTransactionStatus: nodeInclusionAnswer(served.tx), searchStoragePrograms: served.state.rows, getBlockByNumber: served.block };
  return answer({ result: 200, response: values[call.message] });
}

/**
 * Starts the CLI fixture node: the scripted node at `endpoint`. `node.serve(world, change)` adds a native CREATE, written as the
 * readback fixture writes it over `world.session.transport` and changed by `change(content)` before it is signed, and returns that
 * fixture; `node.serveRecord(record)` adds a CREATE another writer signed, `{ tx, native, block, state: { rows } }` in the same
 * shape; `node.servedReads` lists the served reads. `close()` (also run after the test) makes every later request reject.
 * `options` are replayNode's: `{ stateFile }`.
 */
export function startCliFixtureNode(t, { stateFile } = {}) {
  const node = replayNode(stateFile);
  const records = [], scripted = node.fetch;
  let closed = false;
  node.servedReads = [];
  node.fetch = async (url, init) => {
    if (closed) throw new TypeError('TEST the CLI fixture node is closed');
    const served = servedAnswer(records, url, init);
    if (served) node.servedReads.push(new URL(url).pathname);
    return served ?? scripted(url, init);
  };
  node.serve = (world, change = () => {}) => {
    const f = liveReadbackFixture({ wallet: { sourceCapability: world.session.transport } });
    resign(f, change);
    f.tx.blockNumber = RECORD_BLOCK;
    f.block.number = RECORD_BLOCK;
    records.push(f);
    return f;
  };
  node.serveRecord = (record) => { records.push(record); };
  const close = () => { closed = true; };
  t.after(close);
  return { endpoint: ENDPOINT, node, close };
}

// The seller key the port signs with, written as `init` writes it and opened through the kit's key custody.
function openFixtureKey(directory, listingSeller) {
  const derive = async (mnemonic) => {
    const identity = await deriveWalletIdentity(mnemonic);
    return { claim: identity.claim, ed25519PrivateKey: identity.privateKey, cleanup: () => identity.privateKey.fill(0) };
  };
  const filePath = join(directory, KEY_FILE);
  if (!existsSync(filePath)) writeFileSync(filePath, keyRecordBytes(), { mode: 0o600 });
  return openSellerKey({ filePath, dataDirectory: directory, keyFormat: SELLER_KEY_FORMAT, listingSeller, validateMnemonic, derive });
}

// A lease stand-in `{ dataDirectory, register, closeAll }`: closeAll() runs the registered closers, newest first, once each.
function leaseOver(t, dataDirectory) {
  const closers = [];
  const lease = { dataDirectory, register: (close) => { closers.push(close); }, closeAll: async () => { while (closers.length) await closers.pop()(); } };
  t.after(() => lease.closeAll());
  return lease;
}

// The inputs over the world's current finalized port, with a fresh lease and an identity observer over its connection reader.
function inputsOver(t, world, shared) {
  const identityReads = { count: 0 };
  const observe = connectionIdentityObserver({ connectionAuthority: world.port.connectionAuthority, local: world.stages.local });
  const observeIdentity = (options) => { identityReads.count += 1; return observe(options); };
  const lease = leaseOver(t, world.directory);
  const inputs = { ...shared, session: world.session, binding: world.stages.binding, observeIdentity, lease, walletSession: world.port };
  return { inputs, lease, identityReads };
}

/**
 * The inputs buildSessionCapabilities takes, over a finalized production port on `fixture` (startCliFixtureNode's) in a new private
 * directory. Resolves `{ world, inputs, lease, key, identityReads, restart() }`: the wallet-session world; the inputs (the host's
 * binding, an identity observer over the port's connection reader that counts its calls in `identityReads.count`, the lease
 * stand-in, the opened seller key, a Listing that key signed, buyer access for the fixture buyer, the world's clock and a
 * fixture-signed rail record); the lease stand-in `{ dataDirectory, register, closeAll() }`, whose registered closers run, newest
 * first, at closeAll() and after the test; and the key. `restart()` restarts the world over the same directory and node (its
 * journals opened) and resolves the same shape over the new port, with a fresh lease and the same key, Listing and rail record.
 */
export async function sessionCapabilityInputs(t, fixture) {
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: buyer.claim, buyerForJob: () => buyer.address });
  const world = await walletSessionWorld(t, { node: fixture.node, options: { publications: sellerPublications(sellerPublicationAuthority()), buyerAccess } });
  await world.finalize();
  const key = await openFixtureKey(world.directory, world.signer.claim);
  t.after(() => key.close());
  const now = world.options.clock.now;
  const shared = { key, listing: fixtureListing(world.signer, { now: now() }), buyerAccess, now, railAuthority: railSteward().railAuthority() };
  const over = () => ({ world, key, ...inputsOver(t, world, shared), restart: async () => { await world.restart(); return over(); } });
  return over();
}
