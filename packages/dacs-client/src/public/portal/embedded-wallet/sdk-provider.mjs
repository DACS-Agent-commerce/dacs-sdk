// Embedded (extension-free) Demos wallet session over the real Demos SDK.
// EXPERIMENTAL and default-off, pending the independent security review and
// actual host/live checks.
//
// Contract (docs/EMBEDDED-WALLET-SDK.md):
//  - DemosCtor is the upstream @kynesyslabs/demosdk 4.0.35 `Demos` class (the
//    browser build is ./demos-runtime.mjs). Its local wallet primitives are
//    used for every session: newMnemonic, connectWallet(…, {algorithm:"ed25519"}),
//    getAddress, signMessage, disconnect. Creating, importing and signing
//    messages never contact a node.
//  - validateMnemonic must be the SDK's own check (demos-runtime.mjs exports
//    it). Import checks the normalized phrase before calling connectWallet
//    and fails closed when no validator was injected. The pinned SDK also
//    rejects recovery phrases with an invalid BIP-39 checksum.
//  - request() answers the existing provider envelope {success, data, error}.
//    It never returns the mnemonic or key material. exportMnemonicForUser is a
//    separate local UI-only function and is not reachable through request().
//  - Writes (sendTransaction for a native DEM send or the storage-program
//    create that publishes a signed DACS listing, addGithubIdentity,
//    addTwitterIdentity, removeWeb2Identity) exist only with a valid
//    transactionTransport {profile:"simulated-loopback", rpcUrl, network,
//    resolveGithubUser?}. The SDK's only network seam is the rpc_url set by its
//    public connect(rpc_url); every node call then goes there through the SDK's
//    own axios. rpcUrl is the server's same-origin relay to a loopback chain
//    fixture (src/portal/wallet-rpc.mjs). Without a transport every write
//    answers not_configured; with any other transport, unsupported.
//  - The explicit testnet transport {profile:"testnet-held", network} is HELD
//    for the required independent review and live gates: it labels the
//    session with the configured network, and every write answers
//    held_for_review before any node call. No configuration un-holds it.
//  - Each write: read-only preparation (connect, node fee/nonce or the
//    identity facts the SDK reads), then one deliberate approval of the exact
//    content, then SDK sign, SDK confirm (node validation, nothing executed),
//    then exactly one SDK broadcast. Once broadcast has started the result is
//    success, broadcast_rejected or outcome_unknown, never retried here. A
//    wallet result is not settlement, publication or identity proof: the
//    server decides from its own chain readback.
//  - A native DEM send shows its complete debit before approval (seller
//    amount, the SDK's fixed 1 DEM gas edit, the node-reported fees, total),
//    then refuses to send unless the signed transaction and the node's
//    confirmation carry exactly that: the four SDK edits (amount debit, payee
//    credit, gas debit, nonce), those fees, no additional fee or custom charge.
//  - Network: the session's only network is its transport (the simulated
//    relay, or the held testnet label). A native send's signed bytes carry no
//    chain identity, so no signature here is network-bound.
//  - Separately declared dacs-storage-anchor-create requests are offline-only:
//    literal loopback relay, synthetic fixture identity, exact SDK signed-scope
//    and CF-1 envelope hashes, independent owner, immutable CREATE, full debit,
//    and an injected atomic journal. The issued journal record keeps the approved
//    debit part by part as OS strings (`approved.debit`). Signed network fields
//    label fixture scope; they are not authenticated real-chain identity or
//    finality. Production durable journaling, arbitrary normative receipt
//    hashes and purchase/adapter integration remain held. Existing Listing
//    validation is unchanged.

const ADDRESS = /^0x[0-9a-f]{64}$/;
const SIGNATURE_HEX = /^(0x)?[0-9a-f]{128}$/;
const FIELD_PRIME = (1n << 255n) - 19n;
const GROUP_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;
const SMALL_ORDER_Y = new Set([
  0n, 1n, FIELD_PRIME - 1n,
  2707385501144840649318225287225658788936804267575313519463743609750303402022n,
  FIELD_PRIME - 2707385501144840649318225287225658788936804267575313519463743609750303402022n,
]);
const HASH = /^[0-9a-f]{64}$/;
const HANDLE = /^[A-Za-z0-9_-]{1,39}$/;
const OS_STRING = /^(0|[1-9][0-9]*)$/;
const IDENTITY_WRITES = ['addGithubIdentity', 'addTwitterIdentity', 'addDiscordIdentity', 'addTelegramIdentity', 'removeWeb2Identity', 'inferWeb2Identity', 'inferXmIdentity', 'removeXmIdentity'];
const TRANSACTION_METHODS = ['sendTransaction', 'signTransaction', 'pay', 'transfer', 'broadcast', 'confirm'];
// Writes this wallet performs when a valid transport is configured.
const WRITES = ['sendTransaction', 'addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity'];
// Existing server payloads. The offline SR-2 kind is separately declared and
// requires an explicit lane journal; it is never inferred from storage data.
const TRANSACTION_KINDS = ['native-send', 'storage-program-create'];
export const DACS_STORAGE_ANCHOR_KIND = 'dacs-storage-anchor-create';
export const DACS_STORAGE_ANCHOR_CHAIN_IDENTITY = '834375ad6381d9eedbaea18bfe841416fe680e00fa74b09ab711fde45d08e8e2';
const OS_PER_DEM = 1_000_000_000n;
const STORAGE_ADDRESS = /^stor-[0-9a-f]{40}$/;
const PROGRAM_NAME = /^dacs1-[A-Za-z0-9_-]{1,1024}$/;
// buildStorageProgramCreatePayload (src/dacs/wallet-transactions.mjs) fields.
const STORAGE_CREATE_FIELDS = ['acl', 'data', 'encoding', 'metadata', 'operation', 'programName', 'salt', 'storageAddress', 'storageLocation'];
// SDK 4.0.16 STORAGE_PROGRAM_CONSTANTS.PRICING_CHUNK_BYTES / FEE_PER_CHUNK and
// the fixed GCRGeneration gas edit (gasAmount = 1 DEM) on non-identity txs.
const STORAGE_CHUNK_BYTES = 10240;
const SDK_GAS_OS = OS_PER_DEM;
// SDK 4.0.16 Identities.formats.web2 prefixes for the two supported contexts.
const PROOF_PREFIXES = {
  github: ['https://gist.github.com', 'https://raw.githubusercontent.com', 'https://gist.githubusercontent.com'],
  twitter: ['https://x.com', 'https://twitter.com'],
};

export const EMBEDDED_NETWORK = 'unconfigured';
export const EMBEDDED_EVIDENCE_MODE = 'local-key-only';
export const TRANSPORT_PROFILE = 'simulated-loopback';
export const TRANSPORT_EVIDENCE_MODE = 'simulated-fixture';
export const HELD_TRANSPORT_PROFILE = 'testnet-held';
export const HELD_EVIDENCE_MODE = 'testnet-held-no-writes';
export const DEVNET_NATIVE_TRANSPORT_PROFILE = 'devnet-native';
export const DEVNET_AGREEMENT_TRANSPORT_PROFILE = 'devnet-agreement';
const BUYER_RECORD_KIND = 'devnet-buyer-composite-storage-create';
export const DEVNET_AGREEMENT_STORAGE_KIND = 'devnet-agreement-storage-create';
export const DEVNET_SETTLEMENT_STORAGE_KIND = 'devnet-settlement-evidence-storage-create';
export const DEVNET_SETTLEMENT_POLICY = 'dacs-native-settlement-publication/v1';
export const DEVNET_DELIVERY_STORAGE_KIND = 'devnet-deliverable-storage-create';
export const DEVNET_DELIVERY_POLICY = 'dacs-native-delivery-publication/v1';
export const DEVNET_DEMO_STORAGE_KIND = 'devnet-demo-artifact-storage-create';
export const DEVNET_DEMO_ARTIFACT_POLICY = 'dacs-devnet-demo-artifacts/v1';
export const DEVNET_DEMO_ARTIFACT_TYPES = Object.freeze(['CompositeVerificationRecord', 'Deliverable', 'FinalityCommitmentRecord', 'Listing']);
export const DEVNET_NATIVE_EVIDENCE_MODE = 'explicit-pinned-transport-single-node';
export const HELD_GATES = Object.freeze(['security-review', 'live-wallet-compatibility', 'testnet-network-identity', 'human-approval']);
const HELD_MESSAGE = 'Testnet writes are held for the required independent security review and live gates. Nothing was signed or sent.';
const EVIDENCE_LABEL = 'SIMULATED loopback fixture (not Demos testnet; no real funds)';
const SENDING_NOTE = 'Signed in this page, validated by the node, then broadcast exactly once. Never retried automatically; the server confirms the result from its own chain readback.';

export class EmbeddedWalletError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
  }
}

function littleEndianInteger(bytes) {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

export async function verifyEmbeddedEd25519(publicKey, signature, message) {
  if (publicKey.length !== 32 || signature.length !== 64 || littleEndianInteger(signature.subarray(32)) >= GROUP_ORDER) return false;
  const y = littleEndianInteger(publicKey) & ((1n << 255n) - 1n);
  if (y >= FIELD_PRIME || SMALL_ORDER_Y.has(y)) return false;
  const key = await crypto.subtle.importKey('raw', publicKey, { name: 'Ed25519' }, false, ['verify']);
  return crypto.subtle.verify('Ed25519', key, signature, message);
}

function ok(data) {
  return { success: true, data, error: null };
}

function fail(code, message) {
  return { success: false, data: null, error: { code, message } };
}

/**
 * Returns the recovery phrase in the form the SDK generates (lowercase words joined by single spaces), which is the form connectWallet
 * hashes, so every wallet opened from one phrase has one address. Throws EmbeddedWalletError(invalid_mnemonic) for a non-string.
 */
export function normalizeMnemonic(value) {
  if (typeof value !== 'string') throw new EmbeddedWalletError('invalid_mnemonic', 'recovery phrase must be text');
  return value.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');
}

// The authority labels a publication may declare: a fixture label or a canonical `TP1-` label string. The `TP1-` form is
// the one `isTp1AuthorityLabel` accepts; this file imports nothing, so it can be served alone. A label grants no authority.
const TEST_LABEL = /^TEST-/;
const TEST_RUN_LABEL = /^TEST-RUN-[A-Za-z0-9._-]{8,80}$/;
const TP1_LABEL = /^TP1-[0-9a-f]{32}$/;
const isPublicationLabel = (value, fixtureLabel) => typeof value === 'string' && (fixtureLabel.test(value) || TP1_LABEL.test(value));
// The standalone browser module has no static Node imports. Only a Node wallet
// inside an active rig scope may bind a transport declaration to that rig.
const rigDeclarations = new WeakMap();
function admittedEndpoint(binding) {
  const entry = rigDeclarations.get(binding);
  if (!entry) return isHttpsRootEndpoint(binding.endpoint);
  const rig = entry.activeRig();
  return rig === entry.rig && binding.chainIdentity === rig.chain.genesisHash && binding.pinVersion === rig.record.pinVersion
    && rig.rpcOrigins.some(origin => binding.endpoint === origin + '/');
}

/**
 * Create an Agreement wallet transport descriptor bound to the active rig profile.
 * Requires an active rig scope; refuses outside a scope or if the binding does not match the profile.
 */
export async function createRigAgreementWalletTransport(profile, options) {
  const [{ activeRig }, { rememberNetwork }] = await Promise.all([import('@kynesyslabs/dacs/rig'), import('@kynesyslabs/dacs/wire')]);
  const rig = activeRig();
  if (!rig) throw new EmbeddedWalletError('held_for_review', 'a selected rig is required');
  const binding = Object.freeze({ ...profile?.transportBinding });
  rigDeclarations.set(binding, { activeRig, rig, guard: rememberNetwork() });
  return createDevnetAgreementWalletTransport({ ...profile, transportBinding: binding }, options);
}

// An https root written as `https://<host>/`: no credentials, path, query or fragment. The host is checked after parsing,
// so letter case in it does not matter.
const isHttpsRootEndpoint = value => {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/$/i.test(value)) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash; } catch { return false; }
};

