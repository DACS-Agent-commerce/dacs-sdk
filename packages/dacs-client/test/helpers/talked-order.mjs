// The order of a price talk as the product saves it, and the host that the product gives its purchase service for price talks.
// The source keeps the two-party wire and the price talks off, and no release has a policy for its network yet. Only this process's
// copy in memory has them. No check is replaced: the kind, the party check, the two-sided check and the admission are the product's.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { useTP2 } from './next-profile.mjs';

const OFF = 'export const BUYER_TALKS = false;', NO_RELEASE = 'export const RELEASE_BLOCKS = deepFreeze([]);';

/** Call this before the SDK or the client is loaded. */
export function usePriceTalks() {
  useTP2();
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    const [from, to] = url.endsWith('/src/dacs/negotiation-switch.mjs') ? [OFF, 'export const BUYER_TALKS = true;']
      : url.endsWith('/dist/substrate/evidence/releaseBlocks.js') ? [NO_RELEASE, 'import { TP1_APPROVED_CHAIN_IDENTITY } from "../../wire/node-endpoint.js"; '
        + `export const RELEASE_BLOCKS = deepFreeze([{ genesisHash: TP1_APPROVED_CHAIN_IDENTITY, approvedPolicyDigest: '${'c'.repeat(64)}' }]);`] : [];
    if (!from) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8');
    assert.equal(source.split(from).length, 2, url);
    return { ...loaded, source: source.replace(from, () => to) };
  } });
}

/** Saves the closed talk of an adopted order. The payment reads it before the hand-over (running in rfq-payment-host.mjs). */
export async function saveClosedTalk(db, { id, accountId, terms: { protocol: { jobId } } }, { buyer, at }) {
  const { openBuyerTalkStore } = await import('../../src/host/buyer-talk-store.mjs');
  const { transaction, isUniqueViolation } = await import('./purchase-integrity-database.mjs');
  // The table is the product's own.
  openBuyerTalkStore({ db, store: { transaction, isUniqueViolation }, accountId, buyer, stopped: () => false, checkStart: () => true });
  db.prepare('INSERT INTO buyer_talks (job_id, operation_id, account_id, buyer, talk) VALUES (?, ?, ?, ?, ?)')
    .run(jobId, id, accountId, buyer, JSON.stringify({ operationId: id, jobId, closedAt: at }));
}

const unused = name => () => assert.fail('TEST this order asks for no ' + name);

/**
 * The `talk` option of `open()` in rfq-buyer.mjs, which must be loaded before. `order(db, jobId)` gives what a talked order adds to
 * `terms.protocol` and to its saved protocol state; `host(parts)` gives the members of `dacsProtocol` for price talks.
 */
export async function talkedOrders() {
  const { accountId, buyer, seller, start, wireProfile } = await import('./rfq-buyer.mjs');
  const { openDatabase, transaction, isUniqueViolation } = await import('./purchase-integrity-database.mjs');
  const { twoSidedBuyer } = await import('./two-sided-buyer.mjs');
  const { composeBuyerTalk } = await import('../../src/host/buyer-talk.mjs');
  const { createOwnListStore } = await import('../../src/host/own-list-store.mjs');
  const { NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
  const { transferClaimsKey } = await import('../../src/wallet/devnet-native-transport.mjs');
  const buyerAddress = '0x' + buyer.split(':').at(-1), store = { transaction, isUniqueViolation };
  const check = now => twoSidedBuyer({ accountId, seller, profile: wireProfile, now });
  const join = ({ db, ops, journal, now }) => check(now).join({ db, store, ops, journal, chain: {},
    claimsKey: () => transferClaimsKey({ network: 'testnet', chainIdentity: wireProfile.chainIdentity }, buyerAddress) });

  // The product asks its two-sided check for these terms before it saves an order. The check reads this list again for each order.
  const db = openDatabase(':memory:', { twoSided: true }), now = () => start;
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, new Date(start).toISOString());
  const ops = check(now).orders({ db, store, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 180 * 60_000 });
  const forJob = await check(now).prepare({ db, store, ops, journal: {}, chain: {}, claimsKey: unused('claims') });

  return {
    profile: wireProfile,
    order(own, jobId) {
      createOwnListStore({ db: own, accountId }).add(seller, start);
      const { terms, state } = forJob(jobId);
      assert.match(terms.policyDigest, /^[a-f0-9]{64}$/);
      return { terms: { substrate: 'source-pinned-native-rfq', ...terms }, state: { paymentRequest: NO_PAYMENT_REQUEST, attempts: [], ...state } };
    },
    host(parts) {
      const talk = composeBuyerTalk({ db: parts.db, ops: parts.ops, store, accountId, chain: {}, currentProfile: wireProfile,
        priceTalk: { rfqPaymentScreen: unused('payment screen'), buyerAddress, rpcUrl: 'https://chain.example.invalid/', stopped: () => false } });
      return { twoSidedVet: join(parts).twoSidedVet, ...talk };
    },
  };
}
