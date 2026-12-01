// Offline protocol edges for the client and seller HTTP helpers.
// Every request stays on a stubbed fetch or a 127.0.0.1 server closed in afterEach.
import http from "node:http";
import type { KeyObject } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

interface OutboundFailure extends Error {
  kind?: string;
  status?: number;
  code?: string;
  stage?: string;
}

interface BoundedJson {
  (url: string, options: Record<string, unknown>): Promise<unknown>;
}

interface ClientHttp {
  OutboundError: new (kind: string, message: string, extra?: { status?: number }) => OutboundFailure;
  cancelResponseBody: (response: unknown) => void;
  settleOnAbort: (pending: Promise<unknown>, signal: AbortSignal, discardLate?: (value: unknown) => void) => Promise<unknown>;
  fetchBoundedJson: BoundedJson;
  observeWithDeadline: (
    read: (options: { signal: AbortSignal }) => unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<unknown>;
}

interface SellerAgentErrorClass {
  new (code: string, message: string, status?: number): Error;
}

interface SellerHandler {
  (req: object, res: object): Promise<unknown>;
}

interface SellerClient {
  origin: string;
  readonly failureCause: string | undefined;
  readonly failureDispatched: false | undefined;
  propose: (body: unknown) => Promise<unknown>;
  commitOnSignature?: (jobId: unknown, agreement: unknown, signedProjection: unknown) => Promise<unknown>;
}

interface ClientSellerHttp {
  loopbackSocket: (address: string) => boolean;
  SellerUnavailableError: new (message: string, causeCode?: string) => Error & { code: string; causeCode: string; admissionCode?: string; admissionStage?: string };
  SellerRefusedError: new (code: string, message: string, status: number) => Error & { code: string; status: number };
  SellerTlsUnusableError: new (message: string) => Error;
  sellerFailureCause: (value: unknown) => string | undefined;
  createSellerHttpHandler: (agent: object, options?: Record<string, unknown>) => SellerHandler;
  createSellerAgentClient: (options: Record<string, unknown>) => SellerClient;
}

interface SellerKitHttp {
  loopbackSocket: (address: string) => boolean;
  fetchBoundedJson: BoundedJson;
  OutboundError: ClientHttp["OutboundError"];
  createSellerHttpHandler: (agent: object, options?: Record<string, unknown>) => SellerHandler;
  createSellerAgentClient: (options: Record<string, unknown>) => SellerClient;
}

interface GuardModule {
  KitOperationGuardError: new (entry: string) => Error & { code: string; entry: string };
  kitOperationAdmitted: () => boolean;
}

interface FixtureAnchors {
  FIXTURE_SUBSTRATE: string;
  FIXTURE_FINALITY: string;
  anchorWriteMessage: (logicalAddress: string, hash: string) => string;
  fixtureWriteHash: (input: { logicalAddress: string; contentHash: string; writer: string; writerSignature: string }) => string;
  verifyFixtureReceipt: (input: { receipt: unknown; logicalAddress: string; hash: string; expectedWriter: string }) => "valid" | "invalid";
}

interface SessionAdmission {
  vetAnchorReceiptProblem: (
    receipt: unknown,
    input: { ref: { anchor: { locator: string }; contentHash: string }; jobId: string; party: string; vetMode?: string },
  ) => string | null;
}

interface ProtocolSupport {
  protocolSupport: (listing: unknown) => { supported: boolean; reasons: string[] };
  boundTermsMismatch?: (operation: unknown, agreementLike: unknown) => string | null;
}

interface ListingSupport {
  purchaseSupport: (listing: unknown) => { supported: boolean; reasons: string[] };
}

interface DirectoryClient {
  evidenceMode: string;
  search: (query?: { query?: string; limit?: number; cursor?: string }) => Promise<{ listings: Summary[]; rejected: number; cursor?: string; total?: number }>;
  getListingDetail: (input: { listingId: string; version: number; seller: string }) => Promise<unknown>;
}

interface DirectoryModule {
  projectSummary: (raw: unknown) => Summary | null;
  createDirectoryClient: (options: { origin: string; timeoutMs?: number; maxBytes?: number; fetchImpl?: FetchImpl }) => DirectoryClient;
}

interface Summary {
  listingId: string;
  title: string;
  description?: string;
  category?: string;
  tags: string[];
  rails: string[];
  seller: { primaryClaim: string; displayName?: string };
  pricingHint: { kind?: string; priceHint?: string; currency?: string; unit?: string };
  catalogObservedAt?: number;
  status: string;
}

interface SigningSdk {
  privateKeyFromSeed: (seed: Uint8Array) => KeyObject;
  publicKeyFromSeed: (seed: Uint8Array) => KeyObject;
  rawPublicKey: (key: KeyObject) => Uint8Array;
  ed25519Sign: (message: Uint8Array, privateKey: KeyObject) => Uint8Array;
  storAddress: (seed: string) => string;
  compositeVerificationAddress: (jobId: string, party: string) => string;
  isAnchorReceipt: (value: unknown) => boolean;
  SELLER_FULFILMENT_VET_MODES: { readonly tp1G3Orchestrator: string };
}

interface ClaimModule {
  claimForAddress: (address: string) => string;
}

type FetchImpl = (url: string, init?: RequestInit & { headers?: Record<string, string> }) => Promise<unknown>;

interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

interface WireResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

const servers: http.Server[] = [];
const READ_URL = "http://127.0.0.1/read";
const JSON_TYPE = "application/json";

async function load<T extends object>(specifier: string): Promise<T> {
  const target = specifier.startsWith(".") ? new URL(specifier, import.meta.url).href : specifier;
  return await import(target) as T;
}

const sdkName = "@kynesyslabs/dacs";
const [clientHttp, clientSeller, sellerHttp, sellerUtil, guard, anchors, admission, clientProtocol, sellerProtocol, sellerListing, directory, claims, sdk] = await Promise.all([
  load<ClientHttp>("../../packages/dacs-client/src/util/http.mjs"),
  load<ClientSellerHttp>("../../packages/dacs-client/src/dacs/seller-http.mjs"),
  load<SellerKitHttp>("../../packages/dacs-seller/src/dacs/seller-http.mjs"),
  load<Pick<SellerKitHttp, "fetchBoundedJson" | "OutboundError">>("../../packages/dacs-seller/src/util/http.mjs"),
  load<GuardModule>("../../packages/dacs-seller/src/kit-operation-guard.mjs"),
  load<FixtureAnchors>("../../packages/dacs-seller/src/dacs/fixture-anchors.mjs"),
  load<SessionAdmission>("../../packages/dacs-seller/src/dacs/session-admission.mjs"),
  load<ProtocolSupport>("../../packages/dacs-client/src/dacs/purchase-protocol.mjs"),
  load<ProtocolSupport>("../../packages/dacs-seller/src/dacs/purchase-protocol.mjs"),
  load<ListingSupport>("../../packages/dacs-seller/src/dacs/listing.mjs"),
  load<DirectoryModule>("../../packages/dacs-client/src/dacs/directory.mjs"),
  load<ClaimModule>("../../packages/dacs-client/src/signatures.mjs"),
  load<SigningSdk>(sdkName),
]);
const { SellerAgentError } = await load<{ SellerAgentError: SellerAgentErrorClass }>("../../packages/dacs-client/src/dacs/seller-agent-error.mjs");

afterEach(async () => {
  const open = servers.splice(0);
  await Promise.all(open.map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

function jsonResponse(body: string, init: { status?: number; headers?: Record<string, string>; stream?: ReadableStream<Uint8Array> | null } = {}) {
  const status = init.status ?? 200;
  const headers = new Headers({ "content-type": JSON_TYPE, ...init.headers });
  const bytes = new TextEncoder().encode(body);
  const stream = init.stream === undefined
    ? new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytes.byteLength > 0) controller.enqueue(bytes);
        controller.close();
      },
    })
    : init.stream;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    body: stream,
  };
}

