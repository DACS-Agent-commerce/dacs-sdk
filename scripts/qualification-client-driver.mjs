import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { admitRawJson, canonicalize, sha256Hex } from "@kynesyslabs/dacs";
import { activeRig, networkIdentityRecord } from "@kynesyslabs/dacs/rig";
import { assertTp1Binding, TP1_CAPABILITIES } from "@kynesyslabs/dacs/wire";
import {
  BUYER_HOST_TRANSPORT_AUTHORITY, PAID_WRITE_FEE_CEILING_OS, PURCHASE_STATE_SCHEMA, TWO_SIDED_PURCHASE_SCHEMA, createBuyerHostInputs,
  composePurchaseChecks, createAgeSettingStore, transferClaimsKey,
  createCoordinateStore, createDelegatedPurchaseApprovalReader, createListingVerifier, createLocalPurchaseAccount, createNativeDemDeliveryCapability,
  createPaidSendAuthorizer, createProtocolPurchases, createPurchaseChallenges, createPurchaseOperations,
  createPurchaseService, createSourceDemoSellerTransport, createSqlitePurchaseStore, driveCompletedPublicPurchase,
  openBuyerEnrollment, openChildApprovalStep,
} from "@kynesyslabs/dacs-client";
import { createAuthenticatedReceiptReader } from "@kynesyslabs/dacs-client/dacs/sr2-receipts";
import { createBuyerProtocolInputs } from "@kynesyslabs/dacs-client/host/buyer-protocol-inputs";
import { parseTrustedNodePin } from "@kynesyslabs/dacs-client/host/verified-enrollment-reader";
import { createNodeTransportOwner, DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY, openKeystoreWalletSession, passContext } from "@kynesyslabs/dacs-client/node-wallet";
import { createDemosPublicChainReader } from "@kynesyslabs/dacs-client/substrate/demos";
import { TP1_DELIVERY_SOURCE_OPTIONS } from "@kynesyslabs/dacs-client/wallet/devnet-delivery-transport";
import { assertBuyerStoreReady, openDurableWalletJournal } from "@kynesyslabs/dacs-client/wallet/durable-journal";

const PASSPHRASE_CHILD_FD = 3, APPROVAL_CHILD_FD = 4, PASSPHRASE_LIMIT = 1024;
const CONFIG_LIMIT = 64 * 1024, INPUT_LIMIT = 16 * 1024, EVENT_LIMIT = 4096;
const TWO_PROCESS_RUN_TIMEOUT_MS = 1_800_000, PAID_PASS_WINDOW_MS = 10_000, PURCHASE_CHALLENGE_TTL_MS = 300_000;
// The longest a purchase with a price talk can last (preparedEnd in rfq-window.mjs). The Listing can only make it shorter.
const PRICE_TALK_MAX_MS = 7_200_000;
const GAS_FEE_OS = 1_000_000_000n;
const CLIENT_CONFIG_KEYS = ["buyerKeystorePath", "buyerAddress", "buyerPassphraseFd", "durableStoreDir",
  "chainRpcOrigin", "directoryOrigin", "publicOrigin", "listingId", "trustedNode", "buyerMandateCapOs"];
// Any two-sided mark, or terms that cannot be read, is an order this driver may not take for an ordinary one.
const OTHER_ORDER = `SELECT 1 FROM operations WHERE kind = 'purchase'
  AND CASE WHEN json_valid(terms) THEN json_type(terms, '$.protocol.partyCheck') IS NOT NULL ELSE 1 END LIMIT 1`;
const PROTOCOL_INPUT_KEYS = ["authority", "sourceCapability", "nativePaymentEvidence", "demDeliveryContext",
  "directory", "receiptFeeCeilings", "buyerMandateCapOs", "close", "nativeSellerCommitment", "buyerAccess"];
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, names) => record(value) && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
// Under a network profile only an address in its `list` counts, as for `buy`. Without one only https counts.
const origin = (value, list) => activeRig() ? activeRig()[list].includes(value)
  : typeof value === "string" && value.startsWith("https://") && new URL(value).origin === value;
const hex = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function refuse(code, cause) { throw Object.assign(new Error(code, { cause }), { code }); }
// The composition errors raised while no stop was requested. A stop that arrives during their cleanup must not report them as a clean stop.
const failedBeforeStop = new WeakSet();

