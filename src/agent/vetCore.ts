import { types as nodeTypes } from "node:util";

import { canonicalize, contentHash, encodeAddressSegment, sha256Hex } from "../canonical/index.js";
import type {
  AttestationRef,
  BundleClaim,
  ComponentSignature,
  CompositeVerificationRecord,
  IdentityBundle,
  SupplementarySignal,
  VerificationDecision,
  VerificationWarning,
  VerifyResult,
  VerifyResultRef,
} from "../artifacts/types.js";
import {
  isAttestationRef,
  isCompositeVerificationRecord,
  isExactJsonRecord,
  isIdentityBundle,
  isSupplementarySignal,
  isVerifyResult,
} from "../artifacts/validators.js";
import {
  signComponentArtifact,
  verifyComponentSignature,
  type BuildComponentSignatureOptions,
  type VerifyComponentSignatureDeps,
} from "../artifacts/signatures.js";
import { ed25519Verify, publicKeyFromRaw, signedBytes } from "../crypto/index.js";
import { assertNever } from "../assertNever.js";
import { DacsError } from "../errors.js";
import {
  assertDemosCciResponseBounds,
  identityBundleHash,
  isCanonicalClaimReference,
  isCanonicalDomainHostname,
  parseCanonicalClaimReference,
  sameCanonicalClaimIdentity,
  type CciTlsnDisposition,
} from "../identity/index.js";
import { requireCanonicalJobId } from "../negotiate/jobId.js";
import {
  isAuthenticatedRecipeDescriptor,
  type AuthenticatedRecipeDescriptor,
} from "../registry/resolve.js";
import type {
  RecipeDescriptor,
  VerificationMethod,
} from "../registry/types.js";
import {
  aggregateCompositeVerification,
  isCompositeBundleRequirement,
  verifyResultRefFromAnchor,
  type CompositeClaimRequirement,
  type CompositeBundleRequirement,
} from "./compositeVerification.js";
import {
  evaluateParserSpec,
  defaultParserEngine,
  type ParserEngine,
} from "./parserSpec.js";
import {
  advanceQualifiedPartyVetPlan,
  createPartyVetPlan,
  PARTY_VET_NATIVE_CCI_TLSN_SIGNAL_TYPE,
  type PartyVetAttemptInput,
  type PartyVetAttemptOutcome,
  type PartyVetMethodInput,
  type PartyVetPlan,
  type PartyVetRequirementAttempt,
  type PartyVetRequirementPath,
} from "./partyVetPlan.js";
import {
  isDurableSessionRecipeRegistrySnapshot,
  isDurableSessionRecipePin,
  type DurableSessionRecipeRegistrySnapshot,
  type DurableSessionRecipePin,
} from "./durableRecipePin.js";
import {
  FENCED_SESSION_STORE_VERSION,
  sessionRecordShapeViolation,
  type CheckpointClaimResult,
  type FencedSessionStoreV2,
  type SessionLeaseToken,
} from "./fencedSessionStore.js";

/** SIG-4 domain for the method-native self-signed assertion evidence. */
export const SELF_SIGNED_ASSERTION_SEPARATOR =
  "dacs-x-self-signed-assertion:v1:" as const;

const KEY_CLAIM = /^key:([0-9a-f]{64})(?:\?(.+))?$/;
const SIGNATURE_HEX = /^[0-9a-f]{128}$/;

function deepFreezeSnapshot<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || seen.has(value as object)) {
    return value;
  }
  if (ArrayBuffer.isView(value)) return value;
  seen.add(value as object);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreezeSnapshot(child, seen);
  }
  return Object.freeze(value);
}

function snapshotValue(
  value: unknown,
  label: string,
  seen: WeakSet<object>,
): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") {
      throw new DacsError(`${label} must contain only data values`);
    }
    return value;
  }
  if (seen.has(value)) {
    throw new DacsError(`${label} must be acyclic`);
  }
  if (nodeTypes.isProxy(value)) {
    throw new DacsError(`${label} cannot contain proxies`);
  }
  seen.add(value);
  if (
    value instanceof Uint8Array &&
    Object.getPrototypeOf(value) === Uint8Array.prototype
  ) {
    const copy = Uint8Array.from(value);
    seen.delete(value);
    return copy;
  }
  let descriptors: PropertyDescriptorMap;
  let symbols: symbol[];
  let prototype: object | null;
  try {
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as PropertyDescriptorMap;
    symbols = Object.getOwnPropertySymbols(value);
    prototype = Object.getPrototypeOf(value);
  } catch {
    throw new DacsError(`${label} fields could not be captured`);
  }
  if (symbols.length !== 0) {
    throw new DacsError(`${label} cannot contain symbol fields`);
  }
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype) {
      throw new DacsError(`${label} arrays must use the intrinsic prototype`);
    }
    const keys = Object.keys(descriptors).filter((key) => key !== "length");
    if (
      keys.length !== value.length ||
      keys.some((key, index) => key !== String(index))
    ) {
      throw new DacsError(`${label} arrays must be dense data arrays`);
    }
    const copy = keys.map((key) => {
      const descriptor = descriptors[key]!;
      if (
        descriptor.enumerable !== true ||
        !("value" in descriptor)
      ) {
        throw new DacsError(`${label} cannot contain accessors`);
      }
      return snapshotValue(descriptor.value, label, seen);
    });
    seen.delete(value);
    return copy;
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw new DacsError(`${label} must contain only plain records`);
  }
  const copy: Record<string, unknown> = prototype === null
    ? Object.create(null) as Record<string, unknown>
    : {};
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (
      descriptor.enumerable !== true ||
      !("value" in descriptor)
    ) {
      throw new DacsError(`${label} cannot contain accessors or hidden fields`);
    }
    Object.defineProperty(copy, key, {
      value: snapshotValue(descriptor.value, label, seen),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  seen.delete(value);
  return copy;
}

function snapshot<T>(value: T, label: string): T {
  return snapshotValue(value, label, new WeakSet()) as T;
}

const INERT_VET_RECEIVER = Object.freeze(Object.create(null)) as object;

function exactOwnDataDescriptors(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): PropertyDescriptorMap {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    nodeTypes.isProxy(value)
  ) {
    throw new DacsError(`${label} must be an exact plain data record`);
  }
  let prototype: object | null;
  let keys: (string | symbol)[];
  let descriptors: PropertyDescriptorMap;
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    throw new DacsError(`${label} could not be captured`);
  }
  const allowed = new Set([...required, ...optional]);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    keys.some((key) => typeof key !== "string") ||
    !required.every((key) => keys.includes(key)) ||
    !keys.every((key) => typeof key === "string" && allowed.has(key))
  ) {
    throw new DacsError(`${label} must be an exact plain data record`);
  }
  for (const key of keys as string[]) {
    const descriptor = descriptors[key];
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !("value" in descriptor) ||
      descriptor.value === undefined
    ) {
      throw new DacsError(`${label} must contain only defined own data fields`);
    }
  }
  return descriptors;
}

function exactCallback<T extends (...args: never[]) => unknown>(
  value: unknown,
  label: string,
): T {
  if (typeof value !== "function" || nodeTypes.isProxy(value)) {
    throw new DacsError(`${label} must be a non-proxy callback`);
  }
  return value as T;
}

function captureVetDeps(source: VetDeps): VetDeps {
  try {
    const descriptors = exactOwnDataDescriptors(
      source,
      [
        "proxyFetch",
        "nowMs",
        "componentSigner",
        "anchorFinalizedArtifact",
        "verifyFinalizedAnchor",
        "readAnchoredJson",
        "resolveFinalizedArtifact",
        "operationStore",
      ],
      ["matchRequirementParameters", "parserEngine"],
      "Vet dependencies",
    );
    const rawProxyFetch = exactCallback<VetDeps["proxyFetch"]>(
      descriptors.proxyFetch!.value,
      "Vet proxyFetch",
    );
    const rawNowMs = exactCallback<VetDeps["nowMs"]>(
      descriptors.nowMs!.value,
      "Vet nowMs",
    );
    const rawAnchorFinalizedArtifact = exactCallback<
      VetDeps["anchorFinalizedArtifact"]
    >(
      descriptors.anchorFinalizedArtifact!.value,
      "Vet anchorFinalizedArtifact",
    );
    const rawVerifyFinalizedAnchor = exactCallback<
      VetDeps["verifyFinalizedAnchor"]
    >(
      descriptors.verifyFinalizedAnchor!.value,
      "Vet verifyFinalizedAnchor",
    );
    const rawReadAnchoredJson = exactCallback<VetDeps["readAnchoredJson"]>(
      descriptors.readAnchoredJson!.value,
      "Vet readAnchoredJson",
    );
    const rawResolveFinalizedArtifact = exactCallback<
      VetDeps["resolveFinalizedArtifact"]
    >(
      descriptors.resolveFinalizedArtifact!.value,
      "Vet resolveFinalizedArtifact",
    );
    const operationStoreSource = descriptors.operationStore!.value;
    const storeDescriptors = exactOwnDataDescriptors(
      operationStoreSource,
      ["load", "compareAndSet", "runOnce"],
      ["runOnceAuthorized"],
      "Vet operation store",
    );
    const rawLoad = exactCallback<VetOperationStore["load"]>(
      storeDescriptors.load!.value,
      "Vet operation store load",
    );
    const rawCompareAndSet = exactCallback<VetOperationStore["compareAndSet"]>(
      storeDescriptors.compareAndSet!.value,
      "Vet operation store compareAndSet",
    );
    const rawRunOnce = exactCallback<VetOperationStore["runOnce"]>(
      storeDescriptors.runOnce!.value,
      "Vet operation store runOnce",
    );
    const operationStore = Object.freeze({
      load: (operationKey: string) =>
        Reflect.apply(rawLoad, INERT_VET_RECEIVER, [operationKey]),
      compareAndSet: (input: Parameters<VetOperationStore["compareAndSet"]>[0]) =>
        Reflect.apply(rawCompareAndSet, INERT_VET_RECEIVER, [input]),
      runOnce: (input: Parameters<VetOperationStore["runOnce"]>[0]) =>
        Reflect.apply(rawRunOnce, INERT_VET_RECEIVER, [input]),
    });
    const matchRequirementParameters = descriptors.matchRequirementParameters
      ? exactCallback<NonNullable<VetDeps["matchRequirementParameters"]>>(
          descriptors.matchRequirementParameters.value,
          "Vet matchRequirementParameters",
        )
      : undefined;
    const signerSource = descriptors.componentSigner!.value;
    const signerDescriptors = exactOwnDataDescriptors(
      signerSource,
      ["algorithm", "signer", "sign"],
      [],
      "Vet component signer",
    );
    const algorithm = signerDescriptors.algorithm!.value;
    const signer = signerDescriptors.signer!.value;
    const rawSign = exactCallback<BuildComponentSignatureOptions["sign"]>(
      signerDescriptors.sign!.value,
      "Vet component signer sign",
    );
    if (
      algorithm !== "ed25519" &&
      algorithm !== "ecdsa-secp256k1" &&
      algorithm !== "sr1-aggregate"
    ) {
      throw new DacsError("Vet component signer algorithm is unsupported");
    }
    if (
      typeof signer !== "string" ||
      signer.length === 0 ||
      signer.trim() !== signer ||
      signer.normalize("NFC") !== signer
    ) {
      throw new DacsError("Vet component signer identity is not canonical");
    }
    claimParts(signer);
    const componentSigner: BuildComponentSignatureOptions = Object.freeze({
      algorithm,
      signer,
      sign: (
        bytes: Parameters<BuildComponentSignatureOptions["sign"]>[0],
        context: Parameters<BuildComponentSignatureOptions["sign"]>[1],
      ) =>
        Reflect.apply(rawSign, INERT_VET_RECEIVER, [bytes, context]),
    });
    const parserSource = descriptors.parserEngine?.value;
    const parserEngine = parserSource
      ? (() => {
          const parserDescriptors = exactOwnDataDescriptors(
            parserSource,
            ["evalPredicate"],
            ["extract"],
            "Vet parser engine",
          );
          const rawEvalPredicate = exactCallback<ParserEngine["evalPredicate"]>(
            parserDescriptors.evalPredicate!.value,
            "Vet parser evalPredicate",
          );
          const rawExtract = parserDescriptors.extract
            ? exactCallback<NonNullable<ParserEngine["extract"]>>(
                parserDescriptors.extract.value,
                "Vet parser extract",
              )
            : undefined;
          return Object.freeze({
            evalPredicate: (...args: Parameters<ParserEngine["evalPredicate"]>) =>
              Reflect.apply(rawEvalPredicate, INERT_VET_RECEIVER, args),
            ...(rawExtract
              ? {
                  extract: (...args: Parameters<NonNullable<ParserEngine["extract"]>>) =>
                    Reflect.apply(rawExtract, INERT_VET_RECEIVER, args),
                }
              : {}),
          });
        })()
      : undefined;
    return Object.freeze({
      proxyFetch: (request: Parameters<VetDeps["proxyFetch"]>[0]) =>
        Reflect.apply(rawProxyFetch, INERT_VET_RECEIVER, [request]),
      nowMs: () => Reflect.apply(rawNowMs, INERT_VET_RECEIVER, []),
      componentSigner,
      anchorFinalizedArtifact: (
        input: Parameters<VetDeps["anchorFinalizedArtifact"]>[0],
      ) =>
        Reflect.apply(rawAnchorFinalizedArtifact, INERT_VET_RECEIVER, [input]),
      verifyFinalizedAnchor: (
        input: Parameters<VetDeps["verifyFinalizedAnchor"]>[0],
      ) =>
        Reflect.apply(rawVerifyFinalizedAnchor, INERT_VET_RECEIVER, [input]),
      readAnchoredJson: (ref: Parameters<VetDeps["readAnchoredJson"]>[0]) =>
        Reflect.apply(rawReadAnchoredJson, INERT_VET_RECEIVER, [ref]),
      resolveFinalizedArtifact: (
        input: Parameters<VetDeps["resolveFinalizedArtifact"]>[0],
      ) =>
        Reflect.apply(rawResolveFinalizedArtifact, INERT_VET_RECEIVER, [input]),
      operationStore,
      ...(matchRequirementParameters
        ? {
            matchRequirementParameters: (
              input: Parameters<
                NonNullable<VetDeps["matchRequirementParameters"]>
              >[0],
            ) => Reflect.apply(
              matchRequirementParameters,
              INERT_VET_RECEIVER,
              [input],
            ),
          }
        : {}),
      ...(parserEngine ? { parserEngine } : {}),
    });
  } catch {
    throw new DacsError("Vet dependencies must expose stable callable capabilities");
  }
}