function recordingFetch(body: string, init: { status?: number; headers?: Record<string, string> } = {}): { fetchImpl: FetchImpl; calls: Array<{ url: string; init?: RequestInit & { headers?: Record<string, string> } }> } {
  const calls: Array<{ url: string; init?: RequestInit & { headers?: Record<string, string> } }> = [];
  const fetchImpl: FetchImpl = async (url, request) => {
    calls.push({ url, init: request });
    return jsonResponse(body, init);
  };
  return { fetchImpl, calls };
}

async function readBounded(fetchBoundedJson: BoundedJson, fetchImpl: FetchImpl, options: Record<string, unknown> = {}) {
  return await fetchBoundedJson(READ_URL, { timeoutMs: 1_000, maxBytes: 1_024, fetchImpl, ...options });
}

function agent() {
  const calls: string[] = [];
  return {
    calls,
    receiveProposal(body: unknown) {
      calls.push("receiveProposal");
      return { status: "proposed", offer: body };
    },
    commitOnSignature(body: unknown) {
      calls.push("commitOnSignature");
      return { status: "signature-committed", body };
    },
  };
}

async function invoke(handler: SellerHandler, body: Buffer | string, fields: Record<string, unknown> = {}): Promise<CapturedResponse> {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const req = Readable.from([payload]);
  const { headers: headerOverride, omitLength: skipLength, ...rest } = fields;
  const headers = {
    "content-type": JSON_TYPE,
    ...(skipLength === true ? {} : { "content-length": String(payload.byteLength) }),
    ...(typeof headerOverride === "object" && headerOverride !== null ? headerOverride as Record<string, string> : {}),
  };
  Object.assign(req, {
    method: "POST",
    url: "/dacs/v1/agreements/proposals",
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" },
    ...rest,
    headers,
  });
  const captured: Partial<CapturedResponse> = {};
  const res = {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead(status: number, responseHeaders: Record<string, string>) {
      captured.status = status;
      captured.headers = responseHeaders;
      this.headersSent = true;
    },
    end(text?: string) {
      captured.text = text ?? "";
      this.writableEnded = true;
    },
  };
  await handler(req, res);
  if (captured.status === undefined || captured.text === undefined || captured.headers === undefined) {
    throw new Error("seller handler did not complete a response");
  }
  return { status: captured.status, headers: captured.headers, text: captured.text };
}

function bodyOf(response: CapturedResponse): Record<string, unknown> {
  const value: unknown = JSON.parse(response.text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("handler JSON is not an object");
  return value as Record<string, unknown>;
}

async function listen(handler: SellerHandler): Promise<string> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(500, { "content-type": JSON_TYPE });
        res.end('{"error":"test_handler_rejected"}');
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("loopback port missing");
  return `http://127.0.0.1:${address.port}`;
}

function exchange(url: string, init: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Promise<WireResponse> {
  const target = new URL(init.path ?? "/dacs/v1/agreements/proposals", url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: init.method ?? "POST",
      headers: init.headers ?? { "content-type": JSON_TYPE },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (init.body !== undefined) req.end(init.body);
    else req.end();
  });
}

const hostileOffer = {
  offering: { title: "", deliverable: { kind: "https-file", accessModel: "token-gated" } },
  pricing: { kind: "auction", price: { amount: "0", currency: "USD" } },
  pipeline: [{ kind: "negotiate-rfq" }],
};

function coreReceipt(overrides: Record<string, unknown> = {}) {
  return {
    receiptVersion: "1",
    substrate: "demos",
    finalityProfile: "TEST-fixture",
    logicalAddress: "dacs2:composite:job:party",
    nativeAddress: "TEST-native",
    contentHash: "a".repeat(64),
    transactionRef: { kind: "demos", value: "b".repeat(64) },
    writer: `did:demos:agent:${"c".repeat(64)}`,
    state: "finalized",
    observationDisposition: "established",
    observedAt: 1_700_000_000_000,
    blockRef: { id: "TEST-block", height: "1", timestamp: 1_700_000_000_000 },
    evidence: { kind: "TEST", value: "fixture" },
    ...overrides,
  };
}

function signedFixtureReceipt(logicalAddress: string, hash: string) {
  const seed = new Uint8Array(32).fill(17);
  const privateKey = sdk.privateKeyFromSeed(seed);
  const writer = `did:demos:agent:${Buffer.from(sdk.rawPublicKey(sdk.publicKeyFromSeed(seed))).toString("hex")}`;
  const writerSignature = Buffer.from(sdk.ed25519Sign(Buffer.from(anchors.anchorWriteMessage(logicalAddress, hash)), privateKey)).toString("base64url");
  return {
    writer,
    receipt: {
      receiptVersion: "1",
      substrate: anchors.FIXTURE_SUBSTRATE,
      finalityProfile: anchors.FIXTURE_FINALITY,
      logicalAddress,
      nativeAddress: sdk.storAddress(logicalAddress),
      contentHash: hash,
      transactionRef: {
        kind: "fixture-sr2-write",
        value: anchors.fixtureWriteHash({ logicalAddress, contentHash: hash, writer, writerSignature }),
      },
      writer,
      state: "finalized",
      observationDisposition: "established",
      observedAt: 1_700_000_000_000,
      blockRef: { id: "TEST-block", height: "1", timestamp: 1_700_000_000_000 },
      evidence: { kind: "fixture-writer-signature", value: writerSignature },
    },
  };
}

