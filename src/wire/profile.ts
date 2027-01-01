// Testnet profile TP-1 and the network identity gate in front of every wire
// signature.
//
// The approved immutable Demos testnet identity record pins the chain node2
// serves; the earlier testnet identity record is no longer approved.
// Approval is held in SDK source (./approval.ts) and never taken from the
// caller. No network label, fixture constant or value observed from an RPC can
// stand in for it.
import {
  isKnownProfile as knownModuleProfile, isModuleVersions, isRecordWrites, PHASE1_MODULE_VERSIONS, PHASE1_POLICY,
  PHASE1_PROFILE_REVISION, PHASE1_RECORD_WRITES, PROFILE_KEYS, revisionsOf, versionReason,
  type ModuleVersions, type Profile, type RecordWrites,
} from "../ingress/v1/profile/policy.js";
import { activeRig } from "../internal/rig-context.js";
import { canonicalize } from "../canonical/jcs.js";
import { sha256Hex } from "../canonical/hash.js";
import { isCanonicalJobId } from "../negotiate/jobId.js";
import { TP1_APPROVED_IDENTITY_RECORD_DIGESTS, TP1_REFUSED_CHAIN_IDENTITIES } from "./approval.js";
import { canonicalNodeEndpoint, TP1_APPROVED_CHAIN_IDENTITY } from "./node-endpoint.js";
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_V1 } from "./routes.js";
import { assertNewText } from "../canonical/combining.js";
import { fail, hasKeys, HASH, isClaim, isRecord, ownedArtifact, ownedConfig, ownedFields, ownedOrNothing, sameCanonical, uncurry } from "./validate.js";
import { deepFreeze } from "../internal/deepFreeze.js";

import { phaseOneWire } from "./revision.js";

const publicKeys = Object.freeze(["id", "revision", "base", "chainIdentity", "pinVersion"] as const);
const ORDINARY_PROFILE_REVISIONS: readonly string[] = Object.freeze(["TP-1"]);
const UNREADABLE_ORDER_KIND = "saved order profile kind cannot be determined";
const INVALID_ORDINARY_ORDER = "saved ordinary order profile is invalid or does not match this chain";
export const TP1_PROFILE_ID = "dacs-testnet-tp1";
/** The profile revision. Each later revision (TP-1.1, ...) is a new value with its own base. */
export const TP1_PROFILE_REVISION = phaseOneWire ? PHASE1_PROFILE_REVISION : "TP-1";
/** The profile revisions this SDK defines. A received revision is compared exactly: any other value is unknown. */
export const TP1_PROFILE_REVISIONS: readonly string[] = phaseOneWire ? revisionsOf(PHASE1_POLICY) : Object.freeze(["TP-1"]);
/** DACS-Standard `next` d45c0a2: TP-1's proposed reference revision and the SDK's vector pin. */
export const TP1_BASE_REVISION = "d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20";
export const TP1_DECLARATION = "experimental testnet implementation; not a conformant live DACS profile";

/** The fixed-price capabilities of a TP-1 seller. */
export const TP1_CAPABILITIES = deepFreeze({
  capability: "FP-DEM",
  negotiation: ["negotiate-fixed-price"],
  rails: ["pay-dem"],
  identityScheme: "did:demos:agent",
  delivery: { channel: "demos-storage", address: "dacs4:deliverable:{jobId}" },
  services: ["fixed-text", "pure-synchronous-text-module"],
  output: {
    envelope: "dacs-chatgpt-plugin/devnet-purchased-report",
    reportVersion: "1",
    mediaType: "text/plain; charset=utf-8",
    maxCharacters: 16384,
    synchronous: true,
  },
  buyerRequestInput: false,
});

/** A TP-1 seller offering a price range on the same rail and services. */
export const TP1_RFQ_CAPABILITIES = deepFreeze({
  ...TP1_CAPABILITIES,
  capability: "RFQ-DEM",
  negotiation: ["negotiate-rfq"],
});

export const TP1_IDENTITY_RECORD_FORMAT = "dacs-testnet-identity-record/v1";

/**
 * SHA-256 of canonical identity records approved for TP-1 (./approval.ts).
 * The approved record includes its source kind and fallback documentation.
 * bindTp1Profile reads this list itself: a caller cannot supply or extend it.
 */
