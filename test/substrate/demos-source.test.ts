import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { logicalToStorageProgramName } from "../../src/canonical/addressing.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import {
  EVIDENCE_CONTRACT_VERSION,
  EVIDENCE_HARD_LIMITS,
  accountIdentityExpect,
  evaluateStateEvidence,
} from "../../src/substrate/evidence/contract.js";
import type { EvidencePolicyLimits, OrdinaryReadExpect, TrustedStart } from "../../src/substrate/evidence/contract.js";
import {
  EVIDENCE_QUESTION_TIMEOUT_MS,
  EVIDENCE_REQUEST_TIMEOUT_MS,
  createDemosSource,
} from "../../src/substrate/evidence/demosSource.js";
import type { NodeReply, OrdinaryQuestion, SourceReading } from "../../src/substrate/evidence/demosSource.js";
import { checkedBlocks } from "../../src/substrate/evidence/state.js";

// The source sets no profile revision yet, so the test supplies one to exercise checks past step 4.
const profile = vi.hoisted(() => ({ revision: "example-revision" as string | null }));
vi.mock("../../src/substrate/evidence/types.js", async (original) => ({
  ...await original<typeof import("../../src/substrate/evidence/types.js")>(),
  get PHASE1_PROFILE_REVISION() { return profile.revision; },
}));

const CHAIN = { genesisHash: "a".repeat(64) } as const;
const ACCOUNT = `0x${"1".repeat(64)}`;
const OTHER_ACCOUNT = `0x${"2".repeat(64)}`;
const LOGICAL = "listing:example:one";
const PROGRAM = logicalToStorageProgramName(LOGICAL);
const NATIVE = `stor-${"a".repeat(40)}`;
const OTHER_NATIVE = `stor-${"b".repeat(40)}`;
const LOOKUP = {
  verdict: "unknown",
  reason: "evidence-unavailable",
  visibility: "unknown",
  effects: ["retain-evidence", "reobserve-readonly"],
} as const;
const RETAIN_INVALID = {
  verdict: "invalid",
  reason: "evidence-contradictory",
  visibility: "unknown",
  effects: ["retain-evidence"],
} as const;
const NONE_INVALID = (reason: string) => ({
  verdict: "invalid",
  reason,
  visibility: "unknown",
  effects: ["none"],
});

const defaultLimits = (overrides: Partial<EvidencePolicyLimits> = {}): EvidencePolicyLimits => ({
  maxPacketBytes: EVIDENCE_HARD_LIMITS.maxInputBytes,
  maxHistoryBlocks: EVIDENCE_HARD_LIMITS.maxHistoryBlocks,
  maxRosterTransitions: EVIDENCE_HARD_LIMITS.maxRosterTransitions,
  maxSelectedKeys: EVIDENCE_HARD_LIMITS.maxSelectedKeys,
  freshness: { maxAgeMs: 60_000, maxFutureSkewMs: 5_000 },
  ...overrides,
});

const listingExpect = (overrides: Partial<OrdinaryReadExpect> = {}): OrdinaryReadExpect => ({
  contractVersion: EVIDENCE_CONTRACT_VERSION,
  profileRevision: profile.revision ?? "",
  chain: { ...CHAIN },
  purpose: "read listing",
  mode: "ordinary-read",
  kind: "listing",
  logicalAddress: LOGICAL,
  nativeAddress: NATIVE,
  expectedOwner: ACCOUNT,
  expectedProgramName: PROGRAM,
  selectedKeys: [NATIVE],
  requireInlineValue: true,
  requirePublicVisibility: true,
  ...overrides,
});

const headerSample = (number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  hash: number.toString(16).padStart(64, "0"),
  contentBytes: `{"number":${number}}`,
  round: 1,
  signedMessage: `demos-precommit:${number}:1:${number.toString(16).padStart(64, "0")}`,
  signatures: {},
  ...extra,
});

const validatorSample = (index: number): Record<string, unknown> => ({
  identity: index.toString(16).padStart(64, "0"),
  stake: "100",
  status: "active",
  validAt: 0,
});

const proofReplyJson = (storageAddresses: string[] = [NATIVE]): string =>
  JSON.stringify({
    result: 200,
    response: { asOfBlock: 10, proofs: storageAddresses.map((storageAddress) => ({ storageAddress })) },
  });

const recordReplyJson = (storageAddress = NATIVE): string =>
  JSON.stringify({ success: true, storageAddress, value: { title: "sample" } });

const headReplyJson = (): string =>
  JSON.stringify({ result: 200, response: { height: 100, hash: "c".repeat(64) } });

const segmentReplyJson = (from: number, to: number, head: number, headers?: unknown[]): string =>
  JSON.stringify({
    result: 200,
    response: {
      from,
      to,
      head,
      headers: headers ?? Array.from({ length: to - from + 1 }, (_, i) => headerSample(from + i)),
    },
  });