function childInput(raw) {
  try {
    const input = admitRawJson(Buffer.from(raw), { maxBytes: INPUT_LIMIT });
    const { sellerOrigin, buyerPublicOrigin, pinnedIdentity, listing } = input;
    if (exact(input, ["sellerOrigin", "buyerPublicOrigin", "pinnedIdentity", "listing"]) &&
        origin(sellerOrigin) && origin(buyerPublicOrigin) && hex(pinnedIdentity) &&
        exact(listing, ["listingId", "version", "seller", "contentHash", "endpoint", "provenance"]) &&
        listing.endpoint === sellerOrigin && Number.isSafeInteger(listing.version) && listing.version > 0) return input;
  } catch (cause) { refuse("driver_input_invalid", cause); }
  refuse("driver_input_invalid");
}

function readFile(path, limit) {
  if (!lstatSync(path).isFile()) refuse("file_invalid");
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(limit + 1);
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
  } finally { closeSync(fd); }
}

const isTwoSided = input => input.terms?.protocol?.partyCheck === "two-sided";

/**
 * Reads and checks the client configuration file. `input` is the selected Listing, or absent before a price talk read one.
 * Only a two-sided purchase and a price talk need the margin. An ordinary purchase may leave it out.
 */
export function readClientConfig(path, input) {
  try {
    const config = admitRawJson(readFile(path, CONFIG_LIMIT), { maxBytes: CONFIG_LIMIT });
    const withMargin = !input || isTwoSided(input);
    if (withMargin && (!record(config) || !Number.isSafeInteger(config.paymentInclusionMarginMs) || config.paymentInclusionMarginMs <= 0 || config.paymentInclusionMarginMs >= 420_000)) {
      throw Object.assign(new Error("this network needs a measured payment inclusion margin (1 through 419999); set paymentInclusionMarginMs in the client configuration file"), { code: "payment_margin_unmeasured" });
    }
    const { buyerPassphraseFd, buyerMandateCapOs, listingId, publicOrigin } = config;
    parseTrustedNodePin(config.trustedNode);
    if (exact(config, withMargin ? [...CLIENT_CONFIG_KEYS, "paymentInclusionMarginMs"] : CLIENT_CONFIG_KEYS) && isAbsolute(config.buyerKeystorePath) && isAbsolute(config.durableStoreDir) &&
        origin(config.chainRpcOrigin, "rpcOrigins") && origin(config.directoryOrigin, "directoryOrigins") && origin(publicOrigin, "policyOrigins") && (!input || publicOrigin === input.buyerPublicOrigin) &&
        typeof listingId === "string" && listingId.length > 0 && listingId.length <= 256 && (!input || listingId === input.listing.listingId) &&
        typeof buyerPassphraseFd === "string" && /^[1-9]\d*$/.test(buyerPassphraseFd) && +buyerPassphraseFd >= 3 && +buyerPassphraseFd <= 1023 &&
        typeof buyerMandateCapOs === "string" && /^[1-9]\d*$/.test(buyerMandateCapOs)) return config;
  } catch (cause) { if (cause?.code === "payment_margin_unmeasured") throw cause; refuse("client_config_invalid", cause); }
  refuse("client_config_invalid");
}

function readPassphrase() {
  const bytes = Buffer.alloc(PASSPHRASE_LIMIT + 1);
  try {
    let count;
    if (!fstatSync(PASSPHRASE_CHILD_FD).isFile()) refuse("passphrase_fd_missing");
    try {
      count = readSync(PASSPHRASE_CHILD_FD, bytes, 0, bytes.length, 0);
    } finally { closeSync(PASSPHRASE_CHILD_FD); }
    if (!count || count > PASSPHRASE_LIMIT) refuse("passphrase_invalid");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
  } catch (cause) {
    refuse(["EBADF", "passphrase_fd_missing"].includes(cause.code) ? "passphrase_fd_missing" : "passphrase_invalid", cause);
  } finally { bytes.fill(0); }
}