export { TP1_APPROVED_IDENTITY_RECORD_DIGESTS, TP1_REFUSED_CHAIN_IDENTITIES };

/**
 * Simulated-fixture chain identities that must never be used as a live pin.
 * The buyer plugins' DACS_STORAGE_ANCHOR_CHAIN_IDENTITY is SHA-256 of this
 * fixture string; it is derived here to refuse it.
 */
export const TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES: readonly string[] = Object.freeze([
  sha256Hex("dacs-chatgpt-plugin/demos-sr2-sdk-wire-fixture/v1"),
]);

/** SDK representation of the approved record; actor-local fields are excluded. */
export const TP1_APPROVED_IDENTITY_RECORD = deepFreeze({
  format: "dacs-testnet-identity-record/v1",
  recordId: "dacs-demos-testnet-identity/2026-10-21",
  network: "demos-testnet",
  chainIdentity: TP1_APPROVED_CHAIN_IDENTITY,
  pinVersion: "dacs-demos-testnet-identity/2026-10-21",
  provenance: {
    approvedBy: "the owner",
    approvedAt: "2026-10-20",
    source: "Approved Demos testnet identity record (2026-10-20)",
    sourceKind: "confirmed-block-one-predecessor",
    documentation: "Demos testnet nodes refuse a numeric block 0 (`getBlockByNumber` with `blockNumber: 0` returns RPC result 400). The chain identity is block 1's `content.previousHash`, the genesis hash a string `blockNumber: \"0\"` returns, checked against the approved record `dacs-demos-testnet-identity/2026-10-21`.",
  },
} satisfies TestnetIdentityRecord);

export const TESTNET_PROFILE_TP1 = deepFreeze({
  id: TP1_PROFILE_ID,
  revision: TP1_PROFILE_REVISION,
  status: "proposed; composition qualification pending",
  declaration: TP1_DECLARATION,
  relationToStandard: "SDK declaration of the SDK's testnet release; it does not change or extend the DACS Standard",
  base: {
    repo: "DACS-Standard",
    ref: "next",
    commit: TP1_BASE_REVISION,
    status: "proposed reference revision; composition qualification pending",
  },
  // spec/PROFILE.md:43-50 at d45c0a2.
  tuple: PHASE1_MODULE_VERSIONS,
  ...(phaseOneWire ? { recordWrites: PHASE1_RECORD_WRITES } : {}),
  network: {
    scope: "Demos testnet only; the wire refuses unapproved identities before signing",
    composition: "TP-1 composition: the wire refuses unapproved identities before signing; seller Node retained effect paths: Blocked: repository package tests have not proved both signature and broadcast refusal; client Node retained effect paths: Blocked: repository package tests have not proved both signature and broadcast refusal; ChatGPT browser and stdio paths: checked outside this package by each plugin's own tests; composition qualification remains pending.",
    identityRecord: TP1_APPROVED_IDENTITY_RECORD,
    identityRecordFormat: TP1_IDENTITY_RECORD_FORMAT,
    approvedIdentityRecordDigests: TP1_APPROVED_IDENTITY_RECORD_DIGESTS,
    refusedChainIdentities: TP1_REFUSED_CHAIN_IDENTITIES,
    status: "record approved on 2026-10-20 pinned; composition qualification remains pending",
  },
  capabilities: TP1_CAPABILITIES,
  wire: { transport: DACS_SELLER_HTTP_V1, discoveryPath: DACS_SELLER_DISCOVERY_PATH },
  identityBinding: {
    tuple: ["id", "revision", "base"],
    rule: phaseOneWire
      ? "Every discovery document and signed request, response and delegation carries the profile identifier, profile revision and full base commit inside its signed bytes. New purchases require the current profile. Signed purchases keep their saved profile through late payment, the signed answer, delivery and receipts. A missing, unknown or mismatched profile is refused before any effect, with no fallback to identifier and base alone."
      : "Every discovery document and signed request, response and delegation carries the profile identifier, profile revision and full base commit inside its signed bytes. Each party requires an exact match with the tuple it selected locally and with the tuple kept for that purchase; a missing, unknown or mismatched value is refused before any effect, with no fallback to identifier and base alone.",
    status: "approved on 2026-10-15 at 21:23Z, as proposed",
  },
  claims: "did:demos:agent:<64 lowercase hex>",
});