function readClock(nowMs: () => number, label: string, floor?: number): number {
  let value: number;
  try {
    value = nowMs();
  } catch {
    throw new DacsError(`${label} clock failed`);
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DacsError(`${label} must be a non-negative safe integer`);
  }
  if (floor !== undefined && value < floor) {
    throw new DacsError(`${label} precedes the prior verified event`);
  }
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function isFinalizedVetAnchorReceipt(
  value: unknown,
): value is FinalizedVetAnchorReceipt {
  if (!isExactJsonRecord(value)) return false;
  const transactionRef = value.transactionRef;
  const blockRef = value.blockRef;
  const evidence = value.evidence;
  return (
    hasExactKeys(value, [
      "receiptVersion",
      "substrate",
      "finalityProfile",
      "logicalAddress",
      "nativeAddress",
      "contentHash",
      "transactionRef",
      "writer",
      ...(value.nonce === undefined ? [] : ["nonce"]),
      "state",
      "observationDisposition",
      "observedAt",
      "blockRef",
      "evidence",
    ]) &&
    value.receiptVersion === "1" &&
    typeof value.substrate === "string" && value.substrate.length > 0 &&
    typeof value.finalityProfile === "string" && value.finalityProfile.length > 0 &&
    typeof value.logicalAddress === "string" && value.logicalAddress.length > 0 &&
    typeof value.nativeAddress === "string" && value.nativeAddress.length > 0 &&
    typeof value.contentHash === "string" && /^[0-9a-f]{64}$/.test(value.contentHash) &&
    isExactJsonRecord(transactionRef) &&
    hasExactKeys(transactionRef, ["kind", "value"]) &&
    typeof transactionRef.kind === "string" && transactionRef.kind.length > 0 &&
    typeof transactionRef.value === "string" && transactionRef.value.length > 0 &&
    typeof value.writer === "string" && value.writer.length > 0 &&
    (value.nonce === undefined || typeof value.nonce === "string") &&
    value.state === "finalized" &&
    value.observationDisposition === "established" &&
    Number.isSafeInteger(value.observedAt) &&
    (value.observedAt as number) >= 0 &&
    isExactJsonRecord(blockRef) &&
    hasExactKeys(blockRef, [
      "id",
      ...(blockRef.height === undefined ? [] : ["height"]),
      ...(blockRef.timestamp === undefined ? [] : ["timestamp"]),
    ]) &&
    typeof blockRef.id === "string" && blockRef.id.length > 0 &&
    (blockRef.height === undefined ||
      (typeof blockRef.height === "string" && /^(0|[1-9][0-9]*)$/.test(blockRef.height))) &&
    (blockRef.timestamp === undefined ||
      (Number.isSafeInteger(blockRef.timestamp) && (blockRef.timestamp as number) >= 0)) &&
    isExactJsonRecord(evidence) &&
    hasExactKeys(evidence, ["kind", "value"]) &&
    typeof evidence.kind === "string" && evidence.kind.length > 0 &&
    typeof evidence.value === "string" && evidence.value.length > 0
  );
}

async function authenticateFinalizedJson(
  logicalAddress: string,
  artifact: Record<string, unknown>,
  anchor: FinalizedVetAnchor,
  deps: VetDeps,
  validate: (value: unknown) => boolean,
  hashArtifact: (value: Record<string, unknown>) => string = contentHash,
): Promise<FinalizedVetAnchor> {
  if (!isExactJsonRecord(artifact)) {
    throw new DacsError(`${logicalAddress} artifact must be exact JSON data`);
  }
  const artifactSnapshot = deepFreezeSnapshot(
    snapshot(artifact, `${logicalAddress} artifact`),
  );
  const expectedHash = hashArtifact(artifactSnapshot);
  if (!isFinalizedVetAnchor(anchor)) {
    throw new DacsError(`${logicalAddress} returned a malformed finalized anchor`);
  }
  const anchored = snapshot(anchor, `${logicalAddress} anchor result`);
  if (
    !isRecord(anchored) ||
    !isAttestationRef(anchored.ref) ||
    !isFinalizedVetAnchorReceipt(anchored.receipt) ||
    anchored.ref.contentHash !== expectedHash ||
    anchored.ref.anchor.locator !== anchored.receipt.nativeAddress ||
    anchored.receipt.logicalAddress !== logicalAddress ||
    anchored.receipt.contentHash !== expectedHash
  ) {
    throw new DacsError(`${logicalAddress} returned a malformed or mismatched finalized anchor`);
  }
  let receiptValid = false;
  try {
    receiptValid =
      (await deps.verifyFinalizedAnchor(
        deepFreezeSnapshot({
          logicalAddress,
          artifact: deepFreezeSnapshot(snapshot(artifactSnapshot, "receipt artifact input")),
          ref: deepFreezeSnapshot(snapshot(anchored.ref, "receipt ref input")),
          receipt: deepFreezeSnapshot(snapshot(anchored.receipt, "receipt input")),
        }),
      )) === true;
  } catch {
    receiptValid = false;
  }
  if (!receiptValid) {
    throw new DacsError(`${logicalAddress} finalized receipt did not authenticate`);
  }
  const returnedReadback = await deps.readAnchoredJson(
    deepFreezeSnapshot(snapshot(anchored.ref, "readback ref input")),
  );
  if (
    returnedReadback !== null &&
    (!isExactJsonRecord(returnedReadback) || !validate(returnedReadback))
  ) {
    throw new DacsError(`${logicalAddress} finalized readback is malformed`);
  }
  const readback = returnedReadback === null
    ? null
    : deepFreezeSnapshot(snapshot(returnedReadback, `${logicalAddress} readback`));
  if (
    readback === null ||
    !validate(readback) ||
    hashArtifact(readback) !== expectedHash ||
    canonicalize(readback) !== canonicalize(artifactSnapshot)
  ) {
    throw new DacsError(`${logicalAddress} finalized readback does not match exact signed bytes`);
  }
  return {
    ref: snapshot(anchored.ref, "finalized ref"),
    receipt: snapshot(anchored.receipt, "finalized receipt"),
  };
}

async function persistFinalizedJson(
  logicalAddress: string,
  artifact: Record<string, unknown>,
  deps: VetDeps,
  validate: (value: unknown) => boolean,
  hashArtifact: (value: Record<string, unknown>) => string = contentHash,
): Promise<FinalizedVetAnchor> {
  const artifactSnapshot = deepFreezeSnapshot(
    snapshot(artifact, `${logicalAddress} artifact`),
  );
  const anchored = await deps.anchorFinalizedArtifact(
    deepFreezeSnapshot({
      logicalAddress,
      artifact: deepFreezeSnapshot(
        snapshot(artifactSnapshot, "anchor artifact input"),
      ),
    }),
  );
  return authenticateFinalizedJson(
    logicalAddress,
    artifactSnapshot,
    anchored,
    deps,
    validate,
    hashArtifact,
  );
}

function parseCanonicalKeyClaim(value: string): { identifier: string } | null {
  if (value.normalize("NFC") !== value) return null;
  const match = KEY_CLAIM.exec(value);
  if (!match) return null;
  const query = match[2];
  if (query === undefined) return { identifier: match[1]! };
  const keys: string[] = [];
  for (const parameter of query.split("&")) {
    const equals = parameter.indexOf("=");
    if (equals <= 0 || equals !== parameter.lastIndexOf("=")) return null;
    const key = parameter.slice(0, equals);
    const parameterValue = parameter.slice(equals + 1);
    if (
      !key ||
      /[:?&=]/.test(key) ||
      /[:?&=]/.test(parameterValue) ||
      /%(?!3A|3F|26|3D|25)/.test(key) ||
      /%(?!3A|3F|26|3D|25)/.test(parameterValue) ||
      keys.includes(key)
    ) {
      return null;
    }
    keys.push(key);
  }
  if (!keys.every((key, index) => index === 0 || keys[index - 1]! < key)) return null;
  return { identifier: match[1]! };
}

/** Exact proof supplied to the DACS-2 §7.3.9 self-signed method. */
export interface SelfSignedMethodInput {
  assertion: string;
  /** Method-native Ed25519 signature as 128 lowercase hex characters. */
  signature: string;
}

export interface SelfSignedAttestationArtifact {
  assertionVersion: "1";
  subject: string;
  assertion: string;
  signature: string;
}

export interface SelfSignedAnchorInput {
  logicalAddress: string;
  artifact: SelfSignedAttestationArtifact;
}

export function selfSignedAssertionBytes(assertion: string): Uint8Array {
  if (!parseCanonicalKeyClaim(assertion)) {
    throw new DacsError(
      "self-signed assertion must be a canonical key:<64-lowercase-hex> ClaimReference",
    );
  }
  return signedBytes(SELF_SIGNED_ASSERTION_SEPARATOR, sha256Hex(assertion));
}

/** DACS-2 CM-2 logical address for self-signed method evidence. */
export function selfSignedAssertionAddress(
  jobId: string,
  subject: string,
  recipeVersion: number,
): string {
  const claim = parseCanonicalKeyClaim(subject);
  if (!claim || !jobId || !Number.isSafeInteger(recipeVersion) || recipeVersion <= 0) {
    throw new DacsError("self-signed assertion address requires current job/claim/version");
  }
  return (
    `dacs2:evidence:${encodeAddressSegment(jobId)}:key:` +
    `${encodeAddressSegment(claim.identifier)}:v${recipeVersion}`
  );
}

function claimParts(claim: string): { scheme: string; identifier: string } {
  if (claim.normalize("NFC") !== claim) {
    throw new DacsError("Vet subject must be NFC-normalised");
  }
  const colon = claim.indexOf(":");
  if (colon <= 0 || !/^[a-z][a-z0-9-]*$/.test(claim.slice(0, colon))) {
    throw new DacsError("Vet subject must be a canonical ClaimReference");
  }
  const scheme = claim.slice(0, colon);
  const identifier = claim.slice(colon + 1).split("?", 1)[0]!;
  if (!identifier) throw new DacsError("Vet subject ClaimReference has no identifier");
  return { scheme, identifier };
}

function reasonFor(decision: VerificationDecision): string {
  switch (decision) {
    case "pass":
      return "authority confirmed claim";
    case "fail":
      return "authority contradicted claim";
    case "indeterminate":
      return "authority response was inconclusive";
    case "error":
      return "verification could not complete";
    default:
      return assertNever(decision, "verification decision");
  }
}

function verifyResultFields(
  decision: VerificationDecision,
  fields: Omit<VerifyResult, "signature" | "decision">,
): Omit<VerifyResult, "signature"> {
  switch (decision) {
    case "pass":
      return { ...fields, decision: "pass" };
    case "fail":
      return { ...fields, decision: "fail" };
    case "indeterminate":
      return { ...fields, decision: "indeterminate" };
    case "error":
      return { ...fields, decision: "error" };
    default:
      return assertNever(decision, "verification decision");
  }
}

function mapProxyStatus(
  httpStatus: number,
  negativeMatch: boolean,
): VerificationDecision | null {
  if (httpStatus >= 200 && httpStatus < 300) return null;
  if (httpStatus === 404) return negativeMatch ? "indeterminate" : "fail";
  return "error";
}

export interface VetProxyResult {
  status: number;
  /** Exact UTF-8 authority response bytes used for parsing and raw-byte hashing. */
  body: string;
  /** Independently resolvable SR-2 reference to those exact response bytes. */
  attestation: AttestationRef;
  fetchedAt: number;
  complete?: boolean;
}

function isVetProxyResult(value: unknown): value is VetProxyResult {
  if (!isExactJsonRecord(value)) return false;
  return (
    hasExactKeys(value, [
      "status",
      "body",
      "attestation",
      "fetchedAt",
      ...(value.complete === undefined ? [] : ["complete"]),
    ]) &&
    Number.isSafeInteger(value.status) &&
    (value.status as number) >= 100 &&
    (value.status as number) <= 599 &&
    typeof value.body === "string" &&
    isAttestationRef(value.attestation) &&
    Number.isSafeInteger(value.fetchedAt) &&
    (value.fetchedAt as number) >= 0 &&
    (value.complete === undefined || typeof value.complete === "boolean")
  );
}

/** CORE §5.1 finalized SR-2 receipt used by the current Vet write path. */
export interface FinalizedVetAnchorReceipt {
  receiptVersion: "1";
  substrate: string;
  finalityProfile: string;
  logicalAddress: string;
  nativeAddress: string;
  contentHash: string;
  transactionRef: { kind: string; value: string };
  writer: string;
  nonce?: string;
  state: "finalized";
  observationDisposition: "established";
  observedAt: number;
  blockRef: { id: string; height?: string; timestamp?: number };
  evidence: { kind: string; value: string };
}

export interface FinalizedVetAnchor {
  ref: AttestationRef;
  receipt: FinalizedVetAnchorReceipt;
}

export interface VetProduction {
  record: CompositeVerificationRecord;
  recordRef: AttestationRef;
  anchorReceipt: FinalizedVetAnchorReceipt;
}

export interface VetMethodOutcome {
  decision: VerificationDecision;
  attestation: AttestationRef;
  fetchedAt: number;
  verifiedAt: number;
  data?: Record<string, unknown>;
}

/**
 * Durable state for one immutable Vet output namespace. The operation key is
 * the composite logical address; `operationHash` binds every semantic input to
 * that namespace. A `*-submitting` state is deliberately reconciliation-only
 * after restart: a process may submit only when it performed that exact CAS.
 */
export type VetOperationCheckpoint =
  | {
      operationVersion: "1";
      operationKey: string;
      operationHash: string;
      stage: "intent";
    }
  | {
      operationVersion: "1";
      operationKey: string;
      operationHash: string;
      stage: "method-complete";
      methodOutcome: VetMethodOutcome;
      methodOutcomeHash: string;
    }
  | {
      operationVersion: "1";
      operationKey: string;
      operationHash: string;
      stage: "result-submitting";
      resultAddress: string;
      result: VerifyResult;
      resultArtifactHash: string;
    }
  | {
      operationVersion: "1";
      operationKey: string;
      operationHash: string;
      stage: "result-finalized";
      resultAddress: string;
      result: VerifyResult;
      resultArtifactHash: string;
      resultAnchor: FinalizedVetAnchor;
    }
  | {
      operationVersion: "1";
      operationKey: string;
      operationHash: string;
      stage: "composite-submitting";
      resultAddress: string;
      result: VerifyResult;
      resultArtifactHash: string;
      resultAnchor: FinalizedVetAnchor;
      recordAddress: string;
      record: CompositeVerificationRecord;
      recordArtifactHash: string;
    }
  | {
      operationVersion: "1";
      operationKey: string;
      operationHash: string;
      stage: "complete";
      resultAddress: string;
      result: VerifyResult;
      resultArtifactHash: string;
      resultAnchor: FinalizedVetAnchor;
      recordAddress: string;
      record: CompositeVerificationRecord;
      recordArtifactHash: string;
      recordAnchor: FinalizedVetAnchor;
    };

/**
 * Durable, atomic operation journal. A `null` load must mean definitively absent;
 * lookup errors are indeterminate. `compareAndSet` compares exact canonical
 * checkpoint bytes and durably commits `next` before returning exact `true`.
 * `runOnce` durably journals the exact step input, serializes/fences concurrent
 * callers, invokes `execute` at most once, and durably stores either its exact
 * result or terminal failure. A retry replays that result/failure and never
 * invokes the executor again. This is the boundary that closes the unavoidable
 * process-crash gap between an external method/sign/anchor call and WAL update.
 */
export interface VetOperationStore {
  load: (operationKey: string) => Promise<unknown>;
  compareAndSet: (input: {
    operationKey: string;
    expected: Readonly<VetOperationCheckpoint> | null;
    next: Readonly<VetOperationCheckpoint>;
  }) => Promise<boolean>;
  runOnce: (input: {
    operationKey: string;
    operationHash: string;
    step:
      | "method"
      | "method-evidence"
      | "requirement-qualification"
      | "verify-result"
      | "verify-result-anchor"
      | "composite"
      | "composite-anchor";
    inputHash: string;
    execute: () => Promise<unknown>;
  }) => Promise<unknown>;
}

export type PartyVetEffectAuthorizationVerdict =
  | { status: "authorized" }
  | {
      status: "rejected";
      reason: "fenced" | "expired" | "indeterminate";
    };

export type PartyVetAuthorizedRunResult =
  | { status: "complete"; value: unknown }
  | {
      status: "authorization-rejected";
      reason: "fenced" | "expired" | "indeterminate";
    };

/**
 * Party-Vet effect journal. Authorization runs after the step is serialized
 * but before `execute`; a rejection is returned without journaling a success
 * or terminal failure, so a newer lease generation can recover the same step.
 */
export interface PartyVetOperationStore extends VetOperationStore {
  runOnceAuthorized: (input: {
    operationKey: string;
    operationHash: string;
    step: Parameters<VetOperationStore["runOnce"]>[0]["step"];
    inputHash: string;
    authorize: () => Promise<PartyVetEffectAuthorizationVerdict>;
    execute: () => Promise<unknown>;
  }) => Promise<PartyVetAuthorizedRunResult>;
}

export interface VetDeps {
  proxyFetch: (req: {
    url: string;
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
  }) => Promise<VetProxyResult>;
  nowMs: () => number;
  parserEngine?: ParserEngine;
  /** Verifier signer used for both VerifyResults and the composite record. */
  componentSigner: BuildComponentSignatureOptions;
  /**
   * Idempotently submit the exact canonical artifact bytes and reconcile the
   * same transaction until CORE §5.1 `finalized`. Response loss MUST be
   * recovered by logical address + content hash, never by creating a second
   * logical record.
   */
  anchorFinalizedArtifact: (input: {
    logicalAddress: string;
    artifact: Readonly<Record<string, unknown>>;
  }) => Promise<FinalizedVetAnchor>;
  /** Cryptographically authenticate the binding-specific receipt evidence. */
  verifyFinalizedAnchor: (input: {
    logicalAddress: string;
    artifact: Readonly<Record<string, unknown>>;
    ref: Readonly<AttestationRef>;
    receipt: Readonly<FinalizedVetAnchorReceipt>;
  }) => Promise<boolean> | boolean;
  /** Independent SR-2 readback of the exact finalized artifact. */
  readAnchoredJson: (
    ref: Readonly<AttestationRef>,
  ) => Promise<Record<string, unknown> | null>;
  /**
   * Exact-hash lookup used before submission and to reconcile response loss.
   * `null` means definitely absent; errors are indeterminate and fail closed.
   */
  resolveFinalizedArtifact: (input: {
    logicalAddress: string;
    contentHash: string;
  }) => Promise<FinalizedVetAnchor | null>;
  /** Required durable WAL/CAS seam for restart-safe Vet production. */
  operationStore: VetOperationStore;
  /**
   * Method-specific enforcement of the exact authenticated
   * ClaimRequirement.parameters against extracted, attested data. Required
   * whenever `parameters` is present; only exact boolean `true` is a match.
   */
  matchRequirementParameters?: (input: {
    requirement: Readonly<CompositeClaimRequirement>;
    subject: string;
    recipe: Readonly<RecipeDescriptor & { signature: ComponentSignature }>;
    method: Readonly<VerificationMethod>;
    decision: VerificationDecision;
    attestation: Readonly<AttestationRef>;
    data?: Readonly<Record<string, unknown>>;
  }) => Promise<boolean> | boolean;
}

export interface VetRequest {
  jobId: string;
  /** Counterparty primary ClaimReference. */
  subject: string;
  /** Hash of the exact IdentityBundle this run evaluates. */
  bundleHash: string;
  requirement: CompositeBundleRequirement;
  /** Exact, steward-authenticated recipe returned by resolveRecipe(). */
  recipe: AuthenticatedRecipeDescriptor;
  classification?: "freshness" | "dealSpecific";
  supplementary?: SupplementarySignal[];
  warnings?: VerificationWarning[];
  selfSigned?: SelfSignedMethodInput;
}

export interface PartyVetAttemptRequest {
  requirementPath: PartyVetRequirementPath;
  claimSubject: string;
  /** Exact generation-fenced recipe pin produced by #143. */
  recipePin: DurableSessionRecipePin;
  methodInput: PartyVetMethodInput;
}

export interface PartyVetRequest {
  jobId: string;
  evaluatedParty: string;
  identityBundle: IdentityBundle;
  requirement: CompositeBundleRequirement;
  attempts: PartyVetAttemptRequest[];
  /** PCR-6/CRQ-1 job-wide registry authority, including pure presence runs. */
  sessionRecipeRegistrySnapshot?: DurableSessionRecipeRegistrySnapshot;
  supplementary?: SupplementarySignal[];
  warnings?: VerificationWarning[];
}

/** Exact active-session coordinates for one native Demos CCI TLSN gate. */
export interface PartyVetNativeCciTlsnInput {
  proofHash: string;
  /** Independently retained active-session nonce; it must equal the bundle nonce. */
  sessionNonce: string;
  expectedServer: string;
  maxResolutionAgeSec: number;
  maxProofAgeSec: number;
  maxPresentationAgeSec: number;
}

/**
 * Party Vet request with mandatory native CCI TLSN gates. The ordinary Vet
 * request remains unchanged: native commitments never become external recipe
 * attempts.
 */
export interface PartyVetWithNativeCciTlsnRequest {
  vet: PartyVetRequest;
  nativeCciTlsn: PartyVetNativeCciTlsnInput[];
}

export interface PartyVetNativeCciTlsnQualifierInput {
  subject: string;
  bundle: IdentityBundle;
  proofHash: string;
  context: {
    jobId: string;
    expectedPresenter: string;
    sessionNonce: string;
    expectedServer: string;
    /** Trusted Party Vet clock sample; callers cannot supply this value. */
    evaluatedAt: number;
    maxResolutionAgeSec: number;
    maxProofAgeSec: number;
    maxPresentationAgeSec: number;
  };
}

export type PartyVetNativeCciTlsnQualifier = (
  input: Readonly<PartyVetNativeCciTlsnQualifierInput>,
) => Promise<CciTlsnDisposition> | CciTlsnDisposition;

/** Compact trust-bearing record retained inside the signed, durable CVR. */
export interface PartyVetNativeCciTlsnEvidence {
  evidenceVersion: "1";
  subject: string;
  claimRef: string;
  jobId: string;
  sessionNonce: string;
  expectedServer: string;
  bundleHash: string;
  proofHash: string;
  evaluatedAt: number;
  bundlePresentedAt: number;
  claimObservedAt: number;
  resolutionObservedAt: number;
  verifiedAt: number;
  authority: string;
  nativeEvidenceHash?: string;
}

export interface PartyVetWithNativeCciTlsnProduction extends VetProduction {
  /** Same canonical evidence encoded in the record's native CCI signals. */
  nativeCciTlsn: PartyVetNativeCciTlsnEvidence[];
}

export { PARTY_VET_NATIVE_CCI_TLSN_SIGNAL_TYPE } from "./partyVetPlan.js";

/** Additional trust capabilities required by the public party-scoped producer. */
export interface PartyVetDeps<TKey> extends VetDeps {
  operationStore: PartyVetOperationStore;
  /** Authenticate BP-4 over the exact captured bundle hash. */
  verifyIdentityPresentation: (input: {
    bundle: Readonly<IdentityBundle>;
    signedBytes: Uint8Array;
  }) => Promise<boolean> | boolean;
  /** Optional scheme-specific DACS-1 step (6) proof for a non-key selector. */
  isPresentedClaimControlled?: (input: {
    bundle: Readonly<IdentityBundle>;
    claim: Readonly<BundleClaim>;
  }) => Promise<boolean> | boolean;
  /** Role policy, key resolution and cryptographic verifier for signed components. */
  componentVerifier: VerifyComponentSignatureDeps<TKey>;
  /**
   * Current generation-fenced session authority. Durable recipe pins carry
   * immutable selection evidence only and never authorize fresh effects.
   */
  sessionEffectAuthority: {
    store: FencedSessionStoreV2;
    leaseToken: SessionLeaseToken;
  };
}

const VET_REQUEST_KEYS = new Set([
  "jobId",
  "subject",
  "bundleHash",
  "requirement",
  "recipe",
  "classification",
  "supplementary",
  "warnings",
  "selfSigned",
]);

const REQUIRED_VET_REQUEST_KEYS = [
  "jobId",
  "subject",
  "bundleHash",
  "requirement",
  "recipe",
] as const;

/**
 * Capture the request without performing property reads. In particular, the
 * authenticated recipe provenance check and the later snapshot must operate on
 * the same object. Reading `request.recipe` and then cloning `request` would
 * allow an accessor to return a branded recipe for the first read and forged
 * recipe bytes for the clone.
 */
function captureVetRequest(source: VetRequest): VetRequest {
  if (!isRecord(source) || nodeTypes.isProxy(source)) {
    throw new DacsError("Vet request must be a plain record");
  }
  let descriptors: PropertyDescriptorMap;
  try {
    const prototype = Object.getPrototypeOf(source);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new DacsError("Vet request must be a plain record");
    }
    if (Object.getOwnPropertySymbols(source).length !== 0) {
      throw new DacsError("Vet request cannot contain symbol fields");
    }
    descriptors = Object.getOwnPropertyDescriptors(source);
  } catch (error) {
    if (error instanceof DacsError) throw error;
    throw new DacsError("Vet request fields could not be captured");
  }

  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key]!;
    if (
      !VET_REQUEST_KEYS.has(key) ||
      descriptor.enumerable !== true ||
      !("value" in descriptor) ||
      descriptor.value === undefined
    ) {
      throw new DacsError(
        "Vet request must contain only defined own enumerable data properties",
      );
    }
  }
  for (const key of REQUIRED_VET_REQUEST_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(descriptors, key)) {
      throw new DacsError(`Vet request is missing required field ${key}`);
    }
  }

  const recipe = descriptors.recipe!.value;
  if (!isAuthenticatedRecipeDescriptor(recipe)) {
    throw new DacsError(
      "Vet requires an exact steward-authenticated recipe returned by resolveRecipe",
    );
  }

  const captured: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const [key, descriptor] of Object.entries(descriptors)) {
    Object.defineProperty(captured, key, {
      value: descriptor.value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return deepFreezeSnapshot(
    snapshot(captured, "Vet request"),
  ) as unknown as VetRequest;
}

function denseOwnArrayValues(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || nodeTypes.isProxy(value)) {
    throw new DacsError(`${label} must be a dense intrinsic array`);
  }
  let prototype: object | null;
  let keys: (string | symbol)[];
  let descriptors: PropertyDescriptorMap;
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
    descriptors = Object.getOwnPropertyDescriptors(
      value,
    ) as unknown as PropertyDescriptorMap;
  } catch {
    throw new DacsError(`${label} could not be captured`);
  }
  if (
    prototype !== Array.prototype ||
    keys.length !== value.length + 1 ||
    !keys.includes("length")
  ) {
    throw new DacsError(`${label} must be a dense intrinsic array`);
  }
  const result: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !("value" in descriptor) ||
      descriptor.value === undefined
    ) {
      throw new DacsError(`${label} must contain only own data elements`);
    }
    result.push(descriptor.value);
  }
  return result;
}