function createSecret(directory, path) {
  const pending = path + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp";
  const fd = openSync(pending, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, randomBytes(32).toString("hex"));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(pending, path); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  } finally { unlinkSync(pending); }
  const parent = openSync(directory, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function obtainHandoffSecret({ directory, db }) {
  const path = join(directory, "handoff-secret");
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (db.prepare("SELECT 1 FROM operations LIMIT 1").get()) refuse("handoff_secret_missing");
    createSecret(directory, path);
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || stat.size !== 64) refuse("handoff_secret_invalid");
  const secret = readFile(path, 64).toString("utf8");
  if (!hex(secret)) refuse("handoff_secret_invalid");
  return secret;
}

function verifyHandoffSecret({ db, ops }) {
  for (const { id } of db.prepare("SELECT id FROM operations ORDER BY created_at, id LIMIT 16").all()) {
    if (!ops.getByHandoff(id, ops.handoffTokenFor(id))) refuse("handoff_secret_mismatch");
  }
}

function recordingChain(reader, feeChain) {
  const { network, pinnedIdentity, rpcOrigin, observer } = reader, log = [];
  const wrapper = { network, pinnedIdentity, rpcOrigin, observer, reads: () => log.slice() };
  Object.defineProperty(wrapper, "evidenceMode", { get: () => reader.evidenceMode, enumerable: true });
  for (const method of ["readStorageProgram", "networkIdentity", "getAddressNonce", "getAddressBalance", "getTransactionFees",
    "getTransaction", "findTransferAtNonce", "getIdentities", "observeTransfer", "observePurchaseTransfer", "observePassiveTransfer"]) {
    if (feeChain && ["getTransactionFees", "getAddressBalance", "getAddressNonce"].includes(method)) {
      wrapper[method] = feeChain[method];
    } else if (typeof reader[method] === "function") wrapper[method] = (...args) => {
      log.push({ method, args });
      return reader[method](...args);
    };
  }
  return Object.freeze(wrapper);
}

function deliveryFor(inputs, session, walletAgreement, listing) {
  const receipts = createAuthenticatedReceiptReader({ rpcUrl: walletAgreement.rpcUrl, sourceCapability: inputs.sourceCapability });
  async function readDelivery(input) {
    if (typeof input?.logicalAddress !== "string" || !input.logicalAddress || !record(input.deliveryBinding)) {
      return { status: "rejected", reason: "the delivery read scope differs" };
    }
    const answer = await receipts.read(input.logicalAddress, { expectedWriter: listing.seller, expectedArtifactKind: "Deliverable",
      expectedDeliveryBinding: input.deliveryBinding, signedProjection: input.signedProjection });
    return answer?.status === "present" ? { status: "present", artifact: answer.artifact, receipt: answer.receipt }
      : { status: answer?.status ?? "indeterminate", reason: answer?.reason };
  }
  return createNativeDemDeliveryCapability({ authority: inputs.authority, binding: session.binding, submit: async () =>
    ({ status: "rejected", reason: "the buyer publishes no seller delivery" }),
    reconcile: readDelivery, read: readDelivery, verifyReceipt: receipts.verifyReceipt });
}

function parseSavedIso(value) {
  const ms = Date.parse(value);
  return typeof value === "string" && Number.isSafeInteger(ms) && new Date(ms).toISOString() === value ? ms : null;
}

const isSavedEpoch = value => Number.isSafeInteger(value) && value > 0;