/** the approved record, supplied by the integrator; never derived from an RPC. */
export interface TestnetIdentityRecord {
  format: typeof TP1_IDENTITY_RECORD_FORMAT;
  recordId: string;
  network: "demos-testnet";
  chainIdentity: string;
  pinVersion: string;
  provenance: {
    approvedBy: string;
    approvedAt: string;
    source: string;
    /** the approved record's fallback carries both fields; older synthetic fixtures omit both. */
    sourceKind?: "confirmed-block-one-predecessor";
    documentation?: string;
  };
}

/**
 * The profile field every signed request, response, delegation and discovery
 * document carries: the tuple (identifier, revision, base) and the approved record's pins.
 */
export interface Tp1WireProfileShape {
  id: string;
  revision: string;
  base: string;
  chainIdentity: string;
  pinVersion: string;
  modules?: ModuleVersions;
  recordWrites?: RecordWrites;
}
/** The approved literal tuple, established only by binding the SDK-approved record. */
export interface Tp1WireProfile extends Tp1WireProfileShape {
  id: typeof TP1_PROFILE_ID;
}
export const TP1_WIRE_PROFILE_KEYS = phaseOneWire ? PROFILE_KEYS : publicKeys;

/** One actor's own connection. It never travels on the wire. */
export interface LocalNetworkBinding {
  endpoint: string;
  transportAuthority: string;
  connectionId: string;
}

export interface Tp1Binding {
  readonly profile: Readonly<Tp1WireProfile>;
  readonly recordDigest: string;
  readonly local: Readonly<LocalNetworkBinding>;
  readonly localDigest: string;
  /** Digest of the independently authenticated connection and its provenance. */
  readonly authorityDigest: string;
}

/** Local verifier/orchestrator context, never obtained from a wire payload. */
export interface Tp1AuthorityScope {
  readonly local: Readonly<LocalNetworkBinding>;
  /** Exact job ID, or the discovery format for seller discovery; null checks only the connection. */
  readonly sessionId: string | null;
  readonly participants: readonly string[];
}

export interface Tp1AuthorityDecision {
  local: LocalNetworkBinding;
  chainIdentity: string;
  /** Identifies the authenticated transport attestation, including connection generation. */
  provenance: string;
  sessionId: string | null;
  participants: Array<{ claim: string; profile: Omit<Tp1WireProfile, "modules">; modules: ModuleVersions }>;
}

/**
 * Trusted integration installed by the verifier/orchestrator, outside request
 * data. Authenticate the actual transport and each participant's implementation
 * pin for this exact session independently of signed declarations. Recheck the
 * current source of truth on every call; throw the original error or return no
 * decision if unavailable/revoked (sync or async). Network I/O belongs to the integration and
 * requires byte/list bounds and a deadline, including third-party reads.
 */
export type Tp1AuthorityReader = (scope: Readonly<Tp1AuthorityScope>) => unknown;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const isIdentifier = (v: unknown): v is string => typeof v === "string" && IDENTIFIER.test(v);
// The bindings bindTp1Profile made. Membership is the only proof of a binding:
// a copied object, field or tag is not in this set. The methods are taken at
// module load, so patching Array or WeakSet prototypes later changes nothing.
const bindings = new WeakSet<object>();
const rigBindings = new WeakSet<object>();
const listHas = uncurry(Array.prototype.includes) as (list: readonly string[], value: string) => boolean;
function approvedDigest(digest: string): boolean {
  const rig = activeRig();
  return rig ? digest === rig.recordDigest : listHas(TP1_APPROVED_IDENTITY_RECORD_DIGESTS, digest);
}
const isBinding = uncurry(WeakSet.prototype.has) as (set: WeakSet<object>, value: object) => boolean;
const addBinding = uncurry(WeakSet.prototype.add) as (set: WeakSet<object>, value: object) => WeakSet<object>;
const authorities = new WeakMap<object, Tp1AuthorityReader>();
const authorityGet = uncurry(WeakMap.prototype.get) as (map: typeof authorities, key: object) => Tp1AuthorityReader | undefined;
const authoritySet = uncurry(WeakMap.prototype.set) as (map: typeof authorities, key: object, reader: Tp1AuthorityReader) => unknown;

