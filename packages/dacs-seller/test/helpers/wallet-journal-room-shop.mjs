// Unshipped test helper: a seller that takes orders over one real wallet session. Its purchase capacity stands on a real transport
// store, its writes go through the port's own anchor to the scripted node, and its journals are real files with the limits a test
// sets. An order is driven in the order the host drives it: accepted, two Vet records, the commitment, then the Deliverable.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { jobId, jobRecords, listingRecord, publish, roomWorld, setJournalLimits } from './wallet-journal-room-world.mjs';
import { seedPendingCreate } from './seller-publish-seeder.mjs';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, T0, jsonResponse, ok, spyTransactionSignatures } from './seller-node-wallet-world.mjs';

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');
const { openDurableWalletJournal } = await import('../../../dacs-client/src/wallet/durable-journal.mjs');
const { createPurchaseCapacity } = await import('../../src/dacs/seller-purchase-capacity.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../../src/dacs/seller-transport-auth.mjs');
const { buyer } = await import('./protocol-fixture.mjs');
const { bindCommitmentWindow } = await import('../../src/devnet-demo/commitment-window.mjs');

const PIN = Object.freeze({ listingId: 'TEST-room-listing', version: 1, contentHash: 'c'.repeat(64) });
const callOf = (row) => row.body?.params?.[0];

/** The node's answer to a confirmTx it refuses: the write stops there, signed and never sent. */
const refusedConfirmation = (row) => (callOf(row)?.extra === 'confirmTx'
  ? jsonResponse(ok({ data: { valid: false, message: 'TEST-refused', gas_operation: null, transaction: callOf(row).data } })) : undefined);

/**
 * Opens the shop with the journal `limits` (`{ maxRecords, maxTotalBytes }`). Resolves:
 * - `world` (walletSessionWorld), `counts()` (`{ signed, sent }`, the transaction signatures made and broadcasts the node got);
 * - `accept(index)`: whether order `index` was accepted, by the capacity's own allocation in the store transaction; `fits()`;
 * - `write(index, name, { twice, stop })`: publishes one record of the order; `twice` leaves it unconfirmed first, so it is sent again,
 *   `stop` makes the node refuse its confirmation. Resolves the anchor's answer, or `{ status: 'refused', code }` when it rejects;
 * - `prepare(index, options)`: both Vet records and the commitment, returning their slots as the host does; `deliver(index, options)`;
 * - `listing({ listingId, twice, stop, size })`: publishes a Listing; `publishRecord(record, options)`: any record;
 * - `missingListing(listing)`, `missingDelivery(index)`: one the node accepts and the chain never shows; `restart(limits)`: reopens all;
 * - `report()`: the seller's own account of its journals' room; `fill(store, rows)`: adds rows no order owns.
 */
