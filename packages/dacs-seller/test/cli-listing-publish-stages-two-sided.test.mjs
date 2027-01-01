// The two-sided build. It is selected before anything loads the SDK.
await import('../../../test/wire/privateProfile.mjs');
const { commandWorld, fixtureIdentity, openedPublication, storeIntent } = await import('./helpers/listing-publish-command-world.mjs');
const { contentHash, listingAddress } = await import('@kynesyslabs/dacs');
const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { buildListingDraft, buildUnsignedIdentityBundle, identityBundleAtSignedSize, signedListingBytes } = await import('../src/dacs/listing.mjs');
// `dacs-seller listing publish` publishing a new Listing through its stages and resuming it, and the effects it opens for one
// publication (the seller key, the exact approval, the wallet-session port, the host stages and the Listing publisher), through
// the real command, key, approval, publisher, port and stages over the client's scripted TP-1 node, which confirms, applies and
// serves what it is sent. The world that builds the client wallet is imported first: it installs the client's purchase-hold hook
// before any client module links, and the wallet loads the chain SDK before anything else in this process does.

import test from 'node:test';
import assert from 'node:assert/strict';

import fsp from 'node:fs/promises';

import { join } from 'node:path';

const { canonicalize } = await import('@kynesyslabs/dacs');
const { LISTING_ID, directorySnapshot, sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');

const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');

const { main } = await import('../src/cli/main.mjs');
const { attachIdentityPresentation } = await import('../src/dacs/listing.mjs');

const { openSellerKey } = await import('../src/seller-key.mjs');

// The effect boundary's deadline for one stop check answer.

// The microtask, after the stop check answered false, at which a stop lands after the boundary's post-await admission check
// and before its synchronous tail (the third to the fifth do; the fourth is used).

/** The stored stages of `w`'s Listing. */
const storedStages = (w) => readListingPublication(w.dataDirectory, LISTING_ID);
/** What `w`'s world has signed and sent so far. */
const effectsOf = (w) => ({ presentation: w.keySignatures.presentation, listing: w.keySignatures.listing, creates: w.signatures.length,
  confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length });
/** The approval ledger's lines in `w`'s data directory. */

/** Signs the stored presentation and publishes the stored draft through `opened`'s effects; resolves the publication. */

/** Runs the effects child in `mode`: resolves `{ code, signal, stderr, result }`, `result` being its RESULT line, or null. */

/**
 * Publishes a new Listing with a stop check that never stops (with `retained`, sends a retained signed-only CREATE through the
 * effects' retained dispatch instead) and returns, for the presentation, Listing and CREATE signatures and the CREATE's
 * confirmation and broadcast requests, the number of the last stop check call (an approval hold's synchronous reads not
 * counted) before each.
 */

/**
 * The stop child's outcome, and its world, when its `at`-th stop check stops in `window` before `target`: over a new world with
 * its intent stored, or with `retained`, over one whose signed CREATE alone was retained, sent through the retained dispatch.
 */

// The command: a new Listing published through every stage, its restarts and its stops.

// The node request after the CREATE's transaction signature at which the client has written its signed record and not yet
// its confirmation's started record.

// The node request after the node answered the CREATE's confirmation at which the client has written its confirm-acknowledged
// record and nothing of the broadcast.

// A valid node confirmation of `transaction` that differs from the scripted node's own (`data` replaces its members), so a test
// can tell which answer a broadcast carried.

/** Makes `w`'s node answer each confirmation with `answer(transaction)` and records what it answered and what each broadcast carried. */

const report = (logicalAddress, version = 1) => `listing: ${logicalAddress}\nversion: ${version}\n`;

/** Runs the dispatcher in this process: `{ status, stdout, stderr }`. */

// What the command prints for a Listing that was not sent and that no later run sends.

/** The logical address of the Listing `w`'s stored draft and Listing signature make. */

/** The Listing CREATE history of `w`'s stored stage 4, read through freshly opened effects. */

/** The states of a CREATE history's records, in commit order. */

/** Each record file of the kit's effect history and every stage file, with its bytes, for comparing what a run kept. */

/** Runs the command child: resolves `{ code, signal, stderr, result }`, `result` being its RESULT line, or null. */

/** A new world whose command child was killed at `at` (with the child's other `options`), and the world of its restart. */

/** The confirmations and broadcasts the node received before this world's run, from the chain an earlier process left. */

/**
 * Records each attempt to open a packaged evidence file (under `vectors/testnet-records/`) until the test ends, and answers
 * it as a missing file; the loader opens them through node:fs/promises.
 */

const { listingTermsFromConfig } = await import('../src/cli/config.mjs');
const { MAX_STORAGE_ARTIFACT_BYTES } = await import('../src/dacs/wallet-transactions.mjs');

/**
 * A world whose seller.json gives a Listing of `signedBytes` bytes once signed, over one storage CREATE's limit, with stages 1 to
 * `last` of its attempt stored: the intent, the presentation, the draft and the Listing signature the seller's key made.
 */
async function storedOversizedAttempt(t, signedBytes, last) {
  const w = await commandWorld(t, { listing: { category: 'test.a' } }), { listing } = w.config;
  const draftOf = ({ terms, listingVersion, notBefore, notAfter }, identityBundle) => buildListingDraft({ ...terms, category: 'test.a', identityBundle, listingVersion, notBefore, notAfter });
  const now = Date.now(), { bundle } = buildUnsignedIdentityBundle({ address: w.address, presentedAt: now });
  const smallest = draftOf({ terms: listingTermsFromConfig(w.config, w.claim, 1), listingVersion: 1, notBefore: now, notAfter: now }, identityBundleAtSignedSize(bundle));
  listing.category = `test.${'a'.repeat(signedBytes - await signedListingBytes(smallest) + 1)}`;
  writeConfig(w.dataDirectory, w.config);
  const intent = await storeIntent(w);
  if (last === 1) return w;
  let key;
  const opened = await openedPublication(w, { openKey: async (input) => { key = await openSellerKey(input); return key; } });
  try {
    const presentation = await opened.effects.signPresentation(intent);
    const draft = draftOf(intent, attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, presentation));
    draft.offering.category = listing.category;
    if (last >= 3) await publishListingStage(w.dataDirectory, LISTING_ID, 3, { draft });
    if (last >= 4) {
      const value = Buffer.from(await key.sign(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`))).toString('base64url');
      await publishListingStage(w.dataDirectory, LISTING_ID, 4, { signature: { algorithm: 'ed25519', signer: w.claim, value } });
    }
  } finally { await opened.close(); }
  return w;
}

for (const [label, signedBytes, last] of [['an intent', MAX_STORAGE_ARTIFACT_BYTES + 1, 1], ['a signed presentation', MAX_STORAGE_ARTIFACT_BYTES + 1, 2], ['a draft', MAX_STORAGE_ARTIFACT_BYTES + 1, 3],
  ['a signed Listing', MAX_STORAGE_ARTIFACT_BYTES + 1, 4], ['a signed Listing that no reader accepts', MAX_STORAGE_ARTIFACT_BYTES + 1000, 4]]) {
  test(`a restart with ${label} stored that is too large for one storage CREATE signs, stores, asks and sends nothing, says to use a new listingId, and publishes a shorter Listing under one`, async (t) => {
    const w = await storedOversizedAttempt(t, signedBytes, last), made = effectsOf(w);
    assert.deepEqual((await storedStages(w)).map(({ stage }) => stage), [1, 2, 3, 4].slice(0, last));
    const publish = async () => {
      const stdout = sink(), stderr = sink();
      const status = await main(['listing', 'publish', '--data-dir', w.dataDirectory], { stdout, stderr, identity: fixtureIdentity,
        commands: { 'listing publish': { run: (input) => w.run({ stdout: input.stdout }), effect: true } } });
      return { status, stdout: stdout.text, report: stderr.text === '' ? null : JSON.parse(stderr.text) };
    };
    const refused = { status: 1, stdout: `This stored Listing is ${signedBytes} bytes with its signature, over the 16384 bytes one storage CREATE carries. `
      + (last === 4 ? 'Its signature is saved locally. This run will not sign it or send a storage CREATE again. ' : 'It was not sent, and no later run signs or sends it. ')
      + 'Shorten its text and set a new listingId in seller.json, then run the command again.\n',
    report: { code: 'listing_too_large', hint: 'publish-with-new-listing-id', unsignedBytes: signedBytes - 225, signedBytes, limitBytes: MAX_STORAGE_ARTIFACT_BYTES } };
    const kept = directorySnapshot(w.dataDirectory);
    assert.deepEqual([await publish(), await publish()], [refused, refused]);
    assert.deepEqual(directorySnapshot(w.dataDirectory), kept);
    assert.deepEqual([effectsOf(w), w.asked, w.scans], [made, [], []]);

    const shorter = { ...w.config, listing: { ...w.config.listing, category: 'test.a' } };
    writeConfig(w.dataDirectory, shorter);
    assert.deepEqual(await publish(), refused, 'a shorter text does not continue the stored attempt');
    assert.deepEqual([effectsOf(w), w.asked, w.scans], [made, [], []]);

    writeConfig(w.dataDirectory, { ...shorter, listing: { ...shorter.listing, listingId: 'TEST-shorter' } });
    const { status, stdout } = await publish();
    assert.equal(status, 0);
    assert.equal(stdout, report(listingAddress(w.claim, 'TEST-shorter', 1)));
    assert.deepEqual(effectsOf(w), { presentation: made.presentation + 1, listing: made.listing + 1, creates: 1, confirms: 1, broadcasts: 1 });
  });
}

const { SMALL_CATEGORY, publishAttempt, sizeListing, stateOf, storeAttempt } = await import('./helpers/stored-listing-attempt.mjs');

for (const bytes of [MAX_STORAGE_ARTIFACT_BYTES, MAX_STORAGE_ARTIFACT_BYTES + 1]) {
  for (const [label, last, categoryOf] of [['another, small stored draft', 3, () => SMALL_CATEGORY], ['another, equally large stored draft', 3, (category) => category.replace(/a$/, 'b')],
    ['the same draft stored as published', 5, (category) => category]]) {
    test(`stored terms of a ${bytes} byte draft beside ${label} are refused, and nothing is signed or sent`, async (t) => {
      const w = await commandWorld(t);
      sizeListing(w, bytes);
      await storeAttempt(w, last, { category: categoryOf(w.config.listing.category) });
      const before = stateOf(w), refused = { status: 1, stdout: '', report: { code: 'listing_records_disagree' } };
      assert.deepEqual([await publishAttempt(w), await publishAttempt(w)], [refused, refused]);
      assert.deepEqual(stateOf(w), before);
    });
  }
}

test('seller startup requires proof of exit for every journal holder and leaves reclamation to the journal', async (t) => {
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { spawnJournalChild } = await import('../../dacs-client/test/helpers/journal-child-process.mjs');
  const { checkSellerStart } = await import('../src/dacs/seller-start.mjs');
  const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
  const { RECOVERY_PROFILE } = await import('./helpers/seller-recovery-profile.mjs');
  const { dataDirectory } = await commandWorld(t);
  // Only a start with a two-sided order in its store reads the journal holders.
  await fsp.mkdir(join(dataDirectory, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: join(dataDirectory, 'transport', 'transport.sqlite') });
  sellerStoreInternals(store).db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, 1)').run('01M5YKPJG0248H248H248H248H', canonicalize(RECOVERY_PROFILE));
  store.close();
  const check = () => checkSellerStart(dataDirectory, [RECOVERY_PROFILE.revision]);
  const refused = () => assert.throws(check, { code: 'previous_purchase_open' });
  for (const name of ['node2-transport.sqlite', 'seller-artifacts.sqlite']) {
    const path = join(dataDirectory, name);
    const journal = openDurableWalletJournal({ path, mode: 'create' });
    t.after(() => journal.close());
    const child = await spawnJournalChild(t, { path });
    const lane = ['TEST', 'listing'].join('/');
    child.request('hold', { key: lane });
    await child.event('locked');
    const [live] = journal.inspectLocks();
    assert.equal(live.instance, child.instance);
    assert.equal(live.pid, child.pid);
    assert.equal(live.holder, 'live');
    refused();
    child.kill();
    assert.equal(await child.exited, 'SIGKILL');
    const exited = { ...live, holder: 'exited' };
    assert.deepEqual(journal.inspectLocks(), [exited]);
    await journal.withWalletLock(lane + '/other', refused);
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path);
    try {
      const set = db.prepare('UPDATE locks SET instance = ?, pid = ?, acquired_at = ?');
      const otherNamespace = live.instance.replace(/:(\d+)\./, (_, ns) => ':' + (BigInt(ns) + 1n) + '.');
      for (const [instance, pid, at] of [
        [live.instance, live.pid + 1, live.acquiredAt],
        [otherNamespace, live.pid, live.acquiredAt],
        [live.instance, live.pid, new Date(Date.now() + 86_400_000).toISOString()],
      ]) {
        set.run(instance, pid, at);
        refused();
      }
      set.run(live.instance, live.pid, live.acquiredAt);
    } finally { db.close(); }
    const lease = join(dataDirectory, 'holders', child.instance.split(':')[2] + '.sqlite');
    await fsp.rename(lease, lease + '.away');
    refused();
    await fsp.rename(lease + '.away', lease);
    assert.doesNotThrow(check);
    assert.deepEqual(journal.inspectLocks(), [exited]);
    await journal.withWalletLock(lane, () => assert.ok(journal.inspectLocks()[0].fence > live.fence));
    assert.deepEqual(journal.inspectLocks(), []);
  }
});

test('a seller with credentialAges all set to 30 publishes and reports 30 days without the default line while stating the Listing asks for no credential', async (t) => {
  const w = await commandWorld(t);
  writeConfig(w.dataDirectory, { ...w.config, credentialAges: { all: 30 } });
  const stdout = await w.run();
  const published = (await storedStages(w))[4];
  assert.deepEqual(published.listing.buyerRequirement.required, []);
  const expected = `listing: ${published.logicalAddress}\nversion: 1\n`;
  assert.equal(stdout, expected);
});