export interface BindTp1Options {
  /** the approved record, supplied independently of the endpoint. */
  record: unknown;
  /** More chain identities to refuse, on top of the SDK's own lists. It can never approve or un-refuse one. */
  refusedChainIdentities?: readonly string[];
  /** This actor's own endpoint, transport authority and connection. */
  local: unknown;
  /** Trusted, connection-specific and participant/session-specific authority. */
  readAuthority: Tp1AuthorityReader;
}

async function readAuthorityDecision(reader: Tp1AuthorityReader, local: LocalNetworkBinding, chainIdentity: string,
  sessionId: string | null, participants: readonly string[]): Promise<Tp1AuthorityDecision> {
  // Do not catch reader errors: timeout, not-found and refusal retain their causes.
  const decision = ownedArtifact(await reader(deepFreeze({ local: { ...local }, sessionId, participants: [...participants] })), "tp1_connection_unverified", 500);
  if (!hasKeys(decision, ["local", "chainIdentity", "provenance", "sessionId", "participants"]) ||
      decision.chainIdentity !== chainIdentity || !isIdentifier(decision.provenance) ||
      canonicalize(decision.local) !== canonicalize(local)) fail("tp1_connection_unverified", 500);
  if (decision.sessionId !== sessionId || !Array.isArray(decision.participants) ||
      decision.participants.length !== participants.length) fail("tp1_participant_profile_mismatch", 500);
  return decision as unknown as Tp1AuthorityDecision;
}

const connectionDigest = (decision: Tp1AuthorityDecision) => sha256Hex(canonicalize({
  local: decision.local, chainIdentity: decision.chainIdentity, provenance: decision.provenance,
}));

/**
 * Return `endpoint` when it is admitted under the active rig profile (exact listed RPC origin
 * plus `/` and matching genesis hash when supplied), or delegate to `canonicalNodeEndpoint`
 * when no profile is selected. Returns `null` on refusal.
 */
export function selectedNodeEndpoint(endpoint: unknown, options: { chainIdentity?: unknown } = {}): string | null {
  const rig = activeRig();
  if (!rig) return canonicalNodeEndpoint(endpoint, options);
  if (options.chainIdentity !== undefined && options.chainIdentity !== rig.chain.genesisHash) return null;
  return typeof endpoint === "string" && rig.rpcOrigins.some((origin) => endpoint === `${origin}/`) ? endpoint : null;
}

// One actor's connection, its endpoint checked by selectedNodeEndpoint under the pinned `chainIdentity`.
function localBinding(supplied: unknown, chainIdentity: string): LocalNetworkBinding {
  const local = ownedConfig(supplied, "tp1_local_binding_invalid");
  if (!hasKeys(local, ["endpoint", "transportAuthority", "connectionId"])) return fail("tp1_local_binding_invalid", 500);
  const endpoint = selectedNodeEndpoint(local.endpoint, { chainIdentity });
  if (endpoint === null || !isIdentifier(local.transportAuthority) || !isIdentifier(local.connectionId)) {
    return fail("tp1_local_binding_invalid", 500);
  }
  return { endpoint, transportAuthority: local.transportAuthority, connectionId: local.connectionId };
}

/**
 * The only public way to obtain a Tp1Binding, and every wire signer requires
 * one. The record must be approved by the SDK's own
 * TP1_APPROVED_IDENTITY_RECORD_DIGESTS, never by the
 * caller. Order: options read once (ownedFields), record present, one owned
 * data-only copy, pins present, schema, fixture identity, refused identity,
 * approval. Every check, the approval digest and the bound profile read that
 * one copy, never the caller's object again. A label such as "testnet" never
 * authorizes anything. Await this call to receive the binding or its refusal.
 */
