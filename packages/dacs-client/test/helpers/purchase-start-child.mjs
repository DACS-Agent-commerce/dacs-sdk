import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';

const [, , side, root, pause] = process.argv;
// Change the continuation list only in the startup readers. All store writers retain their shipped profile.
registerHooks({ resolve(name, context, next) {
  if (name !== '@kynesyslabs/dacs/wire' || !/\/(buyer-start|seller-start|seller-state-lock|durable-journal)\.mjs$/.test(context.parentURL)) return next(name, context);
  const kept = side === 'lock' ? "['TP-2']" : '[]';
  const source = `export * from '${next(name, context).url}'; export const TP1_PROFILE_REVISIONS = Object.freeze(${kept});`;
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });

if (side === 'lock') {
  const { acquireSellerStateLock, SELLER_STATE_LOCK_REFUSALS } = await import('../../../dacs-seller/src/devnet-demo/seller-state-lock.mjs');
  const { createSellerDurableState } = await import('../../../dacs-seller/src/dacs/seller-durable-state.mjs');
  const { contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
  const { seller } = await import('../../../dacs-seller/test/helpers/protocol-fixture.mjs');
  const mode = process.argv[4], revision = process.argv[5];
  if (mode === 'hold') {
    const { mkdirSync } = await import('node:fs');
    const { generateCanonicalJobId } = await import('@kynesyslabs/dacs');
    const { createSellerTransportStore, sellerStoreInternals } = await import('../../../dacs-seller/src/dacs/seller-transport-auth.mjs');
    const { FIXTURE_PROFILE } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
    const { twoSidedProfile } = await import('./two-sided-order.mjs');
    await acquireSellerStateLock(root);
    const job = generateCanonicalJobId();
    const durable = await createSellerDurableState({ dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
      listingPin: { contentHash: contentHash({ test: 'listing' }) } });
    mkdirSync(join(root, 'transport'), { recursive: true, mode: 0o700 });
    const store = createSellerTransportStore({ path: join(root, 'transport/transport.sqlite') });
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    try { transaction(() => keepPurchaseProfileWithin(job, { ...twoSidedProfile(FIXTURE_PROFILE), revision })); } finally { store.close(); }
    await durable.withJob(job, () => {
      const bytes = Buffer.from('TEST-proposal-' + job);
      durable.signOnce('signature:' + sha256Hex(bytes), bytes, () => {
        writeSync(1, 'locked');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });
    });
  } else {
    try {
      const lock = await acquireSellerStateLock(root);
      const durable = await createSellerDurableState({ dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
        listingPin: { contentHash: contentHash({ test: 'listing' }) } });
      try { if (mode === 'take') durable.releaseStaleLocks(); }
      finally { durable.close(); lock.release(); }
    } catch (error) {
      if (mode === 'check') {
        if (error.code !== 'seller_state_locked' || error.reason !== 'held' ||
            error.message !== SELLER_STATE_LOCK_REFUSALS.held + '; lock file: ' + join(root, 'seller-state.lock')) throw error;
      } else if (error.code !== 'previous_purchase_open') throw error;
      writeSync(2, error.message + '\n');
      process.exitCode = 1;
    }
  }
} else if (side === 'profiles') {
  const { checkSellerStart } = await import('../../../dacs-seller/src/dacs/seller-start.mjs');
  try { checkSellerStart(root, process.argv.slice(4)); }
  catch (error) {
    if (error.code !== 'previous_purchase_open') throw error;
    writeSync(2, error.message + '\n');
    process.exitCode = 1;
  }
} else if (pause) {
  const prototype = (side === 'buyer' ? DatabaseSync : Database).prototype;
  const prepare = prototype.prepare;
  prototype.prepare = function (sql, ...args) {
    const statement = prepare.call(this, sql, ...args);
    if (/FROM (operations|kit_purchase_profiles)/.test(sql)) {
      writeSync(1, 'reading');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return statement;
  };
}

if (side === 'seller-orders') {
  // Run the same reader as the state lock, without requiring the CLI's separate seller.json.
  const { checkStoredOrders } = await import('../../../dacs-seller/src/dacs/seller-start.mjs');
  try { checkStoredOrders(root); }
  catch (error) {
    if (error.code !== 'previous_purchase_open') throw error;
    writeSync(2, error.message + '\n');
    process.exitCode = 1;
  }
} else if (side === 'seller') {
  const { main } = await import('../../../dacs-seller/src/cli/main.mjs');
  process.exitCode = await main(['start', '--data-dir', root]);
} else if (side === 'buyer' || side === 'buyer-ordinary') {
  const { composeTestnetBuyer, openBuyerReadback } = await import('../../../../scripts/testnet-buy/buyer.mjs');
  const options = { stateDir: root, now: Date.now, clock: performance };
  try {
    // Only a two-sided readback asks the start check. An ordinary one opens the purchase at once, as in Phase 0.
    if (side === 'buyer') await composeTestnetBuyer({ ...options, mode: 'readback', twoSided: {}, paymentInclusionMarginMs: 180_000 });
    else await openBuyerReadback({ ...options, validatedPolicy: { handoffTtlMs: 86_400_000 } });
  } catch (error) {
    writeSync(2, (error.code === 'previous_purchase_open' ? error.message : error.code ?? String(error)) + '\n');
    process.exitCode = 1;
  }
}
