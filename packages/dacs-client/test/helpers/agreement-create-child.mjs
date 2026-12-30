// Second OS process opening the same purchase store and durable wallet journal as agreementCreateWorld.
// Receives `{ directory, journalId, operationId, buyerClaim }` on start, answers `'ready'`, then on `'cancel-and-release'`
// cancels `operationId` (sending `'cancelled'`) and runs `releaseUnusedPlans` for `buyerClaim` against the live locks.
// On `'recheck'` it re-checks `operationId` over the CREATEs given as `node: { nonce, created }`, with a wallet and seller that only count.
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { IDENTITY, scriptedNode } from './agreement-create-node.mjs';
import { readDelivery } from './prepared-delivery.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { openDatabase, transaction, isUniqueViolation } = await import('./purchase-integrity-database.mjs');
const { offlineBinding } = await import('./approval-reader.mjs');
const { readOnlyBoundary } = await import('./read-only-boundary.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { createCoordinateStore } = await import('../../src/index.mjs');
const { createPurchaseWalletBridge } = await import('../../src/purchase/wallet-bridge.mjs');
const { createAgreementCreateClaim } = await import('../../src/dacs/agreement-create-claim.mjs');
const { preparedAgreementPlans } = await import('../../src/dacs/demos-sr2-wallet-bridge.mjs');
const { createDevnetAgreementTransport, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } = await import('../../src/wallet/devnet-native-transport.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');

const NETWORK = 'testnet', ENDPOINT = 'https://rpc.invalid/';
const WINDOW_MS = 3_600_000;
const RECEIPT_LIMITS = { receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000' };
const ENDED_STATUSES = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);

setPurchaseAdmission('testnet-tp1');

process.once('message', async ({ directory, journalId, operationId, buyerClaim, buyerAddress, node: given, requests, cut, sameRevision }) => {
  const accountId = `local:${buyerAddress}`;
  const db = openDatabase(join(directory, 'purchases.sqlite'));
  if (sameRevision) {
    // Use the parent's start check and protocol instance, with the child's own wallet and node.
    registerHooks({ resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('?wallet-flow')) {
        if (specifier.endsWith('/buyer-start.mjs')) return { url: new URL('./agreement-create-start.mjs', import.meta.url).href, shortCircuit: true };
        if (specifier === './dacs/protocol-purchases.mjs') return next(specifier + '?wallet-flow', context);
      }
      return next(specifier, context);
    } });
    (await import('./agreement-create-start.mjs')).sameRevision.add(db);
  }
  const suffix = sameRevision ? '?wallet-flow' : '';
  const { createProtocolPurchases } = await import('../../src/dacs/protocol-purchases.mjs' + suffix);
  const { createPurchaseService } = await import('../../src/purchases.mjs' + suffix);
  const file = openDurableWalletJournal({ path: join(directory, 'journal.sqlite'), mode: 'open', expectedJournalId: journalId, lockTimeoutMs: 15_000 });
  const stopAt = point => { if (point === cut) process.kill(process.pid, 'SIGKILL'); };
  const journal = cut ? { ...file, async put(key, value) {
    if (value.stage === 'denied-unsigned') stopAt('intent');
    await file.put(key, value);
    if (value.stage === 'denied-unsigned') stopAt('journal');
  } } : file;
  const expected = { network: NETWORK, chainIdentity: IDENTITY, pinVersion: 'TEST-pin', endpoint: ENDPOINT, transportAuthority: 'TEST-owner' };
  const context = { network: NETWORK, endpoint: ENDPOINT, transportAuthority: expected.transportAuthority, connectionId: 'TEST-child-connection' };
  const offline = () => { throw new Error('TEST child must not reach node or wallet'); };
  const node = given && Object.assign(scriptedNode(), given), seen = { asked: 0 };
  const source = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected, journal, now: () => Date.now(), fetchImpl: node ? node.fetch : offline,
    transportOwner: { getContext: () => ({ ...context }), acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) } });
  const store = { transaction, isUniqueViolation }, now = () => Date.now();
  const ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-agreement-create-secret-0000000000', handoffTtlMs: 24 * WINDOW_MS, now });
  const coordinates = createCoordinateStore({ db, now });
  const ask = async () => { seen.asked += 1; throw new Error('TEST child must not ask the wallet'); };
  const requestWallet = () => ({ enforcesFeeCeiling: true, getPublicAccount: () => ({ address: buyerAddress }), request: ask,
    getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: NETWORK, transactionKinds: [DEVNET_AGREEMENT_KIND] }) });
  const readingBridge = () => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: ENDPOINT, network: NETWORK, journal, sourceCapability: source, requestWallet, obtainPaidWritePermit: ask }) });
  const readAgreementDelivery = requests && (({ operationId: at }) => ({ operationId: at, complete: true, delivery: readDelivery(db, at) }));
  const walletAgreement = { rpcUrl: ENDPOINT, network: NETWORK, journal, sourceCapability: source, readAgreementDelivery, bridgeFor: node ? readingBridge : offline };
  const chain = { network: NETWORK, pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }), getTransactionFees: async () => 1n };
  const common = { db, ops, coordinates, store, stopped: () => false, chain, feeCeilingOs: '50000000000', now };
  const protocol = createProtocolPurchases({ ...common, ...RECEIPT_LIMITS, admission: { binding: offlineBinding, currentLocal: () => ({}) }, buyerAccess: { assertWallet() {} },
    listingVerifier: { verify: offline }, service: { kind: 'fixed-text' }, dacsProtocol: { walletAgreement } });
  const service = createPurchaseService({ ...common, protocol, accounts: { listWallets: () => [{ address: buyerAddress }] }, verifier: { verify: async () => null },
    challenges: {}, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid' } });
  const revisionOf = (row) => row.state?.protocol?.revision ?? 0;
  const progressOf = (row) => row.state?.protocol?.progressGeneration ?? revisionOf(row);
  const claim = createAgreementCreateClaim({ db, ops, transaction, now, pins: source.pins, isStopped: () => false,
    isEnded: (row) => ENDED_STATUSES.has(row.status), sameProgress: (a, b) => a.status === b.status && progressOf(a) === progressOf(b),
    nextProgress: (row) => ({ revision: revisionOf(row) + 1, progressGeneration: progressOf(row) + 1 }), bridgeFor: offline,
    preparedPlans: (writer) => preparedAgreementPlans(walletAgreement, writer),
    retire: (row) => service.retireUnsentAgreementPlan({ accountId: row.accountId, operationId: row.id }) });

  process.once('message', async (action) => {
    try {
      if (action === 'free') {
        if (cut === 'cancel') {
          await service.cancel({ accountId, operationId });
          stopAt('cancel');
        }
        const kept = await protocol.freeEndedPlans();
        process.send({ phase: 'done', kept, asked: seen.asked });
      }
      if (action === 'cancel-and-release') {
        await service.cancel({ accountId, operationId });
        process.send({ phase: 'cancelled' });
        await claim.releaseUnusedPlans(buyerClaim, null);
        const row = ops.get(accountId, operationId);
        const plan = (await journal.entries()).find(([key, value]) => key.startsWith('sr2/adapter/') && value.logicalAddress === `dacs3:agreement:${row.terms.protocol.jobId}`)?.[1];
        process.send({ phase: 'done', status: row.status, stage: plan?.stage, reason: plan?.retirement?.reason, intent: row.state.protocol.walletAnchor, claimed: row.state.protocol.walletAnchorClaimed });
      }
      if (action === 'retire') {
        const answer = await service.retireUnsentAgreementPlan({ accountId, operationId });
        process.send({ ...answer, asked: seen.asked, broadcasts: node.broadcasts });
      }
      if (action === 'recheck') {
        const { operation } = await service.protocolRecheck({ operationId, token: ops.handoffTokenFor(operationId) });
        process.send({ phase: 'done', status: operation.status, asked: seen.asked, broadcasts: node.broadcasts });
      }
    } catch (error) {
      process.send({ phase: 'error', code: error?.code, message: String(error?.message ?? error) });
    } finally {
      source.close(); journal.close(); db.close();
    }
  });
  process.send({ phase: 'ready' });
});
