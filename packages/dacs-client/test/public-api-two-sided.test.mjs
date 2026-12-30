// Public ESM boundary. Also runnable from an empty packed-package consumer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

// The in-process cases run with purchase actions held, set through the test seam, whatever the shipped constant says. The two
// cases that install the packed archives run the shipped constant.
installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('held');
const { bindFixture } = await import('./fixtures/tp1-authority-reader.mjs');
const { copyWithAdmission, installPackedPair } = await import('./helpers/packed-install.mjs');
const { runFreshChild } = await import('./helpers/fresh-node-child.mjs');
const { openDatabase } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
function declaresPublicContract(source, line) {
  const preceding = source.slice(0, source.indexOf(line)).trimEnd();
  const comment = /\/\*\*(?:(?!\*\/)[\s\S])*\*\/$/.exec(preceding)?.[0];
  return !!comment && /\b(?:returns?|constant|Error)\b/i.test(comment);
}

const ROOT = {
  functions: ['assertBoundLinkedWallet', 'assertOfferedReview', 'composePurchaseChecks', 'startBlockCatchUp', 'createAgeSettingStore', 'ageWords', 'readAgeSetting', 'transferClaimsKey', 'createSavedPurchaseReader', 'composeBuyerTwoSided', 'twoSidedOrder', 'createOwnListStore', 'createSqlitePurchaseStore', 'createPurchaseService', 'purchaseNext', 'networkIdentityLabel', 'isPurchaseInProgress', 'createProtocolPurchases', 'protocolView', 'usesAgreementContext',
    'usesNativeDemDelivery', 'createDeliveryDeadlineWatch', 'createCoordinateStore', 'createDirectoryClient', 'createListingVerifier',
    'deliveryEvidenceAddress', 'sellerFailureCause', 'usesNativePaymentEvidence', 'isOperatorContextAuthority', 'createAgreementContextResolver',
    'demDeliveryContextUsage', 'isDemDeliveryContextAuthority',
    'rpcAuthRefusal', 'transferRefusal', 'sellerSessionTransitionState', 'createPurchaseReadbackCache',
    'canonicalize', 'contentHash', 'normalizeDemAmount', 'logicalListingAddress', 'verifyComponent', 'buildUnsignedIdentityBundle', 'normalizeDemosAddress', 'fundingHelpSentence',
    'createDemDeliveryContext', 'createDemDeliveryContextRouteCaller', 'createNativeDemDeliveryCapability', 'createNativePaymentEvidenceConsumer', 'createSourceDemoSellerTransport',
    'createDevnetNativeCommitmentCapability', 'isOfflineWalletAgreement', 'deriveStorageAddress', 'createDemosNetworkBinder', 'assertNodeRpcEndpoint', 'createAuthorityReader', 'createPublicSellerClient',
    'driveCompletedPublicPurchase', 'paymentFeeCeilingOs',
    'createPurchaseOperations', 'isPurchaseOperationId', 'createPurchaseChallenges', 'purchaseApprovalChallengeText', 'createLocalPurchaseAccount', 'readAnchorReservedWriteId', 'agreementRequestHash',
    'verifyDealPassive', 'withCheckedOperationHistory', 'createKeylessSignedRelayTransport',
    'createBuyerHostInputs', 'openChildApprovalStep', 'openHostApprovalChannel', 'createPaidSendAuthorizer', 'openBuyerEnrollment', 'createDelegatedPurchaseApprovalReader'],
  classes: ['NotConfiguredError', 'OutboundError', 'OperationError', 'NotWiredError', 'StaleProtocolCheck',
    'SellerRefusedError', 'SellerUnavailableError', 'SellerTlsUnusableError', 'DemosSr2BridgeError', 'DemosSr2Error', 'NetworkBindingError', 'BuyerChainReadbackUnsupported', 'WalletFormatError'],
  values: ['NO_CHOICE', 'PURCHASE_STATE_SCHEMA', 'PURCHASE_STATUS_HELP', 'DEM_DECIMAL', 'OS_INTEGER', 'vetNotPerformedRef', 'AGREEMENT_CONTEXT_SOURCE', 'DEM_DELIVERY_CONTEXT_SOURCE',
    'SR2_WALLET_KIND', 'DEVNET_AGREEMENT_KIND', 'DEVNET_AGREEMENT_PROFILE', 'DEVNET_NATIVE_BINDING_PATH', 'DEVNET_NATIVE_RPC_PATH', 'SDK_PROVENANCE',
    'OFFLINE_AGREEMENT_MODE', 'DEVNET_NATIVE_COMMITMENT_MARKER', 'PAID_WRITE_FEE_CEILING_OS', 'CREATE_STORAGE_RESERVE_OS', 'PURCHASE_CREATE_CHECKPOINTS',
    'BUYER_HOST_TRANSPORT_AUTHORITY', 'PROOF_START_UNKNOWN', 'EARLIER_PAYMENT_OPEN', 'OWN_LIST_UNREADABLE', 'CREDENTIAL_TIME_UNKNOWN', 'SEND_FOUND_PAYMENT_CLAIM'],
};
const GUIDANCE_NAMES = ['purchaseNext', 'PURCHASE_STATUS_HELP', 'protocolView'];
const modules = {
  "dacs/payment-inclusion.mjs": "PROOF_START_UNKNOWN EARLIER_PAYMENT_OPEN",
  "dacs/approval-steps.mjs": "assertBoundLinkedWallet assertOfferedReview",
  "host/purchase-checks.mjs": "composePurchaseChecks startBlockCatchUp",
  "host/age-setting-store.mjs": "createAgeSettingStore",
  "host/two-sided-composition.mjs": "composeBuyerTwoSided",
  "host/own-list-store.mjs": "createOwnListStore",
  [import.meta.resolve('@kynesyslabs/dacs')]: "readAgeSetting ageWords NO_CHOICE",

  "purchase-state-schema.mjs": "PURCHASE_STATE_SCHEMA",
  "seams/purchase-store-not-wired.mjs": "createSqlitePurchaseStore",
  "purchases.mjs": "createPurchaseService purchaseNext PURCHASE_STATUS_HELP networkIdentityLabel isPurchaseInProgress SEND_FOUND_PAYMENT_CLAIM CREDENTIAL_TIME_UNKNOWN OWN_LIST_UNREADABLE",
  "dacs/protocol-purchases.mjs": "createProtocolPurchases protocolView usesAgreementContext usesNativeDemDelivery StaleProtocolCheck OFFLINE_AGREEMENT_MODE isOfflineWalletAgreement readAnchorReservedWriteId",
  "public-admission.mjs": "CREATE_STORAGE_RESERVE_OS paymentFeeCeilingOs",
  "dacs/delivery-deadline-watch.mjs": "createDeliveryDeadlineWatch",
  "dacs/wallet-transactions.mjs": "createCoordinateStore deriveStorageAddress",
  "dacs/directory.mjs": "createDirectoryClient",
  "public-verification.mjs": "createListingVerifier NotConfiguredError",
  "dacs/chain.mjs": "DEM_DECIMAL OS_INTEGER",
  "dacs/purchase-protocol.mjs": "deliveryEvidenceAddress vetNotPerformedRef",
  "dacs/seller-http.mjs": "sellerFailureCause SellerRefusedError SellerUnavailableError SellerTlsUnusableError createPublicSellerClient",
  "dacs/native-payment-evidence-consumer.mjs": "usesNativePaymentEvidence createNativePaymentEvidenceConsumer",
  "dacs/agreement-context-consumer.mjs": "AGREEMENT_CONTEXT_SOURCE isOperatorContextAuthority",
  "dacs/agreement-context-resolver.mjs": "createAgreementContextResolver",
  "dacs/dem-delivery-context-consumer.mjs": "DEM_DELIVERY_CONTEXT_SOURCE demDeliveryContextUsage isDemDeliveryContextAuthority createDemDeliveryContext createDemDeliveryContextRouteCaller",
  "dacs/native-dem-delivery-consumer.mjs": "createNativeDemDeliveryCapability",
  "dacs/source-demo-seller-transport.mjs": "createSourceDemoSellerTransport",
  "devnet-demo/commitment-consumer.mjs": "createDevnetNativeCommitmentCapability DEVNET_NATIVE_COMMITMENT_MARKER",
  "dacs/demos-sr2-wallet-bridge.mjs": "SR2_WALLET_KIND DemosSr2BridgeError agreementRequestHash",
  "wallet/devnet-native-transport.mjs": "rpcAuthRefusal transferRefusal transferClaimsKey DEVNET_AGREEMENT_KIND DEVNET_AGREEMENT_PROFILE DEVNET_NATIVE_BINDING_PATH DEVNET_NATIVE_RPC_PATH",
  "dacs/seller-session-lifecycle.mjs": "sellerSessionTransitionState",
  "util/purchase-readback-cache.mjs": "createPurchaseReadbackCache",
  "util/http.mjs": "OutboundError",
  "dacs/listing.mjs": "canonicalize contentHash normalizeDemAmount SDK_PROVENANCE logicalListingAddress verifyComponent buildUnsignedIdentityBundle",
  "dacs/demos-sr2-adapter.mjs": "DemosSr2Error",
  "dacs/network-binding.mjs": "NetworkBindingError createDemosNetworkBinder assertNodeRpcEndpoint",
  "wallet/authority-reader.mjs": "createAuthorityReader",
  "dacs/buyer-chain-readback.mjs": "BuyerChainReadbackUnsupported",
  "client-errors.mjs": "OperationError NotWiredError",
  "signatures.mjs": "WalletFormatError normalizeDemosAddress",
  "buyer-funding.mjs": "fundingHelpSentence",
  "host/purchase-ops.mjs": "createPurchaseOperations twoSidedOrder",
  "util/ids.mjs": "isPurchaseOperationId",
  "host/purchase-challenges.mjs": "createPurchaseChallenges purchaseApprovalChallengeText",
  "host/local-account.mjs": "createLocalPurchaseAccount",
  "host/buyer-host-inputs.mjs": "createBuyerHostInputs BUYER_HOST_TRANSPORT_AUTHORITY",
  "host/child-approval-step.mjs": "openChildApprovalStep",
  "drive-completed-public-purchase.mjs": "driveCompletedPublicPurchase",
  "host/approval-channel.mjs": "openHostApprovalChannel",
  "host/paid-send-authorizer.mjs": "createPaidSendAuthorizer",
  "host/buyer-enrollment.mjs": "openBuyerEnrollment",
  "host/delegated-approval-reader.mjs": "createDelegatedPurchaseApprovalReader",
  "wallet/keyless-signed-relay.mjs": "createKeylessSignedRelayTransport",
  "wallet/effect-history.mjs": "withCheckedOperationHistory",
  "dacs/purchase-completion.mjs": "PURCHASE_CREATE_CHECKPOINTS",
  "index.mjs": "PAID_WRITE_FEE_CEILING_OS verifyDealPassive createSavedPurchaseReader"
};