export async function bindTp1Profile(options: BindTp1Options): Promise<Tp1Binding> {
  const { record: supplied, refusedChainIdentities: suppliedRefused = [], local: suppliedLocal, readAuthority } = ownedFields(options, ["record", "refusedChainIdentities", "local", "readAuthority"]);
  const refusedChainIdentities = ownedConfig(suppliedRefused, "wire_input_invalid");
  if (!Array.isArray(refusedChainIdentities) || !refusedChainIdentities.every((entry) => typeof entry === "string" && HASH.test(entry))) return fail("wire_input_invalid", 500);
  if (supplied === undefined || supplied === null) return fail("tp1_identity_record_missing", 500);
  const record = ownedConfig(supplied, "tp1_identity_record_invalid");
  if (!isRecord(record)) return fail("tp1_identity_record_invalid", 500);
  if (record.chainIdentity === undefined || record.chainIdentity === null || record.pinVersion === undefined || record.pinVersion === null) {
    return fail("tp1_identity_pin_missing", 500);
  }
  if (!hasKeys(record, ["format", "recordId", "network", "chainIdentity", "pinVersion", "provenance"]) ||
      record.format !== TP1_IDENTITY_RECORD_FORMAT || !isIdentifier(record.recordId) || record.network !== "demos-testnet" ||
      typeof record.chainIdentity !== "string" || !HASH.test(record.chainIdentity) || !isIdentifier(record.pinVersion) ||
      !(hasKeys(record.provenance, ["approvedBy", "approvedAt", "source"]) ||
        (hasKeys(record.provenance, ["approvedBy", "approvedAt", "source", "sourceKind", "documentation"]) &&
          record.provenance.sourceKind === "confirmed-block-one-predecessor")) ||
      !Object.values(record.provenance).every((v) => typeof v === "string" && v.length > 0 && v.length <= 512)) {
    return fail("tp1_identity_record_invalid", 500);
  }
  if (listHas(TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES, record.chainIdentity)) return fail("tp1_identity_fixture", 500);
  if (listHas(TP1_REFUSED_CHAIN_IDENTITIES, record.chainIdentity) || listHas(refusedChainIdentities, record.chainIdentity)) {
    return fail("tp1_identity_refused", 500);
  }
  const recordDigest = sha256Hex(canonicalize(record));
  if (!approvedDigest(recordDigest)) return fail("tp1_identity_unapproved", 500);
  const local = localBinding(suppliedLocal, record.chainIdentity as string);
  if (typeof readAuthority !== "function") fail("tp1_authority_required", 500);
  const reader = readAuthority as Tp1AuthorityReader;
  const decision = await readAuthorityDecision(reader, local, record.chainIdentity as string, null, []);
  const binding: Tp1Binding = deepFreeze({
    profile: { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion, ...(phaseOneWire ? { modules: PHASE1_MODULE_VERSIONS, recordWrites: PHASE1_RECORD_WRITES } : {}) },
    recordDigest,
    local,
    localDigest: sha256Hex(canonicalize(local)),
    authorityDigest: connectionDigest(decision),
  });
  addBinding(activeRig() ? rigBindings : bindings, binding);
  authoritySet(authorities, binding, reader);
  return binding;
}

// Admission checks approval once. A rig binding also needs its original scope on every use.
function isTp1Binding(binding: unknown): binding is Tp1Binding {
  if (typeof binding !== "object" || binding === null) return false;
  const rig = activeRig();
  return rig
    ? isBinding(rigBindings, binding) && (binding as Tp1Binding).recordDigest === rig.recordDigest
    : isBinding(bindings, binding);
}

/**
 * Called first by every wire signer and every wire verifier. The binding must
 * come from bindTp1Profile, and the actor's current connection must be the one
 * it was bound with (each actor's own local fence; peers may use other RPCs).
 */
export async function assertTp1Binding(binding: unknown, currentLocal: unknown): Promise<void> {
  if (!isTp1Binding(binding)) fail("tp1_binding_required", 500);
  const local = localBinding(currentLocal, binding.profile.chainIdentity);
  if (sha256Hex(canonicalize(local)) !== binding.localDigest) fail("tp1_local_binding_changed", 500);
  await assertTp1Authority(binding, local, [], null);
}

