import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ed25519Sign,
  privateKeyFromSeed,
  publicKeyFromSeed,
  rawPublicKey,
} from "@kynesyslabs/dacs/crypto";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sdkTest } from "../../../test/ingress/consumers/vitest.js";
import { prepareSdk } from "../../../test/ingress/consumers/sdk.mjs";

import type { DacsNodeSqliteDatabase } from "../src/sqlite.js";
import type { DacsHttpEnvelopeV1, DacsHttpIdentityResolverV1 } from "../src/transport/envelope.js";
import type { DacsHttpMessageEndpointOptionsV1, DacsHttpMessageServerV1 } from "../src/transport/http.js";

// prepareSdk imports the built transport during collection, before either suite runs.
// Vitest aliases the wire entry point to source. The built SDK also imports its own revision.
vi.mock("../../../src/wire/revision.js", () => ({ phaseOneWire: true }));
vi.mock("../../../dist/wire/revision.js", () => ({ phaseOneWire: true }));

const ingressSpy = { captureCount: 0, canonicalized: [] as unknown[] };

async function loadTransport(phaseOneWire: boolean) {
  // The profile revision is computed when the wire module loads.
  vi.resetModules();
  vi.doMock("../../../src/wire/revision.js", () => ({ phaseOneWire }));
  vi.doMock("@kynesyslabs/dacs/canonical", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@kynesyslabs/dacs/canonical")>();
    return {
      ...actual,
      canonicalize(value: unknown): string {
        ingressSpy.canonicalized.push(value);
        return actual.canonicalize(value);
      },
    };
  });
  vi.doMock("@kynesyslabs/dacs/ingress/v1", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@kynesyslabs/dacs/ingress/v1")>();
    return {
      ...actual,
      capture(...args: Parameters<typeof actual.capture>) {
        ingressSpy.captureCount += 1;
        return actual.capture(...args);
      },
    };
  });

  const { TWO_SIDED_BUILD } = await import("../src/twoSidedBuild.js");
  expect(TWO_SIDED_BUILD).toBe(phaseOneWire);
  const { canonicalize } = await import("@kynesyslabs/dacs/canonical");
  const { DACS_NODE_LIVE_PROFILE } = await import("../src/config.js");
  const { openDacsNodeSqliteDatabase } = await import("../src/sqlite.js");
  const { createDacsHttpEnvelopeV1 } = await import("../src/transport/envelope.js");
  const { createDacsHttpMessageClientV1, startDacsHttpMessageServerV1 } = await import("../src/transport/http.js");
  return {
    canonicalize, DACS_NODE_LIVE_PROFILE, openDacsNodeSqliteDatabase, createDacsHttpEnvelopeV1,
    createDacsHttpMessageClientV1, startDacsHttpMessageServerV1,
  };
}

const JOB_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const HTTP_TABLES = [
  "dacs_http_clock",
  "dacs_http_inbox",
  "dacs_http_inbox_history",
  "dacs_http_outbox",
  "dacs_http_outbox_history",
  "dacs_http_policy",
  "dacs_http_usage",
  "dacs_http_lifecycle",
] as const;

const HTTP_TABLE_ORDER: Readonly<Record<(typeof HTTP_TABLES)[number], string>> = {
  dacs_http_clock: "singleton",
  dacs_http_inbox: "sender, audience, envelope_id",
  dacs_http_inbox_history: "sequence",
  dacs_http_outbox: "envelope_id",
  dacs_http_outbox_history: "sequence",
  dacs_http_policy: "singleton",
  dacs_http_usage: "dimension, dimension_key",
  dacs_http_lifecycle: "singleton",
};

interface Actor {
  readonly privateKey: ReturnType<typeof privateKeyFromSeed>;
  readonly publicKey: Uint8Array;
  readonly claim: string;
}

function makeActor(): Actor {
  const seed = randomBytes(32);
  const publicKey = rawPublicKey(publicKeyFromSeed(seed));
  return {
    privateKey: privateKeyFromSeed(seed),
    publicKey,
    claim: `did:demos:agent:${Buffer.from(publicKey).toString("hex")}`,
  };
}

function identityResolver(buyer: Actor, seller: Actor): DacsHttpIdentityResolverV1 {
  return async (input) => {
    const isBuyer = input.sender === buyer.claim || input.sender.startsWith(`${buyer.claim}?`);
    const isSeller = input.sender === seller.claim || input.sender.startsWith(`${seller.claim}?`);
    if (!isBuyer && !isSeller) {
      return { status: "rejected", reasonCode: "identity-unresolved" };
    }
    return {
      status: "authenticated",
      principal: isBuyer ? buyer.claim : seller.claim,
      jobId: input.jobId,
      role: isBuyer ? "buyer" : "seller",
      publicKey: isBuyer ? buyer.publicKey : seller.publicKey,
      evidenceHash: isBuyer ? "a".repeat(64) : "b".repeat(64),
    };
  };
}