// Checks synchronously before a payment signature that no end of the purchase's saved approval has been reached. The payment was handed out
// by then, so the seven minutes that the client asks for before a handoff no longer count. The seller session's own key can end earlier;
// that holds no payment back, because a payment made in time is reported late.
function createPaymentWindowCheck({ db, now }) {
  const select = db.prepare(`SELECT o.terms, o.state, o.expires_at FROM write_coordinates w
    JOIN operations o ON o.id = w.operation_id
    WHERE w.kind = 'dem-transfer' AND w.payload_hash = ? AND o.kind = 'purchase' LIMIT 2`);
  return function assertPaymentWindowOpen(payload) {
    let rows, terms, state;
    try { rows = select.all(sha256Hex(canonicalize(payload))); } catch (cause) { refuse("approval_unreadable", cause); }
    if (rows.length !== 1) refuse("approval_unreadable");
    try { terms = JSON.parse(rows[0].terms); state = JSON.parse(rows[0].state); } catch (cause) { refuse("approval_unreadable", cause); }
    if (!record(terms) || !record(state)) refuse("approval_unreadable");
    const currentDeadline = parseSavedIso(rows[0].expires_at), originalDeadline = parseSavedIso(terms.approvalExpiresAt);
    if (currentDeadline === null || originalDeadline === null) refuse("approval_unreadable");
    const protocol = record(state.protocol) ? state.protocol : null;
    if (state.protocol !== undefined && protocol === null) refuse("approval_unreadable");
    const paymentLimits = [currentDeadline, originalDeadline];
    const snapshot = protocol?.sessionBegin?.approvalSnapshot;
    if (snapshot !== undefined) {
      if (!record(snapshot) || ![snapshot.originalDeadline, snapshot.currentDeadline, snapshot.expiresAt].every(isSavedEpoch)) {
        refuse("approval_unreadable");
      }
      paymentLimits.push(snapshot.originalDeadline, snapshot.currentDeadline);
    }
    if (protocol?.agreement !== undefined) {
      const termsDeadline = protocol.agreement?.terms?.deadline, artifactDeadline = protocol.agreement?.artifact?.terms?.deadline;
      if (!record(protocol.agreement) || !isSavedEpoch(termsDeadline) || !isSavedEpoch(artifactDeadline)) refuse("approval_unreadable");
      paymentLimits.push(termsDeadline, artifactDeadline);
    }
    const delegated = Boolean(terms.protocol?.sellerTransport?.delegation)
      || protocol?.sessionBegin !== undefined || protocol?.sessionDelegation !== undefined || protocol?.sessionCommandCapability !== undefined;
    let sessionLimit = null;
    if (delegated) {
      const limits = [protocol?.sessionBegin?.scope?.expiresAt, protocol?.sessionDelegation?.payload?.expiresAt];
      if (snapshot !== undefined) limits.push(snapshot.expiresAt);
      if (![...limits, protocol?.sessionCommandCapability?.expiresAt].every(isSavedEpoch)) refuse("approval_unreadable");
      sessionLimit = Math.min(...limits);
    }
    const time = typeof now === "function" ? now() : NaN;
    if (!isSavedEpoch(time)) refuse("approval_unreadable");
    if (time >= Math.min(...paymentLimits)) refuse("payment_window_elapsed");
    if (sessionLimit !== null && time >= sessionLimit) refuse("session_key_expired");
  };
}

function paidAdapters({ session, owner, approval, stopped, db }) {
  const authorizePaidSend = createPaidSendAuthorizer({ approval, stopped });
  const assertPaymentWindowOpen = createPaymentWindowCheck({ db, now: Date.now });
  // The purchase gives each paid write its own limit. The authorizer refuses a missing or unusable one before it asks the wallet,
  // and the pass of a permit takes the limit that permit was approved with.
  const limits = new WeakMap();
  async function permitFor(wallet, request, feeCeilingOs) {
    const permit = await authorizePaidSend(wallet, request, { feeCeilingOs });
    limits.set(permit, feeCeilingOs);
    return permit;
  }
  const authorizeForCall = (request, options) => permitFor(session.wallet, request, options?.feeCeilingOs);
  const obtainPaidWritePermit = (request, members) => permitFor(members, request, members.feeCeilingOs);
  async function refreshAuthority({ signal }) {
    signal.throwIfAborted();
    await assertTp1Binding(session.binding, owner.currentLocal());
    signal.throwIfAborted();
  }
  async function sendInPass(view, args, payment, vetCheck) {
    const feeCeilingOs = limits.get(args[1].paidApproval);
    if (feeCeilingOs === undefined) refuse("paid_write_limit_missing");
    const request = args[0];
    const synchronousChecks = payment && request?.params?.[0]?.content?.type === "native"
      ? [({ phase }) => { if (phase === "sign") assertPaymentWindowOpen(request.params[0]); }] : [];
    if (vetCheck) synchronousChecks.push(vetCheck);
    synchronousChecks.push(() => { if (stopped() !== false) refuse("writes_stopped"); });
    const fence = await owner.acquireConnectionFence();
    try {
      const pass = session.effectPass({ fence, context: passContext(), deadline: Date.now() + PAID_PASS_WINDOW_MS,
        refreshAuthority, finalStop: stopped, synchronousChecks, feeCeilingOs });
      return await session.runInEffectPass(pass, () => view.request(...args));
    } finally { fence.release(); }
  }
  const paidView = (view, payment, vetCheck) => Object.freeze({ ...view, request(...args) {
    return args[0]?.method === "sendTransaction" && args[1]?.paidApproval ? sendInPass(view, args, payment, vetCheck) : view.request(...args);
  } });
  const walletFactoryForBridge = options => paidView(session.walletFactory(options), false);
  const walletFactoryForVet = (options, guard) => paidView(session.walletFactory(options), false, guard);
  return { authorizeForCall, obtainPaidWritePermit, walletFactoryForBridge, walletFactoryForVet, refreshAuthority, walletForCall: paidView(session.wallet, true) };
}