describe("bounded JSON reads", () => {
  const readers = [
    ["client fetchBoundedJson", clientHttp.fetchBoundedJson],
    ["seller fetchBoundedJson", sellerUtil.fetchBoundedJson],
  ] as const;

  for (const [label, fetchBoundedJson] of readers) {
    describe(label, () => {
      it("returns admitted JSON and pins the outbound request", async () => {
        const recorded = recordingFetch('{"offer":1}', {});
        const fetchImpl: FetchImpl = async (url, init) => {
          recorded.calls.push({ url, init });
          return jsonResponse('{"offer":1}');
        };
        await expect(readBounded(fetchBoundedJson, fetchImpl, { method: "POST", body: { offer: 1 }, headers: { "x-test": "1" } })).resolves.toEqual({ offer: 1 });
        const init = recorded.calls[0]?.init;
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe('{"offer":1}');
        expect(init?.redirect).toBe("manual");
        expect(init?.credentials).toBe("omit");
        expect(init?.cache).toBe("no-store");
        expect(init?.headers).toMatchObject({ accept: JSON_TYPE, "content-type": JSON_TYPE, "x-test": "1" });
      });

      it("omits content-type when there is no body and lets the caller replace accept", async () => {
        const recorded = recordingFetch('{"ok":true}');
        await expect(readBounded(fetchBoundedJson, recorded.fetchImpl, { headers: { accept: "application/problem+json" } })).resolves.toEqual({ ok: true });
        expect(recorded.calls[0]?.init?.headers).toEqual({ accept: "application/problem+json" });
        expect(recorded.calls[0]?.init?.body).toBeUndefined();
      });

      it.each([
        [404, "not-found", "not found"],
        [503, "unavailable", "upstream returned HTTP 503"],
        [302, "invalid", "unexpected redirect"],
      ] as const)("classifies HTTP %s as %s without reading a malformed body", async (status, kind, message) => {
        const fetchImpl: FetchImpl = async () => jsonResponse("{", { status, headers: { "content-type": "text/plain" } });
        await expect(readBounded(fetchBoundedJson, fetchImpl)).rejects.toMatchObject({ kind, status, message });
      });

      it.each([
        JSON_TYPE,
        "application/json; charset=utf-8",
        "application/vnd.dacs+json",
        "APPLICATION/JSON",
      ])("accepts content-type %s", async (contentType) => {
        const fetchImpl: FetchImpl = async () => jsonResponse('{"ok":true}', { headers: { "content-type": contentType } });
        await expect(readBounded(fetchBoundedJson, fetchImpl)).resolves.toEqual({ ok: true });
      });

      it.each(["", "text/plain", "text/json", "application/jsonx"])("rejects content-type %j", async (contentType) => {
        const fetchImpl: FetchImpl = async () => jsonResponse('{"ok":true}', { headers: { "content-type": contentType } });
        await expect(readBounded(fetchBoundedJson, fetchImpl)).rejects.toMatchObject({ kind: "invalid", message: "upstream did not return JSON" });
      });

      it.each([
        ["{", "INVALID-JSON", "parse"],
        ['{"a":1,"a":2}', "DUPLICATE-MEMBER", "profile"],
        ["\uFEFF{}", "BOM", "parse"],
        ["{}{}", "TRAILING-DATA", "parse"],
        ['{"n":NaN}', "NON-JSON-CONSTANT", "parse"],
      ])("rejects malformed JSON %j as %s/%s", async (raw, code, stage) => {
        const fetchImpl: FetchImpl = async () => jsonResponse(raw);
        await expect(readBounded(fetchBoundedJson, fetchImpl)).rejects.toMatchObject({ kind: "invalid", code, stage });
      });

      it("rejects a declared content-length above the byte cap before the stream is assembled", async () => {
        let cancelled = false;
        const fetchImpl: FetchImpl = async () => ({
          ...jsonResponse("{}", { headers: { "content-length": "50" } }),
          body: { getReader: () => { throw new Error("body was read"); }, cancel: () => { cancelled = true; return Promise.resolve(); } },
        });
        await expect(readBounded(fetchBoundedJson, fetchImpl, { maxBytes: 10 })).rejects.toMatchObject({ kind: "invalid", message: "response exceeds byte limit" });
        expect(cancelled).toBe(true);
      });

      it("rejects a stream that grows past the byte cap", async () => {
        const fetchImpl: FetchImpl = async () => jsonResponse("", {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(32));
              controller.close();
            },
          }),
        });
        await expect(readBounded(fetchBoundedJson, fetchImpl, { maxBytes: 8 })).rejects.toMatchObject({ kind: "invalid", message: "response exceeds byte limit" });
      });

      it("rejects an origin change before fetch", async () => {
        let called = false;
        const fetchImpl: FetchImpl = async () => { called = true; return jsonResponse("{}"); };
        await expect(readBounded(fetchBoundedJson, fetchImpl, { expectedOrigin: "http://127.0.0.2" })).rejects.toMatchObject({ kind: "invalid", message: "request left the configured origin" });
        expect(called).toBe(false);
      });

      it.each([0, -1, 1.5, 10_000_001])("rejects byte limit %s before fetch", async (maxBytes) => {
        let called = false;
        const fetchImpl: FetchImpl = async () => { called = true; return jsonResponse("{}"); };
        await expect(readBounded(fetchBoundedJson, fetchImpl, { maxBytes })).rejects.toMatchObject({ kind: "invalid", message: "request byte limit must be an integer from 1 to 10000000" });
        expect(called).toBe(false);
      });
    });
  }

  describe("client abort propagation", () => {
    it("returns the caller abort reason when fetch ignores the signal", async () => {
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      const pending = readBounded(clientHttp.fetchBoundedJson, () => new Promise(() => {}), { signal: controller.signal, timeoutMs: 5_000 });
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    });

    it("does not call fetch when the caller signal is already aborted", async () => {
      const controller = new AbortController();
      const reason = new Error("already stopped");
      controller.abort(reason);
      let called = false;
      await expect(readBounded(clientHttp.fetchBoundedJson, async () => { called = true; return jsonResponse("{}"); }, { signal: controller.signal })).rejects.toBe(reason);
      expect(called).toBe(false);
    });

    it("times out when fetch ignores abort", async () => {
      await expect(readBounded(clientHttp.fetchBoundedJson, () => new Promise(() => {}), { timeoutMs: 20 })).rejects.toMatchObject({ kind: "unavailable", message: "request timed out" });
    });

    it("requires a timeout and does not wrap that TypeError", async () => {
      let called = false;
      await expect(clientHttp.fetchBoundedJson(READ_URL, { maxBytes: 100, fetchImpl: async () => { called = true; return jsonResponse("{}"); } })).rejects.toBeInstanceOf(TypeError);
      expect(called).toBe(false);
    });

    it("reports a body TimeoutError as an interrupted body", async () => {
      const fetchImpl: FetchImpl = async () => ({
        ...jsonResponse(""),
        body: { getReader: () => ({ read: () => Promise.reject(Object.assign(new Error("body"), { name: "TimeoutError" })), cancel: () => Promise.resolve() }) },
      });
      await expect(readBounded(clientHttp.fetchBoundedJson, fetchImpl)).rejects.toMatchObject({ kind: "unavailable", message: "response body was interrupted" });
    });

    it("settles a not-found response while body cancel never finishes", async () => {
      const fetchImpl: FetchImpl = async () => ({
        status: 404,
        ok: false,
        headers: new Headers({ "content-type": JSON_TYPE }),
        body: { cancel: () => new Promise(() => {}) },
      });
      await expect(readBounded(clientHttp.fetchBoundedJson, fetchImpl)).rejects.toMatchObject({ kind: "not-found", status: 404 });
    });
  });

  describe("seller timeout contract", () => {
    it.each([undefined, 0, -1, 1.5, 120_001])("rejects timeout %s before fetch", async (timeoutMs) => {
      let called = false;
      await expect(sellerUtil.fetchBoundedJson(READ_URL, { maxBytes: 100, timeoutMs, fetchImpl: async () => { called = true; return jsonResponse("{}"); } })).rejects.toMatchObject({ kind: "invalid", message: "request timeout must be a positive bounded integer" });
      expect(called).toBe(false);
    });

    it("classifies an aborting fetch as a request timeout", async () => {
      const fetchImpl: FetchImpl = (_url, init) => new Promise((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
        if (signal?.aborted) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      });
      await expect(readBounded(sellerUtil.fetchBoundedJson, fetchImpl, { timeoutMs: 30 })).rejects.toMatchObject({ kind: "unavailable", message: "request timed out" });
    });

    it("keeps a network failure's cause and classifies a body TimeoutError separately", async () => {
      const cause = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
      await expect(readBounded(sellerUtil.fetchBoundedJson, async () => { throw cause; })).rejects.toMatchObject({ kind: "unavailable", message: "request failed", cause });
      const fetchImpl: FetchImpl = async () => ({
        ...jsonResponse(""),
        body: { getReader: () => ({ read: () => Promise.reject(Object.assign(new Error("body"), { name: "TimeoutError" })), releaseLock() {}, cancel: async () => {} }) },
      });
      await expect(readBounded(sellerUtil.fetchBoundedJson, fetchImpl)).rejects.toMatchObject({ kind: "unavailable", message: "response body timed out", status: 200 });
    });
  });

  describe("deadline observation and late abort settlement", () => {
    it("aborts a reader on the deadline with a timeout error", async () => {
      await expect(clientHttp.observeWithDeadline(({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }), { timeoutMs: 20 })).rejects.toMatchObject({ kind: "timeout", message: "host chain read timed out" });
    });

    it("prefers the caller abort reason over the reader's own error", async () => {
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      const pending = clientHttp.observeWithDeadline(({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("reader failed")), { once: true });
      }), { timeoutMs: 5_000, signal: controller.signal });
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    });

    it("returns the read result and preserves a reader error that is not an abort", async () => {
      await expect(clientHttp.observeWithDeadline(() => "observed", { timeoutMs: 1_000 })).resolves.toBe("observed");
      const cause = new Error("reader failed");
      await expect(clientHttp.observeWithDeadline(() => { throw cause; }, { timeoutMs: 1_000 })).rejects.toBe(cause);
    });

    it("discards a late success after abort and drops a late failure", async () => {
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      let discarded: unknown;
      let finish: (value: string) => void = () => {};
      const pending = clientHttp.settleOnAbort(new Promise<string>((resolve) => { finish = resolve; }), controller.signal, (value) => { discarded = value; });
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      finish("late");
      await new Promise((resolve) => setImmediate(resolve));
      expect(discarded).toBe("late");

      const unhandled: unknown[] = [];
      const record = (error: unknown) => { unhandled.push(error); };
      process.on("unhandledRejection", record);
      try {
        const late = new AbortController();
        let fail: (error: Error) => void = () => {};
        const abandoned = clientHttp.settleOnAbort(new Promise((_resolve, reject) => { fail = reject; }), late.signal);
        late.abort(reason);
        await expect(abandoned).rejects.toBe(reason);
        fail(new Error("late failure"));
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", record);
      }
    });

    it("cancels a body without throwing when cancel rejects", async () => {
      let cancelled = false;
      expect(() => clientHttp.cancelResponseBody(undefined)).not.toThrow();
      clientHttp.cancelResponseBody({ body: { cancel: () => { cancelled = true; return Promise.reject(new Error("stall")); } } });
      await new Promise((resolve) => setImmediate(resolve));
      expect(cancelled).toBe(true);
    });
  });
});