function insertDuplicateType(jsonText: string, key = "type"): string {
  if (!jsonText.startsWith("{") || !jsonText.includes('"type":')) {
    throw new Error("expected a JSON object containing a type member");
  }
  return `{"${key}":"other",${jsonText.slice(1)}`;
}

function snapshotHttpTables(databasePath: string): Record<string, unknown[]> {
  const raw = new BetterSqlite3(databasePath, { readonly: true });
  try {
    const snapshot: Record<string, unknown[]> = {};
    for (const table of HTTP_TABLES) {
      snapshot[table] = raw.prepare(`SELECT * FROM ${table} ORDER BY ${HTTP_TABLE_ORDER[table]}`).all();
    }
    return snapshot;
  } finally {
    raw.close();
  }
}

describe.each([false, true])("Node HTTP transport byte admission (phaseOneWire=%s)", (phaseOneWire) => {
  let transport: Awaited<ReturnType<typeof loadTransport>>;
  beforeAll(async () => { transport = await loadTransport(phaseOneWire); }, 60_000);

  async function proposal(
    now: number,
    buyer: Actor,
    seller: Actor,
  ): Promise<Readonly<DacsHttpEnvelopeV1>> {
    return transport.createDacsHttpEnvelopeV1({
      type: "agreement-proposal",
      jobId: JOB_ID,
      sender: buyer.claim,
      audience: seller.claim,
      issuedAt: now - 1_000,
      expiresAt: now + 299_000,
      nonce: randomBytes(32).toString("base64url"),
      payload: {
        proposal: { jobId: JOB_ID, label: "node-ingress-test" },
        transportIdentity: { sender: buyer.claim, audience: seller.claim },
      } as never,
    }, (bytes) => ed25519Sign(bytes, buyer.privateKey));
  }

  const roots: string[] = [];
  const databases: DacsNodeSqliteDatabase[] = [];
  const servers: DacsHttpMessageServerV1[] = [];

  function root(): string {
    const value = mkdtempSync(join(tmpdir(), "dacs-node-ingress-"));
    roots.push(value);
    return value;
  }

  async function open(
    databasePath: string,
    authority: string,
    role: "buyer" | "seller",
  ): Promise<DacsNodeSqliteDatabase> {
    const database = await transport.openDacsNodeSqliteDatabase({
      databasePath,
      mode: "live-demos",
      profile: transport.DACS_NODE_LIVE_PROFILE,
      authority,
      role,
    });
    databases.push(database);
    return database;
  }

  function closeDatabase(database: DacsNodeSqliteDatabase): void {
    database.close();
    databases.splice(databases.indexOf(database), 1);
  }

  function advanceStoreClock(databasePath: string, now: number): void {
    const raw = new BetterSqlite3(databasePath);
    raw.prepare("UPDATE dacs_http_clock SET last_time = ? WHERE singleton = 1").run(now);
    raw.close();
  }

  function endpointOptions(
    database: DacsNodeSqliteDatabase,
    buyer: Actor,
    seller: Actor,
    handleMessage: DacsHttpMessageEndpointOptionsV1["handleMessage"],
    signAcknowledgement: DacsHttpMessageEndpointOptionsV1["signAcknowledgement"],
    overrides: Partial<DacsHttpMessageEndpointOptionsV1> = {},
  ): DacsHttpMessageEndpointOptionsV1 {
    return {
      authority: seller.claim,
      inbox: database.createHttpInboxStore(),
      resolveIdentity: identityResolver(buyer, seller),
      validatePayload: async () => ({ status: "valid" }),
      handleMessage,
      signAcknowledgement,
      ...overrides,
    };
  }

  async function start(
    options: DacsHttpMessageEndpointOptionsV1,
  ): Promise<DacsHttpMessageServerV1> {
    const server = await transport.startDacsHttpMessageServerV1({
      ...options,
      hostname: "127.0.0.1",
      port: 0,
    });
    servers.push(server);
    return server;
  }

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const database of databases.splice(0)) database.close();
    for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
  });

  it(phaseOneWire
    ? "a signed message with a repeated member is refused before anything is kept, and the exact message still passes"
    : "TP-1 uses the last member and recognises the same signed message on replay", async () => {
    const directory = root();
    const sellerPath = join(directory, "seller.sqlite");
    const buyer = makeActor();
    const seller = makeActor();
    const sellerDatabase = await open(sellerPath, seller.claim, "seller");
    const handled = vi.fn(async () => ({ disposition: "accepted" as const }));
    const signAck = vi.fn((bytes: Uint8Array) => ed25519Sign(bytes, seller.privateKey));
    const server = await start(endpointOptions(sellerDatabase, buyer, seller, handled, signAck));
    const inbox = sellerDatabase.createHttpInboxStore();
    const signed = await proposal(await inbox.readTime(), buyer, seller);
    const exactBody = transport.canonicalize(signed);
    const before = snapshotHttpTables(sellerPath);

    for (const key of ["type", "\\u0074ype"]) {
      const response = await fetch(server.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: insertDuplicateType(exactBody, key),
      });
      if (!phaseOneWire) {
        expect(response.status).toBe(key === "type" ? 202 : 200);
        expect(handled).toHaveBeenCalledTimes(1);
        expect(signAck).toHaveBeenCalledTimes(key === "type" ? 1 : 2);
        continue;
      }
      expect(response.status).toBe(400);
      expect(await response.text()).toBe('{"error":"request-json-invalid"}');
    }

    if (!phaseOneWire) return;
    expect(handled).not.toHaveBeenCalled();
    expect(signAck).not.toHaveBeenCalled();
    await expect(inbox.list({ limit: 10 })).resolves.toMatchObject({ items: [] });
    expect(snapshotHttpTables(sellerPath)).toEqual(before);

    const accepted = await fetch(server.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: exactBody,
    });
    expect(accepted.status).toBe(202);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(signAck).toHaveBeenCalledTimes(1);
  });

  it("a signed message needs no canonical form: other spacing passes", async () => {
    const directory = root();
    const buyer = makeActor();
    const seller = makeActor();
    const sellerDatabase = await open(join(directory, "seller.sqlite"), seller.claim, "seller");
    const handled = vi.fn(async () => ({ disposition: "accepted" as const }));
    const signAck = vi.fn((bytes: Uint8Array) => ed25519Sign(bytes, seller.privateKey));
    const server = await start(endpointOptions(sellerDatabase, buyer, seller, handled, signAck));
    const inbox = sellerDatabase.createHttpInboxStore();
    const signed = await proposal(await inbox.readTime(), buyer, seller);

    const response = await fetch(server.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signed, null, 2),
    });
    expect(response.status).toBe(202);
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it(phaseOneWire
    ? "an acknowledgement with a repeated member stays unanswered, and the same message sent again is not handled twice"
    : "TP-1 accepts the last member of the acknowledgement without a retry", async () => {
    const directory = root();
    const buyerPath = join(directory, "buyer.sqlite");
    const buyer = makeActor();
    const seller = makeActor();
    const sellerDatabase = await open(join(directory, "seller.sqlite"), seller.claim, "seller");
    let buyerDatabase = await open(buyerPath, buyer.claim, "buyer");
    const handled = vi.fn(async () => ({ disposition: "accepted" as const }));
    const signAck = vi.fn((bytes: Uint8Array) => ed25519Sign(bytes, seller.privateKey));
    const server = await start(endpointOptions(sellerDatabase, buyer, seller, handled, signAck));

    let tamperFirstReply = true;
    const controlledFetch = vi.fn(async (input: string | URL, init: RequestInit) => {
      const response = await fetch(input, init);
      if (!tamperFirstReply) return response;
      tamperFirstReply = false;
      const body = await response.text();
      return new Response(insertDuplicateType(body), {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    });

    let outbox = buyerDatabase.createHttpOutboxStore({ retryJitter: () => 0 });
    let client = transport.createDacsHttpMessageClientV1({
      endpoint: server.endpoint,
      authority: buyer.claim,
      outbox,
      resolveIdentity: identityResolver(buyer, seller),
      workerId: "buyer-worker-one",
      fetch: controlledFetch,
    });
    const now = await outbox.readTime();
    const signed = await proposal(now, buyer, seller);
    await expect(client.queue(signed)).resolves.toEqual({
      status: "created",
      envelopeId: signed.envelopeId,
    });

    if (!phaseOneWire) {
      await expect(client.dispatch(signed.envelopeId)).resolves.toMatchObject({
        status: "acknowledged",
        acknowledgement: { envelope: { payload: { disposition: "accepted" } } },
      });
      await expect(outbox.load(signed.envelopeId)).resolves.toMatchObject({ state: "acknowledged", attempts: 1 });
      expect(handled).toHaveBeenCalledTimes(1);
      expect(controlledFetch).toHaveBeenCalledTimes(1);
      return;
    }
    await expect(client.dispatch(signed.envelopeId)).resolves.toEqual({
      status: "retry-scheduled",
      reasonCode: "response-ambiguous",
    });
    await expect(outbox.load(signed.envelopeId)).resolves.toMatchObject({
      state: "pending",
      attempts: 1,
      reasonCode: "response-ambiguous",
    });
    expect(handled).toHaveBeenCalledTimes(1);

    closeDatabase(buyerDatabase);
    advanceStoreClock(buyerPath, now + 2_000);
    buyerDatabase = await open(buyerPath, buyer.claim, "buyer");
    outbox = buyerDatabase.createHttpOutboxStore({ retryJitter: () => 0 });
    client = transport.createDacsHttpMessageClientV1({
      endpoint: server.endpoint,
      authority: buyer.claim,
      outbox,
      resolveIdentity: identityResolver(buyer, seller),
      workerId: "buyer-worker-two",
      fetch: controlledFetch,
    });

    await expect(client.dispatch(signed.envelopeId)).resolves.toMatchObject({
      status: "acknowledged",
      acknowledgement: { envelope: { payload: { disposition: "existing" } } },
    });
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it("enforces request and acknowledgement byte limits before parsing", async () => {
    const directory = root();
    const sellerPath = join(directory, "seller.sqlite");
    const buyer = makeActor();
    const seller = makeActor();
    const sellerDatabase = await open(sellerPath, seller.claim, "seller");
    const buyerDatabase = await open(join(directory, "buyer.sqlite"), buyer.claim, "buyer");
    const handled = vi.fn(async () => ({ disposition: "accepted" as const }));
    const signAck = vi.fn((bytes: Uint8Array) => ed25519Sign(bytes, seller.privateKey));
    const server = await start(endpointOptions(sellerDatabase, buyer, seller, handled, signAck, {
      maxBodyBytes: 1_024,
    }));
    const before = snapshotHttpTables(sellerPath);

    const oversized = `[${"[],".repeat(341)}[]]`;
    expect(Buffer.byteLength(oversized, "utf8")).toBe(1_027);
    const response = await fetch(server.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversized,
    });
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('{"error":"request-body-too-large"}');
    expect(handled).not.toHaveBeenCalled();
    expect(signAck).not.toHaveBeenCalled();
    expect(snapshotHttpTables(sellerPath)).toEqual(before);

    const outbox = buyerDatabase.createHttpOutboxStore({ retryJitter: () => 0 });
    const client = transport.createDacsHttpMessageClientV1({
      endpoint: server.endpoint,
      authority: buyer.claim,
      outbox,
      resolveIdentity: identityResolver(buyer, seller),
      workerId: "buyer-worker-limit",
      maxResponseBytes: 128,
      fetch: async () => new Response(" ".repeat(129), {
        status: 202,
        headers: { "content-type": "application/json" },
      }),
    });
    const signed = await proposal(await outbox.readTime(), buyer, seller);
    await client.queue(signed);
    await expect(client.dispatch(signed.envelopeId)).resolves.toEqual({
      status: "retry-scheduled",
      reasonCode: "response-ambiguous",
    });
  });

  it("reads inbound requests and acknowledgements without writing canonical text", async () => {
    const directory = root();
    const sellerPath = join(directory, "seller.sqlite");
    const buyer = makeActor();
    const seller = makeActor();
    const sellerDatabase = await open(sellerPath, seller.claim, "seller");
    const buyerDatabase = await open(join(directory, "buyer.sqlite"), buyer.claim, "buyer");
    const handled = vi.fn(async () => ({ disposition: "accepted" as const }));
    const signAck = vi.fn((bytes: Uint8Array) => ed25519Sign(bytes, seller.privateKey));
    const server = await start(endpointOptions(sellerDatabase, buyer, seller, handled, signAck));
    const body = '{"x":"a\\u0301\\u0316"}';

    ingressSpy.captureCount = 0;
    ingressSpy.canonicalized.length = 0;
    const response = await fetch(server.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(response.status).toBe(400);
    expect(ingressSpy.captureCount).toBe(0);
    expect(ingressSpy.canonicalized.some((v) => v !== null && typeof v === "object" && "x" in v)).toBe(false);
    expect(handled).not.toHaveBeenCalled();

    const outbox = buyerDatabase.createHttpOutboxStore({ retryJitter: () => 0 });
    const client = transport.createDacsHttpMessageClientV1({
      endpoint: server.endpoint,
      authority: buyer.claim,
      outbox,
      resolveIdentity: identityResolver(buyer, seller),
      workerId: "buyer-worker-nocanon",
      fetch: async () => new Response(body, {
        status: 202,
        headers: { "content-type": "application/json" },
      }),
    });
    const signed = await proposal(await outbox.readTime(), buyer, seller);
    await client.queue(signed);
    ingressSpy.captureCount = 0;
    ingressSpy.canonicalized.length = 0;
    await expect(client.dispatch(signed.envelopeId)).resolves.toEqual({
      status: "retry-scheduled",
      reasonCode: "response-ambiguous",
    });
    expect(ingressSpy.captureCount).toBe(0);
    expect(ingressSpy.canonicalized.some((v) => v !== null && typeof v === "object" && "x" in v)).toBe(false);
  });
});

sdkTest("answers the shared node examples", await prepareSdk("sdk-node", true));