function capturePartyVetRequest(source: PartyVetRequest): PartyVetRequest {
  const descriptors = exactOwnDataDescriptors(
    source,
    [
      "jobId",
      "evaluatedParty",
      "identityBundle",
      "requirement",
      "attempts",
    ],
    ["sessionRecipeRegistrySnapshot", "supplementary", "warnings"],
    "party Vet request",
  );
  const attempts = denseOwnArrayValues(
    descriptors.attempts!.value,
    "party Vet attempts",
  ).map((raw, index): PartyVetAttemptRequest => {
    const attempt = exactOwnDataDescriptors(
      raw,
      ["requirementPath", "claimSubject", "recipePin", "methodInput"],
      [],
      `party Vet attempt ${index}`,
    );
    const recipePin = attempt.recipePin!.value;
    if (!isDurableSessionRecipePin(recipePin)) {
      throw new DacsError(
        `party Vet attempt ${index} requires a runtime-authenticated durable recipe pin`,
      );
    }
    return deepFreezeSnapshot({
      requirementPath: snapshot(
        attempt.requirementPath!.value,
        `party Vet attempt ${index} requirement path`,
      ),
      claimSubject: attempt.claimSubject!.value,
      recipePin,
      methodInput: snapshot(
        attempt.methodInput!.value,
        `party Vet attempt ${index} method input`,
      ),
    }) as PartyVetAttemptRequest;
  });
  const sessionSnapshot = descriptors.sessionRecipeRegistrySnapshot?.value;
  if (
    sessionSnapshot !== undefined &&
    !isDurableSessionRecipeRegistrySnapshot(sessionSnapshot)
  ) {
    throw new DacsError(
      "party Vet requires a runtime-authenticated session registry snapshot",
    );
  }
  return deepFreezeSnapshot({
    jobId: descriptors.jobId!.value,
    evaluatedParty: descriptors.evaluatedParty!.value,
    identityBundle: snapshot(
      descriptors.identityBundle!.value,
      "party Vet IdentityBundle",
    ),
    requirement: snapshot(
      descriptors.requirement!.value,
      "party Vet BundleRequirement",
    ),
    attempts,
    ...(sessionSnapshot !== undefined
      ? { sessionRecipeRegistrySnapshot: sessionSnapshot }
      : {}),
    ...(descriptors.supplementary
      ? {
          supplementary: snapshot(
            descriptors.supplementary.value,
            "party Vet supplementary signals",
          ),
        }
      : {}),
    ...(descriptors.warnings
      ? {
          warnings: snapshot(
            descriptors.warnings.value,
            "party Vet warnings",
          ),
        }
      : {}),
  }) as unknown as PartyVetRequest;
}

function captureNativeCciTlsnInputs(
  source: unknown,
): PartyVetNativeCciTlsnInput[] {
  const entries = denseOwnArrayValues(
    source,
    "party Vet native CCI TLSN inputs",
  );
  if (entries.length === 0 || entries.length > 64) {
    throw new DacsError(
      "party Vet native CCI TLSN inputs must contain between 1 and 64 entries",
    );
  }
  const captured = entries.map((entry, index): PartyVetNativeCciTlsnInput => {
    const descriptors = exactOwnDataDescriptors(
      entry,
      [
        "proofHash",
        "sessionNonce",
        "expectedServer",
        "maxResolutionAgeSec",
        "maxProofAgeSec",
        "maxPresentationAgeSec",
      ],
      [],
      `party Vet native CCI TLSN input ${index}`,
    );
    const proofHash = descriptors.proofHash!.value;
    const sessionNonce = descriptors.sessionNonce!.value;
    const expectedServer = descriptors.expectedServer!.value;
    const ages = [
      descriptors.maxResolutionAgeSec!.value,
      descriptors.maxProofAgeSec!.value,
      descriptors.maxPresentationAgeSec!.value,
    ];
    if (
      typeof proofHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(proofHash) ||
      typeof sessionNonce !== "string" ||
      sessionNonce.length === 0 ||
      sessionNonce.length > 256 ||
      sessionNonce.trim() !== sessionNonce ||
      sessionNonce.normalize("NFC") !== sessionNonce ||
      /[\u0000-\u001f\u007f]/.test(sessionNonce) ||
      !isCanonicalDomainHostname(expectedServer) ||
      ages.some((age) =>
        typeof age !== "number" ||
        !Number.isSafeInteger(age) ||
        age < 0 ||
        !Number.isSafeInteger(age * 1_000))
    ) {
      throw new DacsError(`party Vet native CCI TLSN input ${index} is malformed`);
    }
    return {
      proofHash,
      sessionNonce,
      expectedServer,
      maxResolutionAgeSec: ages[0] as number,
      maxProofAgeSec: ages[1] as number,
      maxPresentationAgeSec: ages[2] as number,
    };
  }).sort((left, right) => left.proofHash.localeCompare(right.proofHash));
  if (captured.some((entry, index) =>
    index > 0 && captured[index - 1]!.proofHash === entry.proofHash)) {
    throw new DacsError("party Vet native CCI TLSN inputs repeat a proof hash");
  }
  return deepFreezeSnapshot(captured);
}

function capturePartyVetWithNativeCciTlsnRequest(
  source: PartyVetWithNativeCciTlsnRequest,
): {
  vet: PartyVetRequest;
  nativeCciTlsn: PartyVetNativeCciTlsnInput[];
} {
  const descriptors = exactOwnDataDescriptors(
    source,
    ["vet", "nativeCciTlsn"],
    [],
    "party Vet native CCI request",
  );
  const vet = capturePartyVetRequest(
    descriptors.vet!.value as PartyVetRequest,
  );
  requireCanonicalJobId(vet.jobId, "party Vet native CCI jobId");
  if (!isIdentityBundle(vet.identityBundle)) {
    throw new DacsError("party Vet native CCI requires a current IdentityBundle");
  }
  if (
    !isCanonicalClaimReference(vet.evaluatedParty) ||
    Buffer.byteLength(vet.evaluatedParty, "utf8") > 4_096 ||
    vet.identityBundle.presentedBy !== vet.evaluatedParty
  ) {
    throw new DacsError(
      "party Vet native CCI requires the exact bounded bundle presenter",
    );
  }
  const nativeCciTlsn = captureNativeCciTlsnInputs(
    descriptors.nativeCciTlsn!.value,
  );
  const claimRefs = vet.identityBundle.claims.map((claim) => claim.ref);
  for (const input of nativeCciTlsn) {
    if (vet.identityBundle.sessionNonce !== input.sessionNonce) {
      throw new DacsError(
        "party Vet native CCI session nonce does not match the IdentityBundle",
      );
    }
    const ref = `cci-tlsn:${input.proofHash}`;
    if (claimRefs.filter((candidate) => candidate === ref).length !== 1) {
      throw new DacsError(
        "party Vet native CCI proof must occur exactly once in the IdentityBundle",
      );
    }
  }
  if ((vet.supplementary ?? []).some((signal) =>
    isRecord(signal) &&
    signal.source === "cci-tlsn" &&
    signal.signalType === PARTY_VET_NATIVE_CCI_TLSN_SIGNAL_TYPE)) {
    throw new DacsError(
      "party Vet native CCI signals are SDK-owned and cannot be supplied by the caller",
    );
  }
  return deepFreezeSnapshot({ vet, nativeCciTlsn });
}

function isSafeNativeTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Exact validator for the compact native evidence encoded in a CVR signal. */
export function isPartyVetNativeCciTlsnEvidence(
  value: unknown,
): value is PartyVetNativeCciTlsnEvidence {
  if (!isExactJsonRecord(value)) return false;
  const optional = value.nativeEvidenceHash === undefined
    ? []
    : ["nativeEvidenceHash"];
  if (!hasExactKeys(value, [
    "evidenceVersion",
    "subject",
    "claimRef",
    "jobId",
    "sessionNonce",
    "expectedServer",
    "bundleHash",
    "proofHash",
    "evaluatedAt",
    "bundlePresentedAt",
    "claimObservedAt",
    "resolutionObservedAt",
    "verifiedAt",
    "authority",
    ...optional,
  ])) return false;
  if (typeof value.subject !== "string" || typeof value.jobId !== "string") {
    return false;
  }
  if (
    !isCanonicalClaimReference(value.subject) ||
    Buffer.byteLength(value.subject, "utf8") > 4_096
  ) return false;
  try {
    requireCanonicalJobId(value.jobId, "native CCI Vet evidence jobId");
  } catch {
    return false;
  }
  return (
    value.evidenceVersion === "1" &&
    typeof value.proofHash === "string" &&
    /^[0-9a-f]{64}$/.test(value.proofHash) &&
    value.claimRef === `cci-tlsn:${value.proofHash}` &&
    typeof value.sessionNonce === "string" &&
    value.sessionNonce.length > 0 &&
    value.sessionNonce.length <= 256 &&
    value.sessionNonce.trim() === value.sessionNonce &&
    value.sessionNonce.normalize("NFC") === value.sessionNonce &&
    !/[\u0000-\u001f\u007f]/.test(value.sessionNonce) &&
    isCanonicalDomainHostname(value.expectedServer) &&
    typeof value.bundleHash === "string" &&
    /^[0-9a-f]{64}$/.test(value.bundleHash) &&
    isSafeNativeTime(value.evaluatedAt) &&
    isSafeNativeTime(value.bundlePresentedAt) &&
    isSafeNativeTime(value.claimObservedAt) &&
    isSafeNativeTime(value.resolutionObservedAt) &&
    isSafeNativeTime(value.verifiedAt) &&
    value.claimObservedAt <= value.bundlePresentedAt &&
    value.claimObservedAt <= value.resolutionObservedAt &&
    value.bundlePresentedAt <= value.verifiedAt &&
    value.resolutionObservedAt <= value.verifiedAt &&
    value.verifiedAt <= value.evaluatedAt &&
    typeof value.authority === "string" &&
    value.authority.length > 0 &&
    Buffer.byteLength(value.authority, "utf8") <= 512 &&
    value.authority.trim() === value.authority &&
    value.authority.normalize("NFC") === value.authority &&
    !/[\u0000-\u001f\u007f]/.test(value.authority) &&
    (value.nativeEvidenceHash === undefined ||
      (typeof value.nativeEvidenceHash === "string" &&
        /^[0-9a-f]{64}$/.test(value.nativeEvidenceHash)))
  );
}

/**
 * Decode the exact SDK-owned signal shape. This does not authenticate the
 * containing CVR; untrusted records must pass strict CVR verification first.
 */
export function readPartyVetNativeCciTlsnEvidence(
  signal: unknown,
): PartyVetNativeCciTlsnEvidence | null {
  if (
    !isSupplementarySignal(signal) ||
    signal.source !== "cci-tlsn" ||
    signal.signalType !== PARTY_VET_NATIVE_CCI_TLSN_SIGNAL_TYPE ||
    typeof signal.value !== "string" ||
    Buffer.byteLength(signal.value, "utf8") > 16 * 1024 ||
    signal.attestation !== undefined
  ) return null;
  try {
    const parsed = JSON.parse(signal.value) as unknown;
    if (
      !isPartyVetNativeCciTlsnEvidence(parsed) ||
      canonicalize(parsed) !== signal.value ||
      parsed.verifiedAt !== signal.observedAt
    ) return null;
    return deepFreezeSnapshot(parsed);
  } catch {
    return null;
  }
}

interface CapturedPartyVetDeps<TKey> {
  vet: VetDeps;
  runOnceAuthorized: PartyVetOperationStore["runOnceAuthorized"];
  verifyIdentityPresentation: PartyVetDeps<TKey>["verifyIdentityPresentation"];
  isPresentedClaimControlled?: PartyVetDeps<TKey>["isPresentedClaimControlled"];
  componentVerifier: VerifyComponentSignatureDeps<TKey>;
  sessionEffectAuthority: {
    claimCheckpoint: FencedSessionStoreV2["claimCheckpoint"];
    leaseToken: Readonly<SessionLeaseToken>;
  };
}