async function dispose(closers) {
  let failure;
  for (const close of closers.splice(0).reverse()) {
    try { await close(); } catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
}

// Open read-only so SQLite does not recover side files before startCheck() inspects the store.
function savesOtherOrder(file) {
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000;");
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'operations'").get() && db.prepare(OTHER_ORDER).get());
  } finally { db.close(); }
}

/**
 * Opens the installed buyer and returns its purchase inputs and close function. Rejects invalid files or refused admission.
 * `passphrase` replaces the one read from the passed file descriptor. With `priceTalk` the buyer's access to a purchase lasts as long
 * as the purchase itself: the talk that the Listing allows and the time to finish it.
 */
export async function composeBuyer({ configPath, input, approval, stopped, twoSided, priceTalk, passphrase: given, sellerEnrollment }) {
  const config = readClientConfig(configPath, input);
  const checksBoth = isTwoSided(input);
  // Under a network profile: its mark in the purchase store and its source settings, by the same two functions as `buy`.
  const stampStore = activeRig() && (await import("../packages/dacs-client/src/util/sqlite-purchase-admission.mjs")).stampSqlitePurchaseDatabase;
  const sourceOptions = activeRig() ? (await import("./testnet-buy/buyer.mjs")).networkSourceOptions() : TP1_DELIVERY_SOURCE_OPTIONS;
  const startCheck = () => assertBuyerStoreReady(join(config.durableStoreDir, "purchases.sqlite"), join(config.durableStoreDir, "wallet.journal"));
  let recheck = checksBoth ? await startCheck() : undefined;
  let passphrase = given ?? readPassphrase();
  const closers = [], close = () => dispose(closers);
  const own = resource => { closers.push(() => resource.close()); return resource; };
  try {
    const { durableStoreDir: directory, buyerAddress, chainRpcOrigin, directoryOrigin, buyerMandateCapOs, trustedNode, paymentInclusionMarginMs } = config;
    const { listing, pinnedIdentity } = input, { listingId, version, contentHash } = listing;
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) refuse("durable_store_invalid");
    const file = join(directory, "purchases.sqlite");
    // An ordinary start opens its store as before. A saved order of another or unreadable kind still asks the start check.
    if (!checksBoth && savesOtherOrder(file)) recheck = await startCheck();
    const begin = recheck?.();
    const fresh = begin && !existsSync(file);
    let db = own(new DatabaseSync(!begin ? file : fresh ? ":memory:" : pathToFileURL(file).href + "?mode=rw"));
    const pragmas = "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;";
    db.exec(begin ? "PRAGMA synchronous=FULL;" : pragmas);
    begin?.(db);
    stampStore?.(db);
    db.exec(checksBoth ? TWO_SIDED_PURCHASE_SCHEMA : PURCHASE_STATE_SCHEMA);
    if (checksBoth
      && !db.prepare("PRAGMA table_info(operations)").all().some(column => column.name === "vet_operation_id")) {
      db.exec("ALTER TABLE operations ADD COLUMN vet_operation_id TEXT");
    }
    if (begin) db.exec("COMMIT");
    if (fresh) { db.prepare("VACUUM INTO ?").run(file); db = own(new DatabaseSync(file)); }
    if (begin) db.exec(pragmas);
    const store = createSqlitePurchaseStore(), coordinates = createCoordinateStore({ db });
    const accounts = createLocalPurchaseAccount({ db, store, wallet: buyerAddress });
    const handoffSecret = obtainHandoffSecret({ directory, db });
    const ops = createPurchaseOperations({ db, store, handoffSecret, handoffTtlMs: priceTalk ? PRICE_TALK_MAX_MS : TWO_PROCESS_RUN_TIMEOUT_MS,
      handoffEndsWithPurchase: Boolean(priceTalk) });
    verifyHandoffSecret({ db, ops });
    const path = join(directory, "wallet.journal");
    const journal = own(openDurableWalletJournal({ path, mode: existsSync(path) ? "open" : "create" }));
    const endpoint = chainRpcOrigin + "/", transportAuthority = BUYER_HOST_TRANSPORT_AUTHORITY;
    const feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
    const enrollment = sellerEnrollment ?? own(await openBuyerEnrollment({ endpoint, transportAuthority, claim: listing.seller,
      listingPin: { listingId, version, contentHash }, trustedNode }));
    const hostInputs = createBuyerHostInputs({ db, ops, selection: { listingId }, publicOrigin: config.publicOrigin,
      feeCeilingOs, stopped, approval, enrollment });
    if (hostInputs.transportAuthority !== transportAuthority) refuse("driver_input_missing");
    const owner = own(createNodeTransportOwner({ endpoint, transportAuthority }));
    const session = own(await openKeystoreWalletSession({ keystorePath: config.buyerKeystorePath, passphrase,
      expectedAddress: buyerAddress, stopped, feeCeilingOs, journal, owner, identityRecord: networkIdentityRecord(),
      // The signed Agreement binds both publication declarations from the protocol source.
      deliverySource: { ...sourceOptions,
        settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: "SettlementEvidence", phase: "pay-dem",
          phaseIndex: 2, railId: "demos-native:DEM" },
        deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: "Deliverable", phase: "deliver-storage-program", phaseIndex: 3 } },
      approve: hostInputs.approve, listings: hostInputs.listings, purchases: hostInputs.purchases,
      participantImplementations: hostInputs.participantImplementations }));
    passphrase = undefined;
    function delegatedCommandsFor(operation) {
      const endpoint = operation.state.protocol.listing?.seller?.publicEndpoint;
      if (operation.terms.seller.claim !== listing.seller || operation.terms.protocol.sellerAgent !== input.sellerOrigin ||
          endpoint !== listing.endpoint) refuse("seller_agent_changed");
      return Object.freeze({ endpoint, approval: createDelegatedPurchaseApprovalReader({ db, accountId: accounts.accountId,
        purchaseId: operation.id, binding: session.binding }) });
    }
    const inputs = await createBuyerProtocolInputs({ hostInputs, session, owner, journal, directoryOrigin, buyerMandateCapOs });
    if (typeof inputs.close === "function") own(inputs);
    const keys = Reflect.ownKeys(inputs);
    if (keys.length !== PROTOCOL_INPUT_KEYS.length || keys.some((key, index) => key !== PROTOCOL_INPUT_KEYS[index])) refuse("driver_input_missing");
    const { walletFactoryForVet, refreshAuthority, ...adapters } = paidAdapters({ session, owner, approval, stopped, db });
    const admission = { binding: session.binding, currentLocal: owner.currentLocal };
    const feeChain = recordingChain(createDemosPublicChainReader({ rpcUrl: chainRpcOrigin, network: "testnet", pinnedIdentity }));
    const chain = recordingChain(inputs.sourceCapability.chainReader(), feeChain);
    const verifier = createListingVerifier({ admission, directory: inputs.directory, chain: feeChain });
    const kind = TP1_CAPABILITIES.services.find(value => value === "fixed-text");
    if (!kind) refuse("driver_input_missing");
    const service = Object.freeze({ kind });
    const walletAgreement = { sourceCapability: inputs.sourceCapability, network: inputs.sourceCapability.pins.network,
      rpcUrl: inputs.sourceCapability.pins.endpoint, journal, walletFactory: adapters.walletFactoryForBridge,
      obtainPaidWritePermit: adapters.obtainPaidWritePermit };
    const sellerTransport = createSourceDemoSellerTransport({ authority: inputs.authority, binding: session.binding,
      sessionPolicyFor: hostInputs.sessionPolicyFor, endpointProofFor: hostInputs.endpointProofFor,
      effectBoundary: session.effectBoundary, delegatedCommandsFor });
    const nativeDemDelivery = deliveryFor(inputs, session, walletAgreement, listing);
    const common = { admission, db, ops, coordinates, store, stopped, chain, feeCeilingOs };
    let selected, controller;
    if (checksBoth) {
      const { composeBuyerTwoSided } = await import("../packages/dacs-client/src/host/two-sided-composition.mjs");
      const { createDemosChainReader } = await import("../packages/dacs-client/src/dacs/chain.mjs");
      // The public fee reader deliberately omits identity links. Keep its pinned fee methods.
      const vetChain = recordingChain(createDemosChainReader({ rpcUrl: chainRpcOrigin, network: "testnet", pinnedIdentity }), feeChain);
      // Switch-only input from the local release and buyer host. Never copy the purchase request.
      const { recipes, leaseMs, clockUncertaintyMs, maxFutureSkewMs, finalResultFrom, signing,
        evidenceChain, vetFeeCeilingOs, maxEncodedWriteBytes } = twoSided ?? {};
      controller = new AbortController();
      selected = await composeBuyerTwoSided({
        recipes, directory, leaseMs, clockUncertaintyMs, maxFutureSkewMs, finalResultFrom, signing, evidenceChain,
        db, store, ops, journal, now: Date.now, accountId: accounts.accountId, chain: vetChain, paymentChain: chain, networkName: "testnet",
        claimsKey: address => transferClaimsKey(inputs.sourceCapability.pins, address), currentProfile: session.binding.profile,
        credentialAges: createAgeSettingStore({ db, accountId: accounts.accountId }).read,
        walletAgreement, walletFactoryForVet, vetFeeCeilingOs, maxEncodedWriteBytes, delegatedCommandsFor,
        signal: controller.signal, protocolFor: () => protocolPurchases,
        // Local input only, like twoSided. The build's own switch still decides whether a talk can start.
        // The wallet of a talked price is this buyer's own session. `spend`, what the owner still allows, comes with priceTalk.
        ...(priceTalk && { priceTalk: { ...priceTalk, buyerAddress, stopped, rpcUrl: endpoint,
          wallet: { session, owner, refreshAuthority, approval, stopped, now: Date.now },
          receiptFeeCeilings: inputs.receiptFeeCeilings, buyerMandateCapOs: inputs.buyerMandateCapOs } }),
      });
      own(selected);
    }
    const protocolPurchases = createProtocolPurchases({ ...common, buyerAccess: inputs.buyerAccess,
      receiptFeeCeilings: inputs.receiptFeeCeilings, buyerMandateCapOs: inputs.buyerMandateCapOs, listingVerifier: verifier,
      service, dacsProtocol: { ...(selected && { twoSidedVet: selected.twoSidedVet }),
        ...selected?.priceTalk, walletAgreement, nativeSellerCommitment: inputs.nativeSellerCommitment,
        nativeAgreementPayment: inputs.sourceCapability, nativePaymentEvidence: inputs.nativePaymentEvidence,
        sellerTransport, demDeliveryContext: inputs.demDeliveryContext, nativeDemDelivery } });
    if (selected) {
      if (typeof protocolPurchases.vetClientFor !== "function") refuse("two_sided_replies_required");
      const catchUp = selected.startCatchUp();
      closers.push(() => { controller.abort(); catchUp.stop(); });
    }
    const challenges = createPurchaseChallenges({ db, store, origin: hostInputs.config.publicOrigin,
      purpose: hostInputs.purposes.APPROVE_PURCHASE, ttlMs: PURCHASE_CHALLENGE_TTL_MS });
    // Use the same capability test as createPurchaseService. TP-1 keeps its existing inputs.
    const purchaseChecks = selected ? selected.purchaseChecks : typeof protocolPurchases.vetStep === "function" ? composePurchaseChecks({
      db, store, ops, journal, now: Date.now, accountId: accounts.accountId, chain: feeChain, networkName: "testnet",
      claimsKey: address => transferClaimsKey(inputs.sourceCapability.pins, address), currentProfile: session.binding.profile,
      credentialAges: createAgeSettingStore({ db, accountId: accounts.accountId }).read,
    }).purchaseChecks : null;
    const purchaseService = createPurchaseService({ ...common, config: hostInputs.config, accounts, verifier, challenges,
      protocol: protocolPurchases, purposes: hostInputs.purposes, ...(checksBoth && { paymentInclusionMarginMs }),
      ...(purchaseChecks && { purchaseChecks, networkName: "testnet" }) });
    const purchase = { sellerOrigin: input.sellerOrigin, purchaseService, protocolPurchases, wallet: adapters.walletForCall,
      chain, listing, accountId: accounts.accountId, handoffTokenFor: ops.handoffTokenFor, authorizePaidSend: adapters.authorizeForCall };
    return { purchase, feeChain, session, owner, journal, ...adapters, ...(priceTalk && { verifier, db, ops }), close };
  } catch (error) {
    if (!stopped()) failedBeforeStop.add(error);
    await close().catch(() => {});
    throw error;
  }
}