export async function roomShop(t, { limits = {}, ...options } = {}) {
  let current = limits, store, capacity;
  setJournalLimits(current);
  t.after(() => setJournalLimits());
  const signatures = await spyTransactionSignatures(t.mock), records = new Map();
  const world = options.openWorld ? await options.openWorld() : await openRoomWorld(t, options);
  const directory = join(world.directory, 'transport');
  mkdirSync(directory, { mode: 0o700 });
  const open = () => {
    store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now: () => T0, generation: `TEST-${randomUUID()}`, contextSessionState: () => null });
    capacity = createPurchaseCapacity({ store, now: () => T0, sessionState: sellerStoreInternals(store).sessionState, journalRoom: world.session.journalRoom });
  };
  open();
  t.after(() => store.close());
  const within = (work) => sellerStoreInternals(store).transaction(work);
  const allocation = (index) => within(() => capacity.allocationWithin(jobId(index)));
  const returned = (index, route) => {
    const { allocationId, rev } = allocation(index);
    within(() => capacity.returnRouteSlotWithin({ allocationId, allocationRev: rev, route }));
  };
  const settled = (work) => work.catch((error) => ({ status: 'refused', code: error.code, message: error.message }));

  // The write is accepted by the node and missing on the chain; asked for again it is resent, and then the chain has it.
  async function sentTwice(record) {
    const { node } = world, before = node.reply;
    await seedPendingCreate(world, record);
    if (record.artifactKind === 'FinalityCommitmentRecord') await options.afterCommitmentSeed?.(world, node.broadcasts.at(-1).hash);
    const missing = node.reply;
    node.reply = (row) => {
      if (callOf(row)?.extra === 'broadcastTx') node.reply = before;
      return callOf(row)?.extra === 'broadcastTx' ? before?.(row) : missing(row);
    };
    return publish(world, record, { authorize: () => true });
  }
  async function make(record, { twice = false, stop = false } = {}) {
    if (twice) return settled(sentTwice(record));
    const { node } = world, before = node.reply;
    if (stop) node.reply = async (row) => (await before?.(row)) ?? refusedConfirmation(row);
    try { return await settled(publish(world, record, { authorize: () => true })); } finally { if (stop) node.reply = before; }
  }
  const recordsOf = async (index) => {
    if (!records.has(index)) records.set(index, await jobRecords(world.signer, jobId(index), { report: 'TEST report' }));
    return records.get(index);
  };

  const shop = {
    world, returned,
    counts: () => ({ signed: signatures.length, sent: world.node.broadcasts.length }),
    fits: () => capacity.fitsNewPurchase(),
    report: () => world.session.journalRoom.report(),
    accept(index) {
      try { within(() => capacity.allocateWithin({ jobId: jobId(index), buyer: buyer.claim, seller: world.signer.claim, listingPin: PIN })); return true; }
      catch (error) { if (error?.code !== 'seller_not_ready') throw error; return false; }
    },
    finish: (index) => { const { allocationId, rev } = allocation(index); within(() => capacity.releaseAllWithin({ allocationId, allocationRev: rev })); },
    write: async (index, name, how) => make((await recordsOf(index))[name], how),
    async prepare(index, how) {
      for (const name of ['buyerVet', 'sellerVet']) assert.equal((await shop.write(index, name, how)).status, 'present', `order ${index}: ${name}`);
      returned(index, PATHS.context);
      returned(index, PATHS.proposals);
      assert.equal((await shop.write(index, 'commitment', how)).status, 'present', `order ${index}: commitment`);
      returned(index, PATHS.commitments);
    },
    async deliver(index, how) {
      const answer = await shop.write(index, 'delivery', how);
      if (answer.status === 'present') shop.finish(index);
      return answer;
    },
    listing: ({ twice, stop, ...listing } = {}) => make(listingRecord(world.signer, listing), { twice, stop }),
    publishRecord: make,
    // A Listing, or an order's delivery, that the node accepted and the chain does not have; every read of it stays pending.
    missingListing: (listing) => seedPendingCreate(world, listingRecord(world.signer, listing)),
    missingDelivery: async (index) => seedPendingCreate(world, (await recordsOf(index)).delivery),
    async restart(limits = current) {
      current = limits;
      store.close();
      setJournalLimits(current);
      await world.restart();
      open();
    },
    /**
     * Adds `rows` rows that no order owns: to the 'history' or 'native' rows of one journal, or to the 'artifact' journal. With
     * `messages`, each history row is the signed record of one general wallet message, which the seller reads as a whole history.
     */
    async fill(kind, rows, { messages = false } = {}) {
      const file = join(world.directory, kind === 'artifact' ? ARTIFACT_JOURNAL : COMPOSITION_JOURNAL);
      const journal = openDurableWalletJournal({ path: file, mode: 'open' }), other = { operationId: 'TEST-other' };
      // A history row is one state of one pass over an artifact on another lane.
      const history = { ...other, lane: 'TEST-other-lane', artifactHash: 'e'.repeat(64), state: 'TEST-other' };
      const putMessage = (id) => {
        const lane = `wallet-message:${id}`, bytes = world.signer.signBytes(Buffer.from(`TEST message ${id}`)).toString('hex'), artifactHash = sha256Hex(bytes);
        return journal.put(`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/signed`, { operationId: lane, lane, kind: 'signature', paidWrite: false,
          pinVersion: 'TEST-pin', artifactHash, bytes: Buffer.from(bytes).toString('base64'), passId: 'p1', state: 'signed' });
      };
      const put = (passId) => (kind === 'history' && messages ? putMessage(passId) : kind === 'history' ? journal.put(`eb/${history.lane}/${history.artifactHash}/${passId}/${history.state}`, { ...history, passId })
        : journal.put(`TEST-other/${passId}`, other));
      try { for (let row = 0; row < rows; row += 1) await put(randomUUID()); } finally { journal.close(); }
    },
  };
  return shop;
}

async function openRoomWorld(t, options) {
  const world = await roomWorld(t, options), { finalize } = world;
  // As the host does at each start: every order's commitment is sent only for its own Agreement (jobRecords).
  world.finalize = async (...args) => {
    const finalized = await finalize(...args);
    bindCommitmentWindow(finalized.session.artifactJournal, () => ({ agreementHash: 'a'.repeat(64), agreement: { terms: { deadline: T0 + 86_400_000 } } }), () => T0);
    return finalized;
  };
  await world.finalize();
  return world;
}