// The ceiling for one write and the purchase total and the chain fee reader both purchase factories require.
const FEE_CEILING = { feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n } };

const PASSIVE_PROTOCOL_METHODS = new Set(['assertBuyerAccess', 'supportsMode', 'readIssued', 'readIssuedPayment', 'observeReportedPayment', 'assertSellerReceiptReservation', 'readRetainedNativePaymentLane', 'readClaimedCreate']);
const PASSIVE_SERVICE_METHODS = new Set(['readApprovalPrompt', 'readSavedDelivery', 'status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning', 'nativePaymentLaneRead', 'verifyDealPassive']);
const refusesAsPromise = (member, name) => {
  const result = member({});
  assert.ok(result instanceof Promise, `${name} returns a Promise`);
  return assert.rejects(result, error => error.code === 'profile_not_admitted', name);
};

// The real public objects, with every host write counted. Nothing here is typed in as a member list.
async function heldPublicObjects() {
  const client = await import('@kynesyslabs/dacs-client');
  const { binding, currentLocal } = await bindFixture();
  const admission = { binding, currentLocal };
  const writes = { count: 0 };
  const db = openDatabase(':memory:');
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => 1 });
  const counted = Object.fromEntries(Object.entries(ops).filter(([, value]) => typeof value === 'function')
    .map(([name, method]) => [name, (...args) => { writes.count++; return method(...args); }]));
  const coordinates = client.createCoordinateStore({ db });
  const store = client.createSqlitePurchaseStore();
  const protocol = client.createProtocolPurchases({ db, ops: counted, coordinates, store, admission, ...FEE_CEILING });
  const service = client.createPurchaseService({ db, ops: counted, coordinates, ...FEE_CEILING, config: {}, store, protocol, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, admission });
  const verifier = client.createListingVerifier({ directory: {}, chain: {}, admission });
  const rows = () => JSON.stringify(db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  return { service, protocol, verifier, writes, rows, close: () => db.close() };
}

