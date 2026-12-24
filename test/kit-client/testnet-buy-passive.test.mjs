// The in-run passive readback's call-level contract: one passive service over the buyer's live composition, used on a
// prepared-only retained purchase, with the same keystore, purchase database and wallet journal open throughout. Module
// spies count those opens and the Listing verification seam supplies the one verification a payment Listing cannot get
// from the client's purchase verifier.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readlink } from 'node:fs/promises';

const counters = { keystoreOptions: [], journalPaths: [], phraseReads: [] };
const verifierCell = { verified: null };
const withCode = (code) => (error) => error?.code === code;
const manualClock = (start = 5_000) => ({ now: () => start, setTimer: () => 0, clearTimer: () => {} });

const hook = await import('../../packages/dacs-client/test/helpers/purchase-admission-hook.mjs');
hook.installPurchaseAdmissionHook();

const keystoreFileUrl = new URL('../../packages/dacs-client/src/wallet/keystore-file.mjs', import.meta.url).href;
const realKeystoreFile = await import(keystoreFileUrl);
mock.module(keystoreFileUrl, { namedExports: { ...realKeystoreFile,
  readKeystorePhrase(options) {
    const phrase = realKeystoreFile.readKeystorePhrase(options);
    counters.phraseReads.push({ path: options.path, phrase });
    return phrase;
  } } });

const realNodeWallet = await import('@kynesyslabs/dacs-client/node-wallet');
mock.module('@kynesyslabs/dacs-client/node-wallet', { namedExports: { ...realNodeWallet,
  openKeystoreWalletSession(options) {
    counters.keystoreOptions.push(options);
    return realNodeWallet.openKeystoreWalletSession(options);
  } } });

const realJournal = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
mock.module('@kynesyslabs/dacs-client/wallet/durable-journal', { namedExports: { ...realJournal,
  openDurableWalletJournal(options) {
    counters.journalPaths.push(options.path);
    return realJournal.openDurableWalletJournal(options);
  } } });

const verificationUrl = new URL('../../packages/dacs-client/src/dacs/verification.mjs', import.meta.url).href;
const realVerification = await import(verificationUrl);
mock.module(verificationUrl, { namedExports: { ...realVerification, createListingVerifier: () => ({ verify: async () => verifierCell.verified }) } });

const { createInRunPassiveReadback } = await import('../../scripts/testnet-buy/buyer.mjs');
const { readbackPurchase } = await import('../../scripts/testnet-buy/steps.mjs');
const { PASSPHRASE } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
const { createPassiveBuyerWorld } = await import('./testnet-buy-passive-fixture.mjs');

after(() => mock.restoreAll());

// The open descriptors whose target is `path`.
async function openDescriptors(path) {
  let count = 0;
  for (const entry of await readdir('/proc/self/fd')) {
    try { if (await readlink(`/proc/self/fd/${entry}`) === path) count += 1; } catch { /* the descriptor closed during the scan */ }
  }
  return count;
}

// The reads and opens this world's own keystore and state directory account for.
function opensFor(world) {
  return {
    keystoreEntries: counters.keystoreOptions.filter((options) => options.keystorePath === world.keystore),
    phraseReads: counters.phraseReads.filter((read) => read.path === world.keystore),
    journalOpens: counters.journalPaths.filter((path) => path === world.journalPath),
  };
}

const TWO_UNKNOWN_ROWS = Object.freeze([{ read: 'verify-deal', result: 'unknown' }, { read: 'status', result: 'unknown', code: 'stored_status_only' }]);

test('the kit-client runner makes module spies available to the call-level tests', () => {
  assert.equal(typeof mock.module, 'function');
});