/** Returns the confirmed gas and component fees in OS, or null for incomplete or ambiguous evidence. */
export function transactionFeeTotalOs(answer, hash, { expectedTotalOs } = {}) {
  if (typeof answer?.hash !== "string" || typeof hash !== "string" || answer.hash.toLowerCase() !== hash.toLowerCase()) return null;
  let total = GAS_FEE_OS, numeric = false;
  for (const name of ["network_fee", "rpc_fee", "additional_fee"]) {
    const value = answer.content?.transaction_fee?.[name];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)) numeric = true;
    else if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
    total += BigInt(value);
  }
  return numeric && total !== expectedTotalOs ? null : total.toString();
}

function emit(line) {
  const json = JSON.stringify(line);
  if (Buffer.byteLength(json) >= EVENT_LIMIT) refuse("driver_output_invalid");
  process.stdout.write(json + "\n");
}

async function report({ jobId, transcript: { agreementCreateTxHash, paymentTxHash } }, chain) {
  const expectedTotalOs = await chain.getTransactionFees().catch(() => null);
  for (const [kind, hash] of [["agreement-create", agreementCreateTxHash], ["payment", paymentTxHash]]) {
    const answer = await chain.getTransaction(hash).catch(() => null);
    emit({ event: "paid-write", kind, hash, feeTotalOs: transactionFeeTotalOs(answer, hash, { expectedTotalOs }) });
  }
  emit({ outcome: "deliverable-verified", jobId, agreementCreateTxHash, paymentTxHash });
}