/** Await fresh connection and participant/session authority; rejects on refusal or the reader's original error. */
export async function assertTp1Authority(binding: Tp1Binding, local: unknown, suppliedParticipants: readonly string[], sessionId: string | null, jobProfile?: Tp1WireProfileShape): Promise<void> {
  if (!isTp1Binding(binding)) fail("tp1_binding_required", 500);
  const current = localBinding(local, binding.profile.chainIdentity);
  if (sha256Hex(canonicalize(current)) !== binding.localDigest) fail("tp1_local_binding_changed", 500);
  const isOwn = (profile: unknown) => sameCanonical(profile, binding.profile);
  const savedProfile = jobProfile === undefined ? undefined : ownedOrNothing(jobProfile);
  // A supplied profile that cannot be copied is not "none given": its kind is unreadable and it is refused below.
  // An ordinary build knows one profile, so as in Phase 0 it compares with its own.
  const underOwn = !phaseOneWire || jobProfile === undefined || (savedProfile !== undefined && isOwn(savedProfile));
  const kind: SavedOrderKind = underOwn
    ? (phaseOneWire ? "two-sided" : "ordinary")
    : savedOrderKind(savedProfile, binding.profile);
  if (kind === "unreadable") fail("tp1_purchase_profile_mismatch", 500, phaseOneWire ? savedOrderReason(savedProfile, binding.profile) : undefined);
  const isExpected = (profile: unknown) => underOwn
    ? isOwn(profile)
    : kind === "ordinary"
      ? sameCanonical(profile, savedProfile)
      : isKnownProfile(profile, binding.profile);
  const participants = ownedConfig(suppliedParticipants, "tp1_participant_profile_mismatch") as string[];
  const expectedCount = sessionId === null ? 0 : sessionId === "dacs-seller-discovery/v1" ? 1 : 2;
  if ((sessionId !== null && sessionId !== "dacs-seller-discovery/v1" && !isCanonicalJobId(sessionId)) ||
      !Array.isArray(participants) || participants.length !== expectedCount || !participants.every(isClaim) ||
      (participants.length === 2 && participants[0] === participants[1])) fail("tp1_participant_profile_mismatch", 500);
  const reader = authorityGet(authorities, binding);
  if (!reader) fail("tp1_authority_required", 500);
  const decision = await readAuthorityDecision(reader, current, binding.profile.chainIdentity, sessionId, participants);
  if (connectionDigest(decision) !== binding.authorityDigest) fail("tp1_connection_unverified", 500);
  for (let i = 0; i < participants.length; i++) {
    const participant = decision.participants[i];
    if (!hasKeys(participant, ["claim", "profile", "modules"]) || participant.claim !== participants[i] ||
        !isRecord(participant.profile) || !(kind === "two-sided"
          ? isExpected({ ...participant.profile, modules: participant.modules })
          : isExpected(participant.profile) && sameCanonical(participant.modules, TESTNET_PROFILE_TP1.tuple))) fail("tp1_participant_profile_mismatch", 500);
  }
}

const profileShape = (v: unknown): v is Tp1WireProfileShape =>
  (hasKeys(v, publicKeys) || (hasKeys(v, PROFILE_KEYS) && isModuleVersions(v.modules) && isRecordWrites(v.recordWrites))) && isIdentifier(v.id) && isIdentifier(v.revision) && typeof v.base === "string" && /^[0-9a-f]{40}$/.test(v.base) &&
  typeof v.chainIdentity === "string" && HASH.test(v.chainIdentity) && isIdentifier(v.pinVersion);

export type SavedOrderKind = "ordinary" | "two-sided" | "unreadable";

function isOrdinarySavedProfile(value: unknown, own: Tp1WireProfileShape): value is Tp1WireProfileShape {
  return hasKeys(value, publicKeys) && profileShape(value) &&
    value.id === TP1_PROFILE_ID &&
    value.revision === "TP-1" &&
    value.base === TP1_BASE_REVISION &&
    !listHas(PHASE1_POLICY.refusedChainIdentities, value.chainIdentity) &&
    value.chainIdentity === own.chainIdentity &&
    value.pinVersion === own.pinVersion;
}

/**
 * The one rule for a saved order: its own saved profile decides its kind, never the build. `own` is the build's
 * profile and only fixes the chain and identity pin. A profile that is missing, cannot be copied or fits neither
 * kind is "unreadable": refuse that order alone. For a new order or discovery use the build's profile instead.
 */
export function savedOrderKind(saved: unknown, own: Tp1WireProfileShape): SavedOrderKind {
  const copy = ownedOrNothing(saved);
  if (copy === undefined) return "unreadable";
  if (phaseOneWire) {
    if (knownModuleProfile(copy, own as Profile)) return "two-sided";
    if (isOrdinarySavedProfile(copy, own)) return "ordinary";
    return "unreadable";
  }
  return isKnownProfile(copy, own) ? "ordinary" : "unreadable";
}