const validatorReplyJson = (blockNumber: number, validators?: unknown[]): string =>
  JSON.stringify({
    result: 200,
    response: {
      blockNumber,
      effectiveFrom: blockNumber + 1,
      setHash: "d".repeat(64),
      validators: validators ?? [validatorSample(1)],
    },
  });

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
  headers: IncomingMessage["headers"];
}

interface LocalServer {
  url: string;
  origin: string;
  requests: CapturedRequest[];
  connections: () => number;
  close(): Promise<void>;
}

const openServers: LocalServer[] = [];

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string, index: number) => void,
): Promise<LocalServer> {
  const requests: CapturedRequest[] = [];
  let connectionCount = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const index = requests.length;
      requests.push({ method: req.method ?? "", url: req.url ?? "", body, headers: req.headers });
      handler(req, res, body, index);
    });
  });
  server.on("connection", () => { connectionCount += 1; });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const entry: LocalServer = {
    url: origin,
    origin,
    requests,
    connections: () => connectionCount,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
  openServers.push(entry);
  return entry;
}

function sendJson(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

function padJsonToBytes(prefixObj: Record<string, unknown>, targetBytes: number): string {
  const base = JSON.stringify({ ...prefixObj, pad: "" });
  const needed = targetBytes - Buffer.byteLength(base, "utf8");
  if (needed < 0) throw new Error(`base already ${Buffer.byteLength(base, "utf8")} > ${targetBytes}`);
  return JSON.stringify({ ...prefixObj, pad: "x".repeat(needed) });
}

function nestedObject(inner: unknown, levels: number): unknown {
  let current = inner;
  for (let i = 0; i < levels; i += 1) current = { a: current };
  return current;
}

function expectIncomplete(reading: SourceReading): Extract<SourceReading, { complete: false }> {
  expect(reading.complete).toBe(false);
  return reading as Extract<SourceReading, { complete: false }>;
}

afterEach(async () => {
  profile.revision = "example-revision";
  vi.restoreAllMocks();
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
});

describe("demosSource", () => {
  it("refuses a question the contract refuses before any request leaves", async () => {
    const server = await startServer((_req, res) => sendJson(res, 200, headReplyJson()));
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });
    const validIdentity = accountIdentityExpect({ account: ACCOUNT, chain: CHAIN, purpose: "read identity" });

    const cases: unknown[] = [
      { ask: "state", expect: { ...validIdentity, selectedKeys: [ACCOUNT, OTHER_ACCOUNT] } },
      { ask: "state", expect: { ...validIdentity, nativeAddress: NATIVE } },
      { ask: "state", expect: { ...validIdentity, requireInlineValue: false } },
      { ask: "state", expect: { ...listingExpect(), mode: "write-receipt" } },
      { ask: "getStorageProof" },
    ];

    for (const question of cases) {
      const reading = expectIncomplete(await source.fetch(question as OrdinaryQuestion));
      expect(reading.decision).toEqual(NONE_INVALID("scope-invalid"));
      expect(reading.replies).toEqual([]);
    }
    expect(server.connections()).toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("refuses a question with a wrong form before any request leaves", async () => {
    const server = await startServer((_req, res) => sendJson(res, 200, headReplyJson()));
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });
    const narrowSource = createDemosSource({ node: server.url, limits: defaultLimits({ maxHistoryBlocks: 5 }) });

    const cases: Array<[ReturnType<typeof createDemosSource>, unknown, Record<string, unknown>]> = [
      [source, null, NONE_INVALID("scope-invalid")],
      [source, { ask: "peers" }, NONE_INVALID("scope-invalid")],
      [source, { ask: "state", expect: listingExpect({ kind: "unknown-kind" }) }, { verdict: "unsupported", reason: "unsupported-kind", visibility: "unknown", effects: ["none"] }],
      [source, { ask: "state", expect: listingExpect({ profileRevision: "other-profile" }) }, { verdict: "unsupported", reason: "unsupported-profile", visibility: "unknown", effects: ["none"] }],
      [source, { ask: "state", expect: listingExpect({ nativeAddress: "stor-bad" }) }, NONE_INVALID("address-invalid")],
      [source, { ask: "state", expect: listingExpect({ nativeAddress: undefined }) }, NONE_INVALID("address-invalid")],
      [source, { ask: "state", expect: listingExpect({ selectedKeys: [] }) }, NONE_INVALID("input-malformed")],
      [source, { ask: "blocks", from: -1, count: 1 }, NONE_INVALID("input-malformed")],
      [source, { ask: "blocks", from: 1.5, count: 1 }, NONE_INVALID("input-malformed")],
      [source, { ask: "blocks", from: 0, count: 1.5 }, NONE_INVALID("input-malformed")],
      [source, { ask: "blocks", from: Number.MAX_SAFE_INTEGER, count: 2 }, NONE_INVALID("input-malformed")],
      [source, { ask: "blocks", from: 0, count: 0 }, NONE_INVALID("history-too-long")],
      [source, { ask: "blocks", from: 0, count: 257 }, NONE_INVALID("history-too-long")],
      [narrowSource, { ask: "blocks", from: 0, count: 6 }, NONE_INVALID("history-too-long")],
      [source, { ask: "validators", height: 0 }, NONE_INVALID("input-malformed")],
      [source, { ask: "validators", height: -1 }, NONE_INVALID("input-malformed")],
      [source, { ask: "validators", height: 1.5 }, NONE_INVALID("input-malformed")],
    ];

    for (const [reader, question, expected] of cases) {
      const reading = expectIncomplete(await reader.fetch(question as OrdinaryQuestion));
      expect(reading.decision).toEqual(expected);
      expect(reading.replies).toEqual([]);
    }

    profile.revision = null;
    const unsetProfile = expectIncomplete(await source.fetch({ ask: "state", expect: listingExpect({ profileRevision: "" }) }));
    expect(unsetProfile.decision).toEqual({
      verdict: "unsupported",
      reason: "unsupported-profile",
      visibility: "unknown",
      effects: ["none"],
    });
    expect(unsetProfile.replies).toEqual([]);

    expect(server.connections()).toBe(0);
    expect(() => createDemosSource({ node: "not-a-url", limits: defaultLimits() })).toThrow(TypeError);
    expect(() => createDemosSource({ node: "file:///tmp/x", limits: defaultLimits() })).toThrow(TypeError);
  });

  it("asks getValidatorSet for the block before the height that names the hash", async () => {
    const server = await startServer((_req, res, body) => {
      const parsed = JSON.parse(body) as { params: Array<{ data: { blockNumber: number } }> };
      sendJson(res, 200, validatorReplyJson(parsed.params[0]!.data.blockNumber));
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    const r7 = await source.fetch({ ask: "validators", height: 7 });
    const r1 = await source.fetch({ ask: "validators", height: 1 });

    expect(r7.complete).toBe(true);
    expect(r1.complete).toBe(true);
    expect(server.requests.map((r) => JSON.parse(r.body))).toEqual([
      { method: "nodeCall", params: [{ message: "getValidatorSet", data: { blockNumber: 6 } }] },
      { method: "nodeCall", params: [{ message: "getValidatorSet", data: { blockNumber: 0 } }] },
    ]);
    expect(r7.replies).toHaveLength(1);
    expect(JSON.parse(Buffer.from(r7.replies[0]!.bytes).toString("utf8")).response.setHash).toBe("d".repeat(64));
  });

  it("sends exactly the listed requests in order", async () => {
    const server = await startServer((req, res, body) => {
      if (req.method === "GET") return sendJson(res, 200, recordReplyJson());
      const call = (JSON.parse(body) as { params: Array<{ message: string }> }).params[0]!;
      if (call.message === "getFinalizedHead") return sendJson(res, 200, headReplyJson());
      if (call.message === "getBlockSegment") return sendJson(res, 200, segmentReplyJson(10, 14, 14));
      if (call.message === "getValidatorSet") return sendJson(res, 200, validatorReplyJson(10));
      return sendJson(res, 200, proofReplyJson());
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    expect((await source.fetch({ ask: "finalized-head" })).complete).toBe(true);
    expect((await source.fetch({ ask: "blocks", from: 10, count: 5 })).complete).toBe(true);
    expect((await source.fetch({ ask: "validators", height: 11 })).complete).toBe(true);
    expect((await source.fetch({ ask: "state", expect: listingExpect({ requireInlineValue: true }) })).complete).toBe(true);
    expect((await source.fetch({ ask: "state", expect: listingExpect({ requireInlineValue: false }) })).complete).toBe(true);

    expect(server.requests.map((r) => ({ method: r.method, url: r.url, body: r.body }))).toEqual([
      { method: "POST", url: "/", body: JSON.stringify({ method: "nodeCall", params: [{ message: "getFinalizedHead" }] }) },
      { method: "POST", url: "/", body: JSON.stringify({ method: "nodeCall", params: [{ message: "getBlockSegment", data: { from: 10, to: 14 } }] }) },
      { method: "POST", url: "/", body: JSON.stringify({ method: "nodeCall", params: [{ message: "getValidatorSet", data: { blockNumber: 10 } }] }) },
      { method: "POST", url: "/", body: JSON.stringify({ method: "nodeCall", params: [{ message: "getStorageProof", data: { storageAddresses: [NATIVE] } }] }) },
      { method: "GET", url: `/storage-program/${encodeURIComponent(NATIVE)}`, body: "" },
      { method: "POST", url: "/", body: JSON.stringify({ method: "nodeCall", params: [{ message: "getStorageProof", data: { storageAddresses: [NATIVE] } }] }) },
    ]);
  });

  it("reads the longest allowed history in one segment and stops at the byte limit", async () => {
    let oversize = false;
    let socketClosed = false;
    const server = await startServer((_req, res) => {
      if (!oversize) return sendJson(res, 200, segmentReplyJson(100, 355, 355));
      res.on("close", () => { socketClosed = true; });
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = Buffer.alloc(64 * 1024, "x");
      for (let i = 0; i < 18; i += 1) res.write(chunk);
      res.end();
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    const ok = await source.fetch({ ask: "blocks", from: 100, count: 256 });
    expect(ok.complete).toBe(true);
    expect(ok.replies).toHaveLength(1);
    expect(JSON.parse(server.requests[0]!.body)).toEqual({
      method: "nodeCall",
      params: [{ message: "getBlockSegment", data: { from: 100, to: 355 } }],
    });
    if (ok.complete) expect(ok.reachedTip).toBe(true);

    oversize = true;
    const tooBig = expectIncomplete(await source.fetch({ ask: "blocks", from: 100, count: 256 }));
    expect(tooBig.decision).toEqual({
      verdict: "unknown",
      reason: "input-too-large",
      visibility: "unknown",
      effects: ["retain-evidence", "reobserve-readonly"],
    });
    expect(tooBig.replies).toEqual([]);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(socketClosed).toBe(true);
  });

  it("ends the question at the first unreadable reply and asks nothing again", async () => {
    let mode: { status: number; body: string; contentType?: string; destroy?: boolean } = { status: 200, body: "{" };
    const server = await startServer((_req, res) => {
      if (mode.destroy) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"result":200');
        res.destroy();
        return;
      }
      res.writeHead(mode.status, { "content-type": mode.contentType ?? "application/json" });
      res.end(mode.body);
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    const cases: Array<[typeof mode, boolean]> = [
      [{ status: 200, body: "{broken" }, true],
      [{ status: 200, body: '{"result":200,"result":200,"response":{}}' }, true],
      [{ status: 200, body: '{"result":503,"response":{}}' }, true],
      [{ status: 503, body: '{"error":"busy"}' }, true],
      [{ status: 429, body: '{"error":"slow down"}' }, true],
      [{ status: 200, body: "plain text", contentType: "text/plain" }, true],
      [{ status: 200, body: "null" }, true],
      [{ status: 200, body: "" }, true],
      [{ status: 200, body: "", destroy: true }, false],
    ];

    for (const [nextMode, keepsReply] of cases) {
      mode = nextMode;
      const before = server.requests.length;
      const reading = expectIncomplete(await source.fetch({ ask: "state", expect: listingExpect() }));
      expect(reading.decision).toEqual(LOOKUP);
      expect(server.requests.length - before).toBe(1);
      expect(reading.replies).toHaveLength(keepsReply ? 1 : 0);
    }
  });

  it("ends the question when the node says that the request went to the wrong server", async () => {
    const proofServer = await startServer((_req, res) => sendJson(res, 421, proofReplyJson()));
    const proofSource = createDemosSource({ node: proofServer.url, limits: defaultLimits() });
    const onProof = expectIncomplete(await proofSource.fetch({ ask: "state", expect: listingExpect() }));
    expect(onProof.decision).toEqual(LOOKUP);
    expect(proofServer.requests.filter((r) => r.method === "POST").length).toBeLessThanOrEqual(2);
    expect(proofServer.requests.filter((r) => r.method === "GET")).toHaveLength(0);

    const recordServer = await startServer((req, res) => {
      if (req.method === "POST") return sendJson(res, 200, proofReplyJson());
      return sendJson(res, 421, recordReplyJson());
    });
    const recordSource = createDemosSource({ node: recordServer.url, limits: defaultLimits() });
    const onRecord = expectIncomplete(await recordSource.fetch({ ask: "state", expect: listingExpect() }));
    expect(onRecord.decision).toEqual(LOOKUP);
    expect(recordServer.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(recordServer.requests.filter((r) => r.method === "GET").length).toBeLessThanOrEqual(2);
  });

  it("ends the question when a reply is about something else and keeps both replies", async () => {
    let nextBody = proofReplyJson();
    let recordBody = recordReplyJson(OTHER_NATIVE);
    const server = await startServer((req, res) => {
      if (req.method === "GET") return sendJson(res, 200, recordBody);
      sendJson(res, 200, nextBody);
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    // Record of another address: both replies kept.
    nextBody = proofReplyJson();
    recordBody = recordReplyJson(OTHER_NATIVE);
    const wrongRecord = expectIncomplete(await source.fetch({ ask: "state", expect: listingExpect() }));
    expect(wrongRecord.decision).toEqual(RETAIN_INVALID);
    expect(wrongRecord.replies).toHaveLength(2);

    // Proof mismatches: stop after first reply.
    for (const body of [proofReplyJson([OTHER_NATIVE]), proofReplyJson([]), proofReplyJson([NATIVE, OTHER_NATIVE])]) {
      const before = server.requests.length;
      nextBody = body;
      const reading = expectIncomplete(await source.fetch({ ask: "state", expect: listingExpect() }));
      expect(reading.decision).toEqual(RETAIN_INVALID);
      expect(reading.replies).toHaveLength(1);
      expect(server.requests.length - before).toBe(1);
    }

    // Block segment mismatches.
    const badSegments = [
      segmentReplyJson(9, 11, 20),
      segmentReplyJson(10, 13, 20),
      segmentReplyJson(10, 12, 11),
      segmentReplyJson(10, 12, 20, [headerSample(10), headerSample(11)]),
      segmentReplyJson(10, 12, 20, [headerSample(10), headerSample(12), headerSample(11)]),
    ];
    for (const body of badSegments) {
      nextBody = body;
      const reading = expectIncomplete(await source.fetch({ ask: "blocks", from: 10, count: 3 }));
      expect(reading.decision).toEqual(RETAIN_INVALID);
      expect(reading.replies).toHaveLength(1);
    }

    // Validator set mismatches.
    const badValidators = [
      validatorReplyJson(5),
      validatorReplyJson(6, Array.from({ length: 257 }, (_, i) => validatorSample(i))),
    ];
    for (const body of badValidators) {
      nextBody = body;
      const reading = expectIncomplete(await source.fetch({ ask: "validators", height: 7 }));
      expect(reading.decision).toEqual(RETAIN_INVALID);
      expect(reading.replies).toHaveLength(1);
    }
  });

  it("refuses a reply over the byte limit without reading it as an answer", async () => {
    let target = EVIDENCE_HARD_LIMITS.maxInputBytes;
    const server = await startServer((_req, res) => {
      sendJson(res, 200, padJsonToBytes({ result: 200, response: { height: 1 } }, target));
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    const exact = await source.fetch({ ask: "finalized-head" });
    expect(exact.complete).toBe(true);
    expect(exact.replies[0]!.bytes.byteLength).toBe(EVIDENCE_HARD_LIMITS.maxInputBytes);

    target = EVIDENCE_HARD_LIMITS.maxInputBytes + 1;
    const over = expectIncomplete(await source.fetch({ ask: "finalized-head" }));
    expect(over.decision).toEqual(NONE_INVALID("input-too-large"));
    expect(over.replies).toEqual([]);
  });

  it("stops reading an endless reply at the byte limit", async () => {
    let closed = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.on("close", () => {
        closed = true;
        if (timer !== undefined) clearInterval(timer);
      });
      timer = setInterval(() => {
        if (!res.destroyed) res.write("0123456789abcdef".repeat(1024));
      }, 2);
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits({ maxPacketBytes: 4096 }) });

    const reading = expectIncomplete(await source.fetch({ ask: "finalized-head" }));
    expect(reading.decision).toEqual(NONE_INVALID("input-too-large"));
    expect(reading.replies).toEqual([]);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(closed).toBe(true);
  });

  it("counts all replies of one question against one byte limit", async () => {
    const server = await startServer((req, res) => {
      if (req.method === "POST") {
        return sendJson(res, 200, padJsonToBytes({
          result: 200,
          response: { proofs: [{ storageAddress: NATIVE }] },
        }, 400));
      }
      sendJson(res, 200, padJsonToBytes({ success: true, storageAddress: NATIVE }, 400));
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits({ maxPacketBytes: 700 }) });

    const reading = expectIncomplete(await source.fetch({ ask: "state", expect: listingExpect() }));
    expect(reading.decision).toEqual(NONE_INVALID("input-too-large"));
    expect(reading.replies).toHaveLength(1);
    expect(reading.replies[0]!.bytes.byteLength).toBe(400);
  });

  it("refuses a reply that is nested too deep or has too many members", async () => {
    let body = "";
    const server = await startServer((_req, res) => sendJson(res, 200, body));
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    // Envelope object is level 1; nestedObject(1, 31) adds 31 levels to reach 32 total.
    body = JSON.stringify({ result: 200, response: nestedObject(1, 31) });
    expect((await source.fetch({ ask: "finalized-head" })).complete).toBe(true);

    body = JSON.stringify({ result: 200, response: nestedObject(1, 32) });
    const tooDeep = expectIncomplete(await source.fetch({ ask: "finalized-head" }));
    expect(tooDeep.decision).toEqual(NONE_INVALID("input-too-large"));
    expect(tooDeep.replies).toHaveLength(1);

    body = JSON.stringify({ result: 200, response: { items: Array.from({ length: 1024 }, (_, i) => i) } });
    expect((await source.fetch({ ask: "finalized-head" })).complete).toBe(true);

    body = JSON.stringify({ result: 200, response: { items: Array.from({ length: 1025 }, (_, i) => i) } });
    const tooWideList = expectIncomplete(await source.fetch({ ask: "finalized-head" }));
    expect(tooWideList.decision).toEqual(NONE_INVALID("input-too-large"));
    expect(tooWideList.replies).toHaveLength(1);

    const obj1024 = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [`k${i}`, i]));
    body = JSON.stringify({ result: 200, response: obj1024 });
    expect((await source.fetch({ ask: "finalized-head" })).complete).toBe(true);

    const obj1025 = Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`k${i}`, i]));
    body = JSON.stringify({ result: 200, response: obj1025 });
    const tooWideObj = expectIncomplete(await source.fetch({ ask: "finalized-head" }));
    expect(tooWideObj.decision).toEqual(NONE_INVALID("input-too-large"));
    expect(tooWideObj.replies).toHaveLength(1);
  });

  it("ends at each time limit and sends nothing afterwards", async () => {
    const requestedTimeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      requestedTimeouts.push(ms);
      return realTimeout(Math.max(1, Math.round(ms / 100)));
    });

    // Silent server: hits request timeout (150ms scaled from 15,000ms).
    const silent = await startServer(() => { /* hold open */ });
    const silentSource = createDemosSource({ node: silent.url, limits: defaultLimits() });
    const rSilent = expectIncomplete(await silentSource.fetch({ ask: "state", expect: listingExpect() }));
    expect(rSilent.decision).toEqual(LOOKUP);
    expect(silent.requests).toHaveLength(1);
    expect(requestedTimeouts).toContain(EVIDENCE_QUESTION_TIMEOUT_MS);
    expect(requestedTimeouts).toContain(EVIDENCE_REQUEST_TIMEOUT_MS);

    // Slow first reply exceeding scaled question timeout (100ms) while request timeout stays longer (250ms).
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (ms === EVIDENCE_QUESTION_TIMEOUT_MS) return realTimeout(80);
      return realTimeout(250);
    });
    const slow = await startServer((req, res) => {
      if (req.method === "POST") {
        setTimeout(() => {
          if (!res.destroyed) sendJson(res, 200, proofReplyJson());
        }, 120);
      } else {
        sendJson(res, 200, recordReplyJson());
      }
    });
    const slowSource = createDemosSource({ node: slow.url, limits: defaultLimits() });
    const rSlow = expectIncomplete(await slowSource.fetch({ ask: "state", expect: listingExpect() }));
    expect(rSlow.decision).toEqual(LOOKUP);
    expect(slow.requests).toHaveLength(1);
  });

  it("ends with the reason of the caller who stops it", async () => {
    const controller = new AbortController();
    const stopReason = new Error("caller stopped");
    const server = await startServer((req, res) => {
      if (req.method === "POST") return sendJson(res, 200, proofReplyJson());
      controller.abort(stopReason);
      setTimeout(() => {
        if (!res.destroyed) sendJson(res, 200, recordReplyJson());
      }, 100);
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    await expect(source.fetch({ ask: "state", expect: listingExpect() }, { signal: controller.signal }))
      .rejects.toBe(stopReason);

    const already = new AbortController();
    const alreadyReason = new Error("already stopped");
    already.abort(alreadyReason);
    await expect(source.fetch({ ask: "state", expect: listingExpect() }, { signal: already.signal }))
      .rejects.toBe(alreadyReason);

    expect(server.requests).toHaveLength(2);
  });

  it("never follows a redirect to another node", async () => {
    const second = await startServer((_req, res) => sendJson(res, 200, headReplyJson()));
    const first = await startServer((_req, res) => {
      res.writeHead(307, { location: `${second.url}/target` });
      res.end();
    });
    const source = createDemosSource({ node: first.url, limits: defaultLimits() });

    const reading = expectIncomplete(await source.fetch({ ask: "finalized-head" }));
    expect(reading.decision).toEqual(LOOKUP);
    expect(reading.replies).toEqual([]);
    expect(second.connections()).toBe(0);
  });

  it("hands on the exact bytes with their request and node", async () => {
    const raw = '{  "result" : 200 ,  "response" : { "height" : 42 }  }\n';
    const server = await startServer((_req, res) => sendJson(res, 200, raw));
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    const reading = await source.fetch({ ask: "finalized-head" });
    expect(reading.complete).toBe(true);
    const reply: NodeReply = reading.replies[0]!;
    expect(Buffer.from(reply.bytes).toString("utf8")).toBe(raw);
    expect(reply.node).toBe(server.origin);
    expect(reply.request).toBe(JSON.stringify({ method: "nodeCall", params: [{ message: "getFinalizedHead" }] }));
    expect(reply.httpStatus).toBe(200);
    if (reading.complete) {
      expect(reading.packet.byteLength).toBe(Buffer.byteLength(raw, "utf8"));
      expect(Object.isFrozen(reading)).toBe(true);
      expect(Object.isFrozen(reply)).toBe(true);
      expect(Object.isFrozen(reply.bytes)).toBe(false);
    }
  });

  it("uses the whole configured address and hands on only its origin", async () => {
    const server = await startServer((req, res) => {
      if (req.method === "POST") return sendJson(res, 200, proofReplyJson());
      sendJson(res, 200, recordReplyJson());
    });
    const privatePath = "/private/tenant";
    const privateQuery = "accessKey=secret-value";
    const source = createDemosSource({
      node: `${server.url}${privatePath}/?${privateQuery}`,
      limits: defaultLimits(),
    });

    const reading = await source.fetch({ ask: "state", expect: listingExpect() });
    expect(reading.complete).toBe(true);
    expect(server.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `POST ${privatePath}/?${privateQuery}`,
      `GET ${privatePath}/storage-program/${encodeURIComponent(NATIVE)}?${privateQuery}`,
    ]);
    for (const reply of reading.replies) {
      expect(reply.node).toBe(server.origin);
      expect(reply.request).not.toContain(privatePath);
      expect(reply.request).not.toContain("secret-value");
    }
  });

  it("hands on nothing that counts as evidence by itself", async () => {
    const server = await startServer((req, res, body) => {
      if (req.method === "GET") return sendJson(res, 200, recordReplyJson());
      const call = (JSON.parse(body) as { params: Array<{ message: string }> }).params[0]!;
      if (call.message === "getFinalizedHead") return sendJson(res, 200, headReplyJson());
      if (call.message === "getBlockSegment") return sendJson(res, 200, segmentReplyJson(1, 2, 2));
      if (call.message === "getValidatorSet") return sendJson(res, 200, validatorReplyJson(1));
      return sendJson(res, 200, proofReplyJson());
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });
    const limits = defaultLimits();
    const expectListing = listingExpect();

    const readings = await Promise.all([
      source.fetch({ ask: "finalized-head" }),
      source.fetch({ ask: "state", expect: expectListing }),
      source.fetch({ ask: "blocks", from: 1, count: 2 }),
      source.fetch({ ask: "validators", height: 2 }),
    ]);

    for (const reading of readings) {
      expect(reading.complete).toBe(true);
      if (!reading.complete) continue;
      expect(reading.packet.point).toBeUndefined();
      expect(reading.packet.validators).toBeUndefined();
      expect(evaluateStateEvidence({ expect: expectListing, packet: reading.packet, limits })).toEqual({
        verdict: "unknown",
        reason: "evidence-unavailable",
        visibility: "unknown",
        effects: ["retain-evidence", "reobserve-readonly"],
      });
    }
  });

  it("asks for no identity record while the proof request is not known", async () => {
    const server = await startServer((_req, res) => sendJson(res, 200, headReplyJson()));
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });
    const expectIdentity = accountIdentityExpect({ account: ACCOUNT, chain: CHAIN, purpose: "read identity" });

    const reading = expectIncomplete(await source.fetch({ ask: "state", expect: expectIdentity }));
    expect(reading.decision).toEqual({
      verdict: "unsupported",
      reason: "unsupported-capability",
      visibility: "unknown",
      effects: ["none"],
    });
    expect(reading.replies).toEqual([]);
    expect(server.connections()).toBe(0);
  });

  it("sets reachedTip only when to equals head and refuses missing history fields", async () => {
    let body = "";
    const server = await startServer((_req, res) => sendJson(res, 200, body));
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    body = segmentReplyJson(10, 12, 12);
    const atTip = await source.fetch({ ask: "blocks", from: 10, count: 5 });
    expect(atTip.complete).toBe(true);
    if (atTip.complete) expect(atTip.reachedTip).toBe(true);

    body = segmentReplyJson(10, 11, 20);
    const cutShort = await source.fetch({ ask: "blocks", from: 10, count: 5 });
    expect(cutShort.complete).toBe(true);
    if (cutShort.complete) expect(cutShort.reachedTip).toBe(false);

    body = segmentReplyJson(10, 14, 20);
    const belowHead = await source.fetch({ ask: "blocks", from: 10, count: 5 });
    expect(belowHead.complete).toBe(true);
    if (belowHead.complete) expect(belowHead.reachedTip).toBe(false);

    const malformedBodies = [
      JSON.stringify({ result: 200, response: { from: 10, to: 10, headers: [headerSample(10)] } }),
      segmentReplyJson(10, 10, 10, [{ ...headerSample(10), contentBytes: undefined }]),
      segmentReplyJson(10, 10, 10, [{ ...headerSample(10), signedMessage: 123 }]),
      segmentReplyJson(10, 10, 10, [{ ...headerSample(10), signatures: "not-a-list" }]),
      segmentReplyJson(10, 10, 10, [{ ...headerSample(10), signatures: [] }]),
      segmentReplyJson(10, 10, 10, [{ ...headerSample(10), signatures: null }]),
      segmentReplyJson(10, 10, 10, [{ ...headerSample(10), signatures: { [ACCOUNT]: 123 } }]),
    ];
    for (const malformed of malformedBodies) {
      body = malformed;
      const reading = expectIncomplete(await source.fetch({ ask: "blocks", from: 10, count: 1 }));
      expect(reading.decision).toEqual(LOOKUP);
      expect(reading.replies).toHaveLength(1);
    }
  });

  it("reads a node-form signatures object and passes the headers through checkedBlocks", async () => {
    const vectorFile = await import("../../packages/dacs-seller/test/vectors/revocation-proof-node.json", {
      with: { type: "json" },
    });
    const vector = vectorFile.default.vectors["membership-sibling"];
    const parentHeader = {
      ...vector.reply.anchorParent,
      round: null,
      signedMessage: null,
      signatures: {},
    };
    const anchorHeader = vector.reply.anchor;
    const server = await startServer((_req, res) => {
      sendJson(res, 200, segmentReplyJson(1200, 1201, 1201, [parentHeader, anchorHeader]));
    });
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    const reading = await source.fetch({ ask: "blocks", from: 1200, count: 2 });
    expect(reading.complete).toBe(true);
    if (!reading.complete) return;
    expect(reading.reachedTip).toBe(true);

    const decoded = JSON.parse(Buffer.from(reading.replies[0]!.bytes).toString("utf8")) as {
      response: { headers: unknown[] };
    };
    const trust: TrustedStart = {
      chain: { genesisHash: sha256Hex("revocation-proof-vector") },
      checkpoint: { height: vector.pin.checkpoint.height, hash: vector.pin.checkpoint.blockHash },
      signing: { shardSize: vector.pin.rules.shardSize, commitLock: vector.pin.rules.commitLock },
    };
    const checked = await checkedBlocks(
      { blocks: decoded.response.headers as never, validatorLists: [vector.pin.trusted.validators] },
      trust,
    );
    expect(Array.isArray(checked)).toBe(true);
    if (!Array.isArray(checked)) return;
    expect(checked.map((b) => ({ number: b.number, hash: b.hash }))).toEqual([
      { number: parentHeader.number, hash: parentHeader.hash },
      { number: anchorHeader.number, hash: anchorHeader.hash },
    ]);
  });

  it("treats node busy, unsynced, above-head, pruned and unrecoverable replies as evidence unavailable without repeating", async () => {
    let status = 503;
    let body = '{"error":"busy"}';
    const server = await startServer((_req, res) => sendJson(res, status, body));
    const source = createDemosSource({ node: server.url, limits: defaultLimits() });

    const blockCases: Array<[number, string]> = [
      [503, segmentReplyJson(10, 11, 11)],
      [503, '{"error":"busy"}'],
      [503, '{"error":"node_not_synced"}'],
      [404, '{"error":"not_found"}'],
      [200, segmentReplyJson(10, 9, 9)],
      [500, '{"error":"content_unrecoverable"}'],
      [400, '{"error":"invalid_range"}'],
      [400, '{"error":"range_too_large"}'],
    ];
    for (const [nextStatus, nextBody] of blockCases) {
      status = nextStatus;
      body = nextBody;
      const before = server.requests.length;
      const reading = expectIncomplete(await source.fetch({ ask: "blocks", from: 10, count: 2 }));
      expect(reading.decision).toEqual(LOOKUP);
      expect(reading.replies).toHaveLength(1);
      expect(server.requests.length - before).toBe(1);
    }

    const validatorCases: Array<[number, string]> = [
      [503, validatorReplyJson(9)],
      [503, '{"error":"node_not_synced"}'],
      [404, '{"error":"not_found"}'],
      [410, '{"error":"history_unavailable"}'],
      [400, '{"error":"invalid_block"}'],
    ];
    for (const [nextStatus, nextBody] of validatorCases) {
      status = nextStatus;
      body = nextBody;
      const before = server.requests.length;
      const reading = expectIncomplete(await source.fetch({ ask: "validators", height: 10 }));
      expect(reading.decision).toEqual(LOOKUP);
      expect(reading.replies).toHaveLength(1);
      expect(server.requests.length - before).toBe(1);
    }
  });
});