describe("client seller HTTP handler", () => {
  it("accepts a loopback JSON proposal and answers application/json", async () => {
    const recorded = agent();
    const handler = clientSeller.createSellerHttpHandler(recorded);
    const response = await invoke(handler, '{"offer":"report"}');
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(JSON_TYPE);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(bodyOf(response)).toEqual({ status: "proposed", offer: { offer: "report" } });
    expect(recorded.calls).toEqual(["receiveProposal"]);
  });

  it.each([
    ["application/json; charset=utf-8", 200],
    ["application/json; charset=UTF-8", 200],
    ["application/json;charset=utf-8", 200],
    ["text/plain", 415],
    ["application/vnd.dacs+json", 415],
    ["application/json; charset=utf-8; boundary=x", 415],
  ] as const)("treats request content-type %s as HTTP %s", async (contentType, status) => {
    const recorded = agent();
    const response = await invoke(clientSeller.createSellerHttpHandler(recorded), "{}", { headers: { "content-type": contentType } });
    expect(response.status).toBe(status);
    expect(bodyOf(response).error).toBe(status === 200 ? undefined : "json_required");
    expect(recorded.calls).toEqual(status === 200 ? ["receiveProposal"] : []);
  });

  it.each([
    ["{", "bad_json", "INVALID-JSON", "parse"],
    ['{"a":1,"a":2}', "bad_json", "DUPLICATE-MEMBER", "profile"],
    ["\uFEFF{}", "bad_json", "BOM", "parse"],
    ["[]", "bad_request", undefined, undefined],
    ["null", "bad_request", undefined, undefined],
  ] as const)("rejects body %j as %s", async (raw, error, code, stage) => {
    const recorded = agent();
    const response = await invoke(clientSeller.createSellerHttpHandler(recorded), raw);
    expect(response.status).toBe(400);
    expect(bodyOf(response)).toMatchObject({ error, ...(code ? { admissionCode: code, admissionStage: stage } : {}) });
    expect(recorded.calls).toEqual([]);
  });

  it("rejects the wrong method, a query alias, gzip, and a non-loopback socket before the agent", async () => {
    const recorded = agent();
    const handler = clientSeller.createSellerHttpHandler(recorded);
    expect((await invoke(handler, "{}", { method: "GET" })).status).toBe(405);
    expect(bodyOf(await invoke(handler, "{}", { url: "/dacs/v1/agreements/proposals?x=1" })).error).toBe("not_found");
    expect((await invoke(handler, "{}", { url: "/dacs/v1/commitments/signature" })).status).toBe(404);
    expect(bodyOf(await invoke(handler, "{}", { headers: { "content-encoding": "gzip" } })).error).toBe("encoded_body_unsupported");
    expect(bodyOf(await invoke(handler, "{}", { headers: { "content-encoding": "identity" } })).status).toBe("proposed");
    const remote = await invoke(handler, "{}", { socket: { remoteAddress: "10.1.2.3", localAddress: "127.0.0.1" } });
    expect(remote.status).toBe(403);
    expect(bodyOf(remote).error).toBe("loopback_only");
    expect(remote.headers["connection"]).toBe("close");
    expect(recorded.calls).toEqual(["receiveProposal"]);
  });

  it("rejects a declared or streamed body above 64 KiB and a body that never arrives", async () => {
    const recorded = agent();
    const handler = clientSeller.createSellerHttpHandler(recorded);
    const declared = await invoke(handler, "{}", { headers: { "content-length": String(64 * 1024 + 1) } });
    expect(declared.status).toBe(413);
    expect(bodyOf(declared).error).toBe("body_too_large");
    const streamed = await invoke(handler, Buffer.alloc(64 * 1024 + 1, 0x61), { omitLength: true, headers: { "content-type": JSON_TYPE } });
    expect(streamed.status).toBe(413);

    const stalledHandler = clientSeller.createSellerHttpHandler(recorded, { bodyTimeoutMs: 30 });
    const stalled = new PassThrough();
    Object.assign(stalled, {
      method: "POST",
      url: "/dacs/v1/agreements/proposals",
      headers: { "content-type": JSON_TYPE },
      socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" },
    });
    const captured: Partial<CapturedResponse> = {};
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead(status: number, headers: Record<string, string>) { captured.status = status; captured.headers = headers; this.headersSent = true; },
      end(text?: string) { captured.text = text ?? ""; this.writableEnded = true; },
    };
    await stalledHandler(stalled, res);
    expect(captured.status).toBe(408);
    expect(JSON.parse(captured.text ?? "{}")).toMatchObject({ error: "body_timeout" });
    expect(captured.headers?.["connection"]).toBe("close");
    stalled.destroy();
    expect(recorded.calls).toEqual([]);
  });

  it("turns an aborted request into body_interrupted", async () => {
    const recorded = agent();
    const handler = clientSeller.createSellerHttpHandler(recorded, { bodyTimeoutMs: 1_000 });
    const req = new PassThrough();
    const captured: Partial<CapturedResponse> = {};
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead(status: number, headers: Record<string, string>) { captured.status = status; captured.headers = headers; this.headersSent = true; },
      end(text?: string) { captured.text = text ?? ""; this.writableEnded = true; },
    };
    Object.assign(req, { method: "POST", url: "/dacs/v1/agreements/proposals", headers: { "content-type": JSON_TYPE }, socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" } });
    const pending = handler(req, res);
    req.emit("aborted");
    await pending;
    expect(captured.status).toBe(408);
    expect(JSON.parse(captured.text ?? "")).toMatchObject({ error: "body_interrupted" });
    expect(recorded.calls).toEqual([]);
  });

  it("rate-limits the second request and a request that arrives while one is in flight", async () => {
    const limited = agent();
    const limitedHandler = clientSeller.createSellerHttpHandler(limited, { maxRequestsPerWindow: 1 });
    expect((await invoke(limitedHandler, "{}")).status).toBe(200);
    const again = await invoke(limitedHandler, "{}");
    expect(again.status).toBe(429);
    expect(bodyOf(again).error).toBe("seller_rate_limited");

    let release: (value: { status: string }) => void = () => {};
    let started: () => void = () => {};
    const gate = new Promise<void>((resolve) => { started = resolve; });
    const busy = {
      calls: 0,
      receiveProposal() {
        this.calls += 1;
        started();
        return new Promise((resolve) => { release = resolve; });
      },
    };
    const busyHandler = clientSeller.createSellerHttpHandler(busy, { maxConcurrent: 1, maxRequestsPerWindow: 10 });
    const first = invoke(busyHandler, "{}");
    await gate;
    const second = await invoke(busyHandler, "{}");
    expect(second.status).toBe(429);
    release({ status: "ok" });
    expect((await first).status).toBe(200);
    expect(busy.calls).toBe(1);
  });

  it("returns a definite no-effect refusal and hides a commitment failure as uncertain", async () => {
    const refused = { receiveProposal() { throw new SellerAgentError("unknown_job", "TEST refused", 404); } };
    const refusal = await invoke(clientSeller.createSellerHttpHandler(refused), "{}");
    expect(refusal.status).toBe(404);
    expect(bodyOf(refusal)).toMatchObject({ error: "unknown_job", message: "TEST refused" });
    const uncertain = { receiveProposal() { throw new SellerAgentError("commitment_failed", "may have written", 422); } };
    const hidden = await invoke(clientSeller.createSellerHttpHandler(uncertain), "{}");
    expect(hidden.status).toBe(503);
    expect(bodyOf(hidden).error).toBe("operation_uncertain");
  });

  it("rejects non-positive limits, a non-boolean commit flag, and a non-function pointer hook", () => {
    expect(() => clientSeller.createSellerHttpHandler(agent(), { maxConcurrent: 0 })).toThrow(/positive integers/);
    expect(() => clientSeller.createSellerHttpHandler(agent(), { commitOnSignature: "on" })).toThrow(TypeError);
    expect(() => clientSeller.createSellerHttpHandler(agent(), { publicSignedCreates: {} })).toThrow(/publicSignedCreates/);
  });

  it("serves the same proposal over loopback and refuses a plain-text body", async () => {
    const recorded = agent();
    const url = await listen(clientSeller.createSellerHttpHandler(recorded));
    const client = clientSeller.createSellerAgentClient({ url, timeoutMs: 1_000 });
    await expect(client.propose({ offer: "report" })).resolves.toEqual({ status: "proposed", offer: { offer: "report" } });
    expect(client.failureCause).toBeUndefined();
    const accepted = await exchange(url, { body: '{"offer":"report"}' });
    expect(accepted.status).toBe(200);
    expect(accepted.headers["content-type"]).toBe(JSON_TYPE);
    expect(accepted.headers["cache-control"]).toBe("no-store");
    const plain = await exchange(url, { headers: { "content-type": "text/plain" }, body: "{}" });
    expect(plain.status).toBe(415);
    expect(JSON.parse(plain.text)).toEqual({ error: "json_required" });
    const method = await exchange(url, { method: "GET" });
    expect(method.status).toBe(405);
    expect(recorded.calls).toEqual(["receiveProposal", "receiveProposal"]);
  });

  it("answers the signature route only when commit-on-signature is enabled", async () => {
    const disabled = await listen(clientSeller.createSellerHttpHandler(agent()));
    expect((await exchange(disabled, { path: "/dacs/v1/commitments/signature", body: "{}" })).status).toBe(404);
    const recorded = agent();
    const enabled = await listen(clientSeller.createSellerHttpHandler(recorded, { commitOnSignature: true }));
    const client = clientSeller.createSellerAgentClient({ url: enabled, timeoutMs: 1_000, commitOnSignature: true });
    await expect(client.commitOnSignature?.("job", { agreement: 1 }, { projection: 1 })).resolves.toMatchObject({ status: "signature-committed" });
    expect(recorded.calls).toEqual(["commitOnSignature"]);
    expect(clientSeller.createSellerAgentClient({ url: enabled, fetchImpl: async () => jsonResponse("{}") }).commitOnSignature).toBeUndefined();
  });
});

