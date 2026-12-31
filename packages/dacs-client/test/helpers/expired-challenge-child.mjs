import assert from 'node:assert/strict';
import { PUBLIC_PROFILE } from '../../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { setPurchaseAdmission } from './wire-client-fixture.mjs';
import { inTransaction } from './sqlite-engine-floor.mjs';
import { twoSidedBuyer } from './two-sided-buyer.mjs';
import { twoSidedProfile } from './two-sided-order.mjs';

setPurchaseAdmission('testnet-tp1');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const { passiveNativeWorld } = await import('./passive-native-world.mjs');
const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs');
const { createCoordinateStore, createSourceDemoSellerTransport, createSqlitePurchaseStore } = await import('../../src/index.mjs');
const { transferClaimsKey } = await import('../../src/wallet/devnet-native-transport.mjs');

const [file, account, id, point] = process.argv.slice(2);
const db = openDatabase(file, { twoSided: true });
const now = () => row.state.protocol.challenge.expiresAt;
const ops = createOperationStore({ db, now, handoffSecret: 'TEST'.repeat(10) });
const row = ops.get(account, id);
const stop = () => process.kill(process.pid, 'SIGKILL');
const transition = ops.transition;
ops.transition = (...args) => {
  const saved = transition(...args);
  if (point === 'before' && saved.status === 'agreement_rejected') {
    assert.equal(inTransaction(db), true);
    stop();
  }
  return saved;
};
const unexpected = () => { throw new Error('unexpected seller or wallet work'); };
const sellerTransport = createSourceDemoSellerTransport({
  authority: row.terms.protocol.sellerTransport.authority,
  sessionPolicyFor: unexpected, endpointProofFor: unexpected, effectBoundary: { signerFor: unexpected },
});
const { source, journal } = passiveNativeWorld(), store = createSqlitePurchaseStore();
const { twoSidedVet } = twoSidedBuyer({ accountId: account, profile: twoSidedProfile(PUBLIC_PROFILE), now })
  .join({ db, store, ops, journal, claimsKey: wallet => transferClaimsKey(source.pins, wallet) });
const protocol = createProtocolPurchases({ db, ops, store, now, coordinates: createCoordinateStore({ db, now }),
  dacsProtocol: { sellerTransport, twoSidedVet, walletAgreement: { sourceCapability: source, journal, bridgeFor: unexpected } },
});
await assert.rejects(protocol.agreementDelegation(row), { code: 'context_challenge_expired' });
assert.equal(inTransaction(db), false);
assert.equal(ops.get(account, id).status, 'agreement_rejected');
assert.equal(point, 'after');
stop();
