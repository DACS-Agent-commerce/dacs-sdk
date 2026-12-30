import { tryNormalizeNfc } from "../canonical/combining.js";
import {
  canonicalize,
  contentHash,
  logicalToStorageProgramName,
  sha256Hex,
} from "../canonical/index.js";
import { DacsError, SubstrateError } from "../errors.js";
import type {
  AnchorRef,
  AnchorWriteOnceOptions,
} from "../substrate/SubstrateAdapter.js";
import type {
  AnchorBinding,
  BindingIndex,
  BindingPublication,
  BindingPublisher,
} from "./binding.js";
import {
  resolveAndRead,
  type VerifiedRead,
  type VerifiedReadDeps,
} from "./verifiedRead.js";
import { normalizedBindingOwner } from "./owner.js";

/** Minimal substrate seam needed for binding-aware immutable artifacts. */
export interface BoundArtifactAdapter {
  getAddress(): string;
  anchorWriteOnce(
    name: string,
    value: object,
    opts?: AnchorWriteOnceOptions,
  ): Promise<AnchorRef>;
  readAnchor(address: string): Promise<Record<string, unknown> | null>;
}

export interface BoundArtifactRepositoryDeps {
  adapter: BoundArtifactAdapter;
  /** Consumer-facing published index. May be remote and read-only. */
  index: BindingIndex;
  /**
   * Writer-authorized publication target for that index/catalog. Successful
   * acknowledgement is checked against `index` before write returns success.
   */
  publisher: BindingPublisher;
}

export interface BoundArtifactWriteOptions {
  /**
   * Opaque substrate write input. Consumers never receive or resolve by it.
   * Defaults to this SDK's colon-free encoding of the logical address.
   */
  storageName?: string;
  /** Optional artifact version copied into the published binding. */
  version?: number;
  /** Immutable-anchor reconciliation budget. */
  anchor?: AnchorWriteOnceOptions;
}

interface BoundArtifactWriteBase {
  /** Physical write result; retain it when publication is indeterminate. */
  anchor: AnchorRef;
  /** Binding this write attempted to publish. */
  binding: AnchorBinding;
  /** Opaque writer-only input, exposed for diagnostics and safe retry only. */
  storageName: string;
}

export type BoundArtifactWriteResult =
  | (BoundArtifactWriteBase & { status: "published" })
  | (BoundArtifactWriteBase & { status: "already-published" })
  | (BoundArtifactWriteBase & {
      status: "conflict";
      reason: string;
      existing?: AnchorBinding;
    })
  | (BoundArtifactWriteBase & { status: "indeterminate"; reason: string });

export interface BoundArtifactRepository {
  /**
   * Anchor immutable bytes and publish the resulting logical→native binding.
   * A retry uses `anchorWriteOnce`, so a publication failure never creates a
   * second physical artifact with different content or a new nonce. A success
   * status means the exact tuple was also read back through the configured
   * consumer index.
   *
   * Throws a `DacsError` coded `binding.logical_address_invalid`,
   * `binding.storage_name_invalid` or `binding.anchor_metadata_invalid` for
   * those arguments, and `binding.artifact_invalid` when the artifact cannot
   * be cloned or is not a plain object. An adapter that returns an empty
   * owner or native address throws a `SubstrateError` coded
   * `anchor.owner_address_empty` or `anchor.native_address_empty`. The native
   * address is checked only after `anchorWriteOnce` returns, so on
   * `anchor.native_address_empty` the anchor may already be written: read it
   * back before any resend.
   */
  write(
    logicalAddress: string,
    artifact: Record<string, unknown>,
    options?: BoundArtifactWriteOptions,
  ): Promise<BoundArtifactWriteResult>;

  /**
   * Resolve only through the published binding, then hash and verify the record.
   * The reader does not need the writer's nonce or opaque storage name.
   */
  read(
    logicalAddress: string,
    expectedOwner: string,
    verifySignature?: VerifiedReadDeps["verifySignature"],
  ): Promise<VerifiedRead>;
}

function anchorOptionsWithLogicalAddress(
  logicalAddress: string,
  options: AnchorWriteOnceOptions | undefined,
  artifactContentHash: string,
  envelopeHash: string,
): AnchorWriteOnceOptions {
  const supplied = options?.metadata;
  if (
    supplied !== undefined &&
    (typeof supplied !== "object" || supplied === null || Array.isArray(supplied))
  ) {
    throw new DacsError("anchor metadata must be an object", { code: "binding.anchor_metadata_invalid" });
  }
  const requiredMetadata = {
    logicalAddress,
    contentHash: artifactContentHash,
    envelopeHash,
  };
  for (const [key, expected] of Object.entries(requiredMetadata)) {
    if (
      supplied !== undefined &&
      Object.prototype.hasOwnProperty.call(supplied, key) &&
      supplied[key] !== expected
    ) {
      throw new DacsError(
        `anchor metadata ${key} conflicts with the repository ${
          key === "logicalAddress" ? "logical address" : "artifact binding"
        }`,
        { code: "binding.anchor_metadata_invalid" },
      );
    }
  }
  if (
    supplied !== undefined &&
    Object.prototype.hasOwnProperty.call(supplied, "logical_address") &&
    supplied.logical_address !== logicalAddress
  ) {
    throw new DacsError(
      "anchor metadata logical_address conflicts with the repository logical address",
      { code: "binding.anchor_metadata_invalid" },
    );
  }
  return {
    ...options,
    metadata: { ...supplied, ...requiredMetadata },
  };
}