describe("client seller agent client", () => {
  const url = "http://127.0.0.1:9";

  it.each([
    "https://seller.example",
    "http://buyer:secret@127.0.0.1",
    "http://127.0.0.1/?q=1",
    "http://127.0.0.1/#fragment",
    "ftp://127.0.0.1",
    "http://[::2]/",
  ])("rejects endpoint %s before fetch", (endpoint) => {
    let called = false;
    expect(() => clientSeller.createSellerAgentClient({ url: endpoint, fetchImpl: async () => { called = true; return jsonResponse("{}"); } })).toThrow(/loopback/);
    expect(called).toBe(false);
  });

  it("accepts loopback hosts and refuses an authenticated client mounted under a prefix", () => {
    for (const endpoint of ["http://127.0.0.1:9", "http://localhost:9", "http://[::1]:9"]) {
      expect(clientSeller.createSellerAgentClient({ url: endpoint, fetchImpl: async () => jsonResponse("{}") }).origin).toBe(new URL(endpoint).origin);
    }
    expect(() => clientSeller.createSellerAgentClient({ url: "http://127.0.0.1:9/seller", authentication: {}, fetchImpl: async () => jsonResponse("{}") })).toThrow(/exact \/dacs\/v1 paths/);
  });

  it("classifies refusal, transport failure, and response authentication separately", async () => {
    const refused = clientSeller.createSellerAgentClient({
      url,
      fetchImpl: async () => jsonResponse('{"error":"job_invalid","message":"TEST refused"}', { status: 422 }),
    });
    await expect(refused.propose({})).rejects.toMatchObject({ name: "SellerRefusedError", code: "job_invalid", status: 422, message: "TEST refused" });
    expect(refused.failureCause).toBeUndefined();

    const unavailable = clientSeller.createSellerAgentClient({
      url,
      fetchImpl: async () => jsonResponse('{"error":"operation_uncertain"}', { status: 503 }),
    });
    await expect(unavailable.propose({})).rejects.toMatchObject({ name: "SellerUnavailableError", causeCode: "status-5xx" });

    const ambiguous = clientSeller.createSellerAgentClient({
      url,
      fetchImpl: async () => jsonResponse('{"error":"body_timeout"}', { status: 408 }),
    });
    await expect(ambiguous.propose({})).rejects.toMatchObject({ name: "SellerUnavailableError", causeCode: "response-auth" });
    const throttled = clientSeller.createSellerAgentClient({
      url,
      fetchImpl: async () => jsonResponse('{"error":"seller_rate_limited"}', { status: 429 }),
    });
    await expect(throttled.propose({})).rejects.toMatchObject({ name: "SellerUnavailableError", causeCode: "response-auth" });
  });

  it("admits the response bytes before treating the payload as a seller object", async () => {
    const malformed = clientSeller.createSellerAgentClient({ url, fetchImpl: async () => jsonResponse("{") });
    await expect(malformed.propose({})).rejects.toMatchObject({ name: "SellerUnavailableError", causeCode: "response-auth", admissionCode: "INVALID-JSON", admissionStage: "parse" });
    const duplicate = clientSeller.createSellerAgentClient({ url, fetchImpl: async () => jsonResponse('{"a":1,"a":2}') });
    await expect(duplicate.propose({})).rejects.toMatchObject({ admissionCode: "DUPLICATE-MEMBER", admissionStage: "profile" });
    const list = clientSeller.createSellerAgentClient({ url, fetchImpl: async () => jsonResponse("[1]") });
    const listed = await list.propose({}).then(() => undefined, (error: unknown) => error);
    expect(listed).toMatchObject({ name: "SellerUnavailableError", causeCode: "response-auth" });
    expect(Object.hasOwn(listed as object, "admissionCode")).toBe(false);
    const typed = clientSeller.createSellerAgentClient({
      url,
      fetchImpl: async () => jsonResponse('{"ok":true}', { headers: { "content-type": "application/vnd.dacs+json" } }),
    });
    await expect(typed.propose({})).rejects.toMatchObject({ causeCode: "response-auth" });
    const charset = clientSeller.createSellerAgentClient({
      url,
      fetchImpl: async () => jsonResponse('{"status":"proposed"}', { headers: { "content-type": "application/json; charset=utf-8" } }),
    });
    await expect(charset.propose({})).resolves.toEqual({ status: "proposed" });
  });

  it("maps socket failures, aborts, and a pre-dispatch TLS refusal", async () => {
    const network = clientSeller.createSellerAgentClient({
      url,
      timeoutMs: 1_000,
      fetchImpl: async () => { throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }); },
    });
    await expect(network.propose({})).rejects.toMatchObject({ causeCode: "network" });
    expect(network.failureCause).toBe("network");

    const tls = clientSeller.createSellerAgentClient({
      url,
      timeoutMs: 1_000,
      fetchImpl: async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } }); },
    });
    await expect(tls.propose({})).rejects.toMatchObject({ causeCode: "tls" });

    const aborted = clientSeller.createSellerAgentClient({
      url,
      timeoutMs: 1_000,
      fetchImpl: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); },
    });
    await expect(aborted.propose({})).rejects.toMatchObject({ causeCode: "timeout" });

    let sent = false;
    const local = new clientSeller.SellerTlsUnusableError("seller TLS certificate expired");
    const blocked = clientSeller.createSellerAgentClient({
      url,
      authentication: { request: async () => { throw local; } },
      fetchImpl: async () => { sent = true; return jsonResponse("{}"); },
    });
    await expect(blocked.propose({})).rejects.toBe(local);
    expect(sent).toBe(false);
    expect(blocked.failureCause).toBe("tls");
    expect(blocked.failureDispatched).toBe(false);

    const signer = clientSeller.createSellerAgentClient({
      url,
      authentication: { request: async () => { throw new Error("signer unavailable"); } },
      fetchImpl: async () => jsonResponse("{}"),
    });
    await expect(signer.propose({})).rejects.toMatchObject({ causeCode: "client-sign" });
    expect(signer.failureDispatched).toBeUndefined();
  });

  it("times out a fetch that ignores abort and clears that cause after a later success", async () => {
    let hang = true;
    const client = clientSeller.createSellerAgentClient({
      url,
      timeoutMs: 25,
      fetchImpl: () => hang ? new Promise(() => {}) : Promise.resolve(jsonResponse('{"status":"proposed"}')),
    });
    await expect(client.propose({})).rejects.toMatchObject({ name: "SellerUnavailableError", causeCode: "timeout" });
    expect(client.failureCause).toBe("timeout");
    hang = false;
    await expect(client.propose({})).resolves.toEqual({ status: "proposed" });
    expect(client.failureCause).toBeUndefined();
  });

  it("times out a loopback server that accepts the socket and never answers", async () => {
    const server = http.createServer(() => {});
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("loopback port missing");
    const client = clientSeller.createSellerAgentClient({ url: `http://127.0.0.1:${address.port}`, timeoutMs: 40 });
    await expect(client.propose({})).rejects.toMatchObject({ name: "SellerUnavailableError", causeCode: "timeout" });
  });

  it("reports an oversized declared response as unavailable response-auth", async () => {
    let cancelled = false;
    const client = clientSeller.createSellerAgentClient({
      url,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ "content-type": JSON_TYPE, "content-length": String(512 * 1024 + 1) }),
        body: { cancel: () => { cancelled = true; return Promise.resolve(); }, getReader: () => { throw new Error("body was read"); } },
      }),
    });
    await expect(client.propose({})).rejects.toMatchObject({ name: "SellerUnavailableError", causeCode: "response-auth" });
    expect(cancelled).toBe(true);
  });
});