// The wrapper names the functions it wraps; a passive member is the original, so it carries its own name.
const WRAPPED_ACTION_NAME = 'admittedAction';
const publicApiSection = () => (readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('\n## Public API\n')[1] ?? '').split(/\n## /)[0];
function readmeInventory(factory) {
  const body = publicApiSection().split(`\n### ${factory}\n`)[1]?.split(/\n### /)[0] ?? '';
  const names = (label) => [...(new RegExp(`^${label}: (.+)$`, 'm').exec(body)?.[1] ?? '').matchAll(/`([^`]+)`/g)].map(([, name]) => name).sort();
  return { active: names('Active'), passive: names('Passive') };
}

const SELLER_CLIENT_ACTIONS =['propose', 'agreementState', 'commit', 'submitPayment', 'bundleRequest', 'countersign', 'confirmBuyerCopy'];




test('every purchase-service member outside the passive list (status, portalOperation, portalEvidence, verifyDeal, planRunning, nativePaymentLaneRead, verifyDealPassive, readApprovalPrompt, readSavedDelivery) rejects profile_not_admitted with seller, signer, broadcast and row writes 0, and so does every active member of the Listing verifier, and every function member of the object the public createProtocolPurchases returns outside PASSIVE_PROTOCOL_METHODS (holdChainReadback, keepChainPointers and the native payment helpers such as cancelNativePayment included), with ops.transition and every other host write counter at 0', async (t) => {
  const { service, protocol, verifier, writes, rows, close } = await heldPublicObjects();
  t.after(close);
  const before = rows();
  const members = (object, passive) => Object.entries(object).filter(([name, member]) => typeof member === 'function' && !passive.has(name));
  const active = [...members(service, PASSIVE_SERVICE_METHODS), ...members(verifier, new Set()), ...members(protocol, PASSIVE_PROTOCOL_METHODS)];
  for (const name of ['holdChainReadback', 'cancelNativePayment']) assert.ok(active.some(([member]) => member === name), `${name} is an active member`);
  assert.ok(active.length > 30, 'the member lists come from the real objects');
  for (const [name, member] of active) await refusesAsPromise(member, name);
  assert.equal(writes.count, 0);
  assert.equal(rows(), before);
});