async function main() {
  const input = childInput(process.argv[3]);
  let flag = false, operationId = null, step, buyer, error;
  const stopped = () => flag, stop = () => { flag = true; };
  process.on("SIGTERM", stop).on("SIGINT", stop);
  try {
    step = openChildApprovalStep({ fd: APPROVAL_CHILD_FD, stopped });
    buyer = await composeBuyer({ configPath: process.argv[2], input, approval: step.approval, stopped });
    const { purchase, feeChain } = buyer, service = purchase.purchaseService;
    purchase.purchaseService = Object.freeze({ ...service, async prepare(...args) {
      const result = await service.prepare(...args);
      const id = result.operation.id;
      if (operationId === null) emit({ event: "operation", operationId: operationId = id });
      else if (id !== operationId) refuse("operation_id_changed");
      return result;
    } });
    if (Object.keys(purchase).length !== 9 || Object.values(purchase).some(value => value == null)) refuse("driver_input_missing");
    const completed = await driveCompletedPublicPurchase(purchase);
    await report(completed, feeChain);
  } catch (cause) {
    if (flag && !failedBeforeStop.has(cause)) emit({ event: "stopped", operationId });
    else error = cause;
  } finally {
    try { await dispose([() => step?.close(), () => buyer?.close()]); } catch (cause) { error ??= cause; }
    process.off("SIGTERM", stop).off("SIGINT", stop);
  }
  if (error) throw error;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main().catch(error => {
  const name = error.code ?? error.message;
  const code = /^[a-z][a-z0-9_]{0,80}$/.test(name) ? name : "driver_failed";
  process.stderr.write((code === "previous_purchase_open" || code === "payment_margin_unmeasured" ? error.message : code) + "\n");
  emit({ event: "error", code });
  // Something in the installed libraries can set process.exitCode back to 0 after this point, so the code is set as the process exits.
  process.once("exit", () => { process.exitCode = code === "driver_input_invalid" ? 2 : 1; });
});