describe("seller kit while the operation guard is off", () => {
  it("refuses the seller HTTP client and handler and still answers bounded reads", async () => {
    expect(guard.kitOperationAdmitted()).toBe(false);
    expect(() => sellerHttp.createSellerHttpHandler(agent())).toThrow(guard.KitOperationGuardError);
    expect(() => sellerHttp.createSellerAgentClient({ url: "http://127.0.0.1:9" })).toThrow(guard.KitOperationGuardError);
    try {
      sellerHttp.createSellerHttpHandler(agent());
    } catch (error) {
      expect(error).toMatchObject({ code: "kit_operation_guard_off", entry: "createSellerHttpHandler" });
    }
    try {
      sellerHttp.createSellerAgentClient({ url: "http://127.0.0.1:9" });
    } catch (error) {
      expect(error).toMatchObject({ entry: "createSellerAgentClient" });
    }
    await expect(readBounded(sellerUtil.fetchBoundedJson, async () => jsonResponse('{"ok":true}'))).resolves.toEqual({ ok: true });
    expect(sellerHttp.loopbackSocket("127.0.0.1")).toBe(true);
    expect(sellerHttp.loopbackSocket("::ffff:127.0.0.1")).toBe(true);
    expect(sellerHttp.loopbackSocket("localhost")).toBe(false);
    expect(clientSeller.loopbackSocket("10.0.0.1")).toBe(false);
    expect(clientSeller.sellerFailureCause("not-a-cause")).toBeUndefined();
    expect(clientSeller.sellerFailureCause("timeout")).toBe("timeout");
  });
});

