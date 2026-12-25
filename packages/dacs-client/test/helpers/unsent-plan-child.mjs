// A separate opener of the purchase database and wallet journal. A first message names the stores and it answers `ready`; a second starts
// its one call on them. It then closes the stores and waits for the next pair of messages. `mode` is `retire` (the default), `cancel`
// (cancels the purchase), `end` (cancels it, then frees its wallet from the host's delivery record) or `fetch` (the host hands the
// request out).
// `stopBeforePlan` exits during a keyless retirement without releasing locks or closing either store.
import { setPurchaseAdmission, T0 } from './tp1-node-fixture.mjs';
import { openDatabase, transaction, isUniqueViolation } from './purchase-integrity-database.mjs';
import { createOperationStore } from './purchase-integrity-operations.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { hostDelivery, keylessSource } from './host-delivery.mjs';

setPurchaseAdmission('testnet-tp1');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { createDevnetAgreementTransport } = await import('../../src/wallet/devnet-native-transport.mjs');
const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');

async function openStores({ path, dbPath, expected, lockTimeoutMs, request, mode = 'retire' }) {
  const db = openDatabase(dbPath);
  const durable = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs });
  let writes = 0;
  const journal = { ...durable, put: (key, value) => {
    if (mode === 'stopBeforePlan' && value.stage === 'denied-unsigned') process.exit(42);
    writes++;
    return durable.put(key, value);
  } };
  const offline = () => { throw new Error(mode + ' reached the wallet or node'); };
  const transportOwner = { acquireConnectionFence: offline, getContext: offline };
  const sourceCapability = mode === 'stopBeforePlan' ? await keylessSource(journal)
    : createDevnetAgreementTransport({ expected, transportOwner, journal, fetchImpl: offline, boundary: readOnlyBoundary });
  const delivery = mode === 'retire' || mode === 'cancel' ? null : hostDelivery({ db });
  const walletAgreement = { network: expected.network, rpcUrl: expected.endpoint, journal, sourceCapability, bridgeFor: offline,
    ...(delivery ? { readAgreementDelivery: delivery.read } : {}) };
  const ops = createOperationStore({ db, handoffSecret: 'TEST'.repeat(10), now: () => T0 });
  const shared = { db, ops, coordinates: createCoordinateStore({ db }), store: { transaction, isUniqueViolation }, now: () => T0 };
  const protocol = createProtocolPurchases({ ...shared, dacsProtocol: { walletAgreement }, buyerAccess: { assertWallet() {} },
    listingVerifier: { verify: offline }, service: { kind: 'fixed-text' } });
  const service = createPurchaseService({ ...shared, protocol, config: {}, purposes: { APPROVE_PURCHASE: 'TEST' } });
  const calls = {
    retire: async () => ({ answer: await service.retireUnsentAgreementPlan(request), writes }),
    cancel: async () => ({ answer: await service.cancel(request), writes }),
    end: async () => { await service.cancel(request); await service.retireUnsentAgreementPlan(request); return { won: true }; },
    fetch: async () => { delivery.fetch(request.operationId); return { won: true }; },
  };
  process.once('message', async () => {
    if (mode === 'stopBeforePlan') {
      await calls.retire();
      throw new Error('retirement returned without writing the plan');
    }
    try { process.send(await calls[mode]()); }
    catch (error) { process.send({ ...(delivery ? { won: false } : {}), code: error.code, message: error.message }); }
    finally { journal.close(); db.close(); process.once('message', openStores); }
  });
  process.send('ready');
}
process.once('message', openStores);