// The transport is honoured only in its exact documented shape; its members
// are read once here and never invoked unless the shape matches. A held
// testnet transport carries only its network label: it has no rpcUrl and
// never reaches a node.
function readTransport(candidate, relayOrigin = globalThis.location?.origin) {
  if (candidate === null || typeof candidate !== 'object') return null;
  const { profile, rpcUrl, network, resolveGithubUser } = candidate;
  if (typeof network !== 'string' || !network) return null;
  if (profile === HELD_TRANSPORT_PROFILE) return Object.freeze({ held: true, network });
  if (profile === DEVNET_NATIVE_TRANSPORT_PROFILE || profile === DEVNET_AGREEMENT_TRANSPORT_PROFILE) {
    const agreement=profile===DEVNET_AGREEMENT_TRANSPORT_PROFILE;
    const settlement=agreement && candidate.settlementPublication !== undefined;
    const delivery=settlement && candidate.deliveryPublication !== undefined;
    const demo=delivery && candidate.demoArtifactPublication !== undefined;
    const expectedKeys=agreement ? ['bindingUrl',...(delivery?['deliveryPublication']:[]),...(demo?['demoArtifactPublication']:[]),'network','profile','rpcUrl',...(settlement?['settlementPublication']:[]),'transportBinding'].sort().join(',') : 'bindingUrl,network,profile,rpcUrl';
    if (Object.keys(candidate).sort().join(',') !== expectedKeys || typeof candidate.bindingUrl !== 'string') return null;
    try {
      const rpc=new URL(rpcUrl), binding=new URL(candidate.bindingUrl);
      if (!relayOrigin || rpc.origin !== relayOrigin || binding.origin !== rpc.origin
        || !['http:','https:'].includes(rpc.protocol) || rpc.username || rpc.password || rpc.search || rpc.hash || binding.username || binding.password || binding.search || binding.hash
        || rpc.pathname !== '/portal/api/devnet-native-wallet-rpc' || binding.pathname !== '/portal/api/devnet-native-wallet-binding') return null;
      const bindingKeys=['source','bindingVersion','bindingId','network','chainIdentity','pinVersion','endpoint','transportAuthority',...(settlement?['settlementPublication']:[]),...(delivery?['deliveryPublication']:[]),...(demo?['demoArtifactPublication']:[])];
      if(agreement && (!hasKeys(candidate.transportBinding,bindingKeys) || candidate.transportBinding.source !== 'devnet-agreement-transport/v1' || candidate.transportBinding.bindingVersion !== 'dacs-demos-network-binding/v1' || candidate.transportBinding.network !== network || !HASH.test(candidate.transportBinding.bindingId) || !HASH.test(candidate.transportBinding.chainIdentity) || !admittedEndpoint(candidate.transportBinding))) return null;
      if(settlement && (!hasKeys(candidate.settlementPublication,['policy','artifactKind','phase','railId','phaseIndex','authority']) || candidate.settlementPublication.policy!==DEVNET_SETTLEMENT_POLICY || candidate.settlementPublication.artifactKind!=='SettlementEvidence' || candidate.settlementPublication.phase!=='pay-dem' || candidate.settlementPublication.railId!=='demos-native:DEM' || candidate.settlementPublication.phaseIndex!==2 || !isPublicationLabel(candidate.settlementPublication.authority,TEST_LABEL) || anchorJson(candidate.transportBinding.settlementPublication)!==anchorJson(candidate.settlementPublication))) return null;
      if(delivery && (!hasKeys(candidate.deliveryPublication,['policy','artifactKind','phase','phaseIndex','authority']) || candidate.deliveryPublication.policy!==DEVNET_DELIVERY_POLICY || candidate.deliveryPublication.artifactKind!=='Deliverable' || candidate.deliveryPublication.phase!=='deliver-storage-program' || !Number.isSafeInteger(candidate.deliveryPublication.phaseIndex) || candidate.deliveryPublication.phaseIndex<0 || !isPublicationLabel(candidate.deliveryPublication.authority,TEST_LABEL) || anchorJson(candidate.transportBinding.deliveryPublication)!==anchorJson(candidate.deliveryPublication))) return null;
      if(demo && (!hasKeys(candidate.demoArtifactPublication,['policy','artifactKinds','authority']) || candidate.demoArtifactPublication.policy!==DEVNET_DEMO_ARTIFACT_POLICY || ![DEVNET_DEMO_ARTIFACT_TYPES,[...DEVNET_DEMO_ARTIFACT_TYPES,'SettlementEvidence']].some(kinds=>anchorJson(candidate.demoArtifactPublication.artifactKinds)===anchorJson(kinds)) || !isPublicationLabel(candidate.demoArtifactPublication.authority,TEST_RUN_LABEL) || anchorJson(candidate.transportBinding.demoArtifactPublication)!==anchorJson(candidate.demoArtifactPublication))) return null;
      const rigEntry = agreement ? rigDeclarations.get(candidate.transportBinding) : undefined;
      const rigMeta = rigEntry ? { signatureChainId: rigEntry.rig.signatureChainId, signatureDomainActivationHeight: rigEntry.rig.signatureDomainActivationHeight, assertRigWrite: rigEntry.guard.assertWrite } : {};
      return Object.freeze({ held:false,devnetNative:true,...rigMeta,devnetAgreement:agreement,devnetSettlement:settlement,devnetDelivery:delivery,devnetDemo:demo,rpcUrl:rpc.href,bindingUrl:binding.href,network,...(agreement?{transportBinding:JSON.parse(JSON.stringify(candidate.transportBinding)),...(settlement?{settlementPublication:JSON.parse(JSON.stringify(candidate.settlementPublication))}:{}),...(delivery?{deliveryPublication:JSON.parse(JSON.stringify(candidate.deliveryPublication))}:{}),...(demo?{demoArtifactPublication:JSON.parse(JSON.stringify(candidate.demoArtifactPublication))}:{})}:{}) });
    } catch { return null; }
  }
  if (profile !== TRANSPORT_PROFILE || typeof rpcUrl !== 'string') return null;
  let url;
  try {
    url = new URL(rpcUrl);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  return Object.freeze({ held: false, rpcUrl, network, resolveGithubUser: typeof resolveGithubUser === 'function' ? resolveGithubUser : null });
}

// Actual same-origin server capability descriptor, not approval/verification
// supplied by the model. Every signature/send still consumes fresh server
// network-binder fences and the normal exact wallet debit approval.
export function createDevnetNativeWalletTransport(profile, { relayOrigin } = {}) {
  const candidate={ profile:profile?.profile,network:profile?.network,rpcUrl:profile?.rpcUrl,bindingUrl:profile?.bindingUrl };
  if(!readTransport(candidate, relayOrigin)?.devnetNative) throw new EmbeddedWalletError('held_for_review','no same-origin native source capability is available');
  return Object.freeze(candidate);
}

// Wire amount (post-fork OS string or pre-fork DEM number) -> OS bigint.
function wireToOs(value) {
  if (typeof value === 'string' && OS_STRING.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value) * OS_PER_DEM;
  return null;
}

function formatDem(os) {
  const whole = os / OS_PER_DEM;
  const frac = (os % OS_PER_DEM).toString().padStart(9, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase().replace(/^0x/, '') === b.toLowerCase().replace(/^0x/, '');

// The native-send payload the server hands over (src/dacs/wallet-transactions.mjs
// buildNativeTransferPayload). Only that exact shape is accepted.
function nativeSendPlan(tx, address) {
  const content = tx?.content;
  const op = Array.isArray(content?.data) && content.data.length === 2 && content.data[0] === 'native' ? content.data[1] : null;
  if (!content || content.type !== 'native' || !op || op.nativeOperation !== 'send' || !Array.isArray(op.args) || op.args.length !== 2) {
    throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [native DEM send transaction]');
  }
  const [argTo, argAmount] = op.args;
  const amountOs = wireToOs(argAmount);
  if (typeof content.to !== 'string' || !ADDRESS.test(content.to.toLowerCase()) || !sameAddress(argTo, content.to) || amountOs === null || amountOs <= 0n
    || wireToOs(content.amount) !== amountOs || !Number.isSafeInteger(content.nonce) || content.nonce < 1) {
    throw new EmbeddedWalletError('invalid_params', 'the transaction recipient, amount or nonce is malformed');
  }
  if (!sameAddress(content.from, address)) throw new EmbeddedWalletError('wrong_wallet', 'this transaction is for a different wallet');
  return { to: content.to.toLowerCase(), amountOs, nonce: content.nonce, data: JSON.stringify(content.data) };
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : typeof value === 'number' ? String(value) : '(missing)');

export const OS_DENOMINATION_REQUIRED = 'os_denomination_required';
const isCanonicalOsText = (value) => typeof value === 'string' && OS_STRING.test(value);

function hasCanonicalOsSignedContent(content) {
  if (!isPlainObject(content) || !isCanonicalOsText(content.amount)) return false;
  const fee = content.transaction_fee;
  if (!isPlainObject(fee) || !isCanonicalOsText(fee.network_fee) || !isCanonicalOsText(fee.rpc_fee) || !isCanonicalOsText(fee.additional_fee)) return false;
  if (!Array.isArray(content.gcr_edits)) return false;
  return content.gcr_edits.every((edit) => isPlainObject(edit) && (edit.type !== 'balance' || isCanonicalOsText(edit.amount)));
}

function assertCanonicalOsSignedContent(content) {
  if (!hasCanonicalOsSignedContent(content)) {
    throw new EmbeddedWalletError(OS_DENOMINATION_REQUIRED, 'signed transaction amounts, fees and balance edits must be canonical decimal OS text; nothing was signed');
  }
}

// Signed wire amount -> OS bigint: only canonical decimal OS text strings are signed.
function osOf(value) {
  return isCanonicalOsText(value) ? BigInt(value) : null;
}

// Everything a signed native send commits to debiting from this wallet. SDK
// 4.0.16 Demos.sign writes the node's getNetworkParameters networkFee/rpcFee
// into transaction_fee as whole DEM (additional_fee 0); any other fee value
// cannot be shown exactly before signing and is refused (null).
function nativeDebit(plan, fee) {
  const feeOs = (value) => (Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null);
  const networkFeeOs = feeOs(fee.networkFee);
  const rpcFeeOs = feeOs(fee.rpcFee);
  if (networkFeeOs === null || rpcFeeOs === null) return null;
  return { amountOs: plan.amountOs, gasOs: SDK_GAS_OS, networkFeeOs, rpcFeeOs, additionalFeeOs: 0n, totalOs: plan.amountOs + SDK_GAS_OS + networkFeeOs + rpcFeeOs };
}

const debitView = (d) => ({
  sellerAmountDem: formatDem(d.amountOs),
  sdkGasDem: formatDem(d.gasOs),
  networkFeeDem: formatDem(d.networkFeeOs),
  rpcFeeDem: formatDem(d.rpcFeeOs),
  additionalFeeDem: formatDem(d.additionalFeeOs),
  totalDem: formatDem(d.totalOs),
  totalOs: d.totalOs.toString(),
  note: 'Everything this transaction commits to taking from this wallet: the seller amount, the SDK gas edit and the node fees. The wallet does not send if the signed or node-confirmed transaction differs.',
});

const FEE_KEYS = JSON.stringify(['additional_fee', 'network_fee', 'rpc_address', 'rpc_fee']);
function feesMatch(fees, debit, postFork) {
  return isPlainObject(fees) && JSON.stringify(Object.keys(fees).sort()) === FEE_KEYS
    && osOf(fees.network_fee, postFork) === debit.networkFeeOs && osOf(fees.rpc_fee, postFork) === debit.rpcFeeOs
    && osOf(fees.additional_fee, postFork) === debit.additionalFeeOs;
}

// SDK 4.0.16 GCRGeneration for a native send, in order: the amount debit from
// this wallet, the payee credit, the fixed gas debit (gasAmount 1 DEM) and the
// nonce increment, each exactly {type, operation, isRollback, account, txhash,
// amount}. Any other or extra edit is refused.
const EDIT_KEYS = JSON.stringify(['account', 'amount', 'isRollback', 'operation', 'txhash', 'type']);
function nativeEditsMatch(edits, plan, address, postFork) {
  const expected = [
    ['balance', 'remove', address, plan.amountOs],
    ['balance', 'add', plan.to, plan.amountOs],
    ['balance', 'remove', address, SDK_GAS_OS],
    ['nonce', 'add', address, null],
  ];
  return Array.isArray(edits) && edits.length === expected.length && edits.every((edit, i) => {
    const [type, operation, account, os] = expected[i];
    return isPlainObject(edit) && JSON.stringify(Object.keys(edit).sort()) === EDIT_KEYS
      && edit.type === type && edit.operation === operation && edit.isRollback === false && typeof edit.txhash === 'string'
      && sameAddress(edit.account, account) && (os === null ? edit.amount === 1 : osOf(edit.amount, postFork) === os);
  });
}

// The node's confirmation of the signed native send must keep everything that
// moves funds: nonce, parties, amount, data, the exact edit set and the
// approved fees. A post-fork node may fill only transaction_fee.rpc_address
// (its own key; it routes the rpc fee and adds no debit) and may project
// content.amount as an OS number (as the pinned DACS pay-DEM rail accepts; the
// data args still bind the exact amount). A node fee view (gas_operation.fees)
// must equal the approved fees; custom charges are refused.
function confirmationMatches(validity, plan, debit, address, postFork) {
  const data = validity?.response?.data;
  const c = data?.transaction?.content;
  if (!isPlainObject(c) || data.custom_charges != null || c.custom_charges != null) return false;
  const amountOs = postFork && Number.isSafeInteger(c.amount) && c.amount >= 0 ? BigInt(c.amount) : osOf(c.amount, postFork);
  if (c.type !== 'native' || c.nonce !== plan.nonce || !sameAddress(c.from, address) || !sameAddress(c.from_ed25519_address, address)
    || !sameAddress(c.to, plan.to) || amountOs !== plan.amountOs || JSON.stringify(c.data) !== plan.data
    || !nativeEditsMatch(c.gcr_edits, plan, address, postFork)) return false;
  const rpcAddress = c.transaction_fee?.rpc_address;
  if (!feesMatch(c.transaction_fee, debit, postFork) || !(rpcAddress === null || (typeof rpcAddress === 'string' && ADDRESS.test(rpcAddress.toLowerCase())))) return false;
  if (data.gas_operation == null) return true;
  const g = data.gas_operation.fees;
  return isPlainObject(g) && osOf(g.network_fee, postFork) === debit.networkFeeOs && osOf(g.rpc_fee, postFork) === debit.rpcFeeOs
    && osOf(g.additional_fee, postFork) === debit.additionalFeeOs;
}

// The SDK returns a transport failure as {result: 500, response: error} instead of throwing it.
const failureOf = (answer) => (answer?.result === 500 && answer.response instanceof Error ? answer.response : undefined);

// A confirmation this session cannot match to the approved transaction is
// indeterminate, never a node refusal; nothing is broadcast after it.
const unmatchedConfirmation = (check) => new EmbeddedWalletError('upstream_unavailable', 'the node confirmed something this wallet cannot match to the approved transaction; it was not broadcast', { cause: new Error(check) });

// The closed answer to a failed request. A write that may have reached the node
// keeps its hash and nonce. SDK/approval errors are not echoed: they could carry request detail.
function closedEnvelope(error) {
  if (!(error instanceof EmbeddedWalletError)) return fail('internal_error', 'the embedded wallet could not complete the request');
  return error.data ? { success: false, data: error.data, error: { code: error.code, message: error.message } } : fail(error.code, error.message);
}

// An EmbeddedWalletError raised inside sign (a content refusal) passes unchanged; anything else is an SDK failure.
function signFailure(error, message) {
  if (error instanceof EmbeddedWalletError) return error;
  if (error?.name === 'NetworkInfoUnavailableError') {
    return new EmbeddedWalletError(OS_DENOMINATION_REQUIRED, 'the SDK could not verify that the OS denomination fork is active; nothing was signed', { cause: error });
  }
  return new EmbeddedWalletError('sdk_error', message, { cause: error });
}

const canonicalDebit = (totalOs, feeOs) => ({ totalDebitOs: totalOs.toString(), feeDebitOs: feeOs.toString() });

// The debit finalContent reports to the signing check, or the refusal before the inner signature.
function approvedDebit(debit) {
  if (!debit) throw new EmbeddedWalletError('payload_mismatch', 'the finalized transaction differs from what was approved; nothing was signed');
  return debit;
}

// The finalized native content when it is exactly the approved send, in the
// denomination read at approval (the content's own when none was read), as
// canonical {totalDebitOs, feeDebitOs} (the seller amount stays in the total,
// only gas and node fees are fees); null otherwise.
function nativeFinalDebit(c, plan, debit, address, postFork = typeof c?.amount === 'string') {
  if (!c || c.type !== 'native' || c.nonce !== plan.nonce || !sameAddress(c.to, plan.to) || osOf(c.amount, postFork) !== plan.amountOs
    || JSON.stringify(c.data) !== plan.data || !sameAddress(c.from, address) || !sameAddress(c.from_ed25519_address, address)
    || c.custom_charges != null || !nativeEditsMatch(c.gcr_edits, plan, address, postFork)
    || !feesMatch(c.transaction_fee, debit, postFork) || c.transaction_fee.rpc_address !== null) return null;
  return canonicalDebit(debit.totalOs, debit.gasOs + debit.networkFeeOs + debit.rpcFeeOs + debit.additionalFeeOs);
}

async function sha256HexOfText(value) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The native source's bind and signature phases take the same RPC auth headers
// the SDK sends with confirmTx/broadcastTx: this wallet's ed25519 signature over
// sha256("ed25519:<address>:<timestamp>"). It signs no transaction.
async function sourceAuthHeaders(demos, address, stamp) {
  const identity = `ed25519:${address}`, timestamp = String(stamp(identity));
  const signed = await demos.signMessage(await sha256HexOfText(`${identity}:${timestamp}`), { algorithm: 'ed25519', raw: true });
  const signature = String(signed?.data ?? '').toLowerCase();
  if (signed?.type !== 'ed25519' || !SIGNATURE_HEX.test(signature)) throw new EmbeddedWalletError('sdk_error', 'the wallet could not authenticate its source binding request; nothing was signed or sent');
  return { identity, timestamp, signature: signature.replace(/^0x/, '') };
}

// Fixed local messages only: never display text supplied by a relay or seller.
const SOURCE_REFUSALS = Object.freeze({
  pay_time_over: 'the time to sign this payment is over, so this request signed and sent nothing. The purchase stays open and is read back. Check it before you pay for the same thing again.',
  wallet_auth_stale: 'the operator refused this wallet\'s request time: this device\'s clock is more than 2 minutes off. Correct the clock and try again; nothing was signed or sent.',
  payment_cancelled: 'the operator refused this transfer: it has the terms of a cancelled payment. This attempt was refused and not sent. An earlier attempt may have been sent; the purchase\'s readback shows it.',
  pin_version_retired: "the source refused this binding request: this pin version is retired; nothing is retried",
  identity_mismatch: "the source refused this binding request: the observed chain differs from the reviewed pin; nothing is retried",
  conflicting_identity: "the source refused this binding request: the observed chain identities conflict; nothing is retried",
  wrong_block: "the source refused this binding request: the identity block height or confirmation is invalid; nothing is retried",
  genesis_representation_mismatch: "the source refused this binding request: the node does not serve the reviewed genesis representation; nothing is retried",
  ambiguous_observation: "the source refused this binding request: the identity observation has conflicting data; nothing is retried",
  malformed_observation: "the source refused this binding request: the identity observation is malformed; nothing is retried",
  cached_observation: "the source refused this binding request: the identity observation came from a cache; nothing is retried",
  redirected_observation: "the source refused this binding request: the identity observation used a redirect; nothing is retried",
  stale_observation: "the source refused this binding request: the identity observation is stale or from the future; nothing is retried",
  connection_changed: "the source refused this binding request: the connection changed during the binding check; nothing is retried",
  transport_mismatch: "the source refused this binding request: the transport differs from the reviewed binding; nothing is retried",
  binding_mismatch: "the source refused this binding request: the saved binding differs from the reviewed binding; nothing is retried",
  binding_busy: "the source refused this binding request: another binding check is in progress; nothing is retried",
  invalid_clock: "the source refused this binding request: the source clock is invalid; nothing is retried",
  invalid_params: "the source refused this binding request: the binding request is invalid; nothing is retried",
  invalid_transport_owner: "the source refused this binding request: the transport did not supply a valid connection fence; nothing is retried",
  network_binding_required: "the source refused this binding request: a current signature or broadcast connection fence is required; nothing is retried",
  wallet_fenced: "the source refused this binding request: another signature lease holds this wallet; nothing is retried",
  native_confirmation_required: "the source refused this binding request: the exact signed confirmation is required; nothing is retried",
  signer_lane_busy: "the source refused this binding request: a retained payment-evidence write holds this signer; nothing is retried",
  wallet_auth_required: "the source refused this binding request: the request lacks this wallet's valid authentication; nothing is retried",
  wallet_auth_replayed: "the source refused this binding request: the request authentication was already used; nothing is retried",
  wallet_auth_busy: "the source refused this binding request: the source cannot retain more wallet authentication requests; nothing is retried",
  profile_not_admitted: "the source refused this binding request: this payment profile is held for review; nothing is retried",
  runtime_unsupported: "the source refused this binding request: this runtime is unsupported; nothing is retried",
  transfer_mismatch: "the source refused this binding request: the transfer differs from its signature lease; nothing is retried",
  journal_error: "the source refused this binding request: the transaction journal did not retain the required record; nothing is retried",
  readback_unverified: "the source refused this binding request: the retained transaction readback is unverified; nothing is retried",
  not_issued: "the source refused this binding request: the transaction was not issued by this wallet; nothing is retried",
  native_only: "the source refused this binding request: this capability permits native transfers only; nothing is retried",
  outcome_unknown: "the source refused this binding request: an earlier transaction requires readback; nothing is retried",
  writes_stopped: "the source refused this binding request: the host has stopped writes; nothing is retried",
  stop_check_failed: "the source refused this binding request: the host's stop check failed; nothing is retried",
  stop_check_invalid: "the source refused this binding request: the host's stop check gave no valid answer; nothing is retried",
  stop_check_timeout: "the source refused this binding request: the host's stop check did not answer in time; nothing is retried",
  fee_ceiling_required: "the source refused this binding request: the host has no valid fee ceiling; nothing is retried",
  'write-fee-cap': "the source refused this binding request: this write is above the host's fee ceiling; nothing is retried",
  tp1_binding_required: "the source refused this binding request: the source has no valid profile binding; nothing is retried",
  tp1_local_binding_invalid: "the source refused this binding request: the source's connection description is invalid; nothing is retried",
  tp1_local_binding_changed: "the source refused this binding request: the source's connection differs from its profile binding; nothing is retried",
  tp1_connection_unverified: "the source refused this binding request: the profile authority did not verify the source's connection; nothing is retried",
  tp1_participant_profile_mismatch: "the source refused this binding request: the session participants do not match the source's profile binding; nothing is retried",
  tp1_authority_timeout: "the source refused this binding request: the profile authority did not answer in time; nothing is retried",
  tp1_fence_invalid: "the source refused this binding request: the source's connection fence is invalid; nothing is retried",
  tp1_fence_timeout: "the source refused this binding request: the source's connection fence was not acquired in time; nothing is retried",
  tp1_fence_release_failed: "the source refused this binding request: an earlier connection fence could not be released; nothing is retried",
  'journal-closed': "the source refused this binding request: the transaction journal is closed; nothing is retried",
  'journal-busy': "the source refused this binding request: the transaction journal or the wallet's journal lane is busy; nothing is retried",
  'journal-capacity': "the source refused this binding request: the transaction journal cannot hold the required record; nothing is retried",
  'journal-fenced': "the source refused this binding request: this request does not hold the wallet's journal lane; nothing is retried",
  'journal-integrity': "the source refused this binding request: the transaction journal is not intact; nothing is retried",
  'journal-error': "the source refused this binding request: a transaction journal operation failed; nothing is retried",
  'journal-invalid': "the source refused this binding request: the transaction journal rejected an invalid record or setting; nothing is retried",
  'journal-reentrant': "the source refused this binding request: this request already holds the wallet's journal lane; nothing is retried",
});

function sourceRefusal(code, fallback, cause) {
  return new EmbeddedWalletError(code, Object.hasOwn(SOURCE_REFUSALS, code) ? SOURCE_REFUSALS[code] : fallback, { cause });
}

// Count the lease request itself. The steady clock resists wall clock changes and the wall clock counts sleep.
function startPayTime() {
  const steady = performance.now(), wall = Date.now();
  return (signWithinMs) => {
    const used = Math.max(performance.now() - steady, Date.now() - wall);
    if (!Number.isSafeInteger(signWithinMs) || !(used >= 0 && used < signWithinMs)) throw sourceRefusal('pay_time_over');
  };
}

function base64UrlOfText(value) {
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// The storage-program create the server hands over to publish a signed DACS
// listing (src/dacs/wallet-transactions.mjs buildStorageProgramCreatePayload).
// Only that exact shape is accepted, and the storage address must be the one
// SDK 4.0.16 StorageProgram.deriveStorageAddress gives for this wallet:
// "stor-" + sha256(`${deployer}:${programName}:${nonce}:${salt}`)[0..40].
async function storageCreatePlan(tx, address) {
  const content = tx?.content;
  const op = Array.isArray(content?.data) && content.data.length === 2 && content.data[0] === 'storageProgram' ? content.data[1] : null;
  if (!content || content.type !== 'storageProgram' || !isPlainObject(op) || op.operation !== 'CREATE_STORAGE_PROGRAM') {
    throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [storage program create transaction]');
  }
  const listing = op.data;
  const logicalAddress = op.metadata?.logicalAddress;
  if (JSON.stringify(Object.keys(op).sort()) !== JSON.stringify(STORAGE_CREATE_FIELDS) || typeof op.storageAddress !== 'string' || !STORAGE_ADDRESS.test(op.storageAddress)
    || content.to !== op.storageAddress || typeof op.programName !== 'string' || !PROGRAM_NAME.test(op.programName)
    || op.encoding !== 'json' || op.salt !== '' || op.storageLocation !== 'onchain' || JSON.stringify(op.acl) !== '{"mode":"public"}'
    || !isPlainObject(op.metadata) || Object.keys(op.metadata).length !== 1 || typeof logicalAddress !== 'string' || !logicalAddress
    || !isPlainObject(listing) || wireToOs(content.amount) !== 0n || !Number.isSafeInteger(content.nonce) || content.nonce < 1) {
    throw new EmbeddedWalletError('invalid_params', 'the storage program address, name, listing or nonce is malformed');
  }
  if (!sameAddress(content.from, address)) throw new EmbeddedWalletError('wrong_wallet', 'this transaction is for a different wallet');
  if (listing.seller?.identity?.presentedBy !== `did:demos:agent:${address.slice(2)}`) {
    throw new EmbeddedWalletError('wrong_wallet', 'this listing names a different seller wallet');
  }
  if (op.programName !== `dacs1-${base64UrlOfText(logicalAddress)}`) {
    throw new EmbeddedWalletError('invalid_params', 'the storage program name does not match the listing address');
  }
  const derived = `stor-${(await sha256HexOfText(`${address}:${op.programName}:${content.nonce}:${op.salt}`)).slice(0, 40)}`;
  if (derived !== op.storageAddress) {
    throw new EmbeddedWalletError('invalid_params', 'the storage address is not derived from this wallet, program name and nonce');
  }
  const listingBytes = new TextEncoder().encode(JSON.stringify(listing)).length;
  const storageFeeOs = BigInt(Math.max(1, Math.ceil(listingBytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM;
  const price = listing.pricing?.price;
  return {
    storageAddress: op.storageAddress,
    programName: op.programName,
    logicalAddress,
    nonce: content.nonce,
    data: JSON.stringify(content.data),
    payload: JSON.stringify(op),
    listingBytes,
    storageFeeOs,
    summary: {
      listingId: text(listing.listingId, 64),
      listingVersion: text(listing.listingVersion, 16),
      title: text(listing.offering?.title),
      price: `${text(price?.amount, 32)} ${text(price?.currency, 16)} (${text(listing.pricing?.kind, 32)})`,
      sellerName: text(listing.seller?.displayName, 100),
      sellerClaim: listing.seller.identity.presentedBy,
      endpoint: text(listing.seller?.publicEndpoint, 512),
    },
  };
}

// The SDK's own gcr_edits for an approved storage create: exactly one
// storage-program create of this payload at this address, and balance
// removals from this wallet of exactly the storage fee plus the SDK gas edit.
function storageEditsMatch(edits, plan, address) {
  if (!Array.isArray(edits)) return false;
  const creates = edits.filter((e) => e?.type === 'storageProgram');
  const balances = edits.filter((e) => e?.type === 'balance');
  const create = creates[0];
  if (creates.length !== 1 || create.target !== plan.storageAddress || create.context?.operation !== 'CREATE_STORAGE_PROGRAM'
    || !sameAddress(create.context?.sender, address) || JSON.stringify(create.context?.data?.variables) !== plan.payload) return false;
  if (balances.length !== 2 || balances.some((e) => e.operation !== 'remove' || !sameAddress(e.account, address))) return false;
  const amounts = balances.map((e) => wireToOs(e.amount));
  return amounts[0] === plan.storageFeeOs && amounts[1] === SDK_GAS_OS;
}

// Browser-local CF-1/JCS subset for the new offline request. Only bounded,
// plain JSON is accepted. Signature carriers are omitted at the artifact's
// top level for the explicitly supported SDK contentHash profile.
let checkMarks;
function anchorJson(value, depth = 0, ancestors = new Set(), strict = false) {
  const invalid = () => { throw new EmbeddedWalletError('invalid_params', 'the anchor must be bounded plain canonical JSON'); };
  const string = (v, normalize) => {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v)) invalid();
    if (normalize && strict) { try { (checkMarks ??= combiningGuard())(v); } catch { invalid(); } }
    return JSON.stringify(normalize ? v.normalize('NFC') : v);
  };
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return string(value, true);
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return JSON.stringify(value);
  if (!value || typeof value !== 'object' || depth >= 64 || ancestors.has(value)) invalid();
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype) && !(Object.getPrototypeOf(value) === null && !array)) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.some((k) => typeof k !== 'string' || (!(array && k === 'length') && (!Object.getOwnPropertyDescriptor(value, k)?.enumerable || !('value' in Object.getOwnPropertyDescriptor(value, k)))))) invalid();
  ancestors.add(value);
  let result;
  if (array) {
    if (keys.length !== value.length + 1 || !Array.from({ length: value.length }, (_, i) => Object.hasOwn(value, i)).every(Boolean)) invalid();
    result = `[${value.map((v) => anchorJson(v, depth + 1, ancestors, strict)).join(',')}]`;
  } else {
    result = `{${keys.sort().map((k) => `${string(k, false)}:${anchorJson(value[k], depth + 1, ancestors, strict)}`).join(',')}}`;
  }
  ancestors.delete(value);
  return result;
}

// The identity of one prepared native transfer, shared with the operator's
// source (devnet-native-transport.mjs): the SHA-256 of the canonical JSON of
// every field Demos.sign keeps as prepared (type, from, to, amount, data,
// nonce, timestamp; it fills the fee, balance edits, hash and signature), so
// the signed transaction carries the same digest as its payload.
export async function nativePayloadDigest(content) {
  const address = (v) => (typeof v === 'string' ? `0x${v.toLowerCase().replace(/^0x/, '')}` : null);
  return sha256HexOfText(anchorJson({ type: content?.type ?? null, from: address(content?.from), to: address(content?.to), amount: content?.amount ?? null,
    data: content?.data ?? null, nonce: content?.nonce ?? null, timestamp: content?.timestamp ?? null }));
}

const hasKeys = (value, keys) => isPlainObject(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

const MAX_CONFIRMATION_ATTRS_BYTES = 256;
const MAX_CONFIRMATION_ATTRS_FEE_DIGITS = 64;

/**
 * Return the transaction a node confirmation's `data` carries, for the caller to compare with the signed bytes.
 * Without a profile it is returned as the node sent it, whatever its members. Under a rig profile (`rig` truthy)
 * the node's bounded `attrs` field is validated and stripped, and a malformed transaction is `null`.
 */
export function confirmationTransaction(data, rig = false) {
  const tx = data?.transaction;
  if (!rig) return tx;
  if (!isPlainObject(tx)) return null;
  const reference = tx.content?.reference_block;
  if (!Number.isSafeInteger(reference) || reference < 0 || Object.is(reference, -0)
    || !Object.is(data.reference_block, reference)) return null;
  if (!Object.hasOwn(tx, 'attrs')) return tx;
  const { attrs, ...signed } = tx;
  if (!hasKeys(attrs, ['reference_block', 'total_fee']) || !Object.is(attrs.reference_block, reference)
    || typeof attrs.total_fee !== 'string' || attrs.total_fee.length > MAX_CONFIRMATION_ATTRS_FEE_DIGITS
    || !OS_STRING.test(attrs.total_fee) || JSON.stringify(attrs).length > MAX_CONFIRMATION_ATTRS_BYTES) return null;
  const fees = tx.content.transaction_fee;
  const approved = ['network_fee', 'rpc_fee', 'additional_fee'].map((key) => osOf(fees?.[key]));
  if (approved.includes(null) || BigInt(attrs.total_fee) > approved.reduce((a, b) => a + b)) return null;
  return signed;
}

// Shared by the original wallet approval and server-side identical recovery.
export function storageConfirmationShapeMatches(data, transaction = data?.transaction) {
  return hasKeys(transaction, ['content', 'signature', 'hash', 'status', 'blockNumber'])
    && Object.keys(data).every((k) => ['valid', 'reference_block', 'message', 'gas_operation', 'transaction', 'custom_charges'].includes(k))
    && data.custom_charges == null
    && (data.gas_operation == null || (hasKeys(data.gas_operation, ['fees'])
      && hasKeys(data.gas_operation.fees, ['network_fee', 'rpc_fee', 'additional_fee'])));
}

const reportsFailure = (part) => isPlainObject(part) && (Object.hasOwn(part, 'error') || part.success === false);

// Whether the node took the broadcast write `hash` into its pool: result 200, no failure reported on any part, the sent hash in
// `extra.hash` with `extra.disposition` "mempool", and no other hash field naming another hash. The node adds those two members to
// `extra` of every write it took (withDisposition in its src/libs/network/endpointExecution.ts); `response` may hold the result of the
// transaction type's own handler. Any other answer, also with result 200, leaves the outcome unknown. The wallet, the transport and the
// storage submission share this one definition, and the seller package imports it from the node-wallet entry.
function broadcastTaken(answer, hash) {
  if (!isPlainObject(answer) || answer.result !== 200) return false;
  const { response, extra } = answer;
  if ([answer, response, extra].some(reportsFailure)) return false;
  if (!isPlainObject(extra) || typeof hash !== 'string' || extra.hash !== hash || extra.disposition !== 'mempool') return false;
  const others = [response?.hash, response?.txHash, extra.txHash].filter((value) => value !== undefined);
  return others.every((value) => value === hash);
}

const ANCHOR_FIELDS = ['kind', 'profile', 'network', 'owner', 'artifactKind', 'jobId', 'logicalAddress', 'contentHash', 'envelopeHash', 'transaction'];
const ANCHOR_CONTENT_FIELDS = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'network', 'chainIdentity'];
const boundedLabel = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && v.trim() === v && !/[\u0000-\u001f\u007f]/u.test(v);

// Explicit out-of-band kind for the pinned SDK's signed payee-bound document
// (which has NO artifactType). Require the buyer-owned DEM profile and both
// original detached signatures. Never alter/inject fields into its JSON.
async function normativeAgreementMatches(r, data) {
  if (r.artifactKind !== 'Agreement' || data.payeeBoundAgreementVersion !== '1' || Object.hasOwn(data, 'artifactType') || Object.hasOwn(data, 'agreementVersion')
    || data.derivedFromPattern !== 'fixed-price' || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(data.jobId ?? '') || r.logicalAddress !== `dacs3:agreement:${data.jobId}` || !Array.isArray(data.parties) || data.parties.length !== 2
    || !Array.isArray(data.signatures) || data.signatures.length !== 2) return false;
  const buyer = data.parties.filter((p) => p.role === 'buyer');
  const seller = data.parties.filter((p) => p.role === 'seller');
  const claim = /^did:demos:agent:[0-9a-f]{64}$/;
  if (buyer.length !== 1 || seller.length !== 1 || buyer[0].primaryClaim !== r.owner || !claim.test(r.owner) || !claim.test(seller[0].primaryClaim)
    || r.owner === seller[0].primaryClaim || data.terms?.price?.currency !== 'DEM'
    || !hasKeys(data.terms?.rail, ['railId', 'railVersion']) || data.terms.rail.railId !== 'demos-native:DEM' || data.terms.rail.railVersion !== 1
    || JSON.stringify(data.terms.payoutBindings) !== JSON.stringify([{ payeeAddress: `0x${seller[0].primaryClaim.slice('did:demos:agent:'.length)}`, phaseIndex: 2, railId: 'demos-native:DEM' }])) return false;
  const scope = anchorJson(Object.fromEntries(Object.entries(data).filter(([k]) => !['signature', 'signatures'].includes(k))));
  const signedBytes = new TextEncoder().encode(`dacs-payee-bound-agreement:v1:${await sha256HexOfText(scope)}`);
  for (const party of [r.owner, seller[0].primaryClaim]) {
    const sigs = data.signatures.filter((s) => s.party === party && s.algorithm === 'ed25519');
    if (sigs.length !== 1 || typeof sigs[0].value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sigs[0].value)) return false;
    try {
      const signature = Uint8Array.from(atob(sigs[0].value.replace(/-/g, '+').replace(/_/g, '/') + '=='), (c) => c.charCodeAt(0));
      if (signature.length !== 64 || btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== sigs[0].value) return false;
      const keyBytes = Uint8Array.from(party.slice('did:demos:agent:'.length).match(/../g), (b) => Number.parseInt(b, 16));
      if (!await verifyEmbeddedEd25519(keyBytes, signature, signedBytes)) return false;
    } catch { return false; }
  }
  return true;
}

// Explicit out-of-band kind for the pinned SDK's seller-signed pay-dem
// SettlementEvidence (which also has NO artifactType). This is intentionally
// the exact success variant emitted by the seller intake/publication path, not
// a generic opaque no-artifactType escape hatch.
async function normativeSettlementMatches(r, data) {
  const claim = /^did:demos:agent:[0-9a-f]{64}$/;
  if (r.artifactKind !== 'SettlementEvidence' || Object.hasOwn(data, 'artifactType')
    || !hasKeys(data, ['evidenceVersion', 'jobId', 'phase', 'outcome', 'paymentTxRefs', 'paymentAmount', 'settlementFinality', 'observedAt', 'signature'])
    || data.evidenceVersion !== '1' || data.phase !== 'pay-dem' || data.outcome !== 'success'
    || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(data.jobId ?? '')
    || r.logicalAddress !== `dacs4:payment:${data.jobId}:demos-native%3ADEM:2`
    || !Array.isArray(data.paymentTxRefs) || data.paymentTxRefs.length !== 1
    || !hasKeys(data.paymentTxRefs[0], ['kind', 'txHash', 'blockNumber']) || data.paymentTxRefs[0].kind !== 'demos'
    || !HASH.test(data.paymentTxRefs[0].txHash) || !Number.isSafeInteger(data.paymentTxRefs[0].blockNumber) || data.paymentTxRefs[0].blockNumber < 0
    || !hasKeys(data.paymentAmount, ['amount', 'currency']) || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/.test(data.paymentAmount.amount ?? '')
    || data.paymentAmount.amount === '0' || data.paymentAmount.currency !== 'DEM'
    || !hasKeys(data.settlementFinality, ['model', 'finalityObservedAt']) || data.settlementFinality.model !== 'bft-final'
    || !Number.isSafeInteger(data.observedAt) || data.observedAt < 0 || data.settlementFinality.finalityObservedAt !== data.observedAt
    || !hasKeys(data.signature, ['algorithm', 'signer', 'value']) || data.signature.algorithm !== 'ed25519'
    || data.signature.signer !== r.owner || !claim.test(r.owner) || !/^[A-Za-z0-9_-]{86}$/.test(data.signature.value ?? '')) return false;
  try {
    const signature = Uint8Array.from(atob(data.signature.value.replace(/-/g, '+').replace(/_/g, '/') + '=='), (c) => c.charCodeAt(0));
    if (signature.length !== 64 || btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== data.signature.value) return false;
    const scope = anchorJson(Object.fromEntries(Object.entries(data).filter(([k]) => !['signature', 'signatures'].includes(k))));
    const signedBytes = new TextEncoder().encode(`dacs-evidence:v1:${await sha256HexOfText(scope)}`);
    const keyBytes = Uint8Array.from(r.owner.slice('did:demos:agent:'.length).match(/../g), (b) => Number.parseInt(b, 16));
    return await verifyEmbeddedEd25519(keyBytes, signature, signedBytes);
  } catch { return false; }
}

// The SDK storage-program delivery payload has no normative artifactType.
// `Deliverable` is an out-of-band transport admission bound in CREATE metadata;
// the report bytes remain exactly the SDK candidate supplied by the seller.
function nativeDeliverableMatches(r, data, metadata, transport) {
  const binding=metadata?.deliveryBinding, policy=transport.deliveryPublication;
  return r.artifactKind==='Deliverable' && transport.devnetDelivery && !Object.hasOwn(data,'artifactType')
    && hasKeys(data,['reportVersion','kind','jobId','agreementHash','listing','title','settlementId','body'])
    && data.reportVersion==='1' && data.kind==='dacs-chatgpt-plugin/fixture-test-report'
    && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(data.jobId ?? '') && HASH.test(data.agreementHash ?? '')
    && r.jobId===data.jobId && r.logicalAddress===`dacs4:deliverable:${data.jobId}`
    && hasKeys(binding,['version','profile','jobId','phase','phaseIndex','listing','agreementHash','fulfilmentId','purchaseAmount','payloadHash'])
    && binding.version==='1' && binding.profile===DEVNET_DELIVERY_POLICY && binding.jobId===data.jobId
    && binding.phase===policy.phase && binding.phaseIndex===policy.phaseIndex
    && anchorJson(binding.listing)===anchorJson(data.listing) && binding.agreementHash===data.agreementHash
    && typeof binding.fulfilmentId==='string' && binding.fulfilmentId.length>0 && binding.fulfilmentId.length<=128
    && hasKeys(binding.purchaseAmount,['amount','currency']) && binding.purchaseAmount.currency==='DEM'
    && /^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/.test(binding.purchaseAmount.amount ?? '') && binding.purchaseAmount.amount!=='0'
    && binding.payloadHash===r.contentHash && Array.isArray(data.body) && data.body.every((line)=>typeof line==='string')
    && typeof data.title==='string' && typeof data.settlementId==='string';
}

async function devnetDemoArtifactMatches(r, data, metadata, transport) {
  const policy=transport.demoArtifactPublication, writer=`did:demos:agent:${r.owner.slice('did:demos:agent:'.length)}`;
  const binding=metadata?.artifactBinding;
  if(!transport.devnetDemo || !policy.artifactKinds.includes(r.artifactKind)
    || !hasKeys(binding,['version','policy','authority','artifactKind','jobId','logicalAddress','writer'])
    || binding.version!=='1' || binding.policy!==DEVNET_DEMO_ARTIFACT_POLICY || binding.authority!==policy.authority
    || binding.artifactKind!==r.artifactKind || binding.logicalAddress!==r.logicalAddress || binding.writer!==writer
    || binding.jobId!==(data.jobId ?? `listing:${data.listingId}`) || r.jobId!==binding.jobId) return false;
  if(r.artifactKind==='Deliverable') {
    const db=metadata.deliveryBinding;
    return !Object.hasOwn(data,'artifactType') && data.reportVersion==='1'
      && data.kind==='dacs-chatgpt-plugin/devnet-purchased-report' && data.jobId===r.jobId && data.producer===writer
      && r.logicalAddress===`dacs4:deliverable:${data.jobId}` && hasKeys(data.content,['mediaType','text'])
      && data.content.mediaType==='text/plain; charset=utf-8' && typeof data.content.text==='string' && data.content.text.length>0 && data.content.text.length<=16384
      && anchorJson(db)===anchorJson({version:'1',profile:DEVNET_DELIVERY_POLICY,jobId:data.jobId,phase:transport.deliveryPublication.phase,
        phaseIndex:transport.deliveryPublication.phaseIndex,listing:data.listing,agreementHash:data.agreementHash,fulfilmentId:db?.fulfilmentId,
        purchaseAmount:db?.purchaseAmount,payloadHash:r.contentHash}) && typeof db?.fulfilmentId==='string' && db.fulfilmentId.length>0 && db.fulfilmentId.length<=128
      && db.purchaseAmount?.currency==='DEM' && typeof db.purchaseAmount?.amount==='string';
  }
  if(r.artifactKind==='SettlementEvidence' && (!hasKeys(data,['evidenceVersion','jobId','phase','outcome','dacsSdkAuditSourceHash','deliverableContentHash','deliverableAnchor','observedAt','signature'])
    ||data.evidenceVersion!=='1'||data.phase!=='deliver-storage-program'||data.outcome!=='success'||r.logicalAddress!==`dacs4:evidence:${r.jobId}`
    ||!HASH.test(data.dacsSdkAuditSourceHash??'')||!HASH.test(data.deliverableContentHash??'')||!hasKeys(data.deliverableAnchor,['kind','locator'])||data.deliverableAnchor.kind!=='storage-program'||data.deliverableAnchor.locator!==`dacs4:deliverable:${r.jobId}`
    ||!Number.isSafeInteger(data.observedAt)||data.observedAt<0))return false;
  const signature=data.signature;
  const separator=r.artifactKind==='Listing'?'dacs-listing:v1:':r.artifactKind==='CompositeVerificationRecord'?'dacs-composite:v1:':r.artifactKind==='SettlementEvidence'?'dacs-evidence:v1:':'dacs-finality-commitment:v1:';
  if(!hasKeys(signature,['algorithm','signer','value']) || signature.algorithm!=='ed25519' || signature.signer!==writer || !/^[A-Za-z0-9_-]{86}$/.test(signature.value ?? '')) return false;
  if(r.artifactKind==='Listing' && (data.seller?.identity?.presentedBy!==writer || data.listingVersion<1)) return false;
  if(r.artifactKind==='CompositeVerificationRecord' && (data.recordVersion!=='1' || data.jobId!==r.jobId || typeof data.evaluatedParty!=='string')) return false;
  if(r.artifactKind==='FinalityCommitmentRecord' && (data.finalityCommitmentVersion!=='1' || data.jobId!==r.jobId || !['fixed-price','rfq'].includes(data.pattern))) return false;
  try {
    const scope=anchorJson(Object.fromEntries(Object.entries(data).filter(([k])=>!['signature','signatures'].includes(k))));
    const message=new TextEncoder().encode(`${separator}${await sha256HexOfText(scope)}`);
    const sig=Uint8Array.from(atob(signature.value.replace(/-/g,'+').replace(/_/g,'/')+'=='),c=>c.charCodeAt(0));
    const keyBytes=Uint8Array.from(writer.slice('did:demos:agent:'.length).match(/../g),b=>Number.parseInt(b,16));
    return await verifyEmbeddedEd25519(keyBytes,sig,message);
  } catch { return false; }
}

async function storageAnchorPlan(request, address, transport) {
  const url = new URL(transport.rpcUrl);
  // Use the existing relay that converts retryable SDK HTTP failures to 500.
  // A direct/public RPC URL is not an authorized route for this offline kind.
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/portal/api/wallet-rpc') {
    throw new EmbeddedWalletError('unsupported', 'the SR-2 anchor requires the literal loopback wallet relay');
  }
  const serialized = anchorJson(request);
  if (new TextEncoder().encode(serialized).length > 96 * 1024) throw new EmbeddedWalletError('invalid_params', 'the anchor request exceeds the offline bound');
  const r = JSON.parse(serialized);
  const tx = r.transaction;
  const c = tx?.content;
  const op = c?.data?.[1];
  const explicitKind = op?.metadata && Object.hasOwn(op.metadata, 'artifactKind');
  const contentKeys = c && Object.hasOwn(c, 'from_ed25519_address') ? [...ANCHOR_CONTENT_FIELDS, 'from_ed25519_address'] : ANCHOR_CONTENT_FIELDS;
  if (!hasKeys(r, ANCHOR_FIELDS) || r.kind !== DACS_STORAGE_ANCHOR_KIND || r.profile !== TRANSPORT_PROFILE || r.network !== transport.network
    || !hasKeys(tx, ['content', 'signature', 'hash', 'status', 'blockNumber']) || tx.signature !== null || tx.hash !== '' || tx.status !== '' || tx.blockNumber !== null
    || !hasKeys(c, contentKeys) || c.type !== 'storageProgram' || !Array.isArray(c.data) || c.data.length !== 2 || c.data[0] !== 'storageProgram'
    || !hasKeys(op, STORAGE_CREATE_FIELDS) || op.operation !== 'CREATE_STORAGE_PROGRAM' || op.encoding !== 'json' || op.salt !== '' || op.storageLocation !== 'onchain'
    || !hasKeys(op.acl, ['mode']) || op.acl.mode !== 'public' || !hasKeys(op.metadata, ['logicalAddress', 'contentHash', 'envelopeHash', ...(explicitKind ? ['artifactKind'] : [])])
    || !boundedLabel(r.logicalAddress, 256) || !boundedLabel(r.artifactKind, 80) || !boundedLabel(r.jobId, 256) || !isPlainObject(op.data)
    || (r.artifactKind === 'SettlementEvidence' && Object.hasOwn(op.data, 'artifactType'))
    || (Object.hasOwn(op.data, 'artifactType') ? op.data.artifactType !== r.artifactKind : !explicitKind)
    || (explicitKind && op.metadata.artifactKind !== r.artifactKind) || op.data.jobId !== r.jobId || !HASH.test(r.contentHash) || !HASH.test(r.envelopeHash)
    || op.metadata.logicalAddress !== r.logicalAddress || op.metadata.contentHash !== r.contentHash || op.metadata.envelopeHash !== r.envelopeHash
    || op.programName !== r.logicalAddress.replace(/:/g, '%3A') || op.programName.length > 256
    || !STORAGE_ADDRESS.test(op.storageAddress) || c.to !== op.storageAddress || wireToOs(c.amount) !== 0n
    || !Number.isSafeInteger(c.nonce) || c.nonce < 1 || !Number.isSafeInteger(c.timestamp) || c.timestamp < 0
    || c.network !== transport.network || c.chainIdentity !== DACS_STORAGE_ANCHOR_CHAIN_IDENTITY
    || !hasKeys(c.transaction_fee, ['network_fee', 'rpc_fee', 'additional_fee', 'rpc_address']) || c.transaction_fee.rpc_address !== null
    || ['network_fee', 'rpc_fee', 'additional_fee'].some((k) => wireToOs(c.transaction_fee[k]) !== 0n)) {
    throw new EmbeddedWalletError('invalid_params', 'the explicit anchor scope, immutable CREATE or network is malformed');
  }
  if (r.owner !== `did:demos:agent:${address.slice(2)}` || c.from !== address || (Object.hasOwn(c, 'from_ed25519_address') && c.from_ed25519_address !== address)) {
    throw new EmbeddedWalletError('wrong_wallet', 'the independently declared anchor owner is not this wallet');
  }
  if (!Object.hasOwn(op.data, 'artifactType')
    && !await normativeAgreementMatches(r, op.data)
    && !await normativeSettlementMatches(r, op.data)) throw new EmbeddedWalletError('invalid_params', 'explicit Agreement/SettlementEvidence kind, profile bindings or exact original signatures differ');
  const envelope = anchorJson(op.data);
  const scope = anchorJson(Object.fromEntries(Object.entries(op.data).filter(([k]) => !['signature', 'signatures'].includes(k))));
  if (await sha256HexOfText(envelope) !== r.envelopeHash || await sha256HexOfText(scope) !== r.contentHash) {
    throw new EmbeddedWalletError('invalid_params', 'the artifact envelope or SDK signed-scope hash differs');
  }
  const derived = `stor-${(await sha256HexOfText(`${address}:${op.programName}:${c.nonce}:`)).slice(0, 40)}`;
  if (derived !== op.storageAddress) throw new EmbeddedWalletError('invalid_params', 'the native anchor address differs from its owner, encoded name or nonce');
  const storageBytes = new TextEncoder().encode(envelope).length;
  // The unchanged relay has a 64 KiB request cap. Signing duplicates the
  // artifact in its storage edit, so keep ample space for the SDK envelope.
  if (storageBytes > 24 * 1024) throw new EmbeddedWalletError('invalid_params', 'the artifact exceeds the offline wallet relay storage bound');
  return { ...r, transaction: tx, storageAddress: c.to, programName: op.programName, nonce: c.nonce,
    storageBytes, storageFeeOs: BigInt(Math.max(1, Math.ceil(storageBytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM,
    exactCreate: JSON.stringify(op), exactStorageBytes: JSON.stringify(op.data), data: JSON.stringify(c.data) };
}

async function devnetAgreementAnchorPlan(request, address, transport, relayOrigin = globalThis.location?.origin, checkBuyerRecord) {
  const url = new URL(transport.rpcUrl);
  // Use the existing relay that converts retryable SDK HTTP failures to 500.
  // A direct/public RPC URL is not an authorized route for this offline kind.
  if (url.origin !== relayOrigin || url.pathname !== '/portal/api/devnet-native-wallet-rpc') {
    throw new EmbeddedWalletError('unsupported', 'the SR-2 anchor requires the literal loopback wallet relay');
  }
  // A two-sided Agreement carries the buyer's check of the seller. Inspect only data properties before validation.
  const field = (item, key) => Object.getOwnPropertyDescriptor(item ?? {}, key)?.value;
  const parties = ['transaction', 'content', 'data', 1, 'data', 'parties'].reduce(field, request);
  const paired = typeof field(request, 'owner') === 'string' && [field(parties, 0), field(parties, 1)].some(p => field(p, 'role') === 'seller' && field(field(p, 'vetRecordRef'), 'signer') === field(request, 'owner'));
  const serialized = anchorJson(request, 0, new Set(), paired || field(request, 'kind') === BUYER_RECORD_KIND);
  if (new TextEncoder().encode(serialized).length > 96 * 1024) throw new EmbeddedWalletError('invalid_params', 'the anchor request exceeds the offline bound');
  const r = JSON.parse(serialized);
  const tx = r.transaction;
  const c = tx?.content;
  const op = c?.data?.[1];
  const explicitKind = op?.metadata && Object.hasOwn(op.metadata, 'artifactKind');
  const contentKeys = c && Object.hasOwn(c, 'from_ed25519_address') ? [...ANCHOR_CONTENT_FIELDS, 'from_ed25519_address'] : ANCHOR_CONTENT_FIELDS;
  // Demo transport admission: the four demo artifact kinds (as before this
  // lane) plus exactly one new shape, the seller's demo-kind delivery
  // SettlementEvidence, only when the demo publication declares it. Every
  // other request keeps its pre-existing routing below.
  const generic=transport.devnetDemo && (DEVNET_DEMO_ARTIFACT_TYPES.includes(r.artifactKind)
    || (r.artifactKind==='SettlementEvidence' && r.kind===DEVNET_DEMO_STORAGE_KIND && transport.demoArtifactPublication.artifactKinds.includes('SettlementEvidence')));
  const buyerRecord = !generic && r.artifactKind === 'CompositeVerificationRecord';
  const expectedKind=buyerRecord ? BUYER_RECORD_KIND : generic ? DEVNET_DEMO_STORAGE_KIND : r.artifactKind==='SettlementEvidence' ? DEVNET_SETTLEMENT_STORAGE_KIND : r.artifactKind==='Deliverable' ? DEVNET_DELIVERY_STORAGE_KIND : DEVNET_AGREEMENT_STORAGE_KIND;
  if (!hasKeys(r, ANCHOR_FIELDS) || r.kind !== expectedKind || (r.artifactKind==='SettlementEvidence' && !transport.devnetSettlement) || r.profile !== DEVNET_AGREEMENT_TRANSPORT_PROFILE || r.network !== transport.network
    || !hasKeys(tx, ['content', 'signature', 'hash', 'status', 'blockNumber']) || tx.signature !== null || tx.hash !== '' || tx.status !== '' || tx.blockNumber !== null
    || !hasKeys(c, contentKeys) || c.type !== 'storageProgram' || !Array.isArray(c.data) || c.data.length !== 2 || c.data[0] !== 'storageProgram'
    || !hasKeys(op, STORAGE_CREATE_FIELDS) || op.operation !== 'CREATE_STORAGE_PROGRAM' || op.encoding !== 'json' || op.salt !== '' || op.storageLocation !== 'onchain'
    || !hasKeys(op.acl, ['mode']) || op.acl.mode !== 'public' || !hasKeys(op.metadata, ['logicalAddress', 'contentHash', 'envelopeHash', 'artifactKind','networkBinding',...(generic?['artifactBinding',...(r.artifactKind==='Deliverable'?['deliveryBinding']:[])]:r.artifactKind==='Deliverable'?['deliveryBinding']:[])])
    || !boundedLabel(r.logicalAddress, 256) || !boundedLabel(r.artifactKind, 80) || !boundedLabel(r.jobId, 256) || !isPlainObject(op.data)
    || (Object.hasOwn(op.data, 'artifactType') ? op.data.artifactType !== r.artifactKind : !explicitKind)
    || (explicitKind && op.metadata.artifactKind !== r.artifactKind) || (!generic && op.data.jobId !== r.jobId) || !HASH.test(r.contentHash) || !HASH.test(r.envelopeHash)
    || op.metadata.logicalAddress !== r.logicalAddress || op.metadata.contentHash !== r.contentHash || op.metadata.envelopeHash !== r.envelopeHash
    || op.programName !== r.logicalAddress.replace(/:/g, '%3A') || op.programName.length > 256
    || !STORAGE_ADDRESS.test(op.storageAddress) || c.to !== op.storageAddress || wireToOs(c.amount) !== 0n
    || !Number.isSafeInteger(c.nonce) || c.nonce < 1 || !Number.isSafeInteger(c.timestamp) || c.timestamp < 0
    || c.network !== transport.network || c.chainIdentity !== transport.transportBinding.chainIdentity || anchorJson(op.metadata.networkBinding) !== anchorJson(transport.transportBinding)
    || !hasKeys(c.transaction_fee, ['network_fee', 'rpc_fee', 'additional_fee', 'rpc_address']) || c.transaction_fee.rpc_address !== null
    || ['network_fee', 'rpc_fee', 'additional_fee'].some((k) => wireToOs(c.transaction_fee[k]) !== 0n)) {
    throw new EmbeddedWalletError('invalid_params', 'the explicit anchor scope, immutable CREATE or network is malformed');
  }
  if (r.owner !== `did:demos:agent:${address.slice(2)}` || c.from !== address || (Object.hasOwn(c, 'from_ed25519_address') && c.from_ed25519_address !== address)) {
    throw new EmbeddedWalletError('wrong_wallet', 'the independently declared anchor owner is not this wallet');
  }
  if (buyerRecord) {
    if (checkBuyerRecord?.(c) !== true) throw new EmbeddedWalletError('invalid_params', 'no matching buyer record claim');
  } else if (!(await normativeAgreementMatches(r, op.data) || (transport.devnetSettlement && await normativeSettlementMatches(r,op.data)) || nativeDeliverableMatches(r,op.data,op.metadata,transport) || await devnetDemoArtifactMatches(r,op.data,op.metadata,transport))) throw new EmbeddedWalletError('invalid_params', 'explicit Agreement/SettlementEvidence/demo artifact kind, bindings or original bytes differ');
  const envelope = anchorJson(op.data);
  const scope = anchorJson(Object.fromEntries(Object.entries(op.data).filter(([k]) => !['signature', 'signatures'].includes(k))));
  if (await sha256HexOfText(envelope) !== r.envelopeHash || await sha256HexOfText(scope) !== r.contentHash) {
    throw new EmbeddedWalletError('invalid_params', 'the artifact envelope or SDK signed-scope hash differs');
  }
  const derived = `stor-${(await sha256HexOfText(`${address}:${op.programName}:${c.nonce}:`)).slice(0, 40)}`;
  if (derived !== op.storageAddress) throw new EmbeddedWalletError('invalid_params', 'the native anchor address differs from its owner, encoded name or nonce');
  const storageBytes = new TextEncoder().encode(envelope).length;
  // The unchanged relay has a 64 KiB request cap. Signing duplicates the
  // artifact in its storage edit, so keep ample space for the SDK envelope.
  if (storageBytes > 24 * 1024) throw new EmbeddedWalletError('invalid_params', 'the artifact exceeds the offline wallet relay storage bound');
  return { ...r, transaction: tx, storageAddress: c.to, programName: op.programName, nonce: c.nonce,
    storageBytes, storageFeeOs: BigInt(Math.max(1, Math.ceil(storageBytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM,
    exactCreate: JSON.stringify(op), exactStorageBytes: JSON.stringify(op.data), data: JSON.stringify(c.data) };
}


export function createDevnetAgreementWalletTransport(profile, { relayOrigin } = {}) {
  const candidate={profile:profile?.profile,network:profile?.network,rpcUrl:profile?.rpcUrl,bindingUrl:profile?.bindingUrl,transportBinding:profile?.transportBinding,...(profile?.settlementPublication?{settlementPublication:profile.settlementPublication}:{}),...(profile?.deliveryPublication?{deliveryPublication:profile.deliveryPublication}:{}),...(profile?.demoArtifactPublication?{demoArtifactPublication:profile.demoArtifactPublication}:{})};
  if(!readTransport(candidate, relayOrigin)?.devnetAgreement) throw new EmbeddedWalletError('held_for_review','no exact same-origin Agreement source capability is available');
  return Object.freeze(candidate);
}

// SDK 4.0.16 exact storage edit projection, including rollback flags, nonce,
// txhash carriers, duplicated metadata and the complete edit field sets.
const anchorOs = (value, postFork, executed) => executed && postFork && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : osOf(value, postFork);
const anchorInteger = (value, expected, executed) => value === expected || (executed && value === String(expected));
function anchorFeesMatch(fees, debit, postFork, executed) {
  return hasKeys(fees, ['additional_fee', 'network_fee', 'rpc_address', 'rpc_fee'])
    && anchorOs(fees.network_fee, postFork, executed) === debit.networkFeeOs && anchorOs(fees.rpc_fee, postFork, executed) === debit.rpcFeeOs
    && anchorOs(fees.additional_fee, postFork, executed) === 0n;
}
function anchorEditsMatch(edits, plan, address, postFork, txHash = '') {
  if (!Array.isArray(edits) || edits.length !== 4) return false;
  const expected = [['balance', 'remove', plan.storageFeeOs], ['storageProgram'], ['balance', 'remove', SDK_GAS_OS], ['nonce', 'add', null]];
  return edits.every((e, i) => {
    if (!isPlainObject(e) || e.type !== expected[i][0] || e.isRollback !== false || !(e.txhash === '' || (txHash && e.txhash === txHash))) return false;
    if (i === 1) return hasKeys(e, ['type', 'target', 'isRollback', 'txhash', 'context']) && e.target === plan.storageAddress
      && hasKeys(e.context, ['operation', 'sender', 'data']) && e.context.operation === 'CREATE_STORAGE_PROGRAM' && e.context.sender === address
      && hasKeys(e.context.data, ['variables', 'metadata']) && JSON.stringify(e.context.data.variables) === plan.exactCreate
      && JSON.stringify(e.context.data.metadata) === JSON.stringify(plan.transaction.content.data[1].metadata);
    return hasKeys(e, ['type', 'operation', 'isRollback', 'account', 'txhash', 'amount']) && e.operation === expected[i][1] && e.account === address
      && (i === 3 ? anchorInteger(e.amount, 1, Boolean(txHash)) : anchorOs(e.amount, postFork, Boolean(txHash)) === expected[i][2]);
  });
}

function anchorContentMatches(c, plan, debit, address, postFork, txHash = '') {
  if (!hasKeys(c, [...ANCHOR_CONTENT_FIELDS, 'from_ed25519_address', 'gcr_edits', 'reference_block'])
    || !Number.isSafeInteger(c.reference_block) || c.reference_block < 0) return false;
  const initial = plan.transaction.content;
  return c.type === 'storageProgram' && c.from === address && c.from_ed25519_address === address && c.to === plan.storageAddress
    && anchorInteger(c.nonce, plan.nonce, Boolean(txHash)) && anchorInteger(c.timestamp, initial.timestamp, Boolean(txHash)) && anchorOs(c.amount, postFork, Boolean(txHash)) === 0n && JSON.stringify(c.data) === plan.data
    && c.network === initial.network && c.chainIdentity === initial.chainIdentity && anchorEditsMatch(c.gcr_edits, plan, address, postFork, txHash)
    && anchorFeesMatch(c.transaction_fee, debit, postFork, Boolean(txHash)) && c.transaction_fee.rpc_address === null;
}

const SIGNATURE_DOMAIN_PREFIX = 'demos-tx:v1';

// Whether a node answer reports the signature domain of the selected profile; true without one.
function rigDomainMatches(info, transport) {
  if (transport.signatureChainId === undefined) return true;
  const fork = info?.forks?.signatureDomain;
  return info?.chainId === transport.signatureChainId && fork?.activated === true && fork.activationHeight === transport.signatureDomainActivationHeight;
}

// The signature form the node reports, or null. A selected profile only refuses an answer that differs from it.
function signatureDomainFromNetworkInfo(info, transport = {}) {
  if (!rigDomainMatches(info, transport)) return null;
  if (!isPlainObject(info) || !isPlainObject(info.forks) || !isPlainObject(info.forks.osDenomination) || typeof info.forks.osDenomination.activated !== 'boolean') return null;
  const fork = info.forks.signatureDomain;
  if (!isPlainObject(fork) || typeof fork.activated !== 'boolean') return null;
  if (!fork.activated) return { activated: false, chainId: null };
  if (typeof info.chainId !== 'number' || !Number.isSafeInteger(info.chainId) || info.chainId < 0) return null;
  return { activated: true, chainId: info.chainId };
}

const sameSignatureDomain = (left, right) => Boolean(left && right && left.activated === right.activated && left.chainId === right.chainId);
const signatureDomainMessage = (domain, hash) => (domain.activated ? `${SIGNATURE_DOMAIN_PREFIX}:${domain.chainId}:${hash}` : hash);

async function anchorSignatureMatches(signed, address, domain) {
  if (!domain || !hasKeys(signed, ['content', 'signature', 'hash', 'status', 'blockNumber']) || signed.status !== '' || signed.blockNumber !== null
    || !hasKeys(signed.signature, ['type', 'data']) || !HASH.test(signed?.hash ?? '') || signed.signature?.type !== 'ed25519' || !SIGNATURE_HEX.test(signed.signature.data ?? '')
    || await sha256HexOfText(JSON.stringify(signed.content)) !== signed.hash) return false;
  try {
    const bytes = (v) => Uint8Array.from(v.replace(/^0x/, '').match(/../g), (b) => Number.parseInt(b, 16));
    const message = signatureDomainMessage(domain, signed.hash);
    return await verifyEmbeddedEd25519(bytes(address), bytes(signed.signature.data), new TextEncoder().encode(message));
  } catch { return false; }
}

// The storage CREATE kinds a source transport sends: the Agreement and each publication its declaration enables.
const isSourceCreate = (tx, transport) => transport.devnetAgreement && (tx?.kind===BUYER_RECORD_KIND || tx?.kind===DEVNET_AGREEMENT_STORAGE_KIND || (transport.devnetSettlement && tx?.kind===DEVNET_SETTLEMENT_STORAGE_KIND)
  || (transport.devnetDelivery && tx?.kind===DEVNET_DELIVERY_STORAGE_KIND) || (transport.devnetDemo && tx?.kind===DEVNET_DEMO_STORAGE_KIND));

// Whether a fresh source network binding is the authenticated pin of this transport: its version, network and chain identity, and on an
// Agreement transport the declared chain identity and binding id.
function sourceBindingMatches(binding, transport) {
  const declared = transport.transportBinding;
  return binding?.bindingVersion === 'dacs-demos-network-binding/v1' && binding.network === transport.network && HASH.test(binding.chainIdentity ?? '')
    && (!declared || (binding.chainIdentity === declared.chainIdentity && binding.bindingId === declared.bindingId));
}

// demosdk 4.0.35 serializerGate: amounts on the signed wire are always canonical decimal OS text.
const signedWireAmount = (value) => wireToOs(value).toString();
const withHexPrefix = (value) => (value.startsWith('0x') ? value : `0x${value}`);

// demosdk 4.0.35 Demos.sign's finalized content of `tx` signed by `address`: the sender fields, the GCR edits (the operation's own, then the
// 1 DEM gas debit and the nonce increment, each carrying the transaction's own hash field), the node's fees with no additional fee, and the
// denomination's wire amounts. `operationEdits(sender, edit)` returns the operation's own edits.
function signedContentOf(tx, address, fee, postFork, operationEdits) {
  const c = tx.content, sender = withHexPrefix(c.from_ed25519_address || address), wire = (value) => signedWireAmount(value, postFork);
  const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account: withHexPrefix(account), txhash: tx.hash, amount: type === 'balance' ? wire(amount) : amount });
  return { ...c, ...(c.amount == null ? {} : { amount: wire(c.amount) }), from: address, from_ed25519_address: sender,
    gcr_edits: [...operationEdits(sender, edit), edit('balance', 'remove', sender, 1), edit('nonce', 'add', sender, 1)],
    transaction_fee: { network_fee: wire(fee.networkFee), rpc_fee: wire(fee.rpcFee), additional_fee: wire(0), rpc_address: null } };
}

function nativeProjection({ transaction, address, binding, fee, chainNonce, transport }) {
  const plan = nativeSendPlan(transaction, address);
  if (chainNonce !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the actual native wallet nonce differs; nothing was signed');
  const debit = nativeDebit(plan, fee);
  if (!debit) throw new EmbeddedWalletError('unsupported', 'the node reported fees this wallet cannot show exactly before signing; nothing was signed');
  if (transport.devnetNative && !sourceBindingMatches(binding, transport)) throw new EmbeddedWalletError('network_binding_unavailable', 'the actual network-binding capability did not return an authenticated source pin');
  const [to, amount] = transaction.content.data[1].args;
  return { tx: transaction, nonceSource: 'prepared-native-plus-chain', operationEdits: (sender, edit) => [edit('balance', 'remove', sender, amount), edit('balance', 'add', to, amount)],
    purpose: `Send ${formatDem(plan.amountOs)} DEM from this embedded wallet to ${plan.to}. Total debit ${formatDem(debit.totalOs)} DEM: the amount, the SDK's ${formatDem(SDK_GAS_OS)} DEM gas and the node fees (${transport.devnetNative ? 'explicit independently supplied transport pin; single node, not finality' : 'SIMULATED loopback fixture'}).`,
    content: { action: 'native DEM transfer', from: address, to: plan.to, amountOs: plan.amountOs.toString(), amountDem: formatDem(plan.amountOs), nonce: plan.nonce, debit: debitView(debit), network: transport.network,
      evidence: transport.devnetNative ? 'Explicit source-supplied network pin; native signature is NOT chain/purchase-bound; single-node readback is not finality.' : EVIDENCE_LABEL,
      ...(transport.devnetNative ? { networkBinding: Object.fromEntries(['network', 'chainIdentity', 'pinVersion', 'endpoint', 'transportAuthority', 'connectionId'].map((k) => [k, binding[k]])) } : {}),
      sending: SENDING_NOTE } };
}

async function createProjection({ checkBuyerRecord, transaction, address, binding, fee, chainNonce, transport, relayOrigin }) {
  const plan = await (transport.devnetAgreement ? devnetAgreementAnchorPlan : storageAnchorPlan)(transaction, address, transport, relayOrigin, checkBuyerRecord);
  if (chainNonce !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the wallet nonce differs from the approved CREATE coordinate');
  const debit = nativeDebit({ amountOs: plan.storageFeeOs }, fee);
  if (!debit) throw new EmbeddedWalletError('unsupported', 'the anchor fees cannot be shown exactly before signing');
  if (transport.devnetAgreement && !sourceBindingMatches(binding, transport)) throw new EmbeddedWalletError('network_binding_required', 'fresh binding differs from signed source terms');
  const op = plan.transaction.content.data[1];
  const subject = plan.kind === BUYER_RECORD_KIND ? 'record of your check of the seller' : plan.artifactKind;
  return { tx: plan.transaction, nonceSource: 'anchor-plan-plus-chain', operationEdits: (sender, edit) => [edit('balance', 'remove', sender, Number(plan.storageFeeOs / OS_PER_DEM)),
    { type: 'storageProgram', target: op.storageAddress, isRollback: false, txhash: plan.transaction.hash, context: { operation: 'CREATE_STORAGE_PROGRAM', sender, data: { variables: op, metadata: op.metadata || null } } }],
    purpose: `Create immutable ${subject} for job ${plan.jobId}. Total debit ${formatDem(debit.totalOs)} DEM (${transport.devnetAgreement ? 'explicit independently supplied source pin; single node, finality not established' : 'SIMULATED fixture; no real consensus'}).`,
    content: { kind: plan.kind, action: 'immutable DACS storage anchor CREATE', artifactKind: plan.artifactKind, jobId: plan.jobId,
      owner: plan.owner, wallet: address, logicalAddress: plan.logicalAddress, storageAddress: plan.storageAddress, programName: plan.programName,
      contentHash: plan.contentHash, contentHashProfile: 'SDK CF-1 signed scope (top-level signature/signatures omitted)', envelopeHash: plan.envelopeHash,
      ...(plan.artifactKind==='Deliverable'?{deliveryBinding:op.metadata.deliveryBinding}:{}),
      storageBytes: plan.storageBytes, exactStorageBytes: plan.exactStorageBytes, exactCreate: plan.exactCreate,
      nonce: plan.nonce, timestamp: plan.transaction.content.timestamp, debit: { storageFeeDem: formatDem(plan.storageFeeOs), ...debitView(debit), sellerAmountDem: '0',
        note: 'Complete debit: storage fee, SDK gas, network fee, RPC fee and zero additional fee. Exact CREATE bytes, signed fields and every edit are checked before one broadcast.' },
      network: transport.network, chainIdentity: transport.devnetAgreement ? transport.transportBinding.chainIdentity : DACS_STORAGE_ANCHOR_CHAIN_IDENTITY, ...(transport.devnetAgreement ? {networkBinding:transport.transportBinding}:{}), evidence: transport.devnetAgreement ? 'Explicit TEST/source pin; not independent review or consensus finality' : EVIDENCE_LABEL, sending: SENDING_NOTE } };
}

/**
 * projectPaidWrite(input) resolves the approval request and the Demos-finalized content of one native send or storage anchor CREATE, made from checked
 * observations with no network read, signature or write: `{callback: {method, address, purpose, content}, signedContent, nonceSource, observedNonce}`.
 * `input` is `{request, transaction, address, binding, fee, postFork, chainNonce, transactionTransport, relayOrigin, scopedPaidWrite}`: the
 * `sendTransaction` request and its one transaction, the wallet address, the source's fresh network binding, the node's `getNetworkParameters` answer,
 * whether its denomination fork is active, the wallet's next nonce on the chain, and the wallet's transport descriptor and relay origin. A CREATE is
 * planned by the transport's anchor planner, which checks its envelope, signed-scope and derived-address hashes and its relay origin.
 * `scopedPaidWrite` is the keystore buyer's paid write: it requires a positive safe-integer timestamp, adds `nonceSource` and `observedNonce` to the
 * callback content, and projects `signedContent` (demosdk 4.0.35's finalized `transaction.content`); otherwise `signedContent` is null, since Demos
 * stamps a missing time when it signs. Rejects with EmbeddedWalletError(not_configured | invalid_params | wrong_wallet | unsupported | stale_plan |
 * network_binding_unavailable | network_binding_required).
 */
export async function projectPaidWrite({ checkBuyerRecord, request, transaction, address, binding, fee, postFork, chainNonce, transactionTransport, relayOrigin, referenceBlock, scopedPaidWrite = false }) {
  const transport = readTransport(transactionTransport, relayOrigin);
  if (!transport || transport.held) throw new EmbeddedWalletError('not_configured', 'paid writes need a configured write transport');
  if (postFork !== undefined && postFork !== true) throw new EmbeddedWalletError(OS_DENOMINATION_REQUIRED, 'the node does not report the OS denomination fork as active; nothing was signed');
  if (request?.method !== 'sendTransaction' || !Array.isArray(request.params) || request.params.length !== 1 || request.params[0] !== transaction) throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [transaction]');
  const create = transaction?.kind === DACS_STORAGE_ANCHOR_KIND || isSourceCreate(transaction, transport);
  const { tx, nonceSource, operationEdits, purpose, content } = await (create ? createProjection : nativeProjection)({ checkBuyerRecord, transaction, address, binding, fee, chainNonce, transport, relayOrigin });
  if (scopedPaidWrite && !(Number.isSafeInteger(tx.content.timestamp) && tx.content.timestamp > 0)) throw new EmbeddedWalletError('invalid_params', 'a paid write needs its own positive timestamp, so its signed bytes are fixed before approval');
  return { callback: { method: 'sendTransaction', address, purpose, content: { ...content, ...(scopedPaidWrite ? { nonceSource, observedNonce: chainNonce } : {}) } },
    signedContent: scopedPaidWrite ? { ...signedContentOf(tx, address, fee, postFork, operationEdits), reference_block: referenceBlock } : null, nonceSource, observedNonce: chainNonce };
}

// Proof URL checks as SDK 4.0.16 applies them (formats.web2 prefixes; the
// github handle is proof.split("/")[3]), plus the handle shape the server uses.
function proofHandle(context, proofUrl) {
  if (typeof proofUrl !== 'string' || !PROOF_PREFIXES[context].some((prefix) => proofUrl.startsWith(`${prefix}/`))) {
    throw new EmbeddedWalletError('invalid_params', `expects params: [public ${context} proof URL]`);
  }
  const handle = proofUrl.split('/')[3];
  if (!HANDLE.test(handle ?? '')) throw new EmbeddedWalletError('invalid_params', 'the proof URL does not name a valid handle');
  return handle;
}

// `paidApprovalCheck(request, networkInfo)`, when given, is asked first at each write approval: true means the host approved this exact write
// and its signature form before it was entered (another form refuses `paid_approval_mismatch`), undefined sends to `approve`, and a throw
// refuses it. With it, a native send or CREATE approval request also carries its `nonceSource` and `observedNonce`, as the preview shows them.
// `stopped()`, when given, is the host's synchronous stop check. It is read right before each confirm, before a storage CREATE's
// `broadcast-started` marker and before each broadcast: true refuses `writes_stopped`, a throw `stop_check_failed` and any
// non-boolean `stop_check_invalid`, so nothing more is sent. A non-function is a TypeError (`stop_seam_invalid`).
export function createSdkWalletSession({ checkBuyerRecord, DemosCtor, IdentitiesCtor, approve, isDacsProof, paidApprovalCheck, transactionTransport, validateMnemonic, anchorJournal, relayOrigin, bindingRelay, stamp = () => Date.now(), recordCause, stopped } = {}) {
  if (typeof DemosCtor !== 'function') throw new TypeError('createSdkWalletSession requires the Demos SDK class as DemosCtor');
  if (stopped !== undefined && typeof stopped !== 'function') throw new TypeError('stop_seam_invalid');
  const transport = readTransport(transactionTransport, relayOrigin);
  // Explicit caller-owned atomic journal. RAM implementations are offline
  // evidence only; production persistence/recovery is a separate integration.
  const journal = anchorJournal && ['get', 'put', 'withWalletLock'].every((k) => typeof anchorJournal[k] === 'function') ? anchorJournal : null;

  // Live authority: the SDK instance holding the keypair, and the phrase kept
  // only for the explicit local backup view. Both are dropped by lock().
  let live = null;
  let generation = 0;
  let busy = false;
  // Once this session's transport sees an active signature domain, it never reverts to bare hash in memory.
  let seenActiveSignatureDomain = null;

  function admitSignatureDomain(info) {
    const domain = signatureDomainFromNetworkInfo(info, transport);
    if (!domain) return null;
    if (seenActiveSignatureDomain !== null && (!domain.activated || domain.chainId !== seenActiveSignatureDomain.chainId)) return null;
    if (domain.activated) seenActiveSignatureDomain = domain;
    return domain;
  }

  async function readOsActiveNetworkInfo(demos, started) {
    let value;
    let cause;
    try {
      value = await demos.nodeCall('getNetworkInfo', {});
      cause = failureOf(value);
    } catch (error) {
      value = undefined;
      cause = error;
    }
    stillCurrent(started);
    if (cause !== undefined || !isPlainObject(value) || value.forks?.osDenomination?.activated !== true) {
      throw new EmbeddedWalletError(OS_DENOMINATION_REQUIRED, 'the node does not report the OS denomination fork as active; nothing was signed', cause === undefined ? {} : { cause });
    }
    return value;
  }

  async function readNetworkDomain(demos, started, extraAccept = () => true) {
    const info = await readOsActiveNetworkInfo(demos, started);
    if (!extraAccept(info)) throw new EmbeddedWalletError('upstream_unavailable', 'the configured Demos node did not answer getNetworkInfo; nothing was signed');
    if (!rigDomainMatches(info, transport)) throw new EmbeddedWalletError('payload_mismatch', 'the node signature domain differs from the selected profile; nothing was signed');
    const domain = signatureDomainFromNetworkInfo(info, transport);
    if (!domain || (seenActiveSignatureDomain !== null && (!domain.activated || domain.chainId !== seenActiveSignatureDomain.chainId))) {
      throw new EmbeddedWalletError('upstream_unavailable', 'the configured Demos node did not report a usable signature domain; nothing was signed');
    }
    admitSignatureDomain(info);
    return { info, postFork: true, domain };
  }

  const publicView = () => (live
    ? {
        address: live.address,
        publicKey: live.address.slice(2),
        network: transport ? transport.network : EMBEDDED_NETWORK,
        evidenceMode: !transport ? EMBEDDED_EVIDENCE_MODE : transport.held ? HELD_EVIDENCE_MODE : transport.devnetNative ? DEVNET_NATIVE_EVIDENCE_MODE : TRANSPORT_EVIDENCE_MODE,
      }
    : null);

  function discard() {
    generation += 1;
    const previous = live;
    live = null;
    if (previous) {
      previous.mnemonic = null;
      try {
        previous.demos.disconnect();
      } catch {
        // The instance is unreachable either way once the reference is gone.
      }
    }
  }

  async function open(mnemonic) {
    const demos = new DemosCtor();
    await demos.connectWallet(mnemonic, { algorithm: 'ed25519' });
    const address = String(demos.getAddress()).toLowerCase();
    if (!ADDRESS.test(address)) {
      demos.disconnect();
      throw new EmbeddedWalletError('sdk_error', 'Demos SDK produced an unexpected address format');
    }
    discard();
    live = { demos, address, mnemonic };
    return publicView();
  }

  async function exclusive(task) {
    if (busy) throw new EmbeddedWalletError('busy', 'another wallet operation is in progress');
    busy = true;
    try {
      return await task();
    } finally {
      busy = false;
    }
  }

  async function approved(request) {
    if (typeof approve !== 'function') throw new EmbeddedWalletError('not_configured', 'no approval handler is configured for this wallet');
    const startedAt = generation;
    const answer = await approve(request);
    if (startedAt !== generation || !live) throw new EmbeddedWalletError('locked', 'the wallet was locked or replaced while waiting for approval');
    if (answer !== true) throw new EmbeddedWalletError('user_rejected', 'the request was not approved');
  }

  async function sign(params) {
    const message = Array.isArray(params) ? params[0] : undefined;
    if (!Array.isArray(params) || params.length !== 1 || typeof message !== 'string') {
      throw new EmbeddedWalletError('invalid_params', 'sign expects params: [message string]');
    }
    if (message.startsWith('dacs-') && !isDacsProof?.(message)) {
      throw new EmbeddedWalletError('unsupported', 'this wallet cannot sign the requested DACS message');
    }
    const { address } = live;
    await approved({ method: 'sign', address, message });
    const signed = await live.demos.signMessage(message, { algorithm: 'ed25519' });
    const signature = String(signed?.data ?? '').toLowerCase();
    if (signed?.type !== 'ed25519' || !SIGNATURE_HEX.test(signature)) {
      throw new EmbeddedWalletError('sdk_error', 'Demos SDK produced an unexpected signature format');
    }
    // Bare 128-hex of the 64-byte Ed25519 signature over the exact UTF-8 bytes.
    return { signature: signature.replace(/^0x/, ''), type: 'ed25519', address };
  }

  // ---------------- writes (only with a valid transport) ----------------

  // The unlocked session a write started on; anything else is a lock.
  function stillCurrent(started) {
    if (started !== generation || !live) throw new EmbeddedWalletError('locked', 'the wallet was locked or replaced; nothing was sent');
  }

  // Public SDK seam: Demos.connect(rpc_url) probes the URL (GET) and then
  // routes every SDK node call there.
  async function connectRpc(demos, started) {
    if (demos.rpc_url !== transport.rpcUrl) {
      try {
        await demos.connect(transport.rpcUrl);
      } catch {
        stillCurrent(started);
        throw new EmbeddedWalletError('upstream_unavailable', 'the configured Demos node could not be reached; nothing was signed');
      }
    }
    stillCurrent(started);
    if (demos.rpc_url !== transport.rpcUrl) throw new EmbeddedWalletError('upstream_unavailable', 'the configured Demos node could not be reached; nothing was signed');
  }

  // A read through the SDK's public nodeCall. A failed read comes back from
  // the SDK as an error envelope, never as a usable value. `outcome` says
  // what became of the write the read is for.
  async function nodeRead(demos, started, message, data, accept, outcome = 'nothing was signed') {
    let value;
    let cause;
    try {
      value = await demos.nodeCall(message, data);
      cause = failureOf(value);
    } catch (error) {
      value = undefined;
      cause = error;
    }
    stillCurrent(started);
    if (!accept(value)) throw new EmbeddedWalletError('upstream_unavailable', `the configured Demos node did not answer ${message}; ${outcome}`, { cause });
    return value;
  }

  async function nextNonce(demos, started, address) {
    const current = await nodeRead(demos, started, 'getAddressNonce', { address }, (v) => Number.isSafeInteger(v) && v >= 0);
    return current + 1;
  }

  async function approvedWrite(started, request, networkInfo) {
    if (paidApprovalCheck?.(request, networkInfo) === true) return stillCurrent(started);
    if (typeof approve !== 'function') throw new EmbeddedWalletError('not_configured', 'no approval handler is configured for this wallet');
    const answer = await approve(request);
    stillCurrent(started);
    if (answer !== true) throw new EmbeddedWalletError('user_rejected', 'the request was not approved; nothing was signed');
  }

  // The host's stop check, read synchronously outside any SDK error folding, so a stop stays its own refusal.
  function assertProviderStopOpen() {
    if (stopped === undefined) return;
    let answer;
    try { answer = stopped(); } catch (error) { throw new EmbeddedWalletError('stop_check_failed', 'the host\'s stop check failed; nothing more was sent', { cause: error }); }
    if (typeof answer?.then === 'function') Promise.resolve(answer).then(undefined, () => {});
    if (typeof answer !== 'boolean') throw new EmbeddedWalletError('stop_check_invalid', 'the host\'s stop check gave no valid answer; nothing more was sent');
    if (answer) throw new EmbeddedWalletError('writes_stopped', 'the host has stopped writes; nothing more was sent');
  }

  // SDK confirm (node validation; nothing is executed). A thrown "[Confirm]"
  // error or a validated valid:false answer is the node's refusal; anything
  // else (a failure, or an answer this session cannot use) is indeterminate.
  async function confirmed(run, started) {
    let validity;
    assertProviderStopOpen();
    try {
      validity = await run();
    } catch (error) {
      if (/^\[Confirm\]/.test(String(error?.message))) throw new EmbeddedWalletError('confirm_rejected', 'the node refused to validate this transaction; it was not broadcast', { cause: error });
      stillCurrent(started);
      throw new EmbeddedWalletError('upstream_unavailable', 'the transaction could not be validated by the configured node; it was not broadcast', { cause: error });
    }
    const data = validity?.response?.data;
    const tx = data?.transaction;
    if (validity?.result === 200 && data?.valid === false) throw new EmbeddedWalletError('confirm_rejected', 'the node did not validate this transaction; it was not broadcast', { cause: new Error('the node answered valid:false') });
    if (validity?.result !== 200 || data?.valid !== true || !tx || typeof tx.hash !== 'string' || !HASH.test(tx.hash.toLowerCase().replace(/^0x/, ''))) {
      throw new EmbeddedWalletError('upstream_unavailable', 'the node answered the confirmation with something this wallet cannot use; it was not broadcast', { cause: failureOf(validity) ?? new Error('the confirmation answer is not a valid:true result with a transaction hash') });
    }
    return validity;
  }

  // Exactly one SDK broadcast. From here on nothing is retried and a lock no
  // longer changes the answer: the request may already have reached the node.
  async function broadcastOnce(demos, validity, nonce) {
    const hash = validity.response.data.transaction.hash.toLowerCase().replace(/^0x/, '');
    let res;
    let cause;
    assertProviderStopOpen();
    try {
      res = await demos.broadcast(validity);
      cause = failureOf(res);
    } catch (error) {
      res = null;
      cause = error;
    }
    const status = res && typeof res === 'object' ? res.result : null;
    const hasWriteProof = transport.devnetNative && isPlainObject(res) && res.writeProof?.disposition === 'included' && res.writeProof.receipt?.hash === hash;
    if (broadcastTaken(res, hash) || hasWriteProof) return { hash, nonce, status: 'broadcast_accepted', ...(hasWriteProof ? { writeProof: structuredClone(res.writeProof) } : {}), evidenceMode: transport.devnetNative ? DEVNET_NATIVE_EVIDENCE_MODE : TRANSPORT_EVIDENCE_MODE };
    // The node's own JSON answer with a 4xx result. The SDK reports transport
    // failures (including relay refusals) as result 500: unknown.
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      throw Object.assign(new EmbeddedWalletError('broadcast_rejected', 'the node answered the broadcast with a refusal; check the status with the server before doing anything else'), { data: { hash, nonce } });
    }
    throw Object.assign(new EmbeddedWalletError('outcome_unknown', 'the broadcast may or may not have reached the node. It is not retried; the server checks the chain for this transaction', { cause }), { data: { hash, nonce } });
  }

  async function sendTransaction(params) {
    if (!Array.isArray(params) || params.length !== 1) throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [transaction]');
    const tx = params[0];
    const sourceCreate=isSourceCreate(tx, transport);
    if (transport.devnetNative && !sourceCreate && (tx?.kind === DACS_STORAGE_ANCHOR_KIND || tx?.content?.type !== 'native')) throw new EmbeddedWalletError('held_for_review','the native-only source capability does not enable this CREATE, listing or identity write');
    if (tx?.kind === DACS_STORAGE_ANCHOR_KIND || sourceCreate) return storageProgramAnchor(tx);
    if (tx?.content?.type === 'storageProgram') return storageProgramCreate(tx);
    const { demos, address } = live;
    const started = generation;
    const plan = nativeSendPlan(tx, address);
    const outward = transport.devnetNative && !sameAddress(plan.to, address);
    let networkFence=null, lease=null, inTime=null, timed=false;
    const bindingCall = async (body) => {
      const auth=['bind','signature'].includes(body.phase) ? await sourceAuthHeaders(demos,address,stamp) : null; if(auth) stillCurrent(started);
      const r=(bindingRelay ? await bindingRelay({ address,...body },auth) : await fetch(transport.bindingUrl,{ method:'POST',headers:{ 'content-type':'application/json',...auth },credentials:'same-origin',body:JSON.stringify({ address,...body }) }));
      const result=await r.json(); stillCurrent(started);
      if(!r.ok) throw sourceRefusal(result.error ?? 'network_binding_unavailable','the independently supplied network binding is unavailable; nothing is retried',r.cause);
      return result;
    };
    if(transport.devnetNative) {
      const bound=await bindingCall({ phase:'bind' });
      if(bound.pending) throw Object.assign(new EmbeddedWalletError('outcome_unknown','an issued native transfer is retained; read it back, never resend'),{ data:{ hash:bound.pending.hash,nonce:bound.pending.nonce } });
      networkFence=bound.binding;
      timed=outward && bound.timedPayment;
      if(timed && !transport.devnetAgreement) throw new EmbeddedWalletError('held_for_review', "this wallet connection can't pay for a purchase. Nothing was signed or sent");
      if(!sourceBindingMatches(networkFence, transport)) throw new EmbeddedWalletError('network_binding_unavailable','the actual network-binding capability did not return an authenticated source pin');
    }
    try {
    await connectRpc(demos, started);
    if(transport.devnetNative && await nextNonce(demos,started,address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan','the actual native wallet nonce differs; nothing was signed');
    const fee = await nodeRead(demos, started, 'getNetworkParameters', {}, (v) => typeof v?.networkFee === 'number' && typeof v?.rpcFee === 'number');
    const debit = nativeDebit(plan, fee);
    if (!debit) throw new EmbeddedWalletError('unsupported', 'the node reported fees this wallet cannot show exactly before signing; nothing was signed');
    // On a node transport, read the node's denomination and signature domain before approval and recheck before signing and sending.
    const approvedNetwork = transport.devnetNative ? await readNetworkDomain(demos, started) : null;
    const approvedPostFork = approvedNetwork?.postFork;
    const approvedDomain = approvedNetwork?.domain;
    // The live nonce was compared with the planned one above (the loopback fixture reads none).
    const { callback } = await projectPaidWrite({ request: { method: 'sendTransaction', params }, transaction: tx, address, binding: networkFence, fee, postFork: approvedPostFork, chainNonce: plan.nonce, transactionTransport, relayOrigin, scopedPaidWrite: Boolean(paidApprovalCheck) });
    stillCurrent(started);
    await approvedWrite(started, callback, approvedNetwork?.info);
    if(transport.devnetNative) {
      // Only a timestamped payload can name the exact transfer for the cancellation check.
      const prepared=Number.isSafeInteger(tx.content.timestamp) && tx.content.timestamp > 0;
      if (timed && !prepared) throw sourceRefusal('pay_time_over');
      if (timed) inTime = startPayTime();
      lease=await bindingCall({ phase:'signature',binding:networkFence,...(prepared ? { transfer:{ nonce:plan.nonce,to:plan.to,amountOs:plan.amountOs.toString(),payloadDigest:await nativePayloadDigest(tx.content) } } : {}) });
      if(demos.rpc_url !== transport.rpcUrl || lease.binding?.network !== networkFence.network || lease.binding?.chainIdentity !== networkFence.chainIdentity) throw new EmbeddedWalletError('network_binding_unavailable','the approved native binding differs; nothing was signed');
      const recheckedNetwork = await readOsActiveNetworkInfo(demos, started);
      const recheckedDomain = admitSignatureDomain(recheckedNetwork);
      if (!sameSignatureDomain(recheckedDomain, approvedDomain)) {
        throw new EmbeddedWalletError(paidApprovalCheck ? 'paid_approval_mismatch' : 'payload_mismatch', 'the node signature domain changed during approval; nothing was signed');
      }
      if(await nextNonce(demos,started,address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan','the native nonce changed during approval; nothing was signed');
      if(transport.signatureChainId !== undefined) {
        const rechecked = await nodeRead(demos, started, 'getNetworkInfo', {}, (v) => isPlainObject(v));
        if (!sameSignatureDomain(admitSignatureDomain(rechecked), approvedDomain)) throw new EmbeddedWalletError('payload_mismatch', 'the node signature domain changed before signing; nothing was signed');
      }
    }
    transport.assertRigWrite?.();
    let signed, checked = false;
    const hasDuration = outward && Object.hasOwn(lease, 'signWithinMs');
    if (outward && (timed ? !hasDuration : hasDuration || lease.timedPayment)) throw sourceRefusal('pay_time_over');
    const debitCheck = content => { assertCanonicalOsSignedContent(content); return approvedDebit(nativeFinalDebit(content, plan, debit, address, true)); };
    const finalContent = !timed ? debitCheck : content => {
      const approved = debitCheck(content);
      inTime(lease.signWithinMs);
      checked = true;
      return approved;
    };
    try {
      signed = await demos.sign(structuredClone(tx), { nonce: plan.nonce, finalContent });
    } catch (error) {
      stillCurrent(started);
      throw signFailure(error, 'the Demos SDK could not sign this transaction; nothing was sent');
    }
    stillCurrent(started);
    if (timed && !checked) throw new EmbeddedWalletError('sdk_error', 'the Demos SDK signed without the last check. Nothing was sent');
    const c = signed?.content;
    const postFork = true;
    if (!hasCanonicalOsSignedContent(c) || !nativeFinalDebit(c, plan, debit, address, true)
      || typeof signed.hash !== 'string' || !HASH.test(signed.hash) || signed.signature?.type !== 'ed25519') {
      throw new EmbeddedWalletError('payload_mismatch', 'the signed transaction differs from what was approved; nothing was sent');
    }
    if(transport.devnetNative && !await anchorSignatureMatches(signed,address,approvedDomain)) throw new EmbeddedWalletError('payload_mismatch','the SDK native signature/hash does not authenticate the original bytes');
    const originalSignedBytes=transport.devnetNative ? JSON.stringify(signed) : null;
    transport.assertRigWrite?.();
    const validity = await confirmed(() => demos.confirm(signed), started);
    if (validity.response.data.transaction.hash.toLowerCase().replace(/^0x/, '') !== signed.hash) throw unmatchedConfirmation('the confirmed transaction hash differs from the signed hash');
    if (!confirmationMatches(validity, plan, debit, address, postFork)) throw unmatchedConfirmation('the confirmation differs from the approved send');
    stillCurrent(started);
    if(transport.devnetNative) {
      if(demos.rpc_url !== transport.rpcUrl || JSON.stringify(confirmationTransaction(validity.response.data, transport.signatureChainId !== undefined)) !== originalSignedBytes) throw unmatchedConfirmation('the confirmed bytes differ from the original signed bytes');
      const confirmedNetwork = await nodeRead(demos, started, 'getNetworkInfo', {}, (v) => isPlainObject(v), 'the signed transaction was not broadcast');
      const confirmedDomain = admitSignatureDomain(confirmedNetwork);
      if (!sameSignatureDomain(confirmedDomain, approvedDomain) || confirmedNetwork.forks.osDenomination.activated !== approvedPostFork) {
        throw unmatchedConfirmation('the node signature domain or denomination changed before sending');
      }
      const fresh=await bindingCall({ phase:'broadcast',leaseId:lease.leaseId,hash:signed.hash });
      for(const k of ['network','chainIdentity','bindingId','endpoint','transportAuthority','connectionId']) if(fresh.binding?.[k] !== lease.binding?.[k]) throw new EmbeddedWalletError('network_binding_unavailable','the fenced transport changed before native broadcast');
    }
    transport.assertRigWrite?.();
    return await broadcastOnce(demos, validity, plan.nonce);
    } finally {
      if(lease?.leaseId) { try { await bindingCall({ phase:'release',leaseId:lease.leaseId }); } catch { /* no retry: app/owner close must release a lost lease */ } }
    }
  }

  async function storageProgramAnchor(request) {
    if (!journal) throw new EmbeddedWalletError('not_configured', 'an explicit atomic anchor journal is required');
    const { demos, address } = live;
    const started = generation;
    const plan = await (transport.devnetAgreement ? devnetAgreementAnchorPlan : storageAnchorPlan)(request,address,transport,relayOrigin,checkBuyerRecord);
    let binding,lease,storageOnly;
    const sourcePhase=async(body)=>{const auth=['bind','signature'].includes(body.phase)?await sourceAuthHeaders(demos,address,stamp):null;if(auth)stillCurrent(started);
      const r=(bindingRelay ? await bindingRelay({ address,...body },auth) : await fetch(transport.bindingUrl,{method:'POST',headers:{'content-type':'application/json',...auth},body:JSON.stringify({...body,address}),credentials:'same-origin',redirect:'error'}));const v=await r.json();if(!r.ok || v.error){if(v.error==null)throw new EmbeddedWalletError('network_binding_required','fresh source network binding is unavailable',{cause:r.cause});throw sourceRefusal(v.error,'fresh source network binding is unavailable',r.cause);}return v;};
    if(transport.devnetAgreement){const bound=await sourcePhase({phase:'bind'});if(bound.pending)throw new EmbeddedWalletError('outcome_unknown','an issued source transaction requires readback, never resend');binding=bound.binding;storageOnly=bound.timedPayment;
      if(!sourceBindingMatches(binding, transport))throw new EmbeddedWalletError('network_binding_required','fresh binding differs from signed source terms');}
    const lane = JSON.stringify([transport.network, transport.devnetAgreement ? transport.transportBinding.chainIdentity : DACS_STORAGE_ANCHOR_CHAIN_IDENTITY, address]);
    try { return await journal.withWalletLock(lane, async () => {
      const previous = await journal.get(lane);
      if (previous && previous.stage !== 'broadcast-accepted') throw Object.assign(new EmbeddedWalletError('outcome_unknown', 'an issued anchor owns this wallet nonce lane; no other payload may be issued'), { data: { hash: previous.hash, nonce: previous.nonce } });
      stillCurrent(started);
      await connectRpc(demos, started);
      const { info: approvedNetworkInfo, postFork, domain: approvedDomain } = await readNetworkDomain(demos, started, (v) => transport.devnetAgreement || (v?.simulated === true && v?.chainIdentity === DACS_STORAGE_ANCHOR_CHAIN_IDENTITY));
      if (await nextNonce(demos, started, address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the wallet nonce differs from the approved CREATE coordinate');
      const fee = await nodeRead(demos, started, 'getNetworkParameters', {}, (v) => typeof v?.networkFee === 'number' && typeof v?.rpcFee === 'number');
      const debit = nativeDebit({ amountOs: plan.storageFeeOs }, fee);
      if (!debit) throw new EmbeddedWalletError('unsupported', 'the anchor fees cannot be shown exactly before signing');
      // The debit the buyer approves, as OS decimal strings, kept in the issued record; never read back from what was signed.
      const approvedDebitRecord = Object.freeze({ storageFeeOs: debit.amountOs.toString(), gasOs: debit.gasOs.toString(), networkFeeOs: debit.networkFeeOs.toString(), rpcFeeOs: debit.rpcFeeOs.toString(), additionalFeeOs: debit.additionalFeeOs.toString(), totalOs: debit.totalOs.toString() });
      const { callback } = await projectPaidWrite({ checkBuyerRecord, request: { method: 'sendTransaction', params: [request] }, transaction: request, address, binding, fee, postFork, chainNonce: plan.nonce, transactionTransport, relayOrigin, scopedPaidWrite: Boolean(paidApprovalCheck) });
      stillCurrent(started);
      await approvedWrite(started, callback, approvedNetworkInfo);
      if (demos.rpc_url !== transport.rpcUrl) throw new EmbeddedWalletError('payload_mismatch', 'the approved anchor RPC route changed; nothing was signed');
      const recheckedNetwork = await readOsActiveNetworkInfo(demos, started);
      const recheckedDomain = admitSignatureDomain(recheckedNetwork);
      if ((!transport.devnetAgreement && (recheckedNetwork.simulated !== true || recheckedNetwork.chainIdentity !== DACS_STORAGE_ANCHOR_CHAIN_IDENTITY))
        || !sameSignatureDomain(recheckedDomain, approvedDomain)) {
        throw new EmbeddedWalletError(paidApprovalCheck && !sameSignatureDomain(recheckedDomain, approvedDomain) ? 'paid_approval_mismatch' : 'payload_mismatch', 'the approved fixture network or signature domain changed; nothing was signed');
      }
      if (await nextNonce(demos, started, address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the wallet nonce changed during approval; nothing was signed');
      if(transport.devnetAgreement){lease=await sourcePhase({phase:'signature',binding,...(storageOnly ? {storageOnly:true} : {})});binding=lease.binding;}
      transport.assertRigWrite?.();
      let signed;
      const finalContent = (content) => { assertCanonicalOsSignedContent(content); return approvedDebit(anchorContentMatches(content, plan, debit, address, true) && canonicalDebit(debit.totalOs, debit.totalOs)); };
      try { signed = await demos.sign(structuredClone(plan.transaction), { nonce: plan.nonce, finalContent }); }
      catch (error) { stillCurrent(started); throw signFailure(error, 'the SDK could not sign the anchor; nothing was sent'); }
      stillCurrent(started);
      if (demos.rpc_url !== transport.rpcUrl || !hasCanonicalOsSignedContent(signed?.content) || !anchorContentMatches(signed?.content, plan, debit, address, true) || !await anchorSignatureMatches(signed, address, approvedDomain)) {
        throw new EmbeddedWalletError('payload_mismatch', 'the signed anchor differs from the approved scope, CREATE, network or debit; nothing was sent');
      }
      transport.assertRigWrite?.();
      const validity = await confirmed(() => demos.confirm(signed), started);
      const data = validity.response.data;
      const transaction = confirmationTransaction(data, transport.signatureChainId !== undefined);
      const c = data.transaction.content;
      const gas = data.gas_operation?.fees;
      if (demos.rpc_url !== transport.rpcUrl || !storageConfirmationShapeMatches(data, transaction) || data.transaction.status !== signed.status || data.transaction.blockNumber !== signed.blockNumber
        || data.transaction.hash !== signed.hash || JSON.stringify(data.transaction.signature) !== JSON.stringify(signed.signature)
        || !anchorContentMatches(c, plan, debit, address, postFork, signed.hash)
        || (data.gas_operation != null && (anchorOs(gas.network_fee, postFork, true) !== debit.networkFeeOs
          || anchorOs(gas.rpc_fee, postFork, true) !== debit.rpcFeeOs || anchorOs(gas.additional_fee, postFork, true) !== 0n))) {
        throw unmatchedConfirmation('the confirmation differs from the approved anchor or debit');
      }
      const confirmedNetwork = await nodeRead(demos, started, 'getNetworkInfo', {}, (v) => isPlainObject(v), 'the signed transaction was not broadcast');
      const confirmedDomain = admitSignatureDomain(confirmedNetwork);
      if ((!transport.devnetAgreement && (confirmedNetwork.simulated !== true || confirmedNetwork.chainIdentity !== DACS_STORAGE_ANCHOR_CHAIN_IDENTITY))
        || confirmedNetwork.forks?.osDenomination?.activated !== postFork || !sameSignatureDomain(confirmedDomain, approvedDomain)) {
        throw unmatchedConfirmation('the network, signature domain or denomination changed during confirmation');
      }
      if(transport.devnetAgreement){if(JSON.stringify(transaction)!==JSON.stringify(signed))throw unmatchedConfirmation('the confirmed CREATE bytes differ from the original signed bytes');await sourcePhase({phase:'broadcast',leaseId:lease.leaseId,hash:signed.hash});}
      stillCurrent(started);
      // A stop seen during confirmation refuses here, before the issued marker, so the nonce lane stays usable.
      assertProviderStopOpen();
      // A failed/ambiguous persistence operation prevents sending. Preserve
      // the issued lane even when the broadcast answer is lost or refused.
      const issued = { lane, stage: 'broadcast-started', nonce: plan.nonce, hash: signed.hash, signatureDomain: { activated: approvedDomain.activated, chainId: approvedDomain.chainId }, signedTransaction: structuredClone(signed), approved: { ...structuredClone(plan), storageFeeOs: plan.storageFeeOs.toString(), debit: approvedDebitRecord } };
      await journal.put(lane, issued);
      const retained = await journal.get(lane);
      if (JSON.stringify(retained) !== JSON.stringify(issued)) throw new EmbeddedWalletError('journal_error', 'the issued anchor was not retained exactly; nothing was sent');
      stillCurrent(started);
      transport.assertRigWrite?.();
      const result = await broadcastOnce(demos, validity, plan.nonce);
      try {
        await journal.put(lane, { ...issued, stage: 'broadcast-accepted' });
      } catch {
        throw Object.assign(new EmbeddedWalletError('outcome_unknown', 'the sent anchor outcome was not durably recorded; the nonce lane remains fenced'), { data: { hash: signed.hash, nonce: plan.nonce } });
      }
      return result;
    }); } finally {if(lease){try{await sourcePhase({phase:'release',leaseId:lease.leaseId});}catch{/* no retry: app/owner close must release a lost lease */}}}
  }

  // Publication of the seller's already signed DACS listing: the server's
  // exact storage-program create, with its pre-derived address and nonce.
  async function storageProgramCreate(tx) {
    const { demos, address } = live;
    const started = generation;
    const plan = await storageCreatePlan(tx, address);
    stillCurrent(started);
    await connectRpc(demos, started);
    const fee = await nodeRead(demos, started, 'getNetworkParameters', {}, (v) => typeof v?.networkFee === 'number' && typeof v?.rpcFee === 'number');
    const s = plan.summary;
    await approvedWrite(started, {
      method: 'sendTransaction',
      address,
      purpose: `Publish your signed DACS listing "${s.title}" as a storage program at ${plan.storageAddress} from this embedded wallet (SIMULATED loopback fixture).`,
      content: {
        action: 'publish DACS listing (storage program create)',
        from: address,
        storageAddress: plan.storageAddress,
        programName: plan.programName,
        logicalAddress: plan.logicalAddress,
        listing: { ...s },
        listingBytes: plan.listingBytes,
        storageFeeDem: formatDem(plan.storageFeeOs),
        sdkGasDem: formatDem(SDK_GAS_OS),
        nonce: plan.nonce,
        networkFee: fee.networkFee,
        rpcFee: fee.rpcFee,
        network: transport.network,
        evidence: EVIDENCE_LABEL,
        sending: SENDING_NOTE,
      },
    });
    // SDK sign of the exact server payload with its exact nonce; the SDK fills
    // the sender, gcr_edits (storage create + fee burn + gas) and node fees.
    let signed;
    try {
      signed = await demos.sign(structuredClone(tx), { nonce: plan.nonce });
    } catch {
      stillCurrent(started);
      throw new EmbeddedWalletError('sdk_error', 'the Demos SDK could not sign this transaction; nothing was sent');
    }
    stillCurrent(started);
    const c = signed?.content;
    const fees = c?.transaction_fee ?? {};
    if (!c || c.type !== 'storageProgram' || c.nonce !== plan.nonce || c.to !== plan.storageAddress || wireToOs(c.amount) !== 0n
      || JSON.stringify(c.data) !== plan.data || !sameAddress(c.from_ed25519_address, address) || !storageEditsMatch(c.gcr_edits, plan, address)
      || wireToOs(fees.network_fee) !== wireToOs(fee.networkFee) || wireToOs(fees.rpc_fee) !== wireToOs(fee.rpcFee)
      || typeof signed.hash !== 'string' || !HASH.test(signed.hash) || signed.signature?.type !== 'ed25519') {
      throw new EmbeddedWalletError('payload_mismatch', 'the signed transaction differs from what was approved; nothing was sent');
    }
    const validity = await confirmed(() => demos.confirm(signed), started);
    if (validity.response.data.transaction.hash.toLowerCase().replace(/^0x/, '') !== signed.hash) {
      throw new EmbeddedWalletError('confirm_rejected', 'the node validated a different transaction; it was not broadcast');
    }
    stillCurrent(started);
    return broadcastOnce(demos, validity, plan.nonce);
  }

  async function identityWrite(method, params) {
    if (typeof IdentitiesCtor !== 'function') throw new EmbeddedWalletError('not_configured', 'Demos Identities is not available in this runtime');
    if (!Array.isArray(params) || params.length !== 1) throw new EmbeddedWalletError('invalid_params', `${method} expects one parameter`);
    const { demos, address } = live;
    const started = generation;
    const remove = method === 'removeWeb2Identity';
    let context;
    let proofUrl = null;
    let handle;
    if (remove) {
      const target = params[0];
      context = target?.context;
      handle = target?.username;
      if (!['github', 'twitter'].includes(context) || typeof handle !== 'string' || !HANDLE.test(handle)) {
        throw new EmbeddedWalletError('invalid_params', 'removeWeb2Identity expects params: [{context: "github" | "twitter", username}]');
      }
    } else {
      context = method === 'addGithubIdentity' ? 'github' : 'twitter';
      proofUrl = params[0];
      handle = proofHandle(context, proofUrl);
    }
    await connectRpc(demos, started);

    // The facts SDK addGithubIdentity/addTwitterIdentity read before building
    // the payload, read first so the person approves them.
    let username = handle;
    let userId = null;
    if (!remove && context === 'github') {
      if (!transport.resolveGithubUser) throw new EmbeddedWalletError('not_configured', 'GitHub user lookup is not configured for this wallet');
      let user;
      try {
        user = await transport.resolveGithubUser(handle);
      } catch {
        user = null;
      }
      stillCurrent(started);
      if (typeof user?.login !== 'string' || !HANDLE.test(user.login) || !Number.isSafeInteger(user?.id)) throw new EmbeddedWalletError('upstream_unavailable', 'the GitHub user could not be read; nothing was signed');
      username = user.login;
      userId = user.id;
    } else if (!remove) {
      const data = await nodeRead(demos, started, 'getTweet', { tweetUrl: proofUrl }, (v) => v?.success === true && typeof v?.tweet?.username === 'string' && v.tweet.userId != null);
      username = data.tweet.username;
      userId = data.tweet.userId;
    }
    if (!remove && username.toLowerCase() !== handle.toLowerCase()) {
      throw new EmbeddedWalletError('identity_mismatch', `the proof belongs to ${username}, not ${handle}; nothing was signed`);
    }
    const nonce = await nextNonce(demos, started, address);
    await approvedWrite(started, {
      method,
      address,
      purpose: remove
        ? `Remove the ${context} identity ${handle} from this embedded wallet (SIMULATED loopback fixture).`
        : `Link the ${context} identity ${username} to this embedded wallet using your public proof (SIMULATED loopback fixture).`,
      content: {
        action: remove ? 'remove web2 identity' : 'add web2 identity',
        wallet: address,
        context,
        username,
        ...(remove ? {} : { userId, proofUrl }),
        nonce,
        network: transport.network,
        evidence: EVIDENCE_LABEL,
        sending: SENDING_NOTE,
      },
    });
    const identities = new IdentitiesCtor();
    // SDK 4.0.16: inferWeb2Identity / removeWeb2Identity build the identity
    // transaction, sign it and run confirm (node validation); no broadcast.
    // The add payload is exactly what addGithubIdentity/addTwitterIdentity pass.
    const validity = await confirmed(() => (remove
      ? identities.removeWeb2Identity(demos, { context, username: handle }, { nonce })
      : identities.inferWeb2Identity(demos, { context, proof: proofUrl, username, userId, referralCode: undefined }, { nonce })), started);
    const c = validity.response.data.transaction.content;
    const op = Array.isArray(c?.data) ? c.data[1] : null;
    const payload = op?.payload;
    if (c?.type !== 'identity' || c.nonce !== nonce || !sameAddress(c.from_ed25519_address, address) || !sameAddress(c.to, address)
      || op?.context !== 'web2' || op?.method !== (remove ? 'web2_identity_remove' : 'web2_identity_assign')
      || payload?.context !== context || payload?.username !== (remove ? handle : username) || (!remove && payload?.proof !== proofUrl)) {
      throw new EmbeddedWalletError('payload_mismatch', 'the validated identity transaction differs from what was approved; it was not broadcast');
    }
    stillCurrent(started);
    return broadcastOnce(demos, validity, nonce);
  }

  async function write(method, params) {
    const run = () => method === 'sendTransaction' ? sendTransaction(params) : identityWrite(method, params);
    // The native source transport consumes its injected durable public host
    // journal. It must not reuse or reinterpret the synthetic SR-2 lane.
    if(transport.devnetNative && !transport.devnetAgreement) return run();
    if (!journal || (method === 'sendTransaction' && [DACS_STORAGE_ANCHOR_KIND,BUYER_RECORD_KIND,DEVNET_AGREEMENT_STORAGE_KIND,DEVNET_SETTLEMENT_STORAGE_KIND,DEVNET_DELIVERY_STORAGE_KIND,DEVNET_DEMO_STORAGE_KIND].includes(params?.[0]?.kind))) return run();
    const started = generation;
    const lane = JSON.stringify([transport.network, transport.devnetAgreement ? transport.transportBinding.chainIdentity : DACS_STORAGE_ANCHOR_CHAIN_IDENTITY, live.address]);
    return journal.withWalletLock(lane, async () => {
      stillCurrent(started);
      const previous = await journal.get(lane);
      stillCurrent(started);
      if (previous && previous.stage !== 'broadcast-accepted') throw Object.assign(new EmbeddedWalletError('outcome_unknown', 'an issued anchor owns this wallet nonce lane; no other payload may be issued'), { data: { hash: previous.hash, nonce: previous.nonce } });
      return run();
    });
  }

  return {
    async create({ strength = 256 } = {}) {
      if (strength !== 128 && strength !== 256) throw new EmbeddedWalletError('invalid_params', 'strength must be 128 or 256');
      return exclusive(async () => {
        const mnemonic = new DemosCtor().newMnemonic(strength);
        return open(mnemonic);
      });
    },

    async importMnemonic(mnemonic) {
      return exclusive(async () => {
        if (typeof validateMnemonic !== 'function') {
          throw new EmbeddedWalletError('not_configured', 'recovery phrase validation is not configured; pass validateMnemonic from demos-runtime.mjs');
        }
        const normalized = normalizeMnemonic(mnemonic);
        if (!validateMnemonic(normalized)) throw new EmbeddedWalletError('invalid_mnemonic', 'this is not a valid Demos recovery phrase');
        return open(normalized);
      });
    },

    getPublicAccount() {
      return publicView();
    },

    // Public: which writes this session can perform (null: none).
    getWriteProfile() {
      if (!transport) return null;
      if (transport.held) {
        return { profile: HELD_TRANSPORT_PROFILE, network: transport.network, evidenceMode: HELD_EVIDENCE_MODE, methods: [], transactionKinds: [], held: true, gates: [...HELD_GATES] };
      }
      if(transport.devnetAgreement) return {profile:DEVNET_AGREEMENT_TRANSPORT_PROFILE,network:transport.network,evidenceMode:DEVNET_NATIVE_EVIDENCE_MODE,methods:['sendTransaction','readNativeTransfer'],transactionKinds:['native-send',...(journal?[DEVNET_AGREEMENT_STORAGE_KIND,...(transport.devnetSettlement?[DEVNET_SETTLEMENT_STORAGE_KIND]:[]),...(transport.devnetDelivery?[DEVNET_DELIVERY_STORAGE_KIND]:[]),...(transport.devnetDemo?[DEVNET_DEMO_STORAGE_KIND]:[])]:[])],transportBinding:transport.transportBinding,...(transport.devnetSettlement?{settlementPublication:transport.settlementPublication}:{}),...(transport.devnetDelivery?{deliveryPublication:transport.deliveryPublication}:{}),...(transport.devnetDemo?{demoArtifactPublication:transport.demoArtifactPublication}:{}),nativeOnly:false};
      if(transport.devnetNative) return { profile:DEVNET_NATIVE_TRANSPORT_PROFILE,network:transport.network,evidenceMode:DEVNET_NATIVE_EVIDENCE_MODE,methods:['sendTransaction','readNativeTransfer'],transactionKinds:['native-send'],nativeOnly:true };
      return { profile: TRANSPORT_PROFILE, network: transport.network, evidenceMode: TRANSPORT_EVIDENCE_MODE, methods: [...WRITES], transactionKinds: [...TRANSACTION_KINDS, ...(journal ? [DACS_STORAGE_ANCHOR_KIND] : [])] };
    },

    // LOCAL UI ONLY: explicit backup display/encryption by the user. Never
    // forward the result to request(), MCP, HTTP, logs or parent messages.
    exportMnemonicForUser() {
      if (!live) throw new EmbeddedWalletError('locked', 'the wallet is locked');
      return live.mnemonic;
    },

    async request({ method, params } = {}) {
      try {
        if (typeof method !== 'string') throw new EmbeddedWalletError('invalid_params', 'method must be a string');
        const isWrite = TRANSACTION_METHODS.includes(method) || IDENTITY_WRITES.includes(method);
        if (transport?.held && isWrite) throw new EmbeddedWalletError('held_for_review', HELD_MESSAGE);
        const writable = Boolean(transport) && !transport.held && WRITES.includes(method) && (!transport.devnetNative || method === 'sendTransaction');
        if (!writable && isWrite) {
          if (transport) throw new EmbeddedWalletError('unsupported', `${method} is not supported by the embedded wallet`);
          throw new EmbeddedWalletError(
            transactionTransport ? 'unsupported' : 'not_configured',
            `${method} is not available in the embedded wallet: the Demos SDK sends it through its own network client, so a loopback-only path is not proven. Use the Demos wallet extension.`,
          );
        }
        if (!live) throw new EmbeddedWalletError('locked', 'the wallet is locked');
        if(method === 'readNativeTransfer' && transport?.devnetNative) {
          if(!Array.isArray(params) || params.length !== 1 || !HASH.test(params[0]?.hash ?? '')) throw new EmbeddedWalletError('invalid_params','readNativeTransfer expects the retained public native hash');
          const r=(bindingRelay ? await bindingRelay({ phase:'readback',address:live.address,hash:params[0].hash },null) : await fetch(transport.bindingUrl,{ method:'POST',headers:{ 'content-type':'application/json' },credentials:'same-origin',body:JSON.stringify({ phase:'readback',address:live.address,hash:params[0].hash }) }));
          const result=await r.json(); if(!r.ok)throw new EmbeddedWalletError(result.error ?? 'readback_unavailable','native readback is unavailable; no resend is allowed');
          return ok(result);
        }
        if (writable) return ok(await exclusive(() => write(method, params)));
        if (method === 'connect') return ok(live.address);
        if (method === 'sign') return ok(await sign(params));
        throw new EmbeddedWalletError('unsupported', `${method} is not supported by the embedded wallet`);
      } catch (error) {
        const envelope = closedEnvelope(error);
        recordCause?.(envelope, error);
        return envelope;
      }
    },

    lock() {
      discard();
    },

    isLocked() {
      return live === null;
    },
  };
}

function combiningGuard() {
// Begin generated combining guard
// Unicode 17.0. Generated by scripts/combining-marks.mjs.
const ranges = [
  [1, "c0-c5 c7-cf d1-d6 d9-dd e0-e5 e7-ef f1-f6 f9-fd ff-10f 112-125 128-130 134-137 139-13e 143-148"],
  [1, "14c-151 154-165 168-17e 1a0-1a1 1af-1b0 1cd-1d4 1e2-1e3 1e6-1eb 1ee-1f0 1f4-1f5 1f8-1f9 1fc-21b"],
  [1, "21e-21f 226-229 22e-22f 232-233 385-386 388-38a 38c 38e-38f 3aa-3af 3ca-3ce 3d3-3d4 400-401 403"],
  [1, "407 40c-40e 419 439 450-451 453 457 45c-45e 476-477 4c1-4c2 4d0-4d3 4d6-4d7 4da-4df 4e2-4e7"],
  [1, "4ea-4f5 4f8-4f9 622-626 6c0 6c2 6d3 929 931 934 958-95f 9dc-9dd 9df a33 a36 a59-a5b a5e b5c-b5d"],
  [1, "c48 dda ddd f76 f78 1e00-1e07 1e0a-1e13 1e18-1e1b 1e1e-1e2d 1e30-1e37 1e3a-1e4b 1e54-1e5b"],
  [1, "1e5e-1e63 1e6a-1e77 1e7c-1e99 1e9b 1ea0-1ea3 1eb8-1ebd 1ec8-1ecf 1ee4-1ee7 1ef2-1ef9 1f00-1f01"],
  [1, "1f08-1f09 1f10-1f11 1f18-1f19 1f20-1f21 1f28-1f29 1f30-1f31 1f38-1f39 1f40-1f41 1f48-1f49"],
  [1, "1f50-1f51 1f59 1f60-1f61 1f68-1f69 1f70-1f7d 1fb0-1fb1 1fb3 1fb6 1fb8-1fbc 1fc1 1fc3 1fc6"],
  [1, "1fc8-1fd1 1fd6 1fd8-1fdb 1fdd-1fe1 1fe4-1fe6 1fe8-1fee 1ff3 1ff6 1ff8-1ffc 212b 219a-219b 21ae"],
  [1, "21cd-21cf 2204 2209 220c 2224 2226 2241 2244 2247 2249 2260 2262 226d-2271 2274-2275 2278-2279"],
  [1, "2280-2281 2284-2285 2288-2289 22ac-22af 22e0-22e3 22ea-22ed 2adc 304c 304e 3050 3052 3054 3056"],
  [1, "3058 305a 305c 305e 3060 3062 3065 3067 3069 3070-3071 3073-3074 3076-3077 3079-307a 307c-307d"],
  [1, "3094 309e 30ac 30ae 30b0 30b2 30b4 30b6 30b8 30ba 30bc 30be 30c0 30c2 30c5 30c7 30c9 30d0-30d1"],
  [1, "30d3-30d4 30d6-30d7 30d9-30da 30dc-30dd 30f4 30f7-30fa 30fe fb1d fb1f fb2a-fb2b fb2e-fb36"],
  [1, "fb38-fb3c fb3e fb40-fb41 fb43-fb44 fb46-fb4e 105c9 105e4 1109a 1109c 110ab 1d15e-1d15f"],
  [1, "1d1bb-1d1bc"],
  [2, "1d5-1dc 1de-1e1 1ec-1ed 1fa-1fb 22a-22d 230-231 390 3b0 1e08-1e09 1e14-1e17 1e1c-1e1d 1e2e-1e2f"],
  [2, "1e38-1e39 1e4c-1e53 1e5c-1e5d 1e64-1e69 1e78-1e7b 1ea4-1eb7 1ebe-1ec7 1ed0-1ee3 1ee8-1ef1"],
  [2, "1f02-1f07 1f0a-1f0f 1f12-1f15 1f1a-1f1d 1f22-1f27 1f2a-1f2f 1f32-1f37 1f3a-1f3f 1f42-1f45"],
  [2, "1f4a-1f4d 1f52-1f57 1f5b 1f5d 1f5f 1f62-1f67 1f6a-1f6f 1f80-1f81 1f88-1f89 1f90-1f91 1f98-1f99"],
  [2, "1fa0-1fa1 1fa8-1fa9 1fb2 1fb4 1fb7 1fc2 1fc4 1fc7 1fd2-1fd3 1fd7 1fe2-1fe3 1fe7 1ff2 1ff4 1ff7"],
  [2, "fb2c-fb2d 1d160-1d164 1d1bd-1d1c0"],
  [-1, "300-343 345-34e 350-36f 483-487 591-5bd 5bf 5c1-5c2 5c4-5c5 5c7 610-61a 64b-65f 670 6d6-6dc"],
  [-1, "6df-6e4 6e7-6e8 6ea-6ed 711 730-74a 7eb-7f3 7fd 816-819 81b-823 825-827 829-82d 859-85b 897-89f"],
  [-1, "8ca-8e1 8e3-8ff 93c 94d 951-954 9bc 9cd 9fe a3c a4d abc acd b3c b4d bcd c3c c4d c55-c56 cbc ccd"],
  [-1, "d3b-d3c d4d dca e38-e3a e48-e4b eb8-eba ec8-ecb f18-f19 f35 f37 f39 f71-f72 f74 f7a-f7d f80"],
  [-1, "f82-f84 f86-f87 fc6 1037 1039-103a 108d 135d-135f 1714-1715 1734 17d2 17dd 18a9 1939-193b"],
  [-1, "1a17-1a18 1a60 1a75-1a7c 1a7f 1ab0-1abd 1abf-1add 1ae0-1aeb 1b34 1b44 1b6b-1b73 1baa-1bab 1be6"],
  [-1, "1bf2-1bf3 1c37 1cd0-1cd2 1cd4-1ce0 1ce2-1ce8 1ced 1cf4 1cf8-1cf9 1dc0-1dff 20d0-20dc 20e1"],
  [-1, "20e5-20f0 2cef-2cf1 2d7f 2de0-2dff 302a-302f 3099-309a a66f a674-a67d a69e-a69f a6f0-a6f1 a806"],
  [-1, "a82c a8c4 a8e0-a8f1 a92b-a92d a953 a9b3 a9c0 aab0 aab2-aab4 aab7-aab8 aabe-aabf aac1 aaf6 abed"],
  [-1, "fb1e fe20-fe2f 101fd 102e0 10376-1037a 10a0d 10a0f 10a38-10a3a 10a3f 10ae5-10ae6 10d24-10d27"],
  [-1, "10d69-10d6d 10eab-10eac 10efa-10efb 10efd-10eff 10f46-10f50 10f82-10f85 11046 11070 1107f"],
  [-1, "110b9-110ba 11100-11102 11133-11134 11173 111c0 111ca 11235-11236 112e9-112ea 1133b-1133c 1134d"],
  [-1, "11366-1136c 11370-11374 113ce-113d0 11442 11446 1145e 114c2-114c3 115bf-115c0 1163f 116b6-116b7"],
  [-1, "1172b 11839-1183a 1193d-1193e 11943 119e0 11a34 11a47 11a99 11c3f 11d42 11d44-11d45 11d97"],
  [-1, "11f41-11f42 1612f 16af0-16af4 16b30-16b36 16ff0-16ff1 1bc9e 1d165-1d169 1d16d-1d172 1d17b-1d182"],
  [-1, "1d185-1d18b 1d1aa-1d1ad 1d242-1d244 1e000-1e006 1e008-1e018 1e01b-1e021 1e023-1e024 1e026-1e02a"],
  [-1, "1e08f 1e130-1e136 1e2ae 1e2ec-1e2ef 1e4ec-1e4ef 1e5ee-1e5ef 1e6e3 1e6e6 1e6ee-1e6ef 1e6f5"],
  [-1, "1e8d0-1e8d6 1e944-1e94a"],
  [-2, "344 f73 f75 f81"],
  [31, "378-379 380-383 38b 38d 3a2 530 557-558 58b-58c 590 5c8-5cf 5eb-5ee 5f5-5ff 70e 74b-74c 7b2-7bf"],
  [31, "7fb-7fc 82e-82f 83f 85c-85d 85f 86b-86f 892-896 984 98d-98e 991-992 9a9 9b1 9b3-9b5 9ba-9bb"],
  [31, "9c5-9c6 9c9-9ca 9cf-9d6 9d8-9db 9de 9e4-9e5 9ff-a00 a04 a0b-a0e a11-a12 a29 a31 a34 a37 a3a-a3b"],
  [31, "a3d a43-a46 a49-a4a a4e-a50 a52-a58 a5d a5f-a65 a77-a80 a84 a8e a92 aa9 ab1 ab4 aba-abb ac6 aca"],
  [31, "ace-acf ad1-adf ae4-ae5 af2-af8 b00 b04 b0d-b0e b11-b12 b29 b31 b34 b3a-b3b b45-b46 b49-b4a"],
  [31, "b4e-b54 b58-b5b b5e b64-b65 b78-b81 b84 b8b-b8d b91 b96-b98 b9b b9d ba0-ba2 ba5-ba7 bab-bad"],
  [31, "bba-bbd bc3-bc5 bc9 bce-bcf bd1-bd6 bd8-be5 bfb-bff c0d c11 c29 c3a-c3b c45 c49 c4e-c54 c57 c5b"],
  [31, "c5e-c5f c64-c65 c70-c76 c8d c91 ca9 cb4 cba-cbb cc5 cc9 cce-cd4 cd7-cdb cdf ce4-ce5 cf0 cf4-cff"],
  [31, "d0d d11 d45 d49 d50-d53 d64-d65 d80 d84 d97-d99 db2 dbc dbe-dbf dc7-dc9 dcb-dce dd5 dd7 de0-de5"],
  [31, "df0-df1 df5-e00 e3b-e3e e5c-e80 e83 e85 e8b ea4 ea6 ebe-ebf ec5 ec7 ecf eda-edb ee0-eff f48"],
  [31, "f6d-f70 f98 fbd fcd fdb-fff 10c6 10c8-10cc 10ce-10cf 1249 124e-124f 1257 1259 125e-125f 1289"],
  [31, "128e-128f 12b1 12b6-12b7 12bf 12c1 12c6-12c7 12d7 1311 1316-1317 135b-135c 137d-137f 139a-139f"],
  [31, "13f6-13f7 13fe-13ff 169d-169f 16f9-16ff 1716-171e 1737-173f 1754-175f 176d 1771 1774-177f"],
  [31, "17de-17df 17ea-17ef 17fa-17ff 181a-181f 1879-187f 18ab-18af 18f6-18ff 191f 192c-192f 193c-193f"],
  [31, "1941-1943 196e-196f 1975-197f 19ac-19af 19ca-19cf 19db-19dd 1a1c-1a1d 1a5f 1a7d-1a7e 1a8a-1a8f"],
  [31, "1a9a-1a9f 1aae-1aaf 1ade-1adf 1aec-1aff 1b4d 1bf4-1bfb 1c38-1c3a 1c4a-1c4c 1c8b-1c8f 1cbb-1cbc"],
  [31, "1cc8-1ccf 1cfb-1cff 1f16-1f17 1f1e-1f1f 1f46-1f47 1f4e-1f4f 1f58 1f5a 1f5c 1f5e 1f7e-1f7f 1fb5"],
  [31, "1fc5 1fd4-1fd5 1fdc 1ff0-1ff1 1ff5 1fff 2065 2072-2073 208f 209d-209f 20c2-20cf 20f1-20ff"],
  [31, "218c-218f 242a-243f 244b-245f 2b74-2b75 2cf4-2cf8 2d26 2d28-2d2c 2d2e-2d2f 2d68-2d6e 2d71-2d7e"],
  [31, "2d97-2d9f 2da7 2daf 2db7 2dbf 2dc7 2dcf 2dd7 2ddf 2e5e-2e7f 2e9a 2ef4-2eff 2fd6-2fef 3040"],
  [31, "3097-3098 3100-3104 3130 318f 31e6-31ee 321f a48d-a48f a4c7-a4cf a62c-a63f a6f8-a6ff a7dd-a7f0"],
  [31, "a82d-a82f a83a-a83f a878-a87f a8c6-a8cd a8da-a8df a954-a95e a97d-a97f a9ce a9da-a9dd a9ff"],
  [31, "aa37-aa3f aa4e-aa4f aa5a-aa5b aac3-aada aaf7-ab00 ab07-ab08 ab0f-ab10 ab17-ab1f ab27 ab2f"],
  [31, "ab6c-ab6f abee-abef abfa-abff d7a4-d7af d7c7-d7ca d7fc-d7ff fa6e-fa6f fada-faff fb07-fb12"],
  [31, "fb18-fb1c fb37 fb3d fb3f fb42 fb45 fdd0-fdef fe1a-fe1f fe53 fe67 fe6c-fe6f fe75 fefd-fefe ff00"],
  [31, "ffbf-ffc1 ffc8-ffc9 ffd0-ffd1 ffd8-ffd9 ffdd-ffdf ffe7 ffef-fff8 fffe-ffff 1000c 10027 1003b"],
  [31, "1003e 1004e-1004f 1005e-1007f 100fb-100ff 10103-10106 10134-10136 1018f 1019d-1019f 101a1-101cf"],
  [31, "101fe-1027f 1029d-1029f 102d1-102df 102fc-102ff 10324-1032c 1034b-1034f 1037b-1037f 1039e"],
  [31, "103c4-103c7 103d6-103ff 1049e-1049f 104aa-104af 104d4-104d7 104fc-104ff 10528-1052f 10564-1056e"],
  [31, "1057b 1058b 10593 10596 105a2 105b2 105ba 105bd-105bf 105f4-105ff 10737-1073f 10756-1075f"],
  [31, "10768-1077f 10786 107b1 107bb-107ff 10806-10807 10809 10836 10839-1083b 1083d-1083e 10856"],
  [31, "1089f-108a6 108b0-108df 108f3 108f6-108fa 1091c-1091e 1093a-1093e 1095a-1097f 109b8-109bb"],
  [31, "109d0-109d1 10a04 10a07-10a0b 10a14 10a18 10a36-10a37 10a3b-10a3e 10a49-10a4f 10a59-10a5f"],
  [31, "10aa0-10abf 10ae7-10aea 10af7-10aff 10b36-10b38 10b56-10b57 10b73-10b77 10b92-10b98 10b9d-10ba8"],
  [31, "10bb0-10bff 10c49-10c7f 10cb3-10cbf 10cf3-10cf9 10d28-10d2f 10d3a-10d3f 10d66-10d68 10d86-10d8d"],
  [31, "10d90-10e5f 10e7f 10eaa 10eae-10eaf 10eb2-10ec1 10ec8-10ecf 10ed9-10ef9 10f28-10f2f 10f5a-10f6f"],
  [31, "10f8a-10faf 10fcc-10fdf 10ff7-10fff 1104e-11051 11076-1107e 110c3-110cc 110ce-110cf 110e9-110ef"],
  [31, "110fa-110ff 11135 11148-1114f 11177-1117f 111e0 111f5-111ff 11212 11242-1127f 11287 11289 1128e"],
  [31, "1129e 112aa-112af 112eb-112ef 112fa-112ff 11304 1130d-1130e 11311-11312 11329 11331 11334 1133a"],
  [31, "11345-11346 11349-1134a 1134e-1134f 11351-11356 11358-1135c 11364-11365 1136d-1136f 11375-1137f"],
  [31, "1138a 1138c-1138d 1138f 113b6 113c1 113c3-113c4 113c6 113cb 113d6 113d9-113e0 113e3-113ff 1145c"],
  [31, "11462-1147f 114c8-114cf 114da-1157f 115b6-115b7 115de-115ff 11645-1164f 1165a-1165f 1166d-1167f"],
  [31, "116ba-116bf 116ca-116cf 116e4-116ff 1171b-1171c 1172c-1172f 11747-117ff 1183c-1189f 118f3-118fe"],
  [31, "11907-11908 1190a-1190b 11914 11917 11936 11939-1193a 11947-1194f 1195a-1199f 119a8-119a9"],
  [31, "119d8-119d9 119e5-119ff 11a48-11a4f 11aa3-11aaf 11af9-11aff 11b0a-11b5f 11b68-11bbf 11be2-11bef"],
  [31, "11bfa-11bff 11c09 11c37 11c46-11c4f 11c6d-11c6f 11c90-11c91 11ca8 11cb7-11cff 11d07 11d0a"],
  [31, "11d37-11d39 11d3b 11d3e 11d48-11d4f 11d5a-11d5f 11d66 11d69 11d8f 11d92 11d99-11d9f 11daa-11daf"],
  [31, "11ddc-11ddf 11dea-11edf 11ef9-11eff 11f11 11f3b-11f3d 11f5b-11faf 11fb1-11fbf 11ff2-11ffe"],
  [31, "1239a-123ff 1246f 12475-1247f 12544-12f8f 12ff3-12fff 13456-1345f 143fb-143ff 14647-160ff"],
  [31, "1613a-167ff 16a39-16a3f 16a5f 16a6a-16a6d 16abf 16aca-16acf 16aee-16aef 16af6-16aff 16b46-16b4f"],
  [31, "16b5a 16b62 16b78-16b7c 16b90-16d3f 16d7a-16e3f 16e9b-16e9f 16eb9-16eba 16ed4-16eff 16f4b-16f4e"],
  [31, "16f88-16f8e 16fa0-16fdf 16fe5-16fef 16ff7-16fff 18cd6-18cfe 18d1f-18d7f 18df3-1afef 1aff4 1affc"],
  [31, "1afff 1b123-1b131 1b133-1b14f 1b153-1b154 1b156-1b163 1b168-1b16f 1b2fc-1bbff 1bc6b-1bc6f"],
  [31, "1bc7d-1bc7f 1bc89-1bc8f 1bc9a-1bc9b 1bca4-1cbff 1ccfd-1ccff 1ceb4-1ceb9 1ced1-1cedf 1cef1-1ceff"],
  [31, "1cf2e-1cf2f 1cf47-1cf4f 1cfc4-1cfff 1d0f6-1d0ff 1d127-1d128 1d1eb-1d1ff 1d246-1d2bf 1d2d4-1d2df"],
  [31, "1d2f4-1d2ff 1d357-1d35f 1d379-1d3ff 1d455 1d49d 1d4a0-1d4a1 1d4a3-1d4a4 1d4a7-1d4a8 1d4ad 1d4ba"],
  [31, "1d4bc 1d4c4 1d506 1d50b-1d50c 1d515 1d51d 1d53a 1d53f 1d545 1d547-1d549 1d551 1d6a6-1d6a7"],
  [31, "1d7cc-1d7cd 1da8c-1da9a 1daa0 1dab0-1deff 1df1f-1df24 1df2b-1dfff 1e007 1e019-1e01a 1e022 1e025"],
  [31, "1e02b-1e02f 1e06e-1e08e 1e090-1e0ff 1e12d-1e12f 1e13e-1e13f 1e14a-1e14d 1e150-1e28f 1e2af-1e2bf"],
  [31, "1e2fa-1e2fe 1e300-1e4cf 1e4fa-1e5cf 1e5fb-1e5fe 1e600-1e6bf 1e6df 1e6f6-1e6fd 1e700-1e7df 1e7e7"],
  [31, "1e7ec 1e7ef 1e7ff 1e8c5-1e8c6 1e8d7-1e8ff 1e94c-1e94f 1e95a-1e95d 1e960-1ec70 1ecb5-1ed00"],
  [31, "1ed3e-1edff 1ee04 1ee20 1ee23 1ee25-1ee26 1ee28 1ee33 1ee38 1ee3a 1ee3c-1ee41 1ee43-1ee46 1ee48"],
  [31, "1ee4a 1ee4c 1ee50 1ee53 1ee55-1ee56 1ee58 1ee5a 1ee5c 1ee5e 1ee60 1ee63 1ee65-1ee66 1ee6b 1ee73"],
  [31, "1ee78 1ee7d 1ee7f 1ee8a 1ee9c-1eea0 1eea4 1eeaa 1eebc-1eeef 1eef2-1efff 1f02c-1f02f 1f094-1f09f"],
  [31, "1f0af-1f0b0 1f0c0 1f0d0 1f0f6-1f0ff 1f1ae-1f1e5 1f203-1f20f 1f23c-1f23f 1f249-1f24f 1f252-1f25f"],
  [31, "1f266-1f2ff 1f6d9-1f6db 1f6ed-1f6ef 1f6fd-1f6ff 1f7da-1f7df 1f7ec-1f7ef 1f7f1-1f7ff 1f80c-1f80f"],
  [31, "1f848-1f84f 1f85a-1f85f 1f888-1f88f 1f8ae-1f8af 1f8bc-1f8bf 1f8c2-1f8cf 1f8d9-1f8ff 1fa58-1fa5f"],
  [31, "1fa6e-1fa6f 1fa7d-1fa7f 1fa8b-1fa8d 1fac7 1fac9-1facc 1fadd-1fade 1faeb-1faee 1faf9-1faff 1fb93"],
  [31, "1fbfb-1ffff 2a6e0-2a6ff 2b81e-2b81f 2ceae-2ceaf 2ebe1-2ebef 2ee5e-2f7ff 2fa1e-2ffff 3134b-3134f"],
  [31, "3347a-e0000 e0002-e001f e0080-e00ff e01f0-effff ffffe-fffff 10fffe-10ffff"],
  [3, "1f82-1f87 1f8a-1f8f 1f92-1f97 1f9a-1f9f 1fa2-1fa7 1faa-1faf"],
];

// Local guard against slow input. Negative counts extend the run, positive
// counts start a new one with the trailing non-starters of a decomposition.
const contributions = new Int8Array(0x110000);
for (const [count, group] of ranges) {
    for (const range of group.split(" ")) {
        const [start, end = start] = range.split("-").map((hex) => parseInt(hex, 16));
        // A code point unknown to the table or runtime extends the run by one.
        contributions.fill(count === 31 ? -1 : count, start, end + 1);
        if (count === 31)
            continue;
        for (let point = start; point <= end; point++) {
            if (/\p{Cn}/u.test(String.fromCodePoint(point)))
                contributions[point] = -1;
        }
    }
}
function assertCombiningMarkLimit(text) {
    let run = 0;
    for (let i = 0; i < text.length; i++) {
        const point = text.codePointAt(i);
        const count = contributions[point];
        run = count < 0 ? run - count : count;
        if (run > 30) {
            throw new Error("canonical form: more than 30 combining marks in a row at offset " + i, { code: "canonical.unicode_invalid" });
        }
        if (point > 0xffff)
            i++;
    }
}

// End generated combining guard
  return assertCombiningMarkLimit;
}