describe("invalid offer and receipt payloads", () => {
  const claim = `did:demos:agent:${"cd".repeat(32)}`;
  const summary = {
    listingId: "market-report",
    version: 1,
    contentHash: "a".repeat(64),
    anchor: { kind: "storage-program", locator: `stor-${"b".repeat(40)}` },
    seller: { primaryClaim: claim, displayName: "A".repeat(300) },
    offering: {
      title: "Weekly report",
      description: "D".repeat(2_500),
      category: "C".repeat(80),
      tags: ["ok", 1, "T".repeat(40), "second"],
      rails: ["demos-native:DEM", 2],
    },
    pricing: { kind: "fixed", priceHint: "2.5 DEM", currency: "DEM", unit: "report", secret: "nope" },
    status: "active",
    catalogObservedAt: "not-a-date",
    injected: { admin: true },
    publicEndpoint: "http://127.0.0.1/seller",
  };

  it("projects a directory offer and drops malformed or oversized fields", () => {
    const projected = directory.projectSummary(summary);
    expect(projected).toMatchObject({
      listingId: "market-report",
      title: "Weekly report",
      description: "D".repeat(2_000),
      category: "C".repeat(64),
      tags: ["ok", "T".repeat(32), "second"],
      rails: ["demos-native:DEM"],
      seller: { primaryClaim: claim, displayName: "A".repeat(200) },
      pricingHint: { kind: "fixed", priceHint: "2.5 DEM", currency: "DEM", unit: "report" },
      status: "active",
      publicEndpoint: "http://127.0.0.1/seller",
    });
    expect(projected?.catalogObservedAt).toBeUndefined();
    expect(Object.hasOwn(projected?.pricingHint ?? {}, "secret")).toBe(false);
    expect(Object.hasOwn(projected ?? {}, "injected")).toBe(false);
    for (const raw of [null, { ...summary, listingId: ".." }, { ...summary, version: 0 }, { ...summary, contentHash: "A".repeat(64) }, { ...summary, anchor: { kind: "ipfs", locator: summary.anchor.locator } }, { ...summary, status: "pending" }, { ...summary, seller: { primaryClaim: claim.toUpperCase() } }]) {
      expect(directory.projectSummary(raw)).toBeNull();
    }
  });

  it("counts rejected offers and propagates status, content-type, JSON, and timeout failures", async () => {
    const origin = "http://127.0.0.1:9";
    const page = { listings: [summary, { listingId: "" }], cursor: "12", total: 2 };
    let requested = "";
    const client = directory.createDirectoryClient({
      origin,
      timeoutMs: 1_000,
      fetchImpl: async (input) => {
        requested = String(input);
        return jsonResponse(JSON.stringify(page));
      },
    });
    expect(client.evidenceMode).toBe("public-directory-read");
    const found = await client.search({ query: "Q".repeat(250), limit: 99 });
    expect(found.listings).toHaveLength(1);
    expect(found.rejected).toBe(1);
    expect(found.cursor).toBe("12");
    expect(found.total).toBe(2);
    expect(found.listings[0]?.title).toBe("Weekly report");
    expect(requested.startsWith(`${origin}/api/dacs/listings?`)).toBe(true);
    expect(new URL(requested).searchParams.get("limit")).toBe("50");
    expect(new URL(requested).searchParams.get("q")).toHaveLength(200);

    const badCursor = directory.createDirectoryClient({
      origin,
      fetchImpl: async () => jsonResponse(JSON.stringify({ listings: [], cursor: "next", total: 1.5 })),
    });
    await expect(badCursor.search()).resolves.toMatchObject({ listings: [], rejected: 0, cursor: undefined, total: undefined });

    const malformed = directory.createDirectoryClient({ origin, fetchImpl: async () => jsonResponse('{"listings":"no"}') });
    await expect(malformed.search()).rejects.toMatchObject({ kind: "invalid", message: "directory listings response is malformed" });
    const html = directory.createDirectoryClient({ origin, fetchImpl: async () => jsonResponse("[]", { headers: { "content-type": "text/html" } }) });
    await expect(html.search()).rejects.toMatchObject({ kind: "invalid", message: "upstream did not return JSON" });
    const down = directory.createDirectoryClient({ origin, fetchImpl: async () => jsonResponse("{}", { status: 502 }) });
    await expect(down.search()).rejects.toMatchObject({ kind: "unavailable", status: 502 });
    const broken = directory.createDirectoryClient({ origin, fetchImpl: async () => jsonResponse("{") });
    await expect(broken.search()).rejects.toMatchObject({ kind: "invalid", code: "INVALID-JSON", stage: "parse" });

    let detailCalls = 0;
    const detail = directory.createDirectoryClient({ origin, fetchImpl: async () => { detailCalls += 1; return jsonResponse("[]"); } });
    await expect(detail.getListingDetail({ listingId: "..", version: 1, seller: claim })).rejects.toMatchObject({ kind: "invalid", message: "listing coordinates are malformed" });
    expect(detailCalls).toBe(0);
    await expect(detail.getListingDetail({ listingId: "market-report", version: 1, seller: claim })).rejects.toMatchObject({ kind: "invalid", message: "directory listing detail is malformed" });

    const simulated = directory.createDirectoryClient({
      origin,
      fetchImpl: async () => jsonResponse(JSON.stringify({ listings: [] }), { headers: { "x-dacs-simulation": "fixture" } }),
    });
    await simulated.search();
    expect(simulated.evidenceMode).toBe("simulated-fixture");
    const failedFixture = directory.createDirectoryClient({
      origin,
      fetchImpl: async () => jsonResponse("{}", { status: 503, headers: { "x-dacs-simulation": "fixture" } }),
    });
    await expect(failedFixture.search()).rejects.toMatchObject({ kind: "unavailable", status: 503 });
    expect(failedFixture.evidenceMode).toBe("simulated-fixture");

    const stalled = directory.createDirectoryClient({ origin, timeoutMs: 25, fetchImpl: () => new Promise(() => {}) });
    await expect(stalled.search()).rejects.toMatchObject({ kind: "unavailable", message: "request timed out" });
    expect(stalled.evidenceMode).toBe("public-directory-read");
  });

  it("rejects a hostile fixed-price offer on both protocol checkers", () => {
    const client = clientProtocol.protocolSupport(hostileOffer);
    const seller = sellerProtocol.protocolSupport(hostileOffer);
    expect(client.supported).toBe(false);
    expect(seller.supported).toBe(false);
    expect(client.reasons).toEqual(expect.arrayContaining([
      "pipeline is not negotiate-fixed-price -> commit-payee-bound-agreement -> pay-dem -> deliver-storage-program",
      "deliverable is not a storage-program",
      "pricing is not fixed DEM",
      "price amount is not a positive DEM decimal",
    ]));
    expect(client.reasons.some((reason) => reason.includes("token-gated"))).toBe(true);
    expect(sellerListing.purchaseSupport(hostileOffer).reasons).toEqual(expect.arrayContaining([
      "offering title is not 1 to 200 characters",
      "pricing is not fixed-price",
      "price currency is not DEM",
      "delivery is not public storage-program",
    ]));
    expect(seller.reasons).toEqual(expect.arrayContaining(sellerListing.purchaseSupport(hostileOffer).reasons));
  });

  it("rejects an agreement whose job, price, or payee differs from the approved offer", () => {
    const mismatch = clientProtocol.boundTermsMismatch;
    if (mismatch === undefined) throw new Error("client protocol does not export boundTermsMismatch");
    const buyer = `0x${"b".repeat(64)}`;
    const payee = `0x${"a".repeat(64)}`;
    const listing = { listingId: "TEST-listing", version: 1, contentHash: "d".repeat(64) };
    const operation = {
      terms: {
        buyer: { wallet: buyer },
        seller: { claim: claims.claimForAddress(payee), payee },
        protocol: { jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
        listing,
        rail: "demos-native:DEM",
        price: { amount: "2.5", amountOs: "2500000000" },
      },
    };
    const agreement = {
      jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      listingRef: listing,
      parties: [
        { role: "buyer", primaryClaim: claims.claimForAddress(buyer) },
        { role: "seller", primaryClaim: claims.claimForAddress(payee) },
      ],
      terms: { payoutBindings: [{ railId: "demos-native:DEM", phaseIndex: 2, payeeAddress: payee }], price: { amount: "2.5", currency: "DEM" } },
    };
    expect(mismatch(operation, agreement)).toBeNull();
    expect(mismatch(operation, { ...agreement, jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAW" })).toBe("job");
    expect(mismatch(operation, { ...agreement, terms: { ...agreement.terms, price: { amount: "9", currency: "DEM" } } })).toBe("price");
    expect(mismatch(operation, { ...agreement, terms: { price: { amount: "2.5", currency: "DEM" } } })).toBe("payee");
  });

  it("rejects fixture receipts that are unsigned, retargeted, or not the fixture profile", () => {
    const logicalAddress = "TEST-logical";
    const hash = "ab".repeat(32);
    const signed = signedFixtureReceipt(logicalAddress, hash);
    expect(anchors.verifyFixtureReceipt({ receipt: signed.receipt, logicalAddress, hash, expectedWriter: signed.writer })).toBe("valid");
    const cases: unknown[] = [
      null,
      {},
      [],
      { ...signed.receipt, extra: true },
      { ...signed.receipt, substrate: "demos" },
      { ...signed.receipt, contentHash: "b".repeat(64) },
      { ...signed.receipt, writer: `did:demos:agent:${"d".repeat(64)}` },
      { ...signed.receipt, blockRef: { id: "TEST-block", height: "1" } },
      { ...signed.receipt, evidence: { ...signed.receipt.evidence, value: `${signed.receipt.evidence.value}==` } },
    ];
    for (const receipt of cases) {
      expect(anchors.verifyFixtureReceipt({ receipt, logicalAddress, hash, expectedWriter: signed.writer })).toBe("invalid");
    }
    expect(anchors.verifyFixtureReceipt({ receipt: signed.receipt, logicalAddress, hash, expectedWriter: `did:demos:agent:${"e".repeat(64)}` })).toBe("invalid");
  });

  it("rejects vet receipts that are missing, unestablished, or not final for their substrate", () => {
    const jobId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const party = `did:demos:agent:${"ab".repeat(32)}`;
    const locator = sdk.compositeVerificationAddress(jobId, party);
    const hash = "a".repeat(64);
    const ref = { anchor: { kind: "storage-program" as const, locator }, contentHash: hash };
    const receipt = coreReceipt({ logicalAddress: locator, contentHash: hash });
    const input = { ref, jobId, party };
    expect(sdk.isAnchorReceipt(receipt)).toBe(true);
    expect(admission.vetAnchorReceiptProblem(receipt, input)).toBeNull();
    expect(admission.vetAnchorReceiptProblem(null, input)).toMatch(/no SR-2 receipt/);
    expect(admission.vetAnchorReceiptProblem({}, input)).toMatch(/not a CORE receipt/);
    expect(admission.vetAnchorReceiptProblem({ ...receipt, unexpected: true }, input)).toMatch(/not a CORE receipt/);
    expect(admission.vetAnchorReceiptProblem(receipt, { ...input, ref: { ...ref, anchor: { locator: "TEST-other" } } })).toMatch(/canonical composite address/);
    expect(admission.vetAnchorReceiptProblem({ ...receipt, contentHash: "b".repeat(64) }, input)).toMatch(/another address or hash/);
    expect(admission.vetAnchorReceiptProblem({ ...receipt, observationDisposition: "indeterminate", preservedReceiptHash: hash }, input)).toMatch(/not an established observation/);
    expect(admission.vetAnchorReceiptProblem({ ...receipt, state: "accepted" }, input)).toMatch(/included or finalized/);
    expect(admission.vetAnchorReceiptProblem({ ...receipt, state: "dropped" }, input)).toMatch(/not accepted or later/);
    expect(admission.vetAnchorReceiptProblem({ ...receipt, state: "included" }, { ...input, vetMode: sdk.SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator })).toMatch(/not finalized/);
  });
});