function publicationMatches(
  expected: AnchorBinding,
  actual: AnchorBinding,
): boolean {
  return (
    expected.logicalAddress === actual.logicalAddress &&
    expected.nativeAddress === actual.nativeAddress &&
    normalizedBindingOwner(expected.owner) ===
      normalizedBindingOwner(actual.owner) &&
    expected.contentHash === actual.contentHash &&
    expected.version === actual.version &&
    (expected.revoked === true) === (actual.revoked === true)
  );
}

async function writeResult(
  base: BoundArtifactWriteBase,
  publication: BindingPublication,
  index: BindingIndex,
): Promise<BoundArtifactWriteResult> {
  if (
    publication.status === "published" ||
    publication.status === "already-published"
  ) {
    if (!publicationMatches(base.binding, publication.binding)) {
      return {
        ...base,
        status: "conflict",
        reason: "publisher reported success for a binding that does not match the anchored artifact",
        existing: publication.binding,
      };
    }
    let resolution;
    try {
      resolution = await index.resolve(
        base.binding.logicalAddress,
        base.binding.owner,
      );
    } catch (error) {
      return {
        ...base,
        status: "indeterminate",
        reason:
          "binding publication was acknowledged but index readback failed: " +
          (error instanceof Error ? error.message : String(error)),
      };
    }
    if (resolution.status === "indeterminate") {
      return {
        ...base,
        status: "indeterminate",
        reason:
          "binding publication was acknowledged but index readback was indeterminate: " +
          resolution.reason,
      };
    }
    if (resolution.status === "absent") {
      return {
        ...base,
        status: "indeterminate",
        reason:
          "binding publication was acknowledged but is not yet visible in the configured index",
      };
    }
    if (!publicationMatches(base.binding, resolution.binding)) {
      return {
        ...base,
        status: "conflict",
        reason:
          "configured index resolved a binding that does not match the anchored artifact",
        existing: resolution.binding,
      };
    }
    return { ...base, status: publication.status };
  }
  return { ...base, ...publication };
}

/**
 * Compose immutable anchoring, explicit binding publication, and independent
 * binding-based reads into one supported public seam. This deliberately
 * requires a publisher: the SDK cannot infer authority to mutate a deployment's
 * well-known index or catalog.
 */
export function createBoundArtifactRepository(
  deps: BoundArtifactRepositoryDeps,
): BoundArtifactRepository {
  return {
    async write(logicalAddress, artifact, options) {
      const canonicalLogicalAddress = tryNormalizeNfc(logicalAddress.trim());
      if (canonicalLogicalAddress?.length === 0) {
        throw new DacsError("logicalAddress must not be empty", { code: "binding.logical_address_invalid" });
      }
      if (logicalAddress !== canonicalLogicalAddress) {
        throw new DacsError(
          "logicalAddress must be trimmed and NFC-normalized",
          { code: "binding.logical_address_invalid" },
        );
      }
      const owner = deps.adapter.getAddress();
      if (owner.trim().length === 0) {
        throw new SubstrateError("adapter returned an empty owner address", { code: "anchor.owner_address_empty" });
      }
      const storageName =
        options?.storageName ?? logicalToStorageProgramName(logicalAddress);
      if (storageName.trim().length === 0) {
        throw new DacsError("storageName must not be empty", { code: "binding.storage_name_invalid" });
      }

      // Deep-pin the exact JSON supplied by the caller before crossing an async
      // adapter boundary. Hash and anchor the same snapshot; caller mutation can
      // never turn the published hash into a pointer to different bytes.
      let pinnedArtifact: Record<string, unknown>;
      try {
        const pinned = structuredClone(artifact) as unknown;
        if (
          typeof pinned !== "object" ||
          pinned === null ||
          Array.isArray(pinned)
        ) {
          throw new Error("artifact is not a JSON object");
        }
        pinnedArtifact = pinned as Record<string, unknown>;
      } catch (error) {
        throw new DacsError("artifact must be a canonicalizable JSON object", {
          cause: error,
          code: "binding.artifact_invalid",
        });
      }
      const artifactContentHash = contentHash(pinnedArtifact);
      const envelopeHash = sha256Hex(canonicalize(pinnedArtifact));
      const anchor = await deps.adapter.anchorWriteOnce(
        storageName,
        pinnedArtifact,
        anchorOptionsWithLogicalAddress(
          logicalAddress,
          options?.anchor,
          artifactContentHash,
          envelopeHash,
        ),
      );
      if (anchor.address.trim().length === 0) {
        // anchorWriteOnce has already returned, so the immutable anchor may
        // exist even though no usable native address came back.
        throw new SubstrateError(
          "anchorWriteOnce returned an empty native address; the anchor may already be written, so read it back before any resend",
          { code: "anchor.native_address_empty" },
        );
      }

      const binding: AnchorBinding = {
        logicalAddress,
        nativeAddress: anchor.address,
        owner,
        contentHash: artifactContentHash,
        ...(options?.version === undefined
          ? {}
          : { version: options.version }),
      };
      const base: BoundArtifactWriteBase = { anchor, binding, storageName };

      let publication: BindingPublication;
      try {
        publication = await deps.publisher.publish({ ...binding });
      } catch (e) {
        return {
          ...base,
          status: "indeterminate",
          reason: `binding publication failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
      return writeResult(base, publication, deps.index);
    },

    async read(logicalAddress, expectedOwner, verifySignature) {
      return resolveAndRead(deps.index, logicalAddress, expectedOwner, {
        read: (nativeAddress) => deps.adapter.readAnchor(nativeAddress),
        contentHashOf: contentHash,
        ...(verifySignature === undefined ? {} : { verifySignature }),
      });
    },
  };
}
