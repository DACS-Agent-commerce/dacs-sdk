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
function anchorJson(value, depth = 0, ancestors = new Set()) {
  const invalid = () => { throw new EmbeddedWalletError('invalid_params', 'the anchor must be bounded plain canonical JSON'); };
  const string = (v, normalize) => {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v)) invalid();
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
    result = `[${value.map((v) => anchorJson(v, depth + 1, ancestors)).join(',')}]`;
  } else {
    result = `{${keys.sort().map((k) => `${string(k, false)}:${anchorJson(value[k], depth + 1, ancestors)}`).join(',')}}`;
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
// storage submission share this one definition; the seller package's storage-write-recovery.mjs holds the same text.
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
  if(r.artifactKind==='FinalityCommitmentRecord' && (data.finalityCommitmentVersion!=='1' || data.jobId!==r.jobId || data.pattern!=='fixed-price')) return false;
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

async function devnetAgreementAnchorPlan(request, address, transport, relayOrigin = globalThis.location?.origin) {
  const url = new URL(transport.rpcUrl);
  // Use the existing relay that converts retryable SDK HTTP failures to 500.
  // A direct/public RPC URL is not an authorized route for this offline kind.
  if (url.origin !== relayOrigin || url.pathname !== '/portal/api/devnet-native-wallet-rpc') {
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
  // Demo transport admission: the four demo artifact kinds (as before this
  // lane) plus exactly one new shape, the seller's demo-kind delivery
  // SettlementEvidence, only when the demo publication declares it. Every
  // other request keeps its pre-existing routing below.
  const generic=transport.devnetDemo && (DEVNET_DEMO_ARTIFACT_TYPES.includes(r.artifactKind)
    || (r.artifactKind==='SettlementEvidence' && r.kind===DEVNET_DEMO_STORAGE_KIND && transport.demoArtifactPublication.artifactKinds.includes('SettlementEvidence')));
  const expectedKind=generic ? DEVNET_DEMO_STORAGE_KIND : r.artifactKind==='SettlementEvidence' ? DEVNET_SETTLEMENT_STORAGE_KIND : r.artifactKind==='Deliverable' ? DEVNET_DELIVERY_STORAGE_KIND : DEVNET_AGREEMENT_STORAGE_KIND;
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
  if (!(await normativeAgreementMatches(r, op.data) || (transport.devnetSettlement && await normativeSettlementMatches(r,op.data)) || nativeDeliverableMatches(r,op.data,op.metadata,transport) || await devnetDemoArtifactMatches(r,op.data,op.metadata,transport))) throw new EmbeddedWalletError('invalid_params', 'explicit Agreement/SettlementEvidence/demo artifact kind, bindings or original bytes differ');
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
const isSourceCreate = (tx, transport) => transport.devnetAgreement && (tx?.kind===DEVNET_AGREEMENT_STORAGE_KIND || (transport.devnetSettlement && tx?.kind===DEVNET_SETTLEMENT_STORAGE_KIND)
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

async function createProjection({ transaction, address, binding, fee, chainNonce, transport, relayOrigin }) {
  const plan = await (transport.devnetAgreement ? devnetAgreementAnchorPlan : storageAnchorPlan)(transaction, address, transport, relayOrigin);
  if (chainNonce !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the wallet nonce differs from the approved CREATE coordinate');
  const debit = nativeDebit({ amountOs: plan.storageFeeOs }, fee);
  if (!debit) throw new EmbeddedWalletError('unsupported', 'the anchor fees cannot be shown exactly before signing');
  if (transport.devnetAgreement && !sourceBindingMatches(binding, transport)) throw new EmbeddedWalletError('network_binding_required', 'fresh binding differs from signed source terms');
  const op = plan.transaction.content.data[1];
  return { tx: plan.transaction, nonceSource: 'anchor-plan-plus-chain', operationEdits: (sender, edit) => [edit('balance', 'remove', sender, Number(plan.storageFeeOs / OS_PER_DEM)),
    { type: 'storageProgram', target: op.storageAddress, isRollback: false, txhash: plan.transaction.hash, context: { operation: 'CREATE_STORAGE_PROGRAM', sender, data: { variables: op, metadata: op.metadata || null } } }],
    purpose: `Create immutable ${plan.artifactKind} for job ${plan.jobId}. Total debit ${formatDem(debit.totalOs)} DEM (${transport.devnetAgreement ? 'explicit independently supplied source pin; single node, finality not established' : 'SIMULATED fixture; no real consensus'}).`,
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
export async function projectPaidWrite({ request, transaction, address, binding, fee, postFork, chainNonce, transactionTransport, relayOrigin, referenceBlock, scopedPaidWrite = false }) {
  const transport = readTransport(transactionTransport, relayOrigin);
  if (!transport || transport.held) throw new EmbeddedWalletError('not_configured', 'paid writes need a configured write transport');
  if (postFork !== undefined && postFork !== true) throw new EmbeddedWalletError(OS_DENOMINATION_REQUIRED, 'the node does not report the OS denomination fork as active; nothing was signed');
  if (request?.method !== 'sendTransaction' || !Array.isArray(request.params) || request.params.length !== 1 || request.params[0] !== transaction) throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [transaction]');
  const create = transaction?.kind === DACS_STORAGE_ANCHOR_KIND || isSourceCreate(transaction, transport);
  const { tx, nonceSource, operationEdits, purpose, content } = await (create ? createProjection : nativeProjection)({ transaction, address, binding, fee, chainNonce, transport, relayOrigin });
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
export function createSdkWalletSession({ DemosCtor, IdentitiesCtor, approve, isDacsProof, paidApprovalCheck, transactionTransport, validateMnemonic, anchorJournal, relayOrigin, bindingRelay, stamp = () => Date.now(), recordCause, stopped } = {}) {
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
    let networkFence=null, lease=null;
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
      // The lease names its transfer and the digest of its exact payload, so
      // the operator's source refuses it, before anything is signed, if a
      // payment with its terms was cancelled meanwhile, and holds the lease to
      // it. A payload without its own time names none: Demos.sign would stamp
      // a new one.
      const prepared=Number.isSafeInteger(tx.content.timestamp) && tx.content.timestamp > 0;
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
    // SDK sign of the exact server payload with its exact nonce; the SDK fills
    // from/from_ed25519_address, gcr_edits and the node-reported fee.
    let signed;
    try {
      signed = await demos.sign(structuredClone(tx), { nonce: plan.nonce, finalContent: (content) => { assertCanonicalOsSignedContent(content); return approvedDebit(nativeFinalDebit(content, plan, debit, address, true)); } });
    } catch (error) {
      stillCurrent(started);
      throw signFailure(error, 'the Demos SDK could not sign this transaction; nothing was sent');
    }
    stillCurrent(started);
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
    const plan = await (transport.devnetAgreement ? devnetAgreementAnchorPlan : storageAnchorPlan)(request,address,transport,relayOrigin);
    let binding,lease;
    const sourcePhase=async(body)=>{const auth=['bind','signature'].includes(body.phase)?await sourceAuthHeaders(demos,address,stamp):null;if(auth)stillCurrent(started);
      const r=(bindingRelay ? await bindingRelay({ address,...body },auth) : await fetch(transport.bindingUrl,{method:'POST',headers:{'content-type':'application/json',...auth},body:JSON.stringify({...body,address}),credentials:'same-origin',redirect:'error'}));const v=await r.json();if(!r.ok || v.error){if(v.error==null)throw new EmbeddedWalletError('network_binding_required','fresh source network binding is unavailable',{cause:r.cause});throw sourceRefusal(v.error,'fresh source network binding is unavailable',r.cause);}return v;};
    if(transport.devnetAgreement){const bound=await sourcePhase({phase:'bind'});if(bound.pending)throw new EmbeddedWalletError('outcome_unknown','an issued source transaction requires readback, never resend');binding=bound.binding;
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
      // The live nonce was compared with the planned one above.
      const { callback } = await projectPaidWrite({ request: { method: 'sendTransaction', params: [request] }, transaction: request, address, binding, fee, postFork, chainNonce: plan.nonce, transactionTransport, relayOrigin, scopedPaidWrite: Boolean(paidApprovalCheck) });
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
      if(transport.devnetAgreement){lease=await sourcePhase({phase:'signature',binding});binding=lease.binding;}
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
    if (!journal || (method === 'sendTransaction' && [DACS_STORAGE_ANCHOR_KIND,DEVNET_AGREEMENT_STORAGE_KIND,DEVNET_SETTLEMENT_STORAGE_KIND,DEVNET_DELIVERY_STORAGE_KIND,DEVNET_DEMO_STORAGE_KIND].includes(params?.[0]?.kind))) return run();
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
            `${method} is not available in the embedded wallet: Demos SDK 4.0.16 sends it through its own network client, so a loopback-only path is not proven. Use the Demos wallet extension.`,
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