function savedOrderReason(copy: unknown, own: Tp1WireProfileShape): string | undefined {
  if (copy === undefined || copy === null || !isRecord(copy)) return UNREADABLE_ORDER_KIND;
  if (!Object.hasOwn(copy, "revision") || typeof copy.revision !== "string" || copy.revision === "") return UNREADABLE_ORDER_KIND;
  if (copy.revision === "TP-1") return INVALID_ORDINARY_ORDER;
  return versionReason(copy, own as Profile);
}

// A stored shape alone never authorizes a wire operation. In particular a TP-1
// profile with a module list cannot be substituted for the five signed fields.
export function isKnownProfile(value: unknown, own: Tp1WireProfileShape): value is Tp1WireProfileShape {
  if (phaseOneWire) return knownModuleProfile(value, own as Profile);
  const copy = ownedOrNothing(value);
  return hasKeys(copy, publicKeys) && profileShape(copy) && copy.id === TP1_PROFILE_ID &&
    copy.revision === "TP-1" && copy.base === TP1_BASE_REVISION &&
    !listHas(TP1_REFUSED_CHAIN_IDENTITIES, copy.chainIdentity) && sameCanonical(copy, own);
}

/**
 * Shape only, of one owned copy (a Proxy or accessor is not a profile): a
 * well-formed profile naming another profile, revision, base, chain or
 * identity pin passes here and is refused by assertPeerProfile.
 */
export const isTp1WireProfile = (v: unknown): v is Tp1WireProfileShape => profileShape(ownedOrNothing(v));

/**
 * A received profile must equal the saved or current profile: same TP-1
 * identifier, revision, base pin, chain identity and identity pin. Endpoints
 * are not compared; two parties may use different RPCs for the same approved
 * chain. `own` must be a binding from bindTp1Profile; an object that only
 * carries a profile is refused. The received profile is copied once and the
 * copy compared. Order: no profile; no revision (a profile of identifier and
 * base alone is never admitted); a revision this SDK does not define, compared
 * exactly, so case, whitespace and type variants are unknown; any other
 * difference. A caller that goes on to sign must sign from its own copy too.
 * This comparison alone does not authenticate a participant implementation;
 * action boundaries also require assertTp1Authority for the parties and session.
 */
export async function assertPeerProfile(received: unknown, own: Tp1Binding, status = 409, needed?: Tp1WireProfileShape): Promise<void> {
  if (!isTp1Binding(own)) fail("tp1_binding_required", 500);
  await assertTp1Binding(own, own.local);
  if (received === undefined) fail("tp1_profile_missing", status);
  // An ordinary build knows one profile, so as in Phase 0 it compares with its own.
  const underOwn = !phaseOneWire || needed === undefined;
  const expected = underOwn ? own.profile : ownedOrNothing(needed);
  const kind: SavedOrderKind = underOwn
    ? (phaseOneWire ? "two-sided" : "ordinary")
    : savedOrderKind(expected, own.profile);
  if (kind === "unreadable") return fail("tp1_purchase_profile_mismatch", 500, savedOrderReason(expected, own.profile));
  try { assertNewText(received); } catch (cause) { fail("tp1_profile_mismatch", status, undefined, cause); }
  const profile = ownedArtifact(received, "tp1_profile_mismatch", status);
  const reason = kind === "two-sided" ? versionReason(profile, expected as Profile) : undefined;
  if (isRecord(profile) && !Object.hasOwn(profile, "revision")) fail("tp1_profile_revision_missing", status);
  const allowedRevisions = kind === "two-sided" ? TP1_PROFILE_REVISIONS : ORDINARY_PROFILE_REVISIONS;
  if (isRecord(profile) && !listHas(allowedRevisions, profile.revision as string)) fail("tp1_profile_revision_unknown", status, reason);
  if (!profileShape(profile) || !sameCanonical(profile, expected)) fail("tp1_profile_mismatch", status, reason);
}

/** A saved purchase uses one whole profile known on this binding’s chain. */
export async function assertPurchaseProfile(kept: unknown, own: Tp1Binding, status = 409): Promise<void> {
  if (!isTp1Binding(own)) fail("tp1_binding_required", 500);
  await assertTp1Binding(own, own.local);
  const copy = ownedOrNothing(kept);
  if (savedOrderKind(copy, own.profile) === "unreadable") {
    fail("tp1_purchase_profile_mismatch", status, phaseOneWire ? savedOrderReason(copy, own.profile) : undefined);
  }
}