test('the in-run passive readback reads a prepared-only purchase and an idempotent retry through one buyer service', async (t) => {
  const world = await createPassiveBuyerWorld(t, { verifierCell });
  const passive = createInRunPassiveReadback(world.buyer);
  const prepared = await world.prepare();
  assert.equal(prepared.created, true);
  const sole = world.buyer.soleRetainedPurchase();
  assert.deepEqual([sole.accountId, sole.operationId], [world.buyer.accountId, prepared.operation.id]);
  const read = () => readbackPurchase({ service: passive.service, accountId: sole.accountId, operationId: sole.operationId, token: sole.token, clock: manualClock() });
  assert.deepEqual(await read(), TWO_UNKNOWN_ROWS);

  const replay = await world.prepare();
  assert.deepEqual([replay.created, replay.operation.id], [false, prepared.operation.id]);
  assert.deepEqual(world.buyer.soleRetainedPurchase(), sole);
  assert.deepEqual(await read(), TWO_UNKNOWN_ROWS);
});

test('the in-run passive readback adds no keystore, database or journal open and leaves the retained state unchanged', async (t) => {
  const world = await createPassiveBuyerWorld(t, { verifierCell });
  const passive = createInRunPassiveReadback(world.buyer);
  const opens = opensFor(world);
  assert.equal(opens.keystoreEntries.length, 1);
  assert.equal(opens.phraseReads.length, 1);
  assert.equal(opens.journalOpens.length, 1);
  assert.equal(opens.keystoreEntries[0].passphrase, PASSPHRASE);
  assert.ok(opens.phraseReads[0].phrase.every((byte) => byte === 0), 'the composition zeroed the phrase it was handed');
  assert.equal(await openDescriptors(world.purchaseDatabasePath), 1);

  const prepared = await world.prepare();
  const sole = world.buyer.soleRetainedPurchase();
  const rowsBefore = world.purchaseRows();
  const journalBefore = await world.journalBytes();
  const callsBefore = world.node.calls.length;
  await assert.rejects(readbackPurchase({ service: world.buyer.service, accountId: sole.accountId, operationId: sole.operationId, token: sole.token, clock: manualClock() }), withCode('readback_service_active'));
  assert.equal(world.node.calls.length, callsBefore, 'an active service is refused before any chain read');

  assert.deepEqual(await readbackPurchase({ service: passive.service, accountId: sole.accountId, operationId: sole.operationId, token: sole.token, clock: manualClock() }), TWO_UNKNOWN_ROWS);
  assert.equal(prepared.created, true);
  assert.deepEqual(world.purchaseRows(), rowsBefore);
  assert.deepEqual(await world.journalBytes(), journalBefore);
  const after = opensFor(world);
  assert.equal(after.keystoreEntries.length, 1);
  assert.equal(after.phraseReads.length, 1);
  assert.equal(after.journalOpens.length, 1);
  assert.equal(await openDescriptors(world.purchaseDatabasePath), 1);
});

test('the in-run passive readback refuses after the buyer closes and reads nothing past its token window', async (t) => {
  const world = await createPassiveBuyerWorld(t, { verifierCell });
  const passive = createInRunPassiveReadback(world.buyer);
  await world.prepare();
  const sole = world.buyer.soleRetainedPurchase();
  const calls = { verifyDeal: 0, status: 0 };
  const counted = { ...passive.service,
    verifyDeal: (...args) => { calls.verifyDeal += 1; return passive.service.verifyDeal(...args); },
    status: (...args) => { calls.status += 1; return passive.service.status(...args); } };
  const end = 5_000;
  assert.deepEqual(await readbackPurchase({ service: counted, accountId: sole.accountId, operationId: sole.operationId, token: sole.token,
    clock: manualClock(end), tokenWindowEnd: end }), [
    { read: 'verify-deal', result: 'incomplete', causeCode: 'readback_deadline' },
    { read: 'status', result: 'incomplete', causeCode: 'readback_deadline' },
  ]);
  assert.deepEqual(calls, { verifyDeal: 0, status: 0 }, 'no token-bearing read starts at the window end');

  await world.buyer.close();
  assert.throws(() => createInRunPassiveReadback(world.buyer), withCode('buyer_passive_closed'));
});
