// A separate opener of the purchase database and wallet journal. It runs the one call the parent names: the plan's retirement
// or the purchase's cancel.
import { setPurchaseAdmission, T0 } from './tp1-node-fixture.mjs';
import { openDatabase, transaction, isUniqueViolation } from './purchase-integrity-database.mjs';
import { createOperationStore } from './purchase-integrity-operations.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';

setPurchaseAdmission('testnet-tp1');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { createDevnetAgreementTransport } = await import('../../src/wallet/devnet-native-transport.mjs');
const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');

process.once('message', ({ path, dbPath, expected, lockTimeoutMs, request, call = 'retireUnsentAgreementPlan' }) => {
  const db = openDatabase(dbPath);
  const durable = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs });
  let writes = 0;
  const journal = { ...durable, put: (key, value) => { writes++; return durable.put(key, value); } };
  const offline = () => { throw new Error(call + ' reached the wallet or node'); };
  const transportOwner = { acquireConnectionFence: offline, getContext: offline };
  const sourceCapability = createDevnetAgreementTransport({ expected, transportOwner, journal, fetchImpl: offline, boundary: readOnlyBoundary });
  const walletAgreement = { network: expected.network, rpcUrl: expected.endpoint, journal, sourceCapability, bridgeFor: offline };
  const ops = createOperationStore({ db, handoffSecret: 'TEST'.repeat(10), now: () => T0 });
  const shared = { db, ops, coordinates: createCoordinateStore({ db }), store: { transaction, isUniqueViolation }, now: () => T0 };
  const protocol = createProtocolPurchases({ ...shared, dacsProtocol: { walletAgreement }, buyerAccess: { assertWallet() {} },
    listingVerifier: { verify: offline }, service: { kind: 'fixed-text' } });
  const service = createPurchaseService({ ...shared, protocol, config: {}, purposes: { APPROVE_PURCHASE: 'TEST' } });
  process.once('message', async () => {
    try { process.send({ answer: await service[call](request), writes }); }
    catch (error) { process.send({ code: error.code, message: error.message }); }
    finally { journal.close(); db.close(); process.disconnect(); }
  });
  process.send('ready');
});
