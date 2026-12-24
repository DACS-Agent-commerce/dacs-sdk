// Steps of a paid delegated purchase for tests that stop between agreement/payment and completion. The buyer is the public purchase
// service and protocol over a purchase file, the seller the real delegated host over a scripted node (delegated-buyer-world.mjs).
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./delegated-buyer-world.mjs');
const { PURCHASE_APPROVAL_TTL_MS } = await import('../../src/purchases.mjs');

export { plannedPurchase };
export const { payments: PAYMENTS, commitments: COMMITMENTS } = DACS_SELLER_HTTP_PATHS;

export const MINUTE_MS = 60_000;
// Just past the thirty seconds a signed seller request or answer is valid.
export const PAST_REQUEST_MS = 31_000;
// Past the five minutes the seller keeps a cut-off request to itself, and inside the ten of the seller permission.
export const PAST_LEASE_MS = 5 * MINUTE_MS + 1000;

/** A paid world whose session scope lasts as long as the shipped purchase approval, as the shipped buyer host's session policy sets it. */
export const paidWorld = (t, options = {}) => delegatedBuyerWorld(t, { paid: true, sessionLifetimeMs: PURCHASE_APPROVAL_TTL_MS, ...options });

export const protocolOf = (b, p) => b.stored(p.id).state.protocol;

/** The purchase's last recorded attempt, for a failure message. */
export const lastAttempt = (b, p) => JSON.stringify(protocolOf(b, p).attempts.at(-1));

// How often the buyer asks again for a proposal whose answer did not come within the buyer's own HTTP deadline, as on a slow disk.
const MAX_LATE_PROPOSALS = 5;
const proposalWasLate = (b, p) => /^proposal-publication: .*deadline expired$/.test(protocolOf(b, p).attempts.at(-1)?.reason ?? '');

/** Signs the planned Agreement and submits it, which also asks the seller for its commitment. */
export async function submitAgreement(b, p) {
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(protocolOf(b, p).planned.agreementMessage) });
  for (let asked = 0; asked < MAX_LATE_PROPOSALS && proposalWasLate(b, p); asked += 1) await p.call('protocolRecheck');
}

/** A purchase the buyer approved `approveAfterMs` after the seller's commitment; its wallet has not paid yet. */
export async function approvedPurchase(b, { approveAfterMs = 0 } = {}) {
  const { p } = await plannedPurchase(b);
  await submitAgreement(b, p);
  assert.equal(protocolOf(b, p).stage, 'seller-committed', lastAttempt(b, p));
  if (approveAfterMs > 0) b.advanceBoth(approveAfterMs);
  await b.handOff(p);
  return p;
}

/** Moves both clocks to `at`, when that is later, and opens a new buyer over the same purchase file. */
export function restartBuyerAt(b, at) {
  if (at > b.now()) b.advanceBoth(at - b.now());
  b.restart();
}

/** Runs `act` once while the seller works on the buyer's next command on `route`, at the seller's first transaction read for it. */
export function duringNext(b, route, act) {
  const held = b.holdNext(route), { script } = b.native.node;
  held.reached.then(() => {
    script.onRead = () => { script.onRead = null; act(); };
    held.release();
  });
}

/**
 * Writes the operator's KILL file while the seller works on the buyer's next command on `route`. `restart()` removes the file and starts
 * the seller again over the same stores.
 */
export function stopSellerDuringNext(b, route) {
  const killFile = join(b.native.dataDirectory, 'KILL');
  duringNext(b, route, () => writeFileSync(killFile, ''));
  return { restart: async () => { rmSync(killFile); await b.native.restart(); } };
}

/** The signature, status and code of an answer `b.relayed` lists, as it left the host, for a failure message. */
export function described({ host }) {
  const body = JSON.parse(Buffer.from(host.body).toString('utf8'));
  return `${host.headers['x-dacs-seller-peer'] ? 'signed' : 'unsigned'} ${host.status} ${body.result?.answer?.error ?? body.error ?? 'without an error'}`;
}

/**
 * The buyer asks again until the purchase is at `stage`: at once, and twice more once the seller's lease has passed. Returns the first
 * answer on `route` and, for each time it asked, its outcome and what the seller answered on `route`, for a failure message.
 */
export async function asksAgain(b, p, route, stage) {
  const outcomes = [];
  assert.notEqual(protocolOf(b, p).stage, stage, 'the first request did not finish');
  for (const waitMs of [0, PAST_LEASE_MS, 0]) {
    if (protocolOf(b, p).stage === stage) break;
    if (waitMs > 0) b.advanceBoth(waitMs);
    const suspension = protocolOf(b, p).sellerSuspension?.id, before = b.relayed(route).length;
    await p.call('protocolRecheck', suspension === undefined ? {} : { resumeSuspensionId: suspension });
    const { outcome, reason } = protocolOf(b, p).attempts.at(-1);
    outcomes.push(`${outcome} ${(reason ?? '').slice(0, 90)} (seller: ${b.relayed(route).slice(before).map(described).join(', ') || 'not asked'})`);
  }
  return `first answer ${described(b.relayed(route)[0])}; asked again: ${outcomes.join(' | ')}`;
}

/** The number of transfers the buyer's account sent: its account number less the Agreement CREATEs it signed. */
export const buyerTransfers = (b) => b.native.node.accountNonce(b.address) - b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'Agreement').length;

/** Asserts that the order was delivered after one transfer of the buyer; `why` goes before the last attempt in the failure message. */
export function assertDeliveredOnce(b, p, why) {
  assert.equal(buyerTransfers(b), 1, 'the wallet sent one transfer');
  assert.equal(protocolOf(b, p).stage, 'delivered', `${why}: ${lastAttempt(b, p)}`);
}