function capturePartyVetDeps<TKey>(
  source: PartyVetDeps<TKey>,
): CapturedPartyVetDeps<TKey> {
  try {
    const baseKeys = [
      "proxyFetch",
      "nowMs",
      "componentSigner",
      "anchorFinalizedArtifact",
      "verifyFinalizedAnchor",
      "readAnchoredJson",
      "resolveFinalizedArtifact",
      "operationStore",
    ] as const;
    const optionalBaseKeys = [
      "matchRequirementParameters",
      "parserEngine",
    ] as const;
    const descriptors = exactOwnDataDescriptors(
      source,
      [
        ...baseKeys,
        "verifyIdentityPresentation",
        "componentVerifier",
        "sessionEffectAuthority",
      ],
      [...optionalBaseKeys, "isPresentedClaimControlled"],
      "party Vet dependencies",
    );
    const baseSource = Object.create(null) as Record<string, unknown>;
    for (const key of [...baseKeys, ...optionalBaseKeys]) {
      const descriptor = descriptors[key];
      if (!descriptor) continue;
      Object.defineProperty(baseSource, key, {
        value: descriptor.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    const vet = captureVetDeps(baseSource as unknown as VetDeps);
    const partyStoreDescriptors = exactOwnDataDescriptors(
      descriptors.operationStore!.value,
      ["load", "compareAndSet", "runOnce", "runOnceAuthorized"],
      [],
      "party Vet operation store",
    );
    const rawRunOnceAuthorized = exactCallback<
      PartyVetOperationStore["runOnceAuthorized"]
    >(
      partyStoreDescriptors.runOnceAuthorized!.value,
      "party Vet operation store runOnceAuthorized",
    );
    const rawVerifyIdentityPresentation = exactCallback<
      PartyVetDeps<TKey>["verifyIdentityPresentation"]
    >(
      descriptors.verifyIdentityPresentation!.value,
      "party Vet identity presentation verifier",
    );
    const rawIsPresentedClaimControlled = descriptors.isPresentedClaimControlled
      ? exactCallback<NonNullable<PartyVetDeps<TKey>["isPresentedClaimControlled"]>>(
          descriptors.isPresentedClaimControlled.value,
          "party Vet presented-claim control verifier",
        )
      : undefined;
    const componentSource = descriptors.componentVerifier!.value;
    const componentDescriptors = exactOwnDataDescriptors(
      componentSource,
      ["isSignerAuthorized", "resolvePublicKey", "verify"],
      [],
      "party Vet component verifier",
    );
    const rawAuthorize = exactCallback<
      VerifyComponentSignatureDeps<TKey>["isSignerAuthorized"]
    >(
      componentDescriptors.isSignerAuthorized!.value,
      "party Vet component signer policy",
    );
    const rawResolvePublicKey = exactCallback<
      VerifyComponentSignatureDeps<TKey>["resolvePublicKey"]
    >(
      componentDescriptors.resolvePublicKey!.value,
      "party Vet component key resolver",
    );
    const rawVerify = exactCallback<
      VerifyComponentSignatureDeps<TKey>["verify"]
    >(
      componentDescriptors.verify!.value,
      "party Vet component signature verifier",
    );
    const authorityDescriptors = exactOwnDataDescriptors(
      descriptors.sessionEffectAuthority!.value,
      ["store", "leaseToken"],
      [],
      "party Vet session effect authority",
    );
    const store = authorityDescriptors.store!.value;
    if (!isRecord(store) || nodeTypes.isProxy(store)) {
      throw new DacsError("party Vet session effect store is malformed");
    }
    const storeDescriptors = Object.getOwnPropertyDescriptors(store);
    const apiVersion = storeDescriptors.apiVersion;
    const claimCheckpoint = storeDescriptors.claimCheckpoint;
    if (
      !apiVersion ||
      apiVersion.enumerable !== true ||
      !("value" in apiVersion) ||
      apiVersion.value !== FENCED_SESSION_STORE_VERSION ||
      !claimCheckpoint ||
      claimCheckpoint.enumerable !== true ||
      !("value" in claimCheckpoint)
    ) {
      throw new DacsError("party Vet requires FencedSessionStoreV2 effect authority");
    }
    const rawClaimCheckpoint = exactCallback<FencedSessionStoreV2["claimCheckpoint"]>(
      claimCheckpoint.value,
      "party Vet session claimCheckpoint",
    );
    const leaseDescriptors = exactOwnDataDescriptors(
      authorityDescriptors.leaseToken!.value,
      ["owner", "generation"],
      [],
      "party Vet current lease token",
    );
    const owner = leaseDescriptors.owner!.value;
    const generation = leaseDescriptors.generation!.value;
    if (
      typeof owner !== "string" ||
      owner.length === 0 ||
      owner.trim() !== owner ||
      !Number.isSafeInteger(generation) ||
      (generation as number) <= 0
    ) {
      throw new DacsError("party Vet current lease token is malformed");
    }
    return {
      vet,
      runOnceAuthorized: (input) => Reflect.apply(
        rawRunOnceAuthorized,
        INERT_VET_RECEIVER,
        [input],
      ),
      verifyIdentityPresentation: (input) => Reflect.apply(
        rawVerifyIdentityPresentation,
        INERT_VET_RECEIVER,
        [input],
      ),
      ...(rawIsPresentedClaimControlled
        ? {
            isPresentedClaimControlled: (input: {
              bundle: Readonly<IdentityBundle>;
              claim: Readonly<BundleClaim>;
            }) => Reflect.apply(
              rawIsPresentedClaimControlled,
              INERT_VET_RECEIVER,
              [input],
            ),
          }
        : {}),
      componentVerifier: Object.freeze({
        isSignerAuthorized: (
          artifact: Parameters<
            VerifyComponentSignatureDeps<TKey>["isSignerAuthorized"]
          >[0],
          signature: Parameters<
            VerifyComponentSignatureDeps<TKey>["isSignerAuthorized"]
          >[1],
        ) => Reflect.apply(
          rawAuthorize,
          INERT_VET_RECEIVER,
          [artifact, signature],
        ),
        resolvePublicKey: (
          signature: Parameters<
            VerifyComponentSignatureDeps<TKey>["resolvePublicKey"]
          >[0],
        ) => Reflect.apply(
          rawResolvePublicKey,
          INERT_VET_RECEIVER,
          [signature],
        ),
        verify: (
          input: Parameters<VerifyComponentSignatureDeps<TKey>["verify"]>[0],
        ) => Reflect.apply(
          rawVerify,
          INERT_VET_RECEIVER,
          [input],
        ),
      }),
      sessionEffectAuthority: Object.freeze({
        claimCheckpoint: (input: Parameters<
          FencedSessionStoreV2["claimCheckpoint"]
        >[0]) => Reflect.apply(
          rawClaimCheckpoint,
          INERT_VET_RECEIVER,
          [input],
        ),
        leaseToken: Object.freeze({
          owner,
          generation: generation as number,
        }),
      }),
    };
  } catch {
    throw new DacsError(
      "party Vet dependencies must expose stable trusted capabilities",
    );
  }
}

type PartyVetEffectStep =
  | "party-plan"
  | Parameters<VetOperationStore["runOnce"]>[0]["step"];

function capturePartyEffectClaim(value: unknown): CheckpointClaimResult {
  const captured = snapshot(value, "party Vet session effect claim");
  if (!isRecord(captured)) {
    throw new DacsError("party Vet session effect claim is malformed");
  }
  if (captured.ok === true) {
    if (!hasExactKeys(captured, ["ok", "record"])) {
      throw new DacsError("party Vet successful effect claim is malformed");
    }
  } else if (
    captured.ok !== false ||
    !hasExactKeys(captured, [
      "ok",
      "reason",
      ...(captured.record === undefined ? [] : ["record"]),
    ]) ||
    typeof captured.reason !== "string"
  ) {
    throw new DacsError("party Vet failed effect claim is malformed");
  }
  if (captured.record !== undefined) {
    const violation = sessionRecordShapeViolation(captured.record);
    if (violation) {
      throw new DacsError(
        `party Vet effect claim returned a corrupt session: ${violation}`,
      );
    }
  }
  return captured as unknown as CheckpointClaimResult;
}

async function claimPartyVetEffectAuthority<TKey>(
  deps: CapturedPartyVetDeps<TKey>,
  plan: Readonly<Pick<PartyVetPlan, "jobId" | "planHash">>,
  operationHash: string,
  step: PartyVetEffectStep,
  inputHash: string,
): Promise<PartyVetEffectAuthorizationVerdict> {
  if (!/^[0-9a-f]{64}$/.test(operationHash) || !/^[0-9a-f]{64}$/.test(inputHash)) {
    return { status: "rejected", reason: "indeterminate" };
  }
  const leaseToken = deps.sessionEffectAuthority.leaseToken;
  let now: number;
  try {
    now = readClock(deps.vet.nowMs, `party Vet ${step} lease fence`);
  } catch {
    return { status: "rejected", reason: "indeterminate" };
  }
  const claimIdentity = {
    authorityVersion: "1",
    planHash: plan.planHash,
    operationHash,
    step,
    inputHash,
    leaseOwner: leaseToken.owner,
    leaseGeneration: leaseToken.generation,
  };
  const claimHash = exactArtifactHash(claimIdentity);
  const key = `dacs2:party-vet-effect:${claimHash}`;
  const data = {
    planHash: plan.planHash,
    operationHash,
    step,
    inputHash,
    leaseOwner: leaseToken.owner,
    leaseGeneration: leaseToken.generation,
  };
  let raw: unknown;
  try {
    raw = await deps.sessionEffectAuthority.claimCheckpoint({
      jobId: plan.jobId,
      key,
      data,
      leaseToken,
      now,
    });
  } catch {
    return { status: "rejected", reason: "indeterminate" };
  }
  let result: CheckpointClaimResult;
  try {
    result = capturePartyEffectClaim(raw);
  } catch {
    return { status: "rejected", reason: "indeterminate" };
  }
  if (!result.ok && result.reason !== "held") {
    return {
      status: "rejected",
      reason: result.reason === "lease-expired"
        ? "expired"
        : result.reason === "lease-fenced" || result.reason === "lease-held"
          ? "fenced"
          : "indeterminate",
    };
  }
  if (!result.record) {
    return { status: "rejected", reason: "indeterminate" };
  }
  const record = result.record;
  if (record.jobId !== plan.jobId || !record.lease) {
    return { status: "rejected", reason: "indeterminate" };
  }
  if (
    record.lease.owner !== leaseToken.owner ||
    record.lease.generation !== leaseToken.generation
  ) {
    return { status: "rejected", reason: "fenced" };
  }
  if (record.lease.expiresAt <= now) {
    return { status: "rejected", reason: "expired" };
  }
  const matches = record.checkpoints.filter((checkpoint) => checkpoint.key === key);
  if (
    matches.length !== 1 ||
    matches[0]!.stage !== "intent" ||
    !canonicalEqual(matches[0]!.data, data)
  ) {
    return { status: "rejected", reason: "indeterminate" };
  }
  return { status: "authorized" };
}

function capturePartyAuthorizedRunResult(
  value: unknown,
): PartyVetAuthorizedRunResult {
  if (!isRecord(value) || nodeTypes.isProxy(value)) {
    throw new DacsError("party Vet authorized run returned a malformed result");
  }
  if (value.status === "complete") {
    if (!hasExactKeys(value, ["status", "value"])) {
      throw new DacsError("party Vet authorized run completion is malformed");
    }
    return {
      status: "complete",
      value: snapshot(value.value, "party Vet authorized run value"),
    };
  }
  if (
    value.status !== "authorization-rejected" ||
    !hasExactKeys(value, ["status", "reason"]) ||
    (value.reason !== "fenced" &&
      value.reason !== "expired" &&
      value.reason !== "indeterminate")
  ) {
    throw new DacsError("party Vet authorized run rejection is malformed");
  }
  return { status: "authorization-rejected", reason: value.reason };
}

function effectFencedPartyVetDeps<TKey>(
  deps: CapturedPartyVetDeps<TKey>,
  plan: Readonly<PartyVetPlan>,
): VetDeps {
  const vet = deps.vet;
  const operationStore: VetOperationStore = Object.freeze({
    load: vet.operationStore.load,
    compareAndSet: vet.operationStore.compareAndSet,
    runOnce: async (input: Parameters<VetOperationStore["runOnce"]>[0]) => {
      let raw: unknown;
      try {
        raw = await deps.runOnceAuthorized({
          operationKey: input.operationKey,
          operationHash: input.operationHash,
          step: input.step,
          inputHash: input.inputHash,
          authorize: () => claimPartyVetEffectAuthority(
            deps,
            plan,
            input.operationHash,
            input.step,
            input.inputHash,
          ),
          execute: input.execute,
        });
      } catch (error) {
        if (error instanceof DacsError) throw error;
        throw new DacsError(`party Vet ${input.step} authorized run failed`, {
          cause: error,
        });
      }
      const result = capturePartyAuthorizedRunResult(raw);
      if (result.status === "authorization-rejected") {
        throw new DacsError(
          `party Vet ${input.step} effect authorization was ${result.reason}`,
        );
      }
      return result.value;
    },
  });
  return Object.freeze({
    proxyFetch: vet.proxyFetch,
    nowMs: vet.nowMs,
    componentSigner: vet.componentSigner,
    anchorFinalizedArtifact: vet.anchorFinalizedArtifact,
    verifyFinalizedAnchor: vet.verifyFinalizedAnchor,
    readAnchoredJson: vet.readAnchoredJson,
    resolveFinalizedArtifact: vet.resolveFinalizedArtifact,
    operationStore,
    ...(vet.matchRequirementParameters
      ? { matchRequirementParameters: vet.matchRequirementParameters }
      : {}),
    ...(vet.parserEngine ? { parserEngine: vet.parserEngine } : {}),
  });
}

async function selfSignedAttestation(
  req: VetRequest,
  deps: VetDeps,
  operation: {
    operationKey: string;
    operationHash: string;
    store: VetOperationStore;
  },
): Promise<{ decision: VerificationDecision; attestation: AttestationRef }> {
  const subject = parseCanonicalKeyClaim(req.subject);
  const input = req.selfSigned;
  if (
    !subject ||
    !input ||
    !parseCanonicalKeyClaim(input.assertion) ||
    !SIGNATURE_HEX.test(input.signature)
  ) {
    throw new DacsError("self-signed verification requires a canonical proof and SR-2 anchor");
  }

  const asserted = parseCanonicalKeyClaim(input.assertion)!;
  let decision: VerificationDecision;
  if (asserted.identifier !== subject.identifier) {
    decision = "fail";
  } else {
    try {
      const signature = Uint8Array.from(Buffer.from(input.signature, "hex"));
      const key = Uint8Array.from(Buffer.from(subject.identifier, "hex"));
      decision = ed25519Verify(
        selfSignedAssertionBytes(input.assertion),
        signature,
        publicKeyFromRaw(key),
      )
        ? "pass"
        : "fail";
    } catch {
      decision = "error";
    }
  }

  const artifact: SelfSignedAttestationArtifact = {
    assertionVersion: "1",
    subject: req.subject,
    assertion: input.assertion,
    signature: input.signature,
  };
  const logicalAddress = selfSignedAssertionAddress(
    req.jobId,
    req.subject,
    req.recipe.recipeVersion,
  );
  const validate = (value: unknown) =>
    isRecord(value) &&
    value.assertionVersion === "1" &&
    value.subject === artifact.subject &&
    value.assertion === artifact.assertion &&
    value.signature === artifact.signature;
  const evidenceInputHash = exactArtifactHash({ logicalAddress, artifact });
  const anchoredValue = await runVetStep(
    operation.store,
    operation,
    "method-evidence",
    evidenceInputHash,
    () => reconcileOrPersistFinalizedJson(
      logicalAddress,
      artifact as unknown as Record<string, unknown>,
      deps,
      validate,
      (value) => sha256Hex(canonicalize(value)),
    ),
  );
  if (!isFinalizedVetAnchor(anchoredValue)) {
    throw new DacsError("self-signed evidence step returned a corrupt anchor");
  }
  const anchored = await authenticateFinalizedJson(
    logicalAddress,
    artifact as unknown as Record<string, unknown>,
    anchoredValue,
    deps,
    validate,
    (value) => sha256Hex(canonicalize(value)),
  );
  const expectedHash = sha256Hex(canonicalize(artifact));
  if (anchored.ref.contentHash !== expectedHash || anchored.ref.signer !== req.subject) {
    throw new DacsError("self-signed SR-2 anchor does not bind the exact proof and signer");
  }
  return { decision, attestation: anchored.ref };
}

async function proxyAttestation(
  req: VetRequest,
  deps: VetDeps,
  method: Extract<VerificationMethod, { kind: "consensus-backed-proxy" }>,
  requirement: CompositeClaimRequirement,
): Promise<{
  decision: VerificationDecision;
  attestation: AttestationRef;
  fetchedAt: number;
  data?: Record<string, unknown>;
}> {
  const { identifier } = claimParts(req.subject);
  if (
    requirement.parameters !== undefined &&
    Object.prototype.hasOwnProperty.call(requirement.parameters, "identifier")
  ) {
    throw new DacsError(
      "ClaimRequirement.parameters.identifier is reserved for the canonical subject",
    );
  }
  const values: Record<string, unknown> = {
    ...(requirement.parameters ?? {}),
    identifier,
  };
  const url = method.endpoint.urlTemplate.replace(
    /\{([A-Za-z][A-Za-z0-9_]*)\}/g,
    (_placeholder, key: string) => {
      const value = values[key];
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      ) {
        throw new DacsError(`recipe URL template parameter "${key}" is unavailable`);
      }
      return encodeURIComponent(String(value));
    },
  );
  if (!url || /\{[^}]+\}/.test(url)) {
    throw new DacsError("consensus-backed-proxy URL template is incomplete");
  }
  const rawResponse = await deps.proxyFetch(
      deepFreezeSnapshot({
        url,
        method: method.endpoint.method,
        ...(method.endpoint.headers
          ? { headers: snapshot(method.endpoint.headers, "proxy headers") }
          : {}),
        ...(method.endpoint.body !== undefined
          ? { body: method.endpoint.body }
          : {}),
      }),
  );
  if (!isVetProxyResult(rawResponse)) {
    throw new DacsError("proxy result must be exact JSON evidence");
  }
  const response = snapshot(rawResponse, "proxy verification response");
  if (
    !isAttestationRef(response.attestation) ||
    response.attestation.signer === undefined ||
    response.attestation.contentHash !== sha256Hex(response.body) ||
    !Number.isSafeInteger(response.fetchedAt) ||
    response.fetchedAt < 0
  ) {
    throw new DacsError("proxy result is not exact, signer-authenticated SR-2 evidence");
  }

  const negativeMatch = req.recipe.negativeMatch === true;
  let decision = mapProxyStatus(response.status, negativeMatch);
  let data: Record<string, unknown> | undefined;
  if (decision === null) {
    try {
      const evaluation = evaluateParserSpec(
        req.recipe.parserRules,
        response.body,
        deps.parserEngine ?? defaultParserEngine,
        {
          negativeMatch,
          // A negative result founded on absence is never trusted unless the
          // attested response is independently complete (PSP-5).
          listComplete: response.complete === true,
        },
      );
      decision = evaluation.decision;
      data = evaluation.data;
    } catch {
      decision = "error";
    }
  }
  return {
    decision,
    attestation: snapshot(response.attestation, "proxy attestation"),
    fetchedAt: response.fetchedAt,
    ...(data ? { data: snapshot(data, "proxy extraction") } : {}),
  };
}

function verifyResultAddress(
  jobId: string,
  scheme: string,
  identifier: string,
  recipeVersion: number,
): string {
  return (
    `dacs2:${encodeAddressSegment(jobId)}:${scheme}:` +
    `${encodeAddressSegment(identifier)}:v${recipeVersion}`
  );
}

/** DACS-2 §7.7.2 logical address for the finalized composite record. */
export function compositeVerificationAddress(
  jobId: string,
  evaluatedParty: string,
): string {
  if (!jobId || !evaluatedParty || evaluatedParty.normalize("NFC") !== evaluatedParty) {
    throw new DacsError("composite address requires a job and canonical evaluated party");
  }
  return (
    `dacs2:composite:${encodeAddressSegment(jobId)}:` +
    encodeAddressSegment(evaluatedParty)
  );
}

function selectExactRequirement(
  requirement: CompositeBundleRequirement,
  scheme: string,
  recipeVersion: number,
): CompositeClaimRequirement {
  const candidates = [
    ...requirement.required,
    ...(requirement.oneOf ?? []).flat(),
  ].filter(
    (claim) =>
      claim.scheme === scheme &&
      claim.recipeVersion === recipeVersion,
  );
  if (candidates.length === 0) {
    throw new DacsError(
      `requirement for ${scheme} must pin authenticated recipe v${recipeVersion}`,
    );
  }
  const distinct = new Map(
    candidates.map((claim) => [canonicalize(claim), claim] as const),
  );
  if (distinct.size !== 1) {
    throw new DacsError(
      `ambiguous complementary requirements for ${scheme}; exact provenance is required`,
    );
  }
  return snapshot([...distinct.values()][0]!, "selected claim requirement");
}

function selectVerificationMethod(
  recipe: RecipeDescriptor,
  requirement: CompositeClaimRequirement,
): VerificationMethod {
  const requested = requirement.parameters?.verificationMethod;
  if (requested !== undefined && typeof requested !== "string") {
    throw new DacsError("ClaimRequirement.parameters.verificationMethod must be a string");
  }
  const kind = requested ?? recipe.defaultMethod.kind;
  const matches = [recipe.defaultMethod, ...(recipe.alternatives ?? [])].filter(
    (method) => method.kind === kind,
  );
  if (matches.length !== 1) {
    throw new DacsError(
      `recipe does not unambiguously authorize verification method ${kind}`,
    );
  }
  return snapshot(matches[0]!, "selected verification method");
}

function vetOperationHash(
  req: VetRequest,
  signer: BuildComponentSignatureOptions,
): string {
  const identity = {
    operationVersion: "1",
    jobId: req.jobId,
    evaluatedParty: req.subject,
    bundleHash: req.bundleHash,
    requirement: req.requirement,
    recipe: req.recipe,
    classification: req.classification ?? "dealSpecific",
    supplementary: req.supplementary ?? [],
    ...(req.warnings !== undefined ? { warnings: req.warnings } : {}),
    ...(req.selfSigned !== undefined ? { selfSigned: req.selfSigned } : {}),
    verifier: { algorithm: signer.algorithm, signer: signer.signer },
  };
  try {
    return sha256Hex(canonicalize(identity));
  } catch {
    throw new DacsError("Vet operation identity is not canonicalizable");
  }
}

function canonicalEqual(left: unknown, right: unknown): boolean {
  try {
    return canonicalize(left) === canonicalize(right);
  } catch {
    return false;
  }
}

function exactArtifactHash(value: unknown): string {
  try {
    return sha256Hex(canonicalize(value));
  } catch {
    throw new DacsError("Vet durable artifact is not canonicalizable");
  }
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function isFinalizedVetAnchor(value: unknown): value is FinalizedVetAnchor {
  return (
    isExactJsonRecord(value) &&
    hasExactKeys(value, ["ref", "receipt"]) &&
    isAttestationRef(value.ref) &&
    isFinalizedVetAnchorReceipt(value.receipt)
  );
}

interface VetCheckpointContext {
  operationKey: string;
  operationHash: string;
  resultAddress: string;
  recordAddress: string;
  scheme: string;
  identifier: string;
  method: VerificationMethod["kind"];
  recipeVersion: number;
  req: VetRequest;
  signer: BuildComponentSignatureOptions;
}

type VetOperationStep = Parameters<
  VetOperationStore["runOnce"]
>[0]["step"];

function captureMethodOutcome(value: unknown): VetMethodOutcome {
  if (!isExactJsonRecord(value)) {
    throw new DacsError("Vet method outcome is not exact JSON data");
  }
  const outcome = snapshot(value, "Vet method outcome");
  if (
    !isRecord(outcome) ||
    !hasExactKeys(outcome, [
      "decision",
      "attestation",
      "fetchedAt",
      "verifiedAt",
      ...(outcome.data === undefined ? [] : ["data"]),
    ]) ||
    (outcome.decision !== "pass" &&
      outcome.decision !== "fail" &&
      outcome.decision !== "indeterminate" &&
      outcome.decision !== "error") ||
    !isAttestationRef(outcome.attestation) ||
    !Number.isSafeInteger(outcome.fetchedAt) ||
    (outcome.fetchedAt as number) < 0 ||
    !Number.isSafeInteger(outcome.verifiedAt) ||
    (outcome.verifiedAt as number) < (outcome.fetchedAt as number) ||
    (outcome.data !== undefined && !isExactJsonRecord(outcome.data))
  ) {
    throw new DacsError("Vet method outcome is corrupt or mismatched");
  }
  return outcome as unknown as VetMethodOutcome;
}

async function runVetStep(
  store: VetOperationStore,
  context: Pick<VetCheckpointContext, "operationKey" | "operationHash">,
  step: VetOperationStep,
  inputHash: string,
  execute: () => Promise<unknown>,
): Promise<unknown> {
  if (!/^[0-9a-f]{64}$/.test(inputHash)) {
    throw new DacsError(`Vet ${step} step requires an exact input hash`);
  }
  try {
    const raw = await store.runOnce(
        deepFreezeSnapshot({
          operationKey: context.operationKey,
          operationHash: context.operationHash,
          step,
          inputHash,
          execute,
        }),
      );
    if (!isExactJsonRecord(raw)) {
      throw new DacsError(`Vet ${step} result is not exact JSON data`);
    }
    return snapshot(raw, `Vet ${step} result`);
  } catch (error) {
    const detail = error instanceof Error && error.message
      ? `: ${error.message}`
      : "";
    throw new DacsError(`Vet ${step} step failed${detail}`);
  }
}

function assertResultBindings(
  result: VerifyResult,
  context: VetCheckpointContext,
): void {
  if (
    result.scheme !== context.scheme ||
    result.identifier !== context.identifier ||
    result.recipeVersion !== context.recipeVersion ||
    result.method !== context.method ||
    result.signature.algorithm !== context.signer.algorithm ||
    result.signature.signer !== context.signer.signer ||
    result.fetchedAt > result.verifiedAt
  ) {
    throw new DacsError("Vet operation contains a mismatched VerifyResult");
  }
}

function assertRecordBindings(
  record: CompositeVerificationRecord,
  result: VerifyResult,
  resultAnchor: FinalizedVetAnchor,
  context: VetCheckpointContext,
): void {
  const resultRef = verifyResultRefFromAnchor(result, resultAnchor.ref);
  const freshness = context.req.classification === "freshness" ? [resultRef] : [];
  const dealSpecific =
    context.req.classification === "freshness" ? [] : [resultRef];
  const expectedUnsigned: Omit<CompositeVerificationRecord, "signature"> = {
    recordVersion: "1",
    jobId: context.req.jobId,
    evaluatedParty: context.req.subject,
    bundleHash: context.req.bundleHash,
    requirementHash: sha256Hex(canonicalize(context.req.requirement)),
    freshness,
    supplementary: context.req.supplementary ?? [],
    dealSpecific,
    overallDecision: aggregateCompositeVerification(
      [result],
      context.req.requirement,
    ),
    ...(context.req.warnings !== undefined
      ? { warnings: context.req.warnings }
      : {}),
    generatedAt: record.generatedAt,
  };
  const { signature: _signature, ...actualUnsigned } = record;
  if (
    record.generatedAt < result.verifiedAt ||
    record.signature.algorithm !== context.signer.algorithm ||
    record.signature.signer !== context.signer.signer ||
    !canonicalEqual(actualUnsigned, expectedUnsigned)
  ) {
    throw new DacsError(
      "Vet operation contains a mismatched CompositeVerificationRecord",
    );
  }
}

function captureVetCheckpoint(
  value: unknown,
  context: VetCheckpointContext,
): VetOperationCheckpoint {
  if (!isExactJsonRecord(value)) {
    throw new DacsError("Vet operation checkpoint is not exact JSON data");
  }
  const checkpoint = snapshot(value, "Vet operation checkpoint");
  if (
    !isRecord(checkpoint) ||
    checkpoint.operationVersion !== "1" ||
    checkpoint.operationKey !== context.operationKey ||
    checkpoint.operationHash !== context.operationHash ||
    typeof checkpoint.stage !== "string"
  ) {
    throw new DacsError("Vet operation checkpoint is corrupt or mismatched");
  }
  const common = ["operationVersion", "operationKey", "operationHash", "stage"];
  if (checkpoint.stage === "intent") {
    if (!hasExactKeys(checkpoint, common)) {
      throw new DacsError("Vet intent checkpoint contains unexpected fields");
    }
    return checkpoint as unknown as VetOperationCheckpoint;
  }
  if (checkpoint.stage === "method-complete") {
    if (
      !hasExactKeys(checkpoint, [
        ...common,
        "methodOutcome",
        "methodOutcomeHash",
      ]) ||
      !canonicalEqual(captureMethodOutcome(checkpoint.methodOutcome), checkpoint.methodOutcome) ||
      checkpoint.methodOutcomeHash !== exactArtifactHash(checkpoint.methodOutcome)
    ) {
      throw new DacsError("Vet method checkpoint is corrupt");
    }
    return checkpoint as unknown as VetOperationCheckpoint;
  }
  if (
    checkpoint.resultAddress !== context.resultAddress ||
    !isVerifyResult(checkpoint.result) ||
    checkpoint.resultArtifactHash !== exactArtifactHash(checkpoint.result)
  ) {
    throw new DacsError("Vet result checkpoint is corrupt or mismatched");
  }
  assertResultBindings(checkpoint.result, context);
  const resultKeys = [
    ...common,
    "resultAddress",
    "result",
    "resultArtifactHash",
  ];
  if (checkpoint.stage === "result-submitting") {
    if (!hasExactKeys(checkpoint, resultKeys)) {
      throw new DacsError("Vet result submission checkpoint is corrupt");
    }
    return checkpoint as unknown as VetOperationCheckpoint;
  }
  if (!isFinalizedVetAnchor(checkpoint.resultAnchor)) {
    throw new DacsError("Vet finalized result checkpoint is corrupt");
  }
  const finalizedResultKeys = [...resultKeys, "resultAnchor"];
  if (checkpoint.stage === "result-finalized") {
    if (!hasExactKeys(checkpoint, finalizedResultKeys)) {
      throw new DacsError("Vet finalized result checkpoint is corrupt");
    }
    return checkpoint as unknown as VetOperationCheckpoint;
  }
  if (
    checkpoint.recordAddress !== context.recordAddress ||
    !isCompositeVerificationRecord(checkpoint.record) ||
    checkpoint.recordArtifactHash !== exactArtifactHash(checkpoint.record)
  ) {
    throw new DacsError("Vet composite checkpoint is corrupt or mismatched");
  }
  assertRecordBindings(
    checkpoint.record,
    checkpoint.result,
    checkpoint.resultAnchor,
    context,
  );
  const recordKeys = [
    ...finalizedResultKeys,
    "recordAddress",
    "record",
    "recordArtifactHash",
  ];
  if (checkpoint.stage === "composite-submitting") {
    if (!hasExactKeys(checkpoint, recordKeys)) {
      throw new DacsError("Vet composite submission checkpoint is corrupt");
    }
    return checkpoint as unknown as VetOperationCheckpoint;
  }
  if (
    checkpoint.stage !== "complete" ||
    !isFinalizedVetAnchor(checkpoint.recordAnchor) ||
    !hasExactKeys(checkpoint, [...recordKeys, "recordAnchor"])
  ) {
    throw new DacsError("Vet completed checkpoint is corrupt");
  }
  return checkpoint as unknown as VetOperationCheckpoint;
}

async function loadVetCheckpoint(
  store: VetOperationStore,
  context: VetCheckpointContext,
): Promise<VetOperationCheckpoint | null> {
  let loaded: unknown;
  try {
    loaded = await store.load(context.operationKey);
  } catch {
    throw new DacsError("Vet operation lookup is indeterminate");
  }
  if (loaded === null) return null;
  return captureVetCheckpoint(loaded, context);
}

async function transitionVetCheckpoint(
  store: VetOperationStore,
  context: VetCheckpointContext,
  expected: VetOperationCheckpoint | null,
  next: VetOperationCheckpoint,
): Promise<{ checkpoint: VetOperationCheckpoint; owned: boolean }> {
  let changed: boolean | undefined;
  try {
    const response = await store.compareAndSet(
      deepFreezeSnapshot({
        operationKey: context.operationKey,
        expected: expected === null
          ? null
          : snapshot(expected, "expected Vet checkpoint"),
        next: snapshot(next, "next Vet checkpoint"),
      }),
    );
    if (response !== true && response !== false) {
      throw new DacsError("Vet operation CAS returned a non-boolean verdict");
    }
    changed = response;
  } catch (error) {
    if (error instanceof DacsError) throw error;
    // A lost CAS response is ambiguous. Loading the exact next state permits
    // reconciliation, but never grants ownership of a submission.
  }
  const loaded = await loadVetCheckpoint(store, context);
  if (loaded === null || !canonicalEqual(loaded, next)) {
    if (changed === false) {
      throw new DacsError("Vet operation was claimed by a conflicting writer");
    }
    throw new DacsError("Vet operation CAS did not durably store exact bytes");
  }
  return { checkpoint: loaded, owned: changed === true };
}

async function resolveFinalizedJson(
  logicalAddress: string,
  artifact: Record<string, unknown>,
  deps: VetDeps,
  validate: (value: unknown) => boolean,
  hashArtifact: (value: Record<string, unknown>) => string = contentHash,
): Promise<FinalizedVetAnchor | null> {
  const expectedHash = hashArtifact(artifact);
  let resolved: FinalizedVetAnchor | null;
  try {
    resolved = await deps.resolveFinalizedArtifact(
      deepFreezeSnapshot({ logicalAddress, contentHash: expectedHash }),
    );
  } catch {
    throw new DacsError(`${logicalAddress} finalized lookup is indeterminate`);
  }
  if (resolved === null) return null;
  if (!isFinalizedVetAnchor(resolved)) {
    throw new DacsError(`${logicalAddress} finalized lookup returned malformed state`);
  }
  return authenticateFinalizedJson(
    logicalAddress,
    artifact,
    resolved,
    deps,
    validate,
    hashArtifact,
  );
}

async function reconcileOrPersistFinalizedJson(
  logicalAddress: string,
  artifact: Record<string, unknown>,
  deps: VetDeps,
  validate: (value: unknown) => boolean,
  hashArtifact: (value: Record<string, unknown>) => string = contentHash,
): Promise<FinalizedVetAnchor> {
  const existing = await resolveFinalizedJson(
    logicalAddress,
    artifact,
    deps,
    validate,
    hashArtifact,
  );
  if (existing) return existing;
  try {
    return await persistFinalizedJson(
      logicalAddress,
      artifact,
      deps,
      validate,
      hashArtifact,
    );
  } catch {
    // The anchor call may have committed before its response was lost. Resolve
    // once by exact logical address + content hash; never call the writer again.
    const recovered = await resolveFinalizedJson(
      logicalAddress,
      artifact,
      deps,
      validate,
      hashArtifact,
    );
    if (recovered) return recovered;
    throw new DacsError(
      `${logicalAddress} submission outcome is indeterminate; refusing to resubmit`,
    );
  }
}

type FinalizedVetResultCheckpoint = Extract<
  VetOperationCheckpoint,
  { stage: "result-finalized" | "composite-submitting" | "complete" }
>;

type VetSignedArtifactAuthenticator = (
  artifact: Readonly<Record<string, unknown>>,
  separator: "dacs-verifyresult:v1:" | "dacs-composite:v1:",
) => Promise<void>;

async function executeVetMethod(
  req: VetRequest,
  deps: VetDeps,
  selectedRequirement: CompositeClaimRequirement,
  selectedMethod: VerificationMethod,
  context: VetCheckpointContext,
  deferRequirementQualification = false,
): Promise<VetMethodOutcome> {
  const operationHash = context.operationHash;
  const methodStartedAt = readClock(deps.nowMs, "Vet method start");
  let preparedAvailability: {
    decision: "error";
    attestation: AttestationRef;
    fetchedAt: number;
    data: Record<string, unknown>;
  } | undefined;
  let preparedSelfSigned: {
    decision: VerificationDecision;
    attestation: AttestationRef;
  } | undefined;
  if (
    req.recipe.availability === "mocked" ||
    req.recipe.availability === "failed"
  ) {
    const evidence = deepFreezeSnapshot({
      availabilityEvidenceVersion: "1",
      jobId: req.jobId,
      subject: req.subject,
      scheme: req.recipe.scheme,
      recipeVersion: req.recipe.recipeVersion,
      method: selectedMethod.kind,
      availability: req.recipe.availability,
      recipeContentHash: contentHash(
        req.recipe as unknown as Record<string, unknown>,
      ),
    });
    const logicalAddress = `${context.operationKey}:recipe-availability`;
    const evidenceValue = await runVetStep(
      deps.operationStore,
      context,
      "method-evidence",
      exactArtifactHash({ logicalAddress, evidence }),
      () => reconcileOrPersistFinalizedJson(
        logicalAddress,
        evidence,
        deps,
        (value) => isExactJsonRecord(value) && canonicalEqual(value, evidence),
      ),
    );
    if (!isFinalizedVetAnchor(evidenceValue)) {
      throw new DacsError("recipe availability evidence returned a corrupt anchor");
    }
    const anchored = await authenticateFinalizedJson(
      logicalAddress,
      evidence,
      evidenceValue,
      deps,
      (value) => isExactJsonRecord(value) && canonicalEqual(value, evidence),
    );
    preparedAvailability = {
      decision: "error",
      attestation: anchored.ref,
      fetchedAt: methodStartedAt,
      data: {
        recipeAvailability: {
          availability: req.recipe.availability,
          recipeContentHash: evidence.recipeContentHash,
        },
      },
    };
  } else if (selectedMethod.kind === "self-signed") {
    preparedSelfSigned = await selfSignedAttestation(req, deps, {
      operationKey: context.operationKey,
      operationHash,
      store: deps.operationStore,
    });
  }
  const outcomeValue = await runVetStep(
    deps.operationStore,
    context,
    "method",
    operationHash,
    async () => {
      if (preparedAvailability) {
        return {
          ...preparedAvailability,
          verifiedAt: readClock(
            deps.nowMs,
            "VerifyResult verifiedAt",
            methodStartedAt,
          ),
        } satisfies VetMethodOutcome;
      }
      let outcome: {
        decision: VerificationDecision;
        attestation: AttestationRef;
        fetchedAt: number;
        data?: Record<string, unknown>;
      };
      switch (selectedMethod.kind) {
        case "self-signed": {
          if (!preparedSelfSigned) {
            throw new DacsError("self-signed evidence was not durably prepared");
          }
          outcome = { ...preparedSelfSigned, fetchedAt: methodStartedAt };
          break;
        }
        case "consensus-backed-proxy":
          outcome = await proxyAttestation(
            req,
            deps,
            selectedMethod,
            selectedRequirement,
          );
          break;
        case "verifiable-credential":
        case "tlsnotary":
        case "zktls":
        case "oauth-attested":
        case "evm-rpc":
        case "domain-tls-control":
        case "demos-gcr-domain":
          throw new DacsError(
            `unsupported current verification method: ${selectedMethod.kind}`,
          );
        default:
          assertNever(selectedMethod, "verification method");
      }
      if (outcome.fetchedAt < methodStartedAt) {
        throw new DacsError(
          "authority fetchedAt predates this verification attempt",
        );
      }
      if (
        selectedRequirement.parameters !== undefined &&
        !deferRequirementQualification
      ) {
        try {
          const matched = await deps.matchRequirementParameters!(
            deepFreezeSnapshot({
              requirement: snapshot(
                selectedRequirement,
                "parameter requirement",
              ),
              subject: req.subject,
              recipe: snapshot(req.recipe, "parameter recipe"),
              method: snapshot(selectedMethod, "parameter method"),
              decision: outcome.decision,
              attestation: snapshot(
                outcome.attestation,
                "parameter attestation",
              ),
              ...(outcome.data
                ? { data: snapshot(outcome.data, "parameter extracted data") }
                : {}),
            }),
          );
          if (matched !== true) outcome.decision = "fail";
        } catch {
          outcome.decision = "error";
        }
      }
      return {
        ...outcome,
        verifiedAt: readClock(
          deps.nowMs,
          "VerifyResult verifiedAt",
          outcome.fetchedAt,
        ),
      } satisfies VetMethodOutcome;
    },
  );
  return captureMethodOutcome(outcomeValue);
}

/**
 * Shared durable claim boundary. It owns method execution, result signing,
 * finalized anchoring and exact readback, but deliberately does not create a
 * composite record. The legacy producer and the party producer therefore use
 * the same crash-safe result semantics.
 */
async function produceDurableVetResult(
  req: VetRequest,
  deps: VetDeps,
  selectedRequirement: CompositeClaimRequirement,
  selectedMethod: VerificationMethod,
  context: VetCheckpointContext,
  authenticateSignedArtifact?: VetSignedArtifactAuthenticator,
  deferRequirementQualification = false,
): Promise<{
  checkpoint: FinalizedVetResultCheckpoint;
  authenticatedResultAnchor: FinalizedVetAnchor;
}> {
  const intent: VetOperationCheckpoint = {
    operationVersion: "1",
    operationKey: context.operationKey,
    operationHash: context.operationHash,
    stage: "intent",
  };
  let checkpoint = await loadVetCheckpoint(deps.operationStore, context);
  if (checkpoint === null) {
    checkpoint = (
      await transitionVetCheckpoint(
        deps.operationStore,
        context,
        null,
        intent,
      )
    ).checkpoint;
  }
  if (checkpoint === null) {
    throw new DacsError("Vet operation intent could not be established");
  }

  if (checkpoint.stage === "intent") {
    const methodOutcome = await executeVetMethod(
      req,
      deps,
      selectedRequirement,
      selectedMethod,
      context,
      deferRequirementQualification,
    );
    const next: VetOperationCheckpoint = {
      ...intent,
      stage: "method-complete",
      methodOutcome,
      methodOutcomeHash: exactArtifactHash(methodOutcome),
    };
    checkpoint = (
      await transitionVetCheckpoint(
        deps.operationStore,
        context,
        checkpoint,
        next,
      )
    ).checkpoint;
  }

  if (checkpoint.stage === "method-complete") {
    const outcome = checkpoint.methodOutcome;
    const unsignedResult = verifyResultFields(outcome.decision, {
      resultVersion: "1",
      scheme: context.scheme,
      identifier: context.identifier,
      recipeVersion: req.recipe.recipeVersion,
      method: selectedMethod.kind,
      reason: reasonFor(outcome.decision),
      attestation: outcome.attestation,
      ...(outcome.data ? { data: outcome.data } : {}),
      fetchedAt: outcome.fetchedAt,
      verifiedAt: outcome.verifiedAt,
    });
    const unsignedResultHash = contentHash(
      unsignedResult as unknown as Record<string, unknown>,
    );
    const result = snapshot(
      await runVetStep(
        deps.operationStore,
        context,
        "verify-result",
        exactArtifactHash(unsignedResult),
        () => signComponentArtifact(
          snapshot(unsignedResult, "unsigned VerifyResult"),
          "dacs-verifyresult:v1:",
          deps.componentSigner,
        ),
      ),
      "signed VerifyResult",
    ) as VerifyResult;
    if (!isVerifyResult(result)) {
      throw new DacsError("VerifyResult signer produced a non-current artifact");
    }
    if (
      contentHash(result as unknown as Record<string, unknown>) !==
      unsignedResultHash
    ) {
      throw new DacsError("VerifyResult signer changed the signed result scope");
    }
    await authenticateSignedArtifact?.(
      result as unknown as Record<string, unknown>,
      "dacs-verifyresult:v1:",
    );
    const next: VetOperationCheckpoint = {
      ...intent,
      stage: "result-submitting",
      resultAddress: context.resultAddress,
      result,
      resultArtifactHash: exactArtifactHash(result),
    };
    checkpoint = (
      await transitionVetCheckpoint(
        deps.operationStore,
        context,
        checkpoint,
        next,
      )
    ).checkpoint;
  }

  if (
    checkpoint.stage === "result-submitting" ||
    checkpoint.stage === "result-finalized" ||
    checkpoint.stage === "composite-submitting" ||
    checkpoint.stage === "complete"
  ) {
    await authenticateSignedArtifact?.(
      checkpoint.result as unknown as Record<string, unknown>,
      "dacs-verifyresult:v1:",
    );
  }

  if (checkpoint.stage === "result-submitting") {
    const submittingResult = checkpoint;
    const resultAnchorValue = await runVetStep(
      deps.operationStore,
      context,
      "verify-result-anchor",
      exactArtifactHash({
        logicalAddress: submittingResult.resultAddress,
        artifactHash: submittingResult.resultArtifactHash,
      }),
      () => reconcileOrPersistFinalizedJson(
        submittingResult.resultAddress,
        submittingResult.result as unknown as Record<string, unknown>,
        deps,
        isVerifyResult,
      ),
    );
    if (!isFinalizedVetAnchor(resultAnchorValue)) {
      throw new DacsError("VerifyResult anchor step returned corrupt state");
    }
    const resultAnchor = await authenticateFinalizedJson(
      submittingResult.resultAddress,
      submittingResult.result as unknown as Record<string, unknown>,
      resultAnchorValue,
      deps,
      isVerifyResult,
    );
    const next: VetOperationCheckpoint = {
      ...checkpoint,
      stage: "result-finalized",
      resultAnchor,
    };
    checkpoint = (
      await transitionVetCheckpoint(
        deps.operationStore,
        context,
        checkpoint,
        next,
      )
    ).checkpoint;
  }

  if (
    checkpoint.stage === "intent" ||
    checkpoint.stage === "method-complete" ||
    checkpoint.stage === "result-submitting"
  ) {
    throw new DacsError("Vet operation could not advance beyond result submission");
  }
  const authenticatedResultAnchor = await authenticateFinalizedJson(
    checkpoint.resultAddress,
    checkpoint.result as unknown as Record<string, unknown>,
    checkpoint.resultAnchor,
    deps,
    isVerifyResult,
  );
  return { checkpoint, authenticatedResultAnchor };
}

/**
 * Run one current DACS-2 method, sign and anchor its VerifyResult, aggregate the
 * exact §7.7 record, and sign that record. No legacy entry/record is emitted and
 * no VerifyResultRef is synthesised before an anchor callback succeeds.
 */
export async function vetCore(
  request: VetRequest,
  dependencySource: VetDeps,
): Promise<VetProduction> {
  const req = captureVetRequest(request);
  const deps = captureVetDeps(dependencySource);
  if (
    !req.jobId ||
    !/^[0-9a-f]{64}$/.test(req.bundleHash) ||
    !isCompositeBundleRequirement(req.requirement)
  ) {
    throw new DacsError("Vet requires exact job, bundle, recipe and BundleRequirement bindings");
  }
  const { scheme, identifier } = claimParts(req.subject);
  if (req.recipe.scheme !== scheme) {
    throw new DacsError(
      `authenticated recipe scheme ${req.recipe.scheme} cannot verify ${scheme}`,
    );
  }
  const selectedRequirement = selectExactRequirement(
    req.requirement,
    scheme,
    req.recipe.recipeVersion,
  );
  const selectedMethod = selectVerificationMethod(
    req.recipe,
    selectedRequirement,
  );
  if (
    req.recipe.governance.deprecated === true &&
    selectedRequirement.verificationRequired
  ) {
    throw new DacsError("deprecated recipes cannot start required-claim verification");
  }
  if (
    req.recipe.availability === "disabled" ||
    req.recipe.availability === "failed" ||
    req.recipe.availability === "mocked"
  ) {
    throw new DacsError(
      `${req.recipe.availability} recipes cannot start a new verification attempt`,
    );
  }
  const resultAddress = verifyResultAddress(
    req.jobId,
    scheme,
    identifier,
    req.recipe.recipeVersion,
  );
  const recordAddress = compositeVerificationAddress(req.jobId, req.subject);
  if (
    req.classification !== undefined &&
    req.classification !== "freshness" &&
    req.classification !== "dealSpecific"
  ) {
    throw new DacsError("Vet classification must be freshness or dealSpecific");
  }
  if (
    selectedMethod.kind === "consensus-backed-proxy" &&
    selectedRequirement.parameters !== undefined &&
    Object.prototype.hasOwnProperty.call(
      selectedRequirement.parameters,
      "identifier",
    )
  ) {
    throw new DacsError(
      "ClaimRequirement.parameters.identifier is reserved for the canonical subject",
    );
  }
  if (
    selectedRequirement.parameters !== undefined &&
    !deps.matchRequirementParameters
  ) {
    throw new DacsError(
      "parameterized ClaimRequirement requires matchRequirementParameters",
    );
  }
  const operationHash = vetOperationHash(req, deps.componentSigner);
  const context: VetCheckpointContext = {
    operationKey: recordAddress,
    operationHash,
    resultAddress,
    recordAddress,
    scheme,
    identifier,
    method: selectedMethod.kind,
    recipeVersion: req.recipe.recipeVersion,
    req,
    signer: deps.componentSigner,
  };
  const durableResult = await produceDurableVetResult(
    req,
    deps,
    selectedRequirement,
    selectedMethod,
    context,
  );
  let checkpoint: VetOperationCheckpoint = durableResult.checkpoint;
  const { authenticatedResultAnchor } = durableResult;

  if (checkpoint.stage === "result-finalized") {
    const finalizedResult = checkpoint;
    const resultRef = verifyResultRefFromAnchor(
      finalizedResult.result,
      authenticatedResultAnchor.ref,
    );
    const freshness: VerifyResultRef[] =
      req.classification === "freshness" ? [resultRef] : [];
    const dealSpecific: VerifyResultRef[] =
      req.classification === "freshness" ? [] : [resultRef];
    const compositeInputHash = exactArtifactHash({
      operationHash,
      resultArtifactHash: finalizedResult.resultArtifactHash,
      resultRef,
      recordAddress,
    });
    const record = snapshot(
      await runVetStep(
        deps.operationStore,
        context,
        "composite",
        compositeInputHash,
        async () => {
          const unsignedRecord: Omit<CompositeVerificationRecord, "signature"> = {
            recordVersion: "1",
            jobId: req.jobId,
            evaluatedParty: req.subject,
            bundleHash: req.bundleHash,
            requirementHash: sha256Hex(canonicalize(req.requirement)),
            freshness,
            supplementary: req.supplementary ?? [],
            dealSpecific,
            overallDecision: aggregateCompositeVerification(
              [finalizedResult.result],
              req.requirement,
            ),
            ...(req.warnings !== undefined ? { warnings: req.warnings } : {}),
            generatedAt: readClock(
              deps.nowMs,
              "composite generatedAt",
              finalizedResult.result.verifiedAt,
            ),
          };
          return signComponentArtifact(
            snapshot(unsignedRecord, "unsigned composite record"),
            "dacs-composite:v1:",
            deps.componentSigner,
          );
        },
      ),
      "signed composite record",
    ) as CompositeVerificationRecord;
    if (!isCompositeVerificationRecord(record)) {
      throw new DacsError("composite signer produced a non-current DACS-2 record");
    }
    assertRecordBindings(
      record,
      finalizedResult.result,
      authenticatedResultAnchor,
      context,
    );
    const next: VetOperationCheckpoint = {
      ...checkpoint,
      resultAnchor: authenticatedResultAnchor,
      stage: "composite-submitting",
      recordAddress,
      record,
      recordArtifactHash: exactArtifactHash(record),
    };
    checkpoint = (
      await transitionVetCheckpoint(
        deps.operationStore,
        context,
        checkpoint,
        next,
      )
    ).checkpoint;
  }

  if (checkpoint.stage === "composite-submitting") {
    const submittingComposite = checkpoint;
    const recordAnchorValue = await runVetStep(
      deps.operationStore,
      context,
      "composite-anchor",
      exactArtifactHash({
        logicalAddress: submittingComposite.recordAddress,
        artifactHash: submittingComposite.recordArtifactHash,
      }),
      () => reconcileOrPersistFinalizedJson(
        submittingComposite.recordAddress,
        submittingComposite.record as unknown as Record<string, unknown>,
        deps,
        isCompositeVerificationRecord,
      ),
    );
    if (!isFinalizedVetAnchor(recordAnchorValue)) {
      throw new DacsError("composite anchor step returned corrupt state");
    }
    const recordAnchor = await authenticateFinalizedJson(
      submittingComposite.recordAddress,
      submittingComposite.record as unknown as Record<string, unknown>,
      recordAnchorValue,
      deps,
      isCompositeVerificationRecord,
    );
    const next: VetOperationCheckpoint = {
      ...checkpoint,
      stage: "complete",
      recordAnchor,
    };
    checkpoint = (
      await transitionVetCheckpoint(
        deps.operationStore,
        context,
        checkpoint,
        next,
      )
    ).checkpoint;
  }

  if (checkpoint.stage !== "complete") {
    throw new DacsError("Vet operation could not reach a complete checkpoint");
  }
  const authenticatedRecordAnchor = await authenticateFinalizedJson(
    checkpoint.recordAddress,
    checkpoint.record as unknown as Record<string, unknown>,
    checkpoint.recordAnchor,
    deps,
    isCompositeVerificationRecord,
  );
  return structuredClone({
    record: checkpoint.record,
    recordRef: authenticatedRecordAnchor.ref,
    anchorReceipt: authenticatedRecordAnchor.receipt,
  });
}

interface PartyVetFinalizedAttempt {
  attemptId: string;
  resultAddress: string;
  result: VerifyResult;
  resultArtifactHash: string;
  resultAnchor: FinalizedVetAnchor;
}

export type PartyVetOperationCheckpoint =
  | {
      operationVersion: "party-vet-1";
      operationKey: string;
      operationHash: string;
      stage: "planned";
      plan: PartyVetPlan;
    }
  | {
      operationVersion: "party-vet-1";
      operationKey: string;
      operationHash: string;
      stage: "composite-submitting";
      plan: PartyVetPlan;
      executedAttempts: PartyVetFinalizedAttempt[];
      recordAddress: string;
      record: CompositeVerificationRecord;
      recordArtifactHash: string;
    }
  | {
      operationVersion: "party-vet-1";
      operationKey: string;
      operationHash: string;
      stage: "complete";
      plan: PartyVetPlan;
      executedAttempts: PartyVetFinalizedAttempt[];
      recordAddress: string;
      record: CompositeVerificationRecord;
      recordArtifactHash: string;
      recordAnchor: FinalizedVetAnchor;
    };

async function authenticatePartyComponent<TKey>(
  artifact: Readonly<Record<string, unknown>>,
  separator: "dacs-verifyresult:v1:" | "dacs-composite:v1:",
  deps: CapturedPartyVetDeps<TKey>,
  expectedSigner?: Readonly<Pick<ComponentSignature, "algorithm" | "signer">>,
): Promise<void> {
  let verdict: Awaited<ReturnType<typeof verifyComponentSignature<TKey>>>;
  try {
    verdict = await verifyComponentSignature(
      deepFreezeSnapshot(snapshot(artifact, "party Vet signed component")),
      separator,
      {
        isSignerAuthorized: async (candidate, signature) => {
          if (
            expectedSigner &&
            (signature.algorithm !== expectedSigner.algorithm ||
              signature.signer !== expectedSigner.signer)
          ) {
            return false;
          }
          return (
            (await deps.componentVerifier.isSignerAuthorized(
              candidate,
              signature,
            )) === true
          );
        },
        resolvePublicKey: deps.componentVerifier.resolvePublicKey,
        verify: deps.componentVerifier.verify,
      },
    );
  } catch {
    throw new DacsError("party Vet component signature verification errored");
  }
  if (verdict.status !== "valid") {
    throw new DacsError(
      `party Vet component signature is not authenticated (${verdict.status})`,
    );
  }
}

function assertPartyResultTime(
  result: Readonly<VerifyResult>,
  now: number,
  label: string,
): void {
  if (
    result.fetchedAt > result.verifiedAt ||
    result.fetchedAt > now ||
    result.verifiedAt > now ||
    (result.validUntil !== undefined && result.validUntil < result.verifiedAt)
  ) {
    throw new DacsError(`${label} contains future or inconsistent timestamps`);
  }
}

function assertSharedPartyResultFresh(
  result: Readonly<VerifyResult>,
  attempt: Readonly<PartyVetRequirementAttempt>,
  now: number,
): void {
  if (attempt.sharedResultGroup === undefined) return;
  let expiresAt = result.validUntil;
  if (expiresAt === undefined) {
    const freshnessWindow = attempt.recipe.defaultMaxAgeSec * 1_000;
    expiresAt = result.verifiedAt + freshnessWindow;
    if (
      !Number.isSafeInteger(freshnessWindow) ||
      !Number.isSafeInteger(expiresAt)
    ) {
      throw new DacsError("party Vet shared VerifyResult freshness window overflows");
    }
  }
  if (now > expiresAt) {
    throw new DacsError("party Vet shared VerifyResult is stale");
  }
}

async function authenticateCarriedResult<TKey>(
  bundle: Readonly<IdentityBundle>,
  claimSubject: string,
  deps: CapturedPartyVetDeps<TKey>,
  now: number,
): Promise<"freshness" | "dealSpecific"> {
  const matches = bundle.claims.filter((claim) =>
    sameCanonicalClaimIdentity(claim.ref, claimSubject)
  );
  if (matches.length !== 1) {
    throw new DacsError(
      `party Vet claim ${claimSubject} has ambiguous bundle provenance`,
    );
  }
  const claim = matches[0]!;
  if (claim.expiresAt !== undefined && claim.expiresAt < now) {
    throw new DacsError(
      `party Vet claim ${claimSubject} has an expired presenter clamp`,
    );
  }
  if (!claim.verifiedBy) {
    return "dealSpecific";
  }
  let raw: Record<string, unknown> | null;
  try {
    raw = await deps.vet.readAnchoredJson(
      deepFreezeSnapshot(snapshot(claim.verifiedBy, "carried VerifyResult ref")),
    );
  } catch {
    throw new DacsError(
      `party Vet carried VerifyResult for ${claimSubject} is unresolved`,
    );
  }
  if (
    raw === null ||
    nodeTypes.isProxy(raw) ||
    !isExactJsonRecord(raw) ||
    !isVerifyResult(raw)
  ) {
    throw new DacsError(
      `party Vet carried VerifyResult for ${claimSubject} is malformed`,
    );
  }
  const result = deepFreezeSnapshot(
    snapshot(raw, `party Vet carried VerifyResult ${claimSubject}`),
  ) as VerifyResult;
  const { scheme, identifier } = claimParts(claimSubject);
  if (
    contentHash(result as unknown as Record<string, unknown>) !==
      claim.verifiedBy.contentHash ||
    result.recipeVersion !== claim.verifiedBy.recipeVersion ||
    result.scheme !== scheme ||
    result.identifier !== identifier
  ) {
    throw new DacsError(
      `party Vet carried VerifyResult for ${claimSubject} is mismatched`,
    );
  }
  await authenticatePartyComponent(
    result as unknown as Record<string, unknown>,
    "dacs-verifyresult:v1:",
    deps,
  );
  assertPartyResultTime(result, now, `party Vet carried VerifyResult ${claimSubject}`);
  return result.decision === "pass" ? "freshness" : "dealSpecific";
}

function finalizedAttemptFor(
  plan: Readonly<PartyVetPlan>,
  attempt: Readonly<PartyVetRequirementAttempt>,
  checkpoint: FinalizedVetResultCheckpoint,
  authenticatedResultAnchor: FinalizedVetAnchor,
): PartyVetFinalizedAttempt {
  if (
    checkpoint.resultAddress !== attempt.resultAddress ||
    checkpoint.resultArtifactHash !== exactArtifactHash(checkpoint.result)
  ) {
    throw new DacsError("party Vet finalized attempt is mismatched");
  }
  const outcome: PartyVetAttemptOutcome = {
    attemptId: attempt.attemptId,
    result: checkpoint.result,
  };
  // Reuse the pure path-provenance guard for this exact execution prefix.
  const priorIds = plan.attempts
    .slice(0, attempt.index)
    .map((candidate) => candidate.attemptId);
  if (priorIds.includes(outcome.attemptId)) {
    throw new DacsError("party Vet attempt identity is duplicated");
  }
  return deepFreezeSnapshot({
    attemptId: attempt.attemptId,
    resultAddress: checkpoint.resultAddress,
    result: checkpoint.result,
    resultArtifactHash: checkpoint.resultArtifactHash,
    resultAnchor: authenticatedResultAnchor,
  });
}

function partyAttemptRefs(
  attempts: readonly PartyVetFinalizedAttempt[],
  plan: Readonly<PartyVetPlan>,
): { freshness: VerifyResultRef[]; dealSpecific: VerifyResultRef[] } {
  const freshness: VerifyResultRef[] = [];
  const dealSpecific: VerifyResultRef[] = [];
  const addresses = new Map<string, string>();
  const refs = new Set<string>();
  for (const finalized of attempts) {
    const attempt = plan.attempts.find(
      (candidate) => candidate.attemptId === finalized.attemptId,
    );
    if (!attempt) {
      throw new DacsError("party Vet result has no requirement-path provenance");
    }
    const ref = verifyResultRefFromAnchor(
      finalized.result,
      finalized.resultAnchor.ref,
    );
    const refIdentity = canonicalize(ref);
    const addressRef = addresses.get(finalized.resultAddress);
    if (addressRef !== undefined && addressRef !== refIdentity) {
      throw new DacsError(
        "party Vet result address resolves to conflicting finalized references",
      );
    }
    addresses.set(finalized.resultAddress, refIdentity);
    if (refs.has(refIdentity)) {
      if (attempt.sharedResultGroup === undefined) {
        throw new DacsError("party Vet repeats an unshared VerifyResult reference");
      }
      continue;
    }
    refs.add(refIdentity);
    (attempt.classification === "freshness" ? freshness : dealSpecific).push(ref);
  }
  return { freshness, dealSpecific };
}

function completePartyState(
  plan: PartyVetPlan,
  finalized: readonly PartyVetFinalizedAttempt[],
  qualifications: ReadonlyMap<string, VerificationDecision>,
  evaluatedAt?: number,
): Extract<ReturnType<typeof advanceQualifiedPartyVetPlan>, { status: "complete" }> {
  if (evaluatedAt !== undefined) {
    for (const entry of finalized) {
      const attempt = plan.attempts.find(
        (candidate) => candidate.attemptId === entry.attemptId,
      );
      if (!attempt) {
        throw new DacsError("party Vet result has no requirement-path provenance");
      }
      assertSharedPartyResultFresh(entry.result, attempt, evaluatedAt);
    }
  }
  const outcomes = finalized.map((attempt) => ({
    attemptId: attempt.attemptId,
    result: attempt.result,
  }));
  const state = advanceQualifiedPartyVetPlan(
    plan,
    outcomes,
    qualifications,
    evaluatedAt,
  );
  if (state.status !== "complete") {
    throw new DacsError("party Vet composite checkpoint has an incomplete result set");
  }
  return state;
}

function assertPartyRecordBindings(
  record: Readonly<CompositeVerificationRecord>,
  finalized: readonly PartyVetFinalizedAttempt[],
  plan: PartyVetPlan,
  qualifications: ReadonlyMap<string, VerificationDecision>,
): void {
  const state = completePartyState(
    plan,
    finalized,
    qualifications,
    record.generatedAt,
  );
  const refs = partyAttemptRefs(finalized, plan);
  const latestResultTime = finalized.reduce(
    (latest, attempt) => Math.max(latest, attempt.result.verifiedAt),
    0,
  );
  const expectedUnsigned: Omit<CompositeVerificationRecord, "signature"> = {
    recordVersion: "1",
    jobId: plan.jobId,
    evaluatedParty: plan.evaluatedParty,
    bundleHash: plan.bundleHash,
    requirementHash: plan.requirementHash,
    freshness: refs.freshness,
    supplementary: plan.supplementary,
    dealSpecific: refs.dealSpecific,
    overallDecision: state.overallDecision,
    ...(plan.warnings !== undefined ? { warnings: plan.warnings } : {}),
    generatedAt: record.generatedAt,
  };
  const { signature: _signature, ...actualUnsigned } = record;
  if (
    record.signature.algorithm !== plan.verifier.algorithm ||
    record.signature.signer !== plan.verifier.signer ||
    record.generatedAt < latestResultTime ||
    !canonicalEqual(actualUnsigned, expectedUnsigned)
  ) {
    throw new DacsError("party Vet composite record is mismatched");
  }
}

function assertPartyRecordCurrent(
  record: Readonly<CompositeVerificationRecord>,
  finalized: readonly PartyVetFinalizedAttempt[],
  plan: PartyVetPlan,
  qualifications: ReadonlyMap<string, VerificationDecision>,
  acceptedAt: number,
): void {
  const current = completePartyState(
    plan,
    finalized,
    qualifications,
    acceptedAt,
  );
  if (current.overallDecision !== record.overallDecision) {
    throw new DacsError("party Vet composite decision is no longer current");
  }
}

function capturePartyFinalizedAttempts(
  value: unknown,
  plan: PartyVetPlan,
): PartyVetFinalizedAttempt[] {
  const values = denseOwnArrayValues(value, "party Vet finalized attempts");
  const captured = values.map((raw, index): PartyVetFinalizedAttempt => {
    if (!isExactJsonRecord(raw) || !hasExactKeys(raw, [
      "attemptId",
      "resultAddress",
      "result",
      "resultArtifactHash",
      "resultAnchor",
    ])) {
      throw new DacsError(`party Vet finalized attempt ${index} is malformed`);
    }
    const attempt = plan.attempts.find(
      (candidate) => candidate.attemptId === raw.attemptId,
    );
    if (
      !attempt ||
      raw.resultAddress !== attempt.resultAddress ||
      !isVerifyResult(raw.result) ||
      raw.resultArtifactHash !== exactArtifactHash(raw.result) ||
      !isFinalizedVetAnchor(raw.resultAnchor)
    ) {
      throw new DacsError(`party Vet finalized attempt ${index} is mismatched`);
    }
    const result = raw.result;
    const { scheme, identifier } = claimParts(attempt.claimSubject);
    if (
      result.scheme !== scheme ||
      result.identifier !== identifier ||
      result.recipeVersion !== attempt.recipeVersion ||
      result.method !== attempt.method.kind ||
      result.signature.algorithm !== plan.verifier.algorithm ||
      result.signature.signer !== plan.verifier.signer
    ) {
      throw new DacsError(`party Vet finalized attempt ${index} bindings differ`);
    }
    return deepFreezeSnapshot(
      snapshot(raw, `party Vet finalized attempt ${index}`),
    ) as unknown as PartyVetFinalizedAttempt;
  });
  return captured;
}

function capturePartyCheckpoint(
  value: unknown,
  plan: PartyVetPlan,
): PartyVetOperationCheckpoint {
  if (!isExactJsonRecord(value)) {
    throw new DacsError("party Vet checkpoint is not exact JSON data");
  }
  const checkpoint = snapshot(value, "party Vet checkpoint");
  if (
    !isRecord(checkpoint) ||
    checkpoint.operationVersion !== "party-vet-1" ||
    checkpoint.operationKey !== plan.recordAddress ||
    checkpoint.operationHash !== plan.planHash ||
    !canonicalEqual(checkpoint.plan, plan) ||
    typeof checkpoint.stage !== "string"
  ) {
    throw new DacsError("party Vet checkpoint is corrupt or mismatched");
  }
  const common = [
    "operationVersion",
    "operationKey",
    "operationHash",
    "stage",
    "plan",
  ];
  if (checkpoint.stage === "planned") {
    if (!hasExactKeys(checkpoint, common)) {
      throw new DacsError("party Vet planned checkpoint contains extra fields");
    }
    return checkpoint as unknown as PartyVetOperationCheckpoint;
  }
  const executedAttempts = capturePartyFinalizedAttempts(
    checkpoint.executedAttempts,
    plan,
  );
  if (
    checkpoint.recordAddress !== plan.recordAddress ||
    !isCompositeVerificationRecord(checkpoint.record) ||
    checkpoint.recordArtifactHash !== exactArtifactHash(checkpoint.record)
  ) {
    throw new DacsError("party Vet composite checkpoint is corrupt");
  }
  const compositeKeys = [
    ...common,
    "executedAttempts",
    "recordAddress",
    "record",
    "recordArtifactHash",
  ];
  if (checkpoint.stage === "composite-submitting") {
    if (!hasExactKeys(checkpoint, compositeKeys)) {
      throw new DacsError("party Vet composite checkpoint contains extra fields");
    }
    return checkpoint as unknown as PartyVetOperationCheckpoint;
  }
  if (
    checkpoint.stage !== "complete" ||
    !isFinalizedVetAnchor(checkpoint.recordAnchor) ||
    !hasExactKeys(checkpoint, [...compositeKeys, "recordAnchor"])
  ) {
    throw new DacsError("party Vet complete checkpoint is partial or corrupt");
  }
  return checkpoint as unknown as PartyVetOperationCheckpoint;
}

async function loadPartyCheckpoint(
  store: VetOperationStore,
  plan: PartyVetPlan,
): Promise<PartyVetOperationCheckpoint | null> {
  let loaded: unknown;
  try {
    loaded = await store.load(plan.recordAddress);
  } catch {
    throw new DacsError("party Vet plan lookup is indeterminate");
  }
  return loaded === null ? null : capturePartyCheckpoint(loaded, plan);
}

type PartyVetCompareAndSet = (input: {
  operationKey: string;
  expected: Readonly<PartyVetOperationCheckpoint> | null;
  next: Readonly<PartyVetOperationCheckpoint>;
}) => Promise<boolean>;

async function transitionPartyCheckpoint(
  store: VetOperationStore,
  plan: PartyVetPlan,
  expected: PartyVetOperationCheckpoint | null,
  next: PartyVetOperationCheckpoint,
): Promise<PartyVetOperationCheckpoint> {
  let changed: boolean | undefined;
  try {
    const compareAndSet = store.compareAndSet as unknown as PartyVetCompareAndSet;
    const response = await compareAndSet(
      deepFreezeSnapshot({
        operationKey: plan.recordAddress,
        expected: expected === null
          ? null
          : snapshot(expected, "expected party Vet checkpoint"),
        next: snapshot(next, "next party Vet checkpoint"),
      }),
    );
    if (response !== true && response !== false) {
      throw new DacsError("party Vet plan CAS returned a non-boolean verdict");
    }
    changed = response;
  } catch (error) {
    if (error instanceof DacsError) throw error;
  }
  const loaded = await loadPartyCheckpoint(store, plan);
  if (loaded === null || !canonicalEqual(loaded, next)) {
    if (changed === false) {
      throw new DacsError("party Vet plan was claimed by a conflicting writer");
    }
    throw new DacsError("party Vet plan CAS did not durably store exact bytes");
  }
  return loaded;
}

async function authenticatePartyAttempt<TKey>(
  finalized: PartyVetFinalizedAttempt,
  attempt: PartyVetRequirementAttempt,
  deps: CapturedPartyVetDeps<TKey>,
): Promise<PartyVetFinalizedAttempt> {
  await authenticatePartyComponent(
    finalized.result as unknown as Record<string, unknown>,
    "dacs-verifyresult:v1:",
    deps,
    deps.vet.componentSigner,
  );
  const anchor = await authenticateFinalizedJson(
    attempt.resultAddress,
    finalized.result as unknown as Record<string, unknown>,
    finalized.resultAnchor,
    deps.vet,
    isVerifyResult,
  );
  const acceptedAt = readClock(deps.vet.nowMs, "party Vet result acceptance");
  assertPartyResultTime(finalized.result, acceptedAt, "party Vet VerifyResult");
  assertSharedPartyResultFresh(finalized.result, attempt, acceptedAt);
  return deepFreezeSnapshot({ ...finalized, resultAnchor: anchor });
}

async function qualifySharedPartyAttempt(
  finalized: Readonly<PartyVetFinalizedAttempt>,
  attempt: Readonly<PartyVetRequirementAttempt>,
  context: Readonly<VetCheckpointContext>,
  deps: Readonly<VetDeps>,
): Promise<VerificationDecision> {
  if (
    attempt.sharedResultGroup === undefined ||
    attempt.requirement.parameters === undefined ||
    finalized.result.decision !== "pass"
  ) {
    return finalized.result.decision;
  }
  const inputHash = exactArtifactHash({
    qualificationVersion: "1",
    attemptId: attempt.attemptId,
    requirement: attempt.requirement,
    claimSubject: attempt.claimSubject,
    method: attempt.method,
    methodInputHash: attempt.methodInputHash,
    recipeArtifactHash: attempt.recipeArtifactHash,
    resultArtifactHash: finalized.resultArtifactHash,
  });
  const rawDecision = await runVetStep(
    deps.operationStore,
    context,
    "requirement-qualification",
    inputHash,
    async () => {
      try {
        const matcherInput = deepFreezeSnapshot({
            requirement: snapshot(
              attempt.requirement,
              "shared parameter requirement",
            ),
            subject: attempt.claimSubject,
            recipe: snapshot(attempt.recipe, "shared parameter recipe"),
            method: snapshot(attempt.method, "shared parameter method"),
            decision: finalized.result.decision,
            attestation: snapshot(
              finalized.result.attestation,
              "shared parameter attestation",
            ),
            ...(finalized.result.data
              ? {
                  data: snapshot(
                    finalized.result.data,
                    "shared parameter extracted data",
                  ),
                }
              : {}),
          });
        const matched = await deps.matchRequirementParameters!(
          matcherInput as unknown as Parameters<
            NonNullable<VetDeps["matchRequirementParameters"]>
          >[0],
        );
        return {
          qualificationVersion: "1",
          decision: matched === true ? "pass" : "fail",
        };
      } catch {
        return { qualificationVersion: "1", decision: "error" };
      }
    },
  );
  if (
    !isRecord(rawDecision) ||
    !hasExactKeys(rawDecision, ["qualificationVersion", "decision"]) ||
    rawDecision.qualificationVersion !== "1" ||
    (rawDecision.decision !== "pass" &&
      rawDecision.decision !== "fail" &&
      rawDecision.decision !== "indeterminate" &&
      rawDecision.decision !== "error")
  ) {
    throw new DacsError("party Vet shared parameter qualification is corrupt");
  }
  return rawDecision.decision;
}

/**
 * Public VPC-2 producer: one exact bundle, one evaluated party, all required
 * claim attempts, and exactly one finalized party-level CVR.
 */
export async function partyVetCore<TKey>(
  requestSource: PartyVetRequest,
  dependencySource: PartyVetDeps<TKey>,
): Promise<VetProduction> {
  const request = capturePartyVetRequest(requestSource);
  const deps = capturePartyVetDeps(dependencySource);
  return partyVetCoreCaptured(request, deps);
}

async function partyVetCoreCaptured<TKey>(
  request: PartyVetRequest,
  deps: CapturedPartyVetDeps<TKey>,
  allowSdkNativeCciTlsnSignals = false,
): Promise<VetProduction> {
  if (!allowSdkNativeCciTlsnSignals && (request.supplementary ?? []).some(
    (signal) => isRecord(signal) && signal.source === "cci-tlsn" &&
      signal.signalType === PARTY_VET_NATIVE_CCI_TLSN_SIGNAL_TYPE,
  )) {
    throw new DacsError(
      "party Vet native CCI signals can only be produced by the SDK qualification path",
    );
  }
  if (
    !isIdentityBundle(request.identityBundle) ||
    !isCompositeBundleRequirement(request.requirement)
  ) {
    throw new DacsError(
      "party Vet requires a current IdentityBundle and BundleRequirement",
    );
  }
  const claimRefs = request.identityBundle.claims.map((claim) => claim.ref);
  if (new Set(claimRefs).size !== claimRefs.length) {
    throw new DacsError("party Vet IdentityBundle repeats a claim reference");
  }
  const bundleHash = identityBundleHash(request.identityBundle);
  let presentationValid = false;
  try {
    presentationValid = (
      await deps.verifyIdentityPresentation(
        deepFreezeSnapshot({
          bundle: snapshot(request.identityBundle, "party Vet presentation bundle"),
          signedBytes: signedBytes(
            "dacs-bundle-presentation:v1:",
            bundleHash,
          ),
        }),
      )
    ) === true;
  } catch {
    presentationValid = false;
  }
  if (!presentationValid) {
    throw new DacsError("party Vet IdentityBundle presentation is not authenticated");
  }

  let presentedClaimControlled: boolean | undefined;
  if (request.requirement.primaryClaimSelector !== undefined) {
    const presentedIdentity = parseCanonicalClaimReference(
      request.identityBundle.presentedBy,
    );
    const presentedClaims = request.identityBundle.claims.filter((claim) =>
      sameCanonicalClaimIdentity(claim.ref, request.identityBundle.presentedBy)
    );
    presentedClaimControlled = false;
    if (
      presentedClaims.length === 1 &&
      presentedIdentity?.identity.scheme ===
        request.requirement.primaryClaimSelector &&
      presentedIdentity.identity.scheme !== "key" &&
      deps.isPresentedClaimControlled
    ) {
      try {
        presentedClaimControlled = (
          await deps.isPresentedClaimControlled(deepFreezeSnapshot({
            bundle: snapshot(
              request.identityBundle,
              "party Vet selector-control bundle",
            ),
            claim: snapshot(
              presentedClaims[0]!,
              "party Vet selector-control claim",
            ),
          }))
        ) === true;
      } catch {
        presentedClaimControlled = false;
      }
    }
  }

  const classificationCache = new Map<
    string,
    "freshness" | "dealSpecific"
  >();
  const preparedAttempts: PartyVetAttemptInput[] = [];
  for (const attempt of request.attempts) {
    let classification = classificationCache.get(attempt.claimSubject);
    if (!classification) {
      classification = await authenticateCarriedResult(
        request.identityBundle,
        attempt.claimSubject,
        deps,
        readClock(deps.vet.nowMs, "party Vet bundle acceptance"),
      );
      classificationCache.set(attempt.claimSubject, classification);
    }
    preparedAttempts.push({
      requirementPath: attempt.requirementPath,
      claimSubject: attempt.claimSubject,
      classification,
      recipePin: attempt.recipePin,
      methodInput: attempt.methodInput,
    });
  }
  const plan = createPartyVetPlan({
    jobId: request.jobId,
    evaluatedParty: request.evaluatedParty,
    identityBundle: request.identityBundle,
    requirement: request.requirement,
    verifier: {
      algorithm: deps.vet.componentSigner.algorithm,
      signer: deps.vet.componentSigner.signer,
    },
    attempts: preparedAttempts,
    ...(request.sessionRecipeRegistrySnapshot !== undefined
      ? {
          sessionRecipeRegistrySnapshot:
            request.sessionRecipeRegistrySnapshot,
        }
      : {}),
    ...(presentedClaimControlled !== undefined
      ? { presentedClaimControlled }
      : {}),
    ...(request.supplementary !== undefined
      ? { supplementary: request.supplementary }
      : {}),
    ...(request.warnings !== undefined ? { warnings: request.warnings } : {}),
  });
  for (const attempt of plan.attempts) {
    if (
      attempt.recipe.availability !== "mocked" &&
      attempt.recipe.availability !== "failed" &&
      attempt.method.kind !== "self-signed" &&
      attempt.method.kind !== "consensus-backed-proxy"
    ) {
      throw new DacsError(
        `unsupported current verification method: ${attempt.method.kind}`,
      );
    }
    if (
      attempt.method.kind === "consensus-backed-proxy" &&
      attempt.requirement.parameters !== undefined &&
      Object.prototype.hasOwnProperty.call(
        attempt.requirement.parameters,
        "identifier",
      )
    ) {
      throw new DacsError(
        "ClaimRequirement.parameters.identifier is reserved for the canonical subject",
      );
    }
    if (
      attempt.requirement.parameters !== undefined &&
      !deps.vet.matchRequirementParameters &&
      attempt.recipe.availability !== "mocked" &&
      attempt.recipe.availability !== "failed"
    ) {
      throw new DacsError(
        "parameterized ClaimRequirement requires matchRequirementParameters",
      );
    }
  }

  const planAuthorization = await claimPartyVetEffectAuthority(
    deps,
    plan,
    plan.planHash,
    "party-plan",
    exactArtifactHash({
      recordAddress: plan.recordAddress,
      planHash: plan.planHash,
    }),
  );
  if (planAuthorization.status === "rejected") {
    throw new DacsError(
      `party Vet party-plan effect authorization was ${planAuthorization.reason}`,
    );
  }
  const compositeEffectDeps = effectFencedPartyVetDeps(
    deps,
    plan,
  );

  const planned: PartyVetOperationCheckpoint = {
    operationVersion: "party-vet-1",
    operationKey: plan.recordAddress,
    operationHash: plan.planHash,
    stage: "planned",
    plan,
  };
  let partyCheckpoint = await loadPartyCheckpoint(deps.vet.operationStore, plan);
  if (partyCheckpoint === null) {
    partyCheckpoint = await transitionPartyCheckpoint(
      deps.vet.operationStore,
      plan,
      null,
      planned,
    );
  }

  const finalizedAttempts: PartyVetFinalizedAttempt[] = [];
  const sharedResults = new Map<string, {
    checkpoint: FinalizedVetResultCheckpoint;
    authenticatedResultAnchor: FinalizedVetAnchor;
  }>();
  const qualificationDecisions = new Map<string, VerificationDecision>();
  let execution = advanceQualifiedPartyVetPlan(
    plan,
    [],
    qualificationDecisions,
    readClock(deps.vet.nowMs, "party Vet plan evaluation"),
  );
  while (execution.status === "pending") {
    const attempt = execution.nextAttempt;
    const vetRequest = deepFreezeSnapshot({
      jobId: plan.jobId,
      subject: attempt.claimSubject,
      bundleHash: plan.bundleHash,
      requirement: plan.requirement,
      recipe: attempt.recipe,
      classification: attempt.classification,
      ...(attempt.methodInput.kind === "self-signed"
        ? {
            selfSigned: {
              assertion: attempt.methodInput.assertion,
              signature: attempt.methodInput.signature,
            },
          }
        : {}),
    }) as unknown as VetRequest;
    const { scheme, identifier } = claimParts(attempt.claimSubject);
    const context: VetCheckpointContext = {
      operationKey: attempt.operationKey,
      operationHash: attempt.attemptId,
      resultAddress: attempt.resultAddress,
      recordAddress: plan.recordAddress,
      scheme,
      identifier,
      method: attempt.method.kind,
      recipeVersion: attempt.recipeVersion,
      req: vetRequest,
      signer: deps.vet.componentSigner,
    };
    const attemptEffectDeps = effectFencedPartyVetDeps(
      deps,
      plan,
    );
    let durable = attempt.sharedResultGroup === undefined
      ? undefined
      : sharedResults.get(attempt.sharedResultGroup);
    if (durable === undefined) {
      const existingAttemptCheckpoint = partyCheckpoint.stage === "planned"
        ? null
        : await loadVetCheckpoint(deps.vet.operationStore, context);
      if (
        partyCheckpoint.stage !== "planned" &&
        (existingAttemptCheckpoint === null ||
          existingAttemptCheckpoint.stage !== "result-finalized")
      ) {
        throw new DacsError(
          "party Vet advanced checkpoint is missing an exact finalized attempt checkpoint",
        );
      }
      durable = await produceDurableVetResult(
        vetRequest,
        attemptEffectDeps,
        attempt.requirement,
        attempt.method,
        context,
        (artifact, separator) => authenticatePartyComponent(
          artifact,
          separator,
          deps,
          plan.verifier,
        ),
        attempt.sharedResultGroup !== undefined,
      );
      if (attempt.sharedResultGroup !== undefined) {
        sharedResults.set(attempt.sharedResultGroup, durable);
      }
    }
    if (durable.checkpoint.stage !== "result-finalized") {
      throw new DacsError(
        "party Vet attempt checkpoint contains an unexpected composite stage",
      );
    }
    const finalized = await authenticatePartyAttempt(
      finalizedAttemptFor(
        plan,
        attempt,
        durable.checkpoint,
        durable.authenticatedResultAnchor,
      ),
      attempt,
      deps,
    );
    qualificationDecisions.set(
      attempt.attemptId,
      await qualifySharedPartyAttempt(
        finalized,
        attempt,
        context,
        attemptEffectDeps,
      ),
    );
    finalizedAttempts.push(finalized);
    execution = advanceQualifiedPartyVetPlan(
      plan,
      finalizedAttempts.map((entry) => ({
        attemptId: entry.attemptId,
        result: entry.result,
      })),
      qualificationDecisions,
      readClock(deps.vet.nowMs, "party Vet plan evaluation"),
    );
  }

  if (
    partyCheckpoint.stage !== "planned" &&
    !canonicalEqual(
      finalizedAttempts,
      partyCheckpoint.executedAttempts,
    )
  ) {
    throw new DacsError(
      "party Vet advanced checkpoint does not match its finalized attempt checkpoints",
    );
  }

  if (partyCheckpoint.stage !== "planned") {
    assertPartyRecordBindings(
      partyCheckpoint.record,
      finalizedAttempts,
      plan,
      qualificationDecisions,
    );
  }

  if (partyCheckpoint.stage === "planned") {
    const refs = partyAttemptRefs(finalizedAttempts, plan);
    const latestResultTime = finalizedAttempts.reduce(
      (latest, attempt) => Math.max(latest, attempt.result.verifiedAt),
      0,
    );
    const compositeInputHash = exactArtifactHash({
      planHash: plan.planHash,
      executedAttempts: finalizedAttempts.map((attempt) => ({
        attemptId: attempt.attemptId,
        resultAddress: attempt.resultAddress,
        resultArtifactHash: attempt.resultArtifactHash,
        resultRef: verifyResultRefFromAnchor(
          attempt.result,
          attempt.resultAnchor.ref,
        ),
      })),
    });
    const record = snapshot(
      await runVetStep(
        compositeEffectDeps.operationStore,
        { operationKey: plan.recordAddress, operationHash: plan.planHash },
        "composite",
        compositeInputHash,
        async () => {
          const generatedAt = readClock(
            deps.vet.nowMs,
            "party Vet composite generatedAt",
            latestResultTime,
          );
          const state = completePartyState(
            plan,
            finalizedAttempts,
            qualificationDecisions,
            generatedAt,
          );
          const unsignedRecord: Omit<CompositeVerificationRecord, "signature"> = {
            recordVersion: "1",
            jobId: plan.jobId,
            evaluatedParty: plan.evaluatedParty,
            bundleHash: plan.bundleHash,
            requirementHash: plan.requirementHash,
            freshness: refs.freshness,
            supplementary: plan.supplementary,
            dealSpecific: refs.dealSpecific,
            overallDecision: state.overallDecision,
            ...(plan.warnings !== undefined ? { warnings: plan.warnings } : {}),
            generatedAt,
          };
          return signComponentArtifact(
            snapshot(unsignedRecord, "unsigned party Vet composite"),
            "dacs-composite:v1:",
            compositeEffectDeps.componentSigner,
          );
        },
      ),
      "signed party Vet composite",
    ) as CompositeVerificationRecord;
    if (!isCompositeVerificationRecord(record)) {
      throw new DacsError("party Vet composite signer produced a malformed record");
    }
    assertPartyRecordBindings(
      record,
      finalizedAttempts,
      plan,
      qualificationDecisions,
    );
    await authenticatePartyComponent(
      record as unknown as Record<string, unknown>,
      "dacs-composite:v1:",
      deps,
      plan.verifier,
    );
    const next: PartyVetOperationCheckpoint = {
      ...planned,
      stage: "composite-submitting",
      executedAttempts: finalizedAttempts,
      recordAddress: plan.recordAddress,
      record,
      recordArtifactHash: exactArtifactHash(record),
    };
    partyCheckpoint = await transitionPartyCheckpoint(
      deps.vet.operationStore,
      plan,
      partyCheckpoint,
      next,
    );
  }

  if (partyCheckpoint.stage === "composite-submitting") {
    const submitting = partyCheckpoint;
    await authenticatePartyComponent(
      submitting.record as unknown as Record<string, unknown>,
      "dacs-composite:v1:",
      deps,
      plan.verifier,
    );
    const anchorAcceptedAt = readClock(
      deps.vet.nowMs,
      "party Vet composite anchor acceptance",
    );
    assertPartyRecordCurrent(
      submitting.record,
      submitting.executedAttempts,
      plan,
      qualificationDecisions,
      anchorAcceptedAt,
    );
    const anchorValue = await runVetStep(
      compositeEffectDeps.operationStore,
      { operationKey: plan.recordAddress, operationHash: plan.planHash },
      "composite-anchor",
      exactArtifactHash({
        logicalAddress: plan.recordAddress,
        artifactHash: submitting.recordArtifactHash,
      }),
      () => {
        const anchorEffectAt = readClock(
          deps.vet.nowMs,
          "party Vet composite anchor effect",
        );
        assertPartyRecordCurrent(
          submitting.record,
          submitting.executedAttempts,
          plan,
          qualificationDecisions,
          anchorEffectAt,
        );
        return reconcileOrPersistFinalizedJson(
          plan.recordAddress,
          submitting.record as unknown as Record<string, unknown>,
          compositeEffectDeps,
          isCompositeVerificationRecord,
        );
      },
    );
    if (!isFinalizedVetAnchor(anchorValue)) {
      throw new DacsError("party Vet composite anchor returned corrupt state");
    }
    const recordAnchor = await authenticateFinalizedJson(
      plan.recordAddress,
      submitting.record as unknown as Record<string, unknown>,
      anchorValue,
      deps.vet,
      isCompositeVerificationRecord,
    );
    const next: PartyVetOperationCheckpoint = {
      ...submitting,
      stage: "complete",
      recordAnchor,
    };
    partyCheckpoint = await transitionPartyCheckpoint(
      deps.vet.operationStore,
      plan,
      partyCheckpoint,
      next,
    );
  }

  if (partyCheckpoint.stage !== "complete") {
    throw new DacsError("party Vet operation could not reach complete state");
  }
  assertPartyRecordBindings(
    partyCheckpoint.record,
    partyCheckpoint.executedAttempts,
    plan,
    qualificationDecisions,
  );
  await authenticatePartyComponent(
    partyCheckpoint.record as unknown as Record<string, unknown>,
    "dacs-composite:v1:",
    deps,
    plan.verifier,
  );
  const recordAnchor = await authenticateFinalizedJson(
    plan.recordAddress,
    partyCheckpoint.record as unknown as Record<string, unknown>,
    partyCheckpoint.recordAnchor,
    deps.vet,
    isCompositeVerificationRecord,
  );
  const acceptedAt = readClock(deps.vet.nowMs, "party Vet composite acceptance");
  if (partyCheckpoint.record.generatedAt > acceptedAt) {
    throw new DacsError("party Vet composite record is future-dated");
  }
  assertPartyRecordCurrent(
    partyCheckpoint.record,
    partyCheckpoint.executedAttempts,
    plan,
    qualificationDecisions,
    acceptedAt,
  );
  return structuredClone({
    record: partyCheckpoint.record,
    recordRef: recordAnchor.ref,
    anchorReceipt: recordAnchor.receipt,
  });
}

const MAX_NATIVE_CCI_TLSN_VERIFIER_EVIDENCE_BYTES = 256 * 1024;

function nativeCciTlsnEvidenceFromDisposition(
  raw: unknown,
  request: Readonly<PartyVetRequest>,
  input: Readonly<PartyVetNativeCciTlsnInput>,
): PartyVetNativeCciTlsnEvidence {
  try {
    assertDemosCciResponseBounds(raw);
  } catch {
    throw new DacsError(
      "party Vet native CCI TLSN qualification exceeded data limits",
    );
  }
  const envelope = snapshot(raw, "party Vet native CCI TLSN qualification");
  if (
    !isRecord(envelope) ||
    nodeTypes.isProxy(envelope) ||
    !hasExactKeys(envelope, [
      "qualificationVersion",
      "evaluatedAt",
      "disposition",
    ]) ||
    envelope.qualificationVersion !== "1" ||
    !isSafeNativeTime(envelope.evaluatedAt)
  ) {
    throw new DacsError(
      "party Vet native CCI TLSN qualification returned malformed evidence",
    );
  }
  const retained = envelope.disposition;
  if (!isRecord(retained) || nodeTypes.isProxy(retained)) {
    throw new DacsError(
      "party Vet native CCI TLSN qualification returned malformed evidence",
    );
  }
  const disposition = retained as CciTlsnDisposition;
  if (disposition.status !== "native-cci") {
    const status = typeof disposition.status === "string"
      ? disposition.status
      : "malformed";
    throw new DacsError(
      `party Vet native CCI TLSN qualification did not pass (${status})`,
    );
  }
  const expectedBundleHash = identityBundleHash(request.identityBundle);
  const expectedRef = `cci-tlsn:${input.proofHash}`;
  const verification = disposition.verification;
  const binding = verification?.binding;
  if (
    !hasExactKeys(retained, [
      "status",
      "claim",
      "jobId",
      "sessionNonce",
      "bundleHash",
      "evaluatedAt",
      "verification",
    ]) ||
    !isRecord(disposition.claim) ||
    !hasExactKeys(disposition.claim, [
      "kind",
      "context",
      "username",
      "userId",
      "proofHash",
      "observedAt",
      "ref",
    ]) ||
    disposition.claim.kind !== "tlsn" ||
    (disposition.claim.context !== "github" &&
      disposition.claim.context !== "discord" &&
      disposition.claim.context !== "telegram") ||
    typeof disposition.claim.username !== "string" ||
    disposition.claim.username.length === 0 ||
    typeof disposition.claim.userId !== "string" ||
    disposition.claim.userId.length === 0 ||
    disposition.claim.ref !== expectedRef ||
    disposition.claim.proofHash !== input.proofHash ||
    !isSafeNativeTime(disposition.claim.observedAt) ||
    disposition.jobId !== request.jobId ||
    disposition.sessionNonce !== input.sessionNonce ||
    disposition.bundleHash !== expectedBundleHash ||
    !isSafeNativeTime(disposition.evaluatedAt) ||
    disposition.evaluatedAt !== envelope.evaluatedAt ||
    !isRecord(verification) ||
    !hasExactKeys(verification, [
      "verifiedAt",
      "authority",
      "binding",
      ...(verification.evidence === undefined ? [] : ["evidence"]),
    ]) ||
    !isSafeNativeTime(verification.verifiedAt) ||
    typeof verification.authority !== "string" ||
    verification.authority.length === 0 ||
    Buffer.byteLength(verification.authority, "utf8") > 512 ||
    verification.authority.trim() !== verification.authority ||
    verification.authority.normalize("NFC") !== verification.authority ||
    /[\u0000-\u001f\u007f]/.test(verification.authority) ||
    !isRecord(binding) ||
    !hasExactKeys(binding, [
      "subject",
      "jobId",
      "sessionNonce",
      "expectedServer",
      "bundleHash",
      "proofHash",
      "resolutionObservedAt",
    ]) ||
    !sameCanonicalClaimIdentity(binding.subject, request.evaluatedParty) ||
    binding.jobId !== request.jobId ||
    binding.sessionNonce !== input.sessionNonce ||
    binding.expectedServer !== input.expectedServer ||
    binding.bundleHash !== expectedBundleHash ||
    binding.proofHash !== input.proofHash ||
    !isSafeNativeTime(binding.resolutionObservedAt) ||
    disposition.claim.observedAt > disposition.evaluatedAt ||
    binding.resolutionObservedAt > disposition.evaluatedAt ||
    request.identityBundle.presentedAt > disposition.evaluatedAt ||
    verification.verifiedAt > disposition.evaluatedAt ||
    disposition.evaluatedAt - disposition.claim.observedAt >
      input.maxProofAgeSec * 1_000 ||
    disposition.evaluatedAt - binding.resolutionObservedAt >
      input.maxResolutionAgeSec * 1_000 ||
    disposition.evaluatedAt - request.identityBundle.presentedAt >
      input.maxPresentationAgeSec * 1_000
  ) {
    throw new DacsError(
      "party Vet native CCI TLSN qualification returned mismatched evidence",
    );
  }
  let nativeEvidenceHash: string | undefined;
  if (verification.evidence !== undefined) {
    let encoded: string;
    try {
      encoded = canonicalize(verification.evidence);
    } catch {
      throw new DacsError(
        "party Vet native CCI TLSN verifier evidence is not canonical JSON",
      );
    }
    if (Buffer.byteLength(encoded, "utf8") >
        MAX_NATIVE_CCI_TLSN_VERIFIER_EVIDENCE_BYTES) {
      throw new DacsError(
        "party Vet native CCI TLSN verifier evidence exceeds the size limit",
      );
    }
    nativeEvidenceHash = sha256Hex(encoded);
  }
  const evidence: PartyVetNativeCciTlsnEvidence = {
    evidenceVersion: "1",
    subject: request.evaluatedParty,
    claimRef: expectedRef,
    jobId: request.jobId,
    sessionNonce: input.sessionNonce,
    expectedServer: input.expectedServer,
    bundleHash: expectedBundleHash,
    proofHash: input.proofHash,
    evaluatedAt: disposition.evaluatedAt,
    bundlePresentedAt: request.identityBundle.presentedAt,
    claimObservedAt: disposition.claim.observedAt,
    resolutionObservedAt: binding.resolutionObservedAt,
    verifiedAt: verification.verifiedAt,
    authority: verification.authority,
    ...(nativeEvidenceHash === undefined ? {} : { nativeEvidenceHash }),
  };
  if (!isPartyVetNativeCciTlsnEvidence(evidence)) {
    throw new DacsError(
      "party Vet native CCI TLSN qualification returned invalid provenance",
    );
  }
  return deepFreezeSnapshot(evidence);
}

function captureDurableNativeCciTlsnEvidence(
  raw: unknown,
  request: Readonly<PartyVetRequest>,
  input: Readonly<PartyVetNativeCciTlsnInput>,
): PartyVetNativeCciTlsnEvidence {
  const evidence = snapshot(raw, "durable party Vet native CCI TLSN evidence");
  const bundleHash = identityBundleHash(request.identityBundle);
  if (
    !isPartyVetNativeCciTlsnEvidence(evidence) ||
    evidence.subject !== request.evaluatedParty ||
    evidence.jobId !== request.jobId ||
    evidence.sessionNonce !== input.sessionNonce ||
    evidence.expectedServer !== input.expectedServer ||
    evidence.bundleHash !== bundleHash ||
    evidence.proofHash !== input.proofHash ||
    evidence.claimRef !== `cci-tlsn:${input.proofHash}` ||
    evidence.bundlePresentedAt !== request.identityBundle.presentedAt ||
    evidence.evaluatedAt - evidence.claimObservedAt >
      input.maxProofAgeSec * 1_000 ||
    evidence.evaluatedAt - evidence.resolutionObservedAt >
      input.maxResolutionAgeSec * 1_000 ||
    evidence.evaluatedAt - evidence.bundlePresentedAt >
      input.maxPresentationAgeSec * 1_000
  ) {
    throw new DacsError(
      "party Vet native CCI TLSN journal returned conflicting evidence",
    );
  }
  return deepFreezeSnapshot(evidence);
}

/**
 * Qualify native CCI TLSN commitments before Party Vet and bind the compact
 * provenance into the signed, durable CVR. These SDK-owned signals are a
 * mandatory wrapper gate but remain supplementary under DACS-2: they never
 * masquerade as external `tlsnotary` VerifyResults.
 */
export async function partyVetWithNativeCciTlsnCore<TKey>(
  requestSource: PartyVetWithNativeCciTlsnRequest,
  dependencySource: PartyVetDeps<TKey>,
  qualifierSource: PartyVetNativeCciTlsnQualifier,
): Promise<PartyVetWithNativeCciTlsnProduction> {
  const request = capturePartyVetWithNativeCciTlsnRequest(requestSource);
  const deps = capturePartyVetDeps(dependencySource);
  const qualifier = exactCallback<PartyVetNativeCciTlsnQualifier>(
    qualifierSource,
    "party Vet native CCI TLSN qualifier",
  );
  const bundleHash = identityBundleHash(request.vet.identityBundle);
  const nonce = request.nativeCciTlsn[0]!.sessionNonce;
  const parsedPresenter = parseCanonicalClaimReference(
    request.vet.evaluatedParty,
  );
  if (parsedPresenter === null) {
    throw new DacsError(
      "party Vet native CCI requires a canonical bundle presenter",
    );
  }
  // Preserve the legacy key bytes for parameter-free presenters while making
  // advisory CF-3 qualifiers share that presenter's durable nonce namespace.
  const noncePresenter =
    `${parsedPresenter.identity.scheme}:${parsedPresenter.identity.identifier}`;
  const nonceKeyHash = exactArtifactHash({
    bindingVersion: "1",
    subject: noncePresenter,
    sessionNonce: nonce,
  });
  const nonceBinding = deepFreezeSnapshot({
    bindingVersion: "1",
    jobId: request.vet.jobId,
    subject: request.vet.evaluatedParty,
    sessionNonce: nonce,
    bundleHash,
  });
  const nonceBindingHash = exactArtifactHash(nonceBinding);
  let nonceRaw: unknown;
  try {
    nonceRaw = await deps.runOnceAuthorized({
      operationKey: `dacs2:party-vet-native-cci-nonce:${nonceKeyHash}`,
      operationHash: nonceBindingHash,
      step: "method",
      inputHash: nonceBindingHash,
      authorize: () => claimPartyVetEffectAuthority(
        deps,
        { jobId: request.vet.jobId, planHash: nonceBindingHash },
        nonceBindingHash,
        "method",
        nonceBindingHash,
      ),
      execute: async () => nonceBinding,
    });
  } catch (error) {
    throw new DacsError(
      "party Vet native CCI session nonce was unavailable or already bound",
      { cause: error },
    );
  }
  const nonceResult = capturePartyAuthorizedRunResult(nonceRaw);
  if (nonceResult.status === "authorization-rejected") {
    throw new DacsError(
      `party Vet native CCI session nonce authorization was ${nonceResult.reason}`,
    );
  }
  if (!canonicalEqual(nonceResult.value, nonceBinding)) {
    throw new DacsError(
      "party Vet native CCI session nonce has conflicting durable state",
    );
  }
  const nativeCciTlsn: PartyVetNativeCciTlsnEvidence[] = [];
  const signals: SupplementarySignal[] = [];
  for (const input of request.nativeCciTlsn) {
    const qualificationIdentity = deepFreezeSnapshot({
      qualificationVersion: "1",
      jobId: request.vet.jobId,
      subject: request.vet.evaluatedParty,
      bundleHash,
      proofHash: input.proofHash,
      sessionNonce: input.sessionNonce,
      expectedServer: input.expectedServer,
      maxResolutionAgeSec: input.maxResolutionAgeSec,
      maxProofAgeSec: input.maxProofAgeSec,
      maxPresentationAgeSec: input.maxPresentationAgeSec,
    });
    const qualificationHash = exactArtifactHash(qualificationIdentity);
    const qualificationKey = `dacs2:party-vet-native-cci:${qualificationHash}`;
    let authorizedRaw: unknown;
    try {
      authorizedRaw = await deps.runOnceAuthorized({
        operationKey: qualificationKey,
        operationHash: qualificationHash,
        step: "method-evidence",
        inputHash: qualificationHash,
        authorize: () => claimPartyVetEffectAuthority(
          deps,
          { jobId: request.vet.jobId, planHash: qualificationHash },
          qualificationHash,
          "method-evidence",
          qualificationHash,
        ),
        execute: async () => {
          const evaluatedAt = readClock(
            deps.vet.nowMs,
            "party Vet native CCI TLSN evaluation",
          );
          let disposition: unknown;
          try {
            disposition = await Reflect.apply(qualifier, INERT_VET_RECEIVER, [
              deepFreezeSnapshot({
                subject: request.vet.evaluatedParty,
                bundle: snapshot(
                  request.vet.identityBundle,
                  "party Vet native CCI qualifier bundle",
                ),
                proofHash: input.proofHash,
                context: {
                  jobId: request.vet.jobId,
                  expectedPresenter: request.vet.evaluatedParty,
                  sessionNonce: input.sessionNonce,
                  expectedServer: input.expectedServer,
                  evaluatedAt,
                  maxResolutionAgeSec: input.maxResolutionAgeSec,
                  maxProofAgeSec: input.maxProofAgeSec,
                  maxPresentationAgeSec: input.maxPresentationAgeSec,
                },
              }),
            ]);
          } catch {
            disposition = {
              status: "error",
              reason: "native CCI TLSN qualifier was unavailable",
            };
          }
          return nativeCciTlsnEvidenceFromDisposition({
            qualificationVersion: "1",
            evaluatedAt,
            disposition,
          }, request.vet, input);
        },
      });
    } catch (error) {
      if (error instanceof DacsError) throw error;
      throw new DacsError(
        "party Vet native CCI TLSN qualification journal was unavailable",
        { cause: error },
      );
    }
    const authorized = capturePartyAuthorizedRunResult(authorizedRaw);
    if (authorized.status === "authorization-rejected") {
      throw new DacsError(
        `party Vet native CCI TLSN qualification authorization was ${authorized.reason}`,
      );
    }
    const evidence = captureDurableNativeCciTlsnEvidence(
      authorized.value,
      request.vet,
      input,
    );
    nativeCciTlsn.push(evidence);
    signals.push(deepFreezeSnapshot({
      source: "cci-tlsn",
      signalType: PARTY_VET_NATIVE_CCI_TLSN_SIGNAL_TYPE,
      value: canonicalize(evidence),
      observedAt: evidence.verifiedAt,
    }));
  }
  const production = await partyVetCoreCaptured(
    deepFreezeSnapshot({
      ...request.vet,
      supplementary: [
        ...(request.vet.supplementary ?? []),
        ...signals,
      ],
    }),
    deps,
    true,
  );
  const retainedSignals = production.record.supplementary
    .map(readPartyVetNativeCciTlsnEvidence)
    .filter((entry): entry is PartyVetNativeCciTlsnEvidence => entry !== null);
  if (
    retainedSignals.length !== nativeCciTlsn.length ||
    canonicalize(retainedSignals) !== canonicalize(nativeCciTlsn)
  ) {
    throw new DacsError(
      "party Vet durable record did not retain exact native CCI TLSN evidence",
    );
  }
  return deepFreezeSnapshot({
    ...production,
    nativeCciTlsn,
  });
}
