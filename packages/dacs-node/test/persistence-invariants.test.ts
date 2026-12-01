import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { VERSION } from "@kynesyslabs/dacs";
import {
  ARTIFACT_SEPARATORS,
  signComponentArtifact,
  type Listing,
} from "@kynesyslabs/dacs/artifacts";
import {
  canonicalize,
  contentHash,
  listingAddress,
  sha256Hex,
} from "@kynesyslabs/dacs/canonical";
import { rawPublicKey, signedBytes } from "@kynesyslabs/dacs/crypto";
import { demosAgentClaimRef, identityBundleHash } from "@kynesyslabs/dacs/identity";

import {
  DACS_NODE_LIVE_PROFILE,
  DACS_NODE_OFFLINE_PROFILE,
} from "../src/config.js";
import { openDacsListingDiscoveryStoreV1 } from "../src/listingDiscovery.js";
import type { DacsListingDiscoveryPublicationInputV1 } from "../src/listingSetup.js";
import {
  createDacsPublicHttpsFetchV1,
  type DacsPublicHttpsFetchDependenciesV1,
} from "../src/publicFetch.js";
import {
  readDacsPublicJsonV1,
  type DacsPublicJsonReadDependenciesV1,
} from "../src/publicJson.js";
import {
  DacsSecretLoadError,
  loadDacsSecretV1,
} from "../src/secrets.js";
import {
  DACS_NODE_SQLITE_APPLICATION_ID,
  DACS_NODE_SQLITE_MAX_PAGE_SIZE,
  DACS_NODE_SQLITE_SCHEMA_VERSION,
  DacsNodeSqliteError,
  inspectDacsNodeSqliteLocation,
  inspectExistingDacsNodeSqliteDatabaseV1,
  openDacsNodeSqliteDatabase,
  type DacsNodeSqliteDatabase,
  type DacsNodeSqliteDatabaseOptions,
} from "../src/sqlite.js";

const HASH = "ab".repeat(32);
const OTHER_HASH = "cd".repeat(32);
const AUTHORITY = "claim:buyer:primary";
const PUBLIC_HTTPS_PREFIX = "https://seller.example/";

const roots: string[] = [];
const databases: DacsNodeSqliteDatabase[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "dacs-persistence-invariants-"));
  roots.push(root);
  return root;
}

function sqliteOptions(
  databasePath: string,
  overrides: Partial<DacsNodeSqliteDatabaseOptions> = {},
): DacsNodeSqliteDatabaseOptions {
  return {
    databasePath,
    mode: "offline",
    profile: DACS_NODE_OFFLINE_PROFILE,
    role: "buyer",
    authority: AUTHORITY,
    ...overrides,
  };
}

async function openSqlite(
  databasePath: string,
  overrides: Partial<DacsNodeSqliteDatabaseOptions> = {},
): Promise<DacsNodeSqliteDatabase> {
  const database = await openDacsNodeSqliteDatabase(
    sqliteOptions(databasePath, overrides),
  );
  databases.push(database);
  return database;
}

function discardWalSidecars(databasePath: string): void {
  rmSync(`${databasePath}-wal`, { force: true });
  rmSync(`${databasePath}-shm`, { force: true });
}

function nestedObject(levels: number): Record<string, unknown> {
  let value: Record<string, unknown> = { ok: true };
  for (let index = 1; index < levels; index += 1) {
    value = { next: value };
  }
  return value;
}

function effectInput(effectId: string, idempotencyKey: string, input: unknown) {
  return {
    kind: "payment" as const,
    effectId,
    bindingHash: HASH,
    input,
    idempotencyKey,
  };
}

async function listingFixture(
  version = 1,
  keys: Readonly<{ publicKey: KeyObject; privateKey: KeyObject }> =
    generateKeyPairSync("ed25519"),
): Promise<Readonly<{
  listing: Listing;
  authority: string;
  keys: Readonly<{ publicKey: KeyObject; privateKey: KeyObject }>;
  input: DacsListingDiscoveryPublicationInputV1;
}>> {
  const authority = demosAgentClaimRef(rawPublicKey(keys.publicKey));
  const bundle = {
    bundleVersion: "1" as const,
    presentedBy: authority,
    presentedAt: 1_000,
    claims: [{ ref: authority }],
    presentation: {
      kind: "per-claim" as const,
      signatures: [{ ref: authority, signature: "pending" }],
    },
  };
  bundle.presentation.signatures[0]!.signature = sign(
    null,
    signedBytes("dacs-bundle-presentation:v1:", identityBundleHash(bundle)),
    keys.privateKey,
  ).toString("base64url");
  const listing = await signComponentArtifact({
    dacsVersion: "1" as const,
    listingVersion: version,
    listingId: "generated-live-service",
    seller: {
      identity: bundle,
      displayName: "Generated seller",
      publicEndpoint: "https://seller.example/buy",
    },
    offering: {
      title: "Generated result",
      description: "A bounded application result",
      category: "software.service",
      tags: ["dacs"],
      deliverable: { kind: "storage-program" as const, accessModel: "public" as const },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" },
      { kind: "commit-payee-bound-agreement" },
      { kind: "pay-x402", parameters: { rail: "x402:base-sepolia" } },
      { kind: "deliver-storage-program" },
    ],
    pricing: { kind: "fixed", price: { amount: "0.5", currency: "USDC" } },
    acceptedRails: [{
      railId: "x402:base-sepolia",
      railVersion: 1,
      parameters: {
        network: "eip155:84532",
        payTo: `0x${"2".repeat(40)}`,
        asset: `0x${"3".repeat(40)}`,
        httpResource: "https://seller.example/buy",
      },
    }],
    terms: { deadlineSecAfterCommit: 3_600 },
    validity: { notBefore: 900, notAfter: 2_000 },
  } satisfies Omit<Listing, "signature">, ARTIFACT_SEPARATORS.Listing, {
    algorithm: "ed25519",
    signer: authority,
    sign: (bytes) => sign(null, bytes, keys.privateKey),
  });
  const listingContentHash = contentHash(listing as unknown as Record<string, unknown>);
  return Object.freeze({
    listing,
    authority,
    keys,
    input: Object.freeze({
      listing,
      listingRef: `stor-${String(version).padStart(40, "0")}`,
      logicalAddress: listingAddress(authority, listing.listingId, version),
      listingContentHash,
    }),
  });
}

function writeSecretFile(root: string, value: string | Uint8Array, name = "role.secret"): string {
  const path = join(root, name);
  writeFileSync(path, value, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("dacs-node persistence invariants", () => {
  it("initializes schema v8 as WAL/FULL and does not create a missing database", async () => {
    const root = temporaryRoot();
    const missing = join(root, "missing.sqlite");
    expect(inspectExistingDacsNodeSqliteDatabaseV1(sqliteOptions(missing))).toEqual({
      status: "blocked",
      reasonCode: "database-missing",
      databasePath: missing,
    });
    expect(existsSync(missing)).toBe(false);

    const databasePath = join(root, "nested", "actor.sqlite");
    const database = await openSqlite(databasePath);
    expect(database.diagnostics()).toMatchObject({
      databasePath,
      schemaVersion: DACS_NODE_SQLITE_SCHEMA_VERSION,
      applicationId: DACS_NODE_SQLITE_APPLICATION_ID,
      mode: "offline",
      profile: DACS_NODE_OFFLINE_PROFILE,
      role: "buyer",
      authority: AUTHORITY,
      sdkVersion: VERSION,
      journalMode: "wal",
      synchronous: "full",
      quickCheck: "ok",
    });
    expect(database.upgradeSafety()).toEqual({
      safe: true,
      intentEffects: 0,
      activeEffects: 0,
      reconciliationEffects: 0,
      operatorActionEffects: 0,
      incompleteOrders: 0,
    });
    expect(fileMode(databasePath)).toBe(0o600);
    database.checkpoint();
    database.close();

    const raw = new BetterSqlite3(databasePath, { readonly: true, fileMustExist: true });
    try {
      expect(Number(raw.pragma("user_version", { simple: true }))).toBe(
        DACS_NODE_SQLITE_SCHEMA_VERSION,
      );
      expect(Number(raw.pragma("application_id", { simple: true }))).toBe(
        DACS_NODE_SQLITE_APPLICATION_ID,
      );
      expect(raw.pragma("journal_mode", { simple: true })).toBe("wal");
      const versions = raw.prepare(
        "SELECT version FROM dacs_migrations ORDER BY version",
      ).all() as Array<{ version: number }>;
      expect(versions.map((row) => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      raw.close();
    }
  });

  it("keeps repeated effect and reservation writes idempotent across restart", async () => {
    const databasePath = join(temporaryRoot(), "durability.sqlite");
    const database = await openSqlite(databasePath);
    const retained = {
      amount: "1",
      asset: "USDC",
      count: Number.MAX_SAFE_INTEGER,
      nested: { ok: true },
      values: [0, -1, null, false, ""],
    };
    const intent = effectInput("payment:repeat", "payment:repeat:key", retained);
    const created = database.putEffectIntent(intent);
    expect(created.status).toBe("created");
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(database.putEffectIntent(intent)).toMatchObject({
        status: "existing",
        record: { state: "intent", generation: 0, effectId: intent.effectId },
      });
    }
    expect(database.putEffectIntent({
      ...intent,
      idempotencyKey: "payment:repeat:other",
    })).toEqual({ status: "conflict" });
    expect(database.putEffectIntent(effectInput(
      "payment:other",
      intent.idempotencyKey,
      retained,
    ))).toEqual({ status: "conflict" });
    expect(database.loadEffect("payment", "payment:other")).toBeUndefined();

    const reservation = {
      kind: "logical-address" as const,
      identity: "logical:repeat",
      bindingHash: HASH,
      payloadHash: OTHER_HASH,
    };
    expect(database.reserveIdentity(reservation).status).toBe("created");
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(database.reserveIdentity(reservation).status).toBe("existing");
    }
    expect(database.reserveIdentity({
      ...reservation,
      payloadHash: HASH,
    }).status).toBe("conflict");
    expect(database.loadReservation("logical-address", reservation.identity)).toMatchObject({
      bindingHash: HASH,
      payloadHash: OTHER_HASH,
    });

    const claim = database.claimEffect({
      kind: "payment",
      effectId: intent.effectId,
      bindingHash: HASH,
      owner: "persistence-worker",
      leaseDurationMs: 60_000,
    });
    if (claim.status !== "acquired") throw new Error("expected the effect lease to be acquired");
    const second = effectInput("payment:held", "payment:held:key", { held: true });
    expect(database.putEffectIntent(second).status).toBe("created");
    expect(database.upgradeSafety()).toMatchObject({
      safe: false,
      intentEffects: 1,
      activeEffects: 1,
    });
    const createdAt = database.loadEffect("payment", intent.effectId)?.createdAt;
    database.checkpoint();
    database.close();
    discardWalSidecars(databasePath);

    const reopened = await openSqlite(databasePath);
    const active = reopened.loadEffect("payment", intent.effectId);
    expect(active).toMatchObject({
      state: "active",
      generation: 1,
      attempts: 1,
      bindingHash: HASH,
      createdAt,
      lease: claim.lease,
    });
    expect(reopened.loadEffectInput("payment", intent.effectId)).toEqual(retained);
    expect(reopened.loadEffect("payment", second.effectId)?.state).toBe("intent");
    expect(reopened.loadEffectInput("payment", second.effectId)).toEqual({ held: true });
    expect(reopened.putEffectIntent(intent)).toMatchObject({
      status: "existing",
      record: { state: "active", generation: 1 },
    });
    expect(reopened.loadReservation("logical-address", reservation.identity)).toMatchObject({
      bindingHash: HASH,
      payloadHash: OTHER_HASH,
    });
    expect(reopened.loadReservation("payment-effect", intent.effectId)?.payloadHash).toBe(
      sha256Hex(canonicalize(retained)),
    );
    expect(reopened.upgradeSafety()).toMatchObject({
      safe: false,
      intentEffects: 1,
      activeEffects: 1,
      reconciliationEffects: 0,
      incompleteOrders: 0,
    });
    reopened.checkpoint();
    reopened.close();

    const raw = new BetterSqlite3(databasePath, { readonly: true, fileMustExist: true });
    try {
      const effects = raw.prepare("SELECT COUNT(*) AS count FROM dacs_effects").get() as {
        count: number;
      };
      const reservations = raw.prepare(
        "SELECT COUNT(*) AS count FROM dacs_reservations",
      ).get() as { count: number };
      expect(effects.count).toBe(2);
      expect(reservations.count).toBe(3);
    } finally {
      raw.close();
    }
  });

  it("admits distinct writes from concurrent connections and keeps conflicts from replacing a row", async () => {
    const databasePath = join(temporaryRoot(), "concurrent.sqlite");
    await openSqlite(databasePath).then((database) => {
      database.checkpoint();
      database.close();
    });

    const handles = await Promise.all(
      Array.from({ length: 8 }, () => openSqlite(databasePath)),
    );
    handles.forEach((database, index) => {
      expect(database.reserveIdentity({
        kind: "message",
        identity: `concurrent-${index}`,
        bindingHash: HASH,
      }).status).toBe("created");
    });
    for (const database of handles) {
      for (let index = 0; index < handles.length; index += 1) {
        expect(database.loadReservation("message", `concurrent-${index}`)).toMatchObject({
          bindingHash: HASH,
        });
      }
      expect(database.reserveIdentity({
        kind: "message",
        identity: "concurrent-0",
        bindingHash: HASH,
      }).status).toBe("existing");
      expect(database.reserveIdentity({
        kind: "message",
        identity: "concurrent-0",
        bindingHash: OTHER_HASH,
      }).status).toBe("conflict");
    }
    for (const database of handles.slice(1)) database.close();
    handles[0]!.checkpoint();
    handles[0]!.close();
    discardWalSidecars(databasePath);

    const reopened = await openSqlite(databasePath);
    for (let index = 0; index < 8; index += 1) {
      expect(reopened.loadReservation("message", `concurrent-${index}`)?.bindingHash).toBe(HASH);
    }
    expect(reopened.loadReservation("message", "concurrent-0")?.bindingHash).not.toBe(OTHER_HASH);
    reopened.close();

    const raw = new BetterSqlite3(databasePath, { readonly: true, fileMustExist: true });
    try {
      const row = raw.prepare(
        "SELECT COUNT(*) AS count FROM dacs_reservations WHERE kind = 'message'",
      ).get() as { count: number };
      expect(row.count).toBe(8);
    } finally {
      raw.close();
    }
  });

  it("fails closed on corrupt, truncated, and unbound records without repairing them", async () => {
    const root = temporaryRoot();
    const reservationPath = join(root, "reservation.sqlite");
    const reservation = await openSqlite(reservationPath);
    reservation.reserveIdentity({
      kind: "message",
      identity: "message-1",
      bindingHash: HASH,
    });
    reservation.checkpoint();
    reservation.close();
    mutateSqlite(reservationPath, (raw) => {
      raw.prepare("UPDATE dacs_reservations SET binding_hash = ?").run("z".repeat(64));
    });
    await expect(openSqlite(reservationPath)).rejects.toMatchObject({
      name: "DacsNodeSqliteError",
      reasonCode: "reservation-corrupt",
    });
    expect(inspectExistingDacsNodeSqliteDatabaseV1(sqliteOptions(reservationPath))).toMatchObject({
      status: "fail",
      reasonCode: "reservation-corrupt",
    });
    expect(readdirSync(root).some((name) => name.includes("backup"))).toBe(false);

    const effectPath = join(root, "effect.sqlite");
    const effect = await openSqlite(effectPath);
    effect.putEffectIntent(effectInput("payment:torn", "payment:torn:key", { ok: true }));
    effect.checkpoint();
    effect.close();
    mutateSqlite(effectPath, (raw) => {
      raw.prepare("UPDATE dacs_effects SET input_json = ?").run("{");
    });
    await expect(openSqlite(effectPath)).rejects.toMatchObject({
      reasonCode: "effect-corrupt",
    });
    expect(inspectExistingDacsNodeSqliteDatabaseV1(sqliteOptions(effectPath))).toMatchObject({
      status: "fail",
      reasonCode: "effect-corrupt",
    });

    const truncatedPath = join(root, "truncated.sqlite");
    const truncated = await openSqlite(truncatedPath);
    truncated.reserveIdentity({
      kind: "session",
      identity: "session-1",
      bindingHash: HASH,
    });
    truncated.checkpoint();
    truncated.close();
    discardWalSidecars(truncatedPath);
    writeFileSync(truncatedPath, Buffer.from("SQLite format 3\0truncated"));
    chmodSync(truncatedPath, 0o600);
    const tornBytes = readFileSync(truncatedPath);
    await expect(openSqlite(truncatedPath)).rejects.toBeInstanceOf(DacsNodeSqliteError);
    expect(readFileSync(truncatedPath).equals(tornBytes)).toBe(true);
    const inspection = inspectExistingDacsNodeSqliteDatabaseV1(sqliteOptions(truncatedPath));
    expect(inspection.status).toBe("fail");
    expect(readFileSync(truncatedPath).equals(tornBytes)).toBe(true);
    expect(readdirSync(root).some((name) => name.includes("backup"))).toBe(false);

    const unboundPath = join(root, "unbound.sqlite");
    const unbound = await openSqlite(unboundPath);
    unbound.reserveIdentity({
      kind: "session",
      identity: "session-keep",
      bindingHash: HASH,
    });
    unbound.checkpoint();
    unbound.close();
    await expect(openSqlite(unboundPath, {
      mode: "live-demos",
      profile: DACS_NODE_LIVE_PROFILE,
    })).rejects.toMatchObject({ reasonCode: "database-binding-mismatch" });
    chmodSync(unboundPath, 0o666);
    expect(inspectDacsNodeSqliteLocation(unboundPath)).toMatchObject({
      status: "blocked",
      reasonCode: "database-path-permissions-unsafe",
    });
    await expect(openSqlite(unboundPath)).rejects.toMatchObject({
      reasonCode: "database-path-permissions-unsafe",
    });
    chmodSync(unboundPath, 0o600);
    const restored = await openSqlite(unboundPath);
    expect(restored.loadReservation("session", "session-keep")?.bindingHash).toBe(HASH);

    const link = join(root, "linked.sqlite");
    symlinkSync(unboundPath, link);
    expect(inspectDacsNodeSqliteLocation(link)).toMatchObject({
      status: "blocked",
      reasonCode: "database-path-symlink",
    });
    await expect(openSqlite(link)).rejects.toMatchObject({
      reasonCode: "database-path-symlink",
    });
  });

  it("rejects malformed store inputs and enforces the page-size bounds", async () => {
    const root = temporaryRoot();
    const databasePath = join(root, "bounds.sqlite");
    await expect(openSqlite(databasePath, { busyTimeoutMs: 0 })).rejects.toMatchObject({
      reasonCode: "configuration-malformed",
    });
    await expect(openSqlite(databasePath, { busyTimeoutMs: 60_001 })).rejects.toMatchObject({
      reasonCode: "configuration-malformed",
    });
    await expect(openSqlite(databasePath, { authority: " " })).rejects.toMatchObject({
      reasonCode: "configuration-malformed",
    });
    await expect(openSqlite(databasePath, { profile: DACS_NODE_LIVE_PROFILE })).rejects
      .toMatchObject({ reasonCode: "configuration-malformed" });
    expect(existsSync(databasePath)).toBe(false);
    expect(inspectDacsNodeSqliteLocation("")).toMatchObject({
      status: "blocked",
      reasonCode: "database-path-malformed",
    });
    expect(inspectExistingDacsNodeSqliteDatabaseV1(sqliteOptions(":memory:"))).toMatchObject({
      status: "blocked",
      reasonCode: "database-path-not-filesystem",
      databasePath: ":memory:",
    });
    await expect(openSqlite("file:memdb")).rejects.toMatchObject({
      reasonCode: "database-path-not-filesystem",
    });
    const directoryDatabase = join(root, "not-a-file");
    mkdirSync(directoryDatabase, { mode: 0o700 });
    await expect(openSqlite(directoryDatabase)).rejects.toMatchObject({
      reasonCode: "database-admission-failed",
    });

    const database = await openSqlite(databasePath, { busyTimeoutMs: 60_000 });
    const narrow = await openSqlite(join(root, "narrow.sqlite"), { busyTimeoutMs: 1 });
    expect(narrow.diagnostics().schemaVersion).toBe(DACS_NODE_SQLITE_SCHEMA_VERSION);
    narrow.close();

    expect(() => database.reserveIdentity({
      kind: "message",
      identity: "bad",
      bindingHash: HASH,
      extra: true,
    } as never)).toThrowError(expect.objectContaining({
      reasonCode: "reservation-input-malformed",
    }));
    for (const bindingHash of [HASH.slice(0, 63), HASH.toUpperCase(), `${"g".repeat(64)}`]) {
      expect(() => database.reserveIdentity({
        kind: "message",
        identity: "bad-hash",
        bindingHash,
      })).toThrowError(expect.objectContaining({ reasonCode: "reservation-input-malformed" }));
    }
    for (const identity of ["", " padded", "padded ", "has\0null"]) {
      expect(() => database.reserveIdentity({
        kind: "message",
        identity,
        bindingHash: HASH,
      })).toThrowError(expect.objectContaining({ reasonCode: "reservation-input-malformed" }));
    }
    expect(database.loadReservation("message", "bad-hash")).toBeUndefined();

    const malformedInputs: unknown[] = [
      { value: Number.NaN },
      { value: Number.MAX_SAFE_INTEGER + 1 },
      nestedObject(129),
      (() => {
        const sparse: unknown[] = [];
        sparse[1] = "gap";
        return sparse;
      })(),
    ];
    for (const [index, input] of malformedInputs.entries()) {
      expect(() => database.putEffectIntent(effectInput(
        `malformed-${index}`,
        `malformed-${index}`,
        input,
      ))).toThrowError(expect.objectContaining({ reasonCode: "effect-input-malformed" }));
      expect(database.loadEffect("payment", `malformed-${index}`)).toBeUndefined();
    }
    const hidden: Record<string, unknown> = {};
    Object.defineProperty(hidden, "hidden", {
      enumerable: true,
      get: () => "nope",
    });
    expect(() => database.putEffectIntent(effectInput("getter", "getter", hidden)))
      .toThrowError(expect.objectContaining({ reasonCode: "effect-input-malformed" }));

    const deep = nestedObject(128);
    expect(database.putEffectIntent(effectInput("payment:deep", "payment:deep", deep)).status)
      .toBe("created");
    expect(database.loadEffectInput("payment", "payment:deep")).toEqual(deep);
    expect(() => database.putEffectIntent(effectInput("payment:blank", "", { ok: true })))
      .toThrowError(expect.objectContaining({ reasonCode: "effect-input-malformed" }));

    const coordinator = database.createOfflineCoordinatorStore("buyer");
    await expect(coordinator.listRunnable({
      role: "buyer",
      tracks: ["agreement"],
      limit: 0,
    })).rejects.toMatchObject({ reasonCode: "coordinator-query-malformed" });
    await expect(coordinator.listRunnable({
      role: "buyer",
      tracks: ["agreement"],
      limit: DACS_NODE_SQLITE_MAX_PAGE_SIZE + 1,
    })).rejects.toMatchObject({ reasonCode: "coordinator-query-malformed" });
    await expect(coordinator.listRunnable({
      role: "seller",
      tracks: ["agreement"],
      limit: 1,
    })).rejects.toMatchObject({ reasonCode: "coordinator-query-malformed" });
    await expect(coordinator.listRunnable({
      role: "buyer",
      tracks: ["agreement"],
      limit: 1,
    })).resolves.toEqual({ items: [] });
    await expect(coordinator.listRunnable({
      role: "buyer",
      tracks: ["agreement"],
      limit: DACS_NODE_SQLITE_MAX_PAGE_SIZE,
    })).resolves.toEqual({ items: [] });

    database.close();
    expect(() => database.reserveIdentity({
      kind: "message",
      identity: "after-close",
      bindingHash: HASH,
    })).toThrowError(expect.objectContaining({ reasonCode: "database-closed" }));
    database.close();
    const reopened = await openSqlite(databasePath);
    expect(reopened.loadReservation("message", "after-close")).toBeUndefined();
    expect(reopened.loadEffectInput("payment", "payment:deep")).toEqual(deep);
  });

  it("persists concurrent listing-index writes and replays them after restart", async () => {
    const first = await listingFixture(1);
    const second = await listingFixture(2, first.keys);
    const root = temporaryRoot();
    const stamps: number[] = [];
    let clock = 1_000;
    const store = await openDacsListingDiscoveryStoreV1({
      directory: root,
      sellerAuthority: first.authority,
      sellerPublicEndpoint: "https://seller.example/buy",
      now: () => {
        clock += 1;
        stamps.push(clock);
        return clock;
      },
    });
    expect(existsSync(join(root, "listings.json"))).toBe(false);
    expect((await store.readIndex()).listings).toEqual([]);
    expect(existsSync(join(root, "listings.json"))).toBe(false);

    const published = await Promise.all([
      store.publishActive(first.input),
      store.publishActive(second.input),
    ]);
    expect(published.map((result) => result.status)).toEqual(["published", "published"]);
    const repeated = await Promise.all(
      Array.from({ length: 5 }, () => store.publishActive(first.input)),
    );
    expect(repeated.map((result) => result.status)).toEqual([
      "existing",
      "existing",
      "existing",
      "existing",
      "existing",
    ]);
    const index = await store.readIndex();
    expect(index.listings.map((entry) => entry.version)).toEqual([1, 2]);
    expect(index.generatedAt).toBe(stamps.at(-1));
    expect(index.seller).toBe(first.authority);
    const indexPath = join(root, "listings.json");
    const durable = readFileSync(indexPath);
    expect(durable.toString("utf8")).toBe(canonicalize(index));
    expect(fileMode(root)).toBe(0o700);
    expect(fileMode(indexPath)).toBe(0o600);
    const card = await store.readAgentCard();
    expect(card.dacs.listings.indexUrl).toBe(
      "https://seller.example/.well-known/dacs/listings.json",
    );
    expect(card.dacs.listings.indexHash).toBe(`sha256-${sha256Hex(canonicalize(index))}`);

    const conflictBytes = readFileSync(indexPath);
    await expect(store.publishActive({
      ...first.input,
      listingRef: `stor-${"9".repeat(40)}`,
    })).resolves.toEqual({
      status: "conflict",
      reasonCode: "listing-discovery-slot-conflict",
    });
    expect(readFileSync(indexPath).equals(conflictBytes)).toBe(true);

    clock = 1;
    await expect(store.publishActive(first.input)).resolves.toMatchObject({
      status: "existing",
    });
    expect(readFileSync(indexPath).equals(conflictBytes)).toBe(true);

    const restarted = await openDacsListingDiscoveryStoreV1({
      directory: root,
      sellerAuthority: first.authority,
      sellerPublicEndpoint: "https://seller.example/buy",
      now: () => 9_000,
    });
    expect(await restarted.readIndex()).toEqual(index);
    expect(await restarted.readAgentCard()).toEqual(card);
    await expect(restarted.publishActive(first.input)).resolves.toEqual({
      status: "existing",
      indexHash: card.dacs.listings.indexHash,
    });
    expect(await restarted.readIndex()).toEqual(index);
  });

  it("fails closed on a truncated, non-canonical, empty, or loose listing index", async () => {
    const fixture = await listingFixture(1);
    const root = temporaryRoot();
    let clock = 50;
    const store = await openDacsListingDiscoveryStoreV1({
      directory: root,
      sellerAuthority: fixture.authority,
      sellerPublicEndpoint: "https://seller.example/buy",
      now: () => {
        clock += 1;
        return clock;
      },
    });
    expect((await store.publishActive(fixture.input)).status).toBe("published");
    const indexPath = join(root, "listings.json");
    const original = readFileSync(indexPath);

    writeFileSync(indexPath, `${original.toString("utf8")}\n`, { mode: 0o600 });
    chmodSync(indexPath, 0o600);
    await expect(store.readIndex()).rejects.toMatchObject({
      reasonCode: "listing-discovery-index-invalid",
    });

    writeFileSync(indexPath, "{", { mode: 0o600 });
    chmodSync(indexPath, 0o600);
    await expect(store.readIndex()).rejects.toMatchObject({
      reasonCode: "listing-discovery-index-invalid",
    });

    writeFileSync(indexPath, "", { mode: 0o600 });
    chmodSync(indexPath, 0o600);
    await expect(store.readIndex()).rejects.toMatchObject({
      reasonCode: "listing-discovery-index-unsafe",
    });

    writeFileSync(indexPath, original, { mode: 0o600 });
    chmodSync(indexPath, 0o644);
    await expect(store.readIndex()).rejects.toMatchObject({
      reasonCode: "listing-discovery-index-unsafe",
    });
    chmodSync(indexPath, 0o600);
    expect(await store.readIndex()).toEqual(JSON.parse(original.toString("utf8")));

    clock = 1;
    const later = await listingFixture(2, fixture.keys);
    await expect(store.publishActive(later.input)).rejects.toMatchObject({
      reasonCode: "listing-discovery-clock-invalid",
    });
    expect(readFileSync(indexPath).equals(original)).toBe(true);
  });

  it("rejects unsafe listing-store boundaries before publishing", async () => {
    const fixture = await listingFixture(1);
    const root = temporaryRoot();
    const missing = join(root, "not-created");
    await expect(openDacsListingDiscoveryStoreV1({
      directory: missing,
      sellerAuthority: fixture.authority,
      sellerPublicEndpoint: "http://seller.example/buy",
    })).rejects.toThrow(TypeError);
    await expect(openDacsListingDiscoveryStoreV1({
      directory: missing,
      sellerAuthority: fixture.authority,
      sellerPublicEndpoint: "https://user:pass@seller.example/buy",
    })).rejects.toThrow(TypeError);
    await expect(openDacsListingDiscoveryStoreV1({
      directory: "",
      sellerAuthority: fixture.authority,
      sellerPublicEndpoint: "https://seller.example/buy",
    })).rejects.toThrow(TypeError);
    expect(existsSync(missing)).toBe(false);

    await expect(openDacsListingDiscoveryStoreV1({
      directory: join(root, "clock"),
      sellerAuthority: fixture.authority,
      sellerPublicEndpoint: "https://seller.example/buy",
      now: () => -1,
    })).rejects.toMatchObject({ reasonCode: "listing-discovery-clock-invalid" });
    await expect(openDacsListingDiscoveryStoreV1({
      directory: join(root, "fraction"),
      sellerAuthority: fixture.authority,
      sellerPublicEndpoint: "https://seller.example/buy",
      now: () => 1.5,
    })).rejects.toMatchObject({ reasonCode: "listing-discovery-clock-invalid" });

    const store = await openDacsListingDiscoveryStoreV1({
      directory: join(root, "seller"),
      sellerAuthority: "did:example:not-the-seller",
      sellerPublicEndpoint: "https://seller.example/buy",
      now: () => 5,
    });
    await expect(store.publishActive(fixture.input)).rejects.toThrow(
      /Listing discovery seller is invalid/u,
    );
    expect(existsSync(join(root, "seller", "listings.json"))).toBe(false);
    expect((await store.readIndex()).listings).toEqual([]);
  });

  it("fail-closes secret files on empty, oversized, symlink, and non-file boundaries", async () => {
    const root = temporaryRoot();
    const exact = writeSecretFile(root, "abcd");
    const loaded = await loadDacsSecretV1({
      name: "a",
      mode: "offline",
      filePath: exact,
      maxBytes: 4,
    });
    expect(loaded.source).toBe("file");
    expect(loaded.text()).toBe("abcd");
    expect(loaded.warningCodes).toEqual([]);
    expect(JSON.stringify(loaded)).toBe(JSON.stringify({
      source: "file",
      warningCodes: [],
      redacted: true,
    }));
    loaded.destroy();
    loaded.destroy();
    expect(loaded.destroyed).toBe(true);
    expect(() => loaded.bytes()).toThrowError(new DacsSecretLoadError("secret-destroyed"));
    expect(() => loaded.redact("abcd")).toThrowError(new DacsSecretLoadError("secret-destroyed"));

    await expect(loadDacsSecretV1({
      name: "b",
      mode: "offline",
      filePath: exact,
      maxBytes: 3,
    })).rejects.toEqual(new DacsSecretLoadError("secret-too-large"));
    await expect(loadDacsSecretV1({
      name: `${"a"}${"b".repeat(63)}`,
      mode: "offline",
      filePath: exact,
      maxBytes: 4,
    })).resolves.toMatchObject({ source: "file" });
    await expect(loadDacsSecretV1({
      name: `${"a"}${"b".repeat(64)}`,
      mode: "offline",
      filePath: exact,
    })).rejects.toThrow(TypeError);
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      maxBytes: 0,
    })).rejects.toThrow(TypeError);
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      maxBytes: 65_537,
    })).rejects.toThrow(TypeError);
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "live",
      filePath: exact,
    } as never)).rejects.toThrow(TypeError);

    const empty = writeSecretFile(root, "", "empty.secret");
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: empty,
    })).rejects.toEqual(new DacsSecretLoadError("secret-empty"));

    const binary = writeSecretFile(root, Uint8Array.from([0xff]), "binary.secret");
    const bytes = await loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: binary,
    });
    expect(bytes.bytes()).toEqual(Uint8Array.from([0xff]));
    expect(() => bytes.text()).toThrowError(new DacsSecretLoadError("secret-not-utf8"));
    bytes.destroy();

    chmodSync(exact, 0o644);
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "live-demos",
      filePath: exact,
    })).rejects.toEqual(new DacsSecretLoadError("secret-file-permissions-unsafe"));
    const offlineLoose = await loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: exact,
    });
    expect(offlineLoose.source).toBe("file");
    offlineLoose.destroy();

    const link = join(root, "linked.secret");
    symlinkSync(exact, link);
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: link,
    })).rejects.toEqual(new DacsSecretLoadError("secret-file-symlink"));
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: root,
    })).rejects.toEqual(new DacsSecretLoadError("secret-file-not-regular"));
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: `${root}/secret\0name`,
    })).rejects.toEqual(new DacsSecretLoadError("secret-file-path-invalid"));
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: "relative.secret",
    })).rejects.toEqual(new DacsSecretLoadError("secret-file-path-invalid"));

    const manager = vi.fn(() => "manager-value");
    const preferred = await loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: exact,
      secretManager: { readSecret: manager },
      environmentVariable: "DACS_BOUNDARY_SECRET",
      environment: { DACS_BOUNDARY_SECRET: "environment-value" },
    });
    expect(preferred.source).toBe("file");
    expect(manager).not.toHaveBeenCalled();
    preferred.destroy();

    const environmentName = `A${"B".repeat(127)}`;
    const fromEnvironment = await loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      filePath: join(root, "missing.secret"),
      secretManager: { readSecret: () => null },
      environmentVariable: environmentName,
      environment: { [environmentName]: "environment-only" },
    });
    expect(fromEnvironment.source).toBe("environment");
    expect(fromEnvironment.warningCodes).toEqual(["secret-environment-source"]);
    fromEnvironment.destroy();
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      environmentVariable: `A${"B".repeat(128)}`,
      environment: {},
    })).rejects.toThrow(TypeError);
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      secretManager: {
        readSecret: () => {
          throw new Error("manager unavailable");
        },
      },
      environmentVariable: "DACS_BOUNDARY_SECRET",
      environment: { DACS_BOUNDARY_SECRET: "must-not-be-used" },
    })).rejects.toEqual(new DacsSecretLoadError("secret-manager-unavailable"));
    await expect(loadDacsSecretV1({
      name: "buyer-key",
      mode: "offline",
      environmentVariable: "DACS_BOUNDARY_SECRET",
      environment: {},
    })).rejects.toEqual(new DacsSecretLoadError("secret-not-found"));
  });

  it("rejects unsafe public JSON reads, including a truncated body, before using a bad response", async () => {
    const resolveHost = vi.fn(async () => ["8.8.8.8", "8.8.8.8"]);
    const request = vi.fn(async () => ({
      status: 200,
      contentType: "APPLICATION/JSON",
      bytes: new TextEncoder().encode("{}"),
      redirected: false,
    }));
    const exactUrl = `${PUBLIC_HTTPS_PREFIX}${"a".repeat(2_048 - PUBLIC_HTTPS_PREFIX.length)}`;
    expect(exactUrl.length).toBe(2_048);
    await expect(readDacsPublicJsonV1(exactUrl, {
      timeoutMs: 1,
      maxBytes: 2,
      dependencies: { resolveHost, request },
    })).resolves.toEqual({});
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      approvedAddresses: ["8.8.8.8"],
      timeoutMs: 1,
      maxBytes: 2,
    }));

    const unused = vi.fn();
    const tooLong = `${exactUrl}a`;
    await expect(readDacsPublicJsonV1(tooLong, {
      dependencies: { resolveHost: unused, request: unused },
    })).rejects.toMatchObject({ reasonCode: "public-json-url-unsafe" });
    for (const value of [
      "http://seller.example/a",
      "https://user:pass@seller.example/a",
      "https://seller.example/a#fragment",
      "https://localhost/a",
      "not a url",
    ]) {
      await expect(readDacsPublicJsonV1(value, {
        dependencies: { resolveHost: unused, request: unused },
      })).rejects.toMatchObject({
        reasonCode: value === "not a url"
          ? "public-json-url-invalid"
          : "public-json-url-unsafe",
      });
    }
    expect(unused).not.toHaveBeenCalled();

    await expect(readDacsPublicJsonV1("https://seller.example/a", { timeoutMs: 0 }))
      .rejects.toThrow(TypeError);
    await expect(readDacsPublicJsonV1("https://seller.example/a", { timeoutMs: 60_001 }))
      .rejects.toThrow(TypeError);
    await expect(readDacsPublicJsonV1("https://seller.example/a", { maxBytes: 0 }))
      .rejects.toThrow(TypeError);
    await expect(readDacsPublicJsonV1("https://seller.example/a", { maxBytes: 2_097_153 }))
      .rejects.toThrow(TypeError);

    const dependencies = (
      response: Readonly<{
        status: number;
        contentType: string;
        bytes: Uint8Array;
        redirected?: boolean;
      }>,
    ): DacsPublicJsonReadDependenciesV1 => ({
      resolveHost: async () => ["8.8.8.8"],
      request: async () => response,
    });
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      dependencies: dependencies({
        status: 200,
        contentType: "application/json",
        bytes: new TextEncoder().encode("{"),
      }),
    })).rejects.toMatchObject({ reasonCode: "public-json-body-invalid" });
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      dependencies: dependencies({
        status: 200,
        contentType: "application/json",
        bytes: new Uint8Array(),
      }),
    })).rejects.toMatchObject({ reasonCode: "public-json-response-size-invalid" });
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      maxBytes: 1,
      dependencies: dependencies({
        status: 200,
        contentType: "application/json",
        bytes: new TextEncoder().encode("{}"),
      }),
    })).rejects.toMatchObject({ reasonCode: "public-json-response-size-invalid" });
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      dependencies: dependencies({
        status: 302,
        contentType: "application/json",
        bytes: new TextEncoder().encode("{}"),
      }),
    })).rejects.toMatchObject({ reasonCode: "public-json-redirect-refused" });
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      dependencies: dependencies({
        status: 200,
        contentType: "application/json ",
        bytes: new TextEncoder().encode("{}"),
      }),
    })).rejects.toMatchObject({ reasonCode: "public-json-content-type-invalid" });

    const blockedRequest = vi.fn();
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      dependencies: {
        resolveHost: async () => ["8.8.8.8", "10.0.0.1"],
        request: blockedRequest,
      },
    })).rejects.toMatchObject({ reasonCode: "public-json-address-unsafe" });
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      dependencies: {
        resolveHost: async () => [],
        request: blockedRequest,
      },
    })).rejects.toMatchObject({ reasonCode: "public-json-dns-empty" });
    await expect(readDacsPublicJsonV1("https://seller.example/a", {
      dependencies: {
        resolveHost: async () => {
          throw new Error("dns down");
        },
        request: blockedRequest,
      },
    })).rejects.toMatchObject({ reasonCode: "public-json-dns-unavailable" });
    expect(blockedRequest).not.toHaveBeenCalled();
  });

  it("rejects unsafe public fetch shapes and forwards only the admitted bounds", async () => {
    expect(() => createDacsPublicHttpsFetchV1({ timeoutMs: 0 })).toThrow(TypeError);
    expect(() => createDacsPublicHttpsFetchV1({ timeoutMs: 60_001 })).toThrow(TypeError);
    expect(() => createDacsPublicHttpsFetchV1({ maxBytes: 0 })).toThrow(TypeError);
    expect(() => createDacsPublicHttpsFetchV1({
      maxBytes: 64 * 1_048_576 + 1,
    })).toThrow(TypeError);

    const request = vi.fn<DacsPublicHttpsFetchDependenciesV1["request"]>(async (input) => {
      expect(input.approvedAddresses).toEqual(["8.8.8.8"]);
      expect(input.timeoutMs).toBe(60_000);
      expect(input.maxBytes).toBe(64 * 1_048_576);
      expect(input.headers.get("accept")).toBe("application/json");
      expect(input.headers.get("payment-signature")).toBe("retained");
      expect(input.headers.get("accept-encoding")).toBe("identity");
      expect(input.signal.aborted).toBe(false);
      return new Response("ok", { status: 200 });
    });
    const fetchImpl = createDacsPublicHttpsFetchV1({
      timeoutMs: 60_000,
      maxBytes: 64 * 1_048_576,
      dependencies: {
        resolveHost: async () => ["8.8.8.8", "8.8.8.8"],
        request,
      },
    });
    const exactUrl = `${PUBLIC_HTTPS_PREFIX}${"b".repeat(2_048 - PUBLIC_HTTPS_PREFIX.length)}`;
    expect(exactUrl.length).toBe(2_048);
    await expect(fetchImpl(exactUrl, {
      headers: { accept: "application/json", "payment-signature": "retained" },
      redirect: "error",
    })).resolves.toMatchObject({ status: 200 });
    expect(request).toHaveBeenCalledOnce();

    const blocked = vi.fn<DacsPublicHttpsFetchDependenciesV1["request"]>();
    const guarded = createDacsPublicHttpsFetchV1({
      dependencies: { resolveHost: async () => ["8.8.8.8"], request: blocked },
    });
    await expect(guarded(new Request("https://seller.example/a"))).rejects.toMatchObject({
      reasonCode: "public-fetch-request-object-refused",
    });
    await expect(guarded("https://seller.example/a", { method: "POST", redirect: "error" }))
      .rejects.toMatchObject({ reasonCode: "public-fetch-request-shape-refused" });
    await expect(guarded("https://seller.example/a", { body: "", redirect: "error" }))
      .rejects.toMatchObject({ reasonCode: "public-fetch-request-shape-refused" });
    await expect(guarded("https://seller.example/a", { redirect: "manual" }))
      .rejects.toMatchObject({ reasonCode: "public-fetch-request-shape-refused" });
    await expect(guarded(`${exactUrl}b`, { redirect: "error" })).rejects.toMatchObject({
      reasonCode: "public-fetch-url-unsafe",
    });
    await expect(guarded("https://localhost/pay", { redirect: "error" })).rejects.toMatchObject({
      reasonCode: "public-fetch-url-unsafe",
    });
    await expect(guarded("https://seller.example/a", {
      headers: { authorization: "Bearer secret" },
      redirect: "error",
    })).rejects.toMatchObject({ reasonCode: "public-fetch-ambient-header-refused" });
    await expect(guarded("https://seller.example/a", {
      headers: { "x-custom": "1" },
      redirect: "error",
    })).rejects.toMatchObject({ reasonCode: "public-fetch-ambient-header-refused" });

    const redirecting = createDacsPublicHttpsFetchV1({
      dependencies: {
        resolveHost: async () => ["8.8.8.8"],
        request: async () => new Response("go", { status: 302 }),
      },
    });
    await expect(redirecting("https://seller.example/a", { redirect: "error" }))
      .rejects.toMatchObject({ reasonCode: "public-fetch-redirect-refused" });
    expect(blocked).not.toHaveBeenCalled();
  });
});

function fileMode(path: string): number {
  return statSync(path).mode & 0o777;
}

function mutateSqlite(
  databasePath: string,
  mutate: (raw: BetterSqlite3.Database) => void,
): void {
  const raw = new BetterSqlite3(databasePath);
  try {
    mutate(raw);
  } finally {
    raw.close();
  }
}
