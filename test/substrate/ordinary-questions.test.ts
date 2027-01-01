import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { logicalToStorageProgramName } from "../../src/canonical/addressing.js";
import {
  EVIDENCE_HARD_LIMITS, PHASE1_PROFILE_REVISION, evaluateStateEvidence, type OrdinaryReadExpect,
} from "../../src/substrate/evidence/contract.js";
import { createDemosSource, type OrdinaryQuestion } from "../../src/substrate/evidence/demosSource.js";

const limits = { ...EVIDENCE_HARD_LIMITS, maxPacketBytes: 1_048_576, freshness: { maxAgeMs: 1000, maxFutureSkewMs: 0 } };
const address = "stor-" + "a".repeat(40);
const logicalAddress = "listing:example:one";
const listing: OrdinaryReadExpect = {
  contractVersion: "1", profileRevision: PHASE1_PROFILE_REVISION, chain: { genesisHash: "a".repeat(64) },
  purpose: "read listing", mode: "ordinary-read", kind: "listing", expectedOwner: "0x" + "1".repeat(64),
  logicalAddress, nativeAddress: address, expectedProgramName: logicalToStorageProgramName(logicalAddress),
  selectedKeys: [address], requireInlineValue: true, requirePublicVisibility: true,
};
const state = { ask: "state", expect: listing } as const;

it("refuses retired enrollment questions before connecting, including a ticket with no saved answer", async () => {
  let connections = 0;
  const server = createServer((_, res) => res.writeHead(500).end());
  server.on("connection", () => { connections++; });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const bound = server.address();
    if (!bound || typeof bound === "string") throw new Error("expected a local port");
    const source = createDemosSource({ node: `http://127.0.0.1:${bound.port}`, limits });
    const ticket = {
      ...listing, mode: "enrollment-once", kind: "enrollment", jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      ticketId: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
    };
    const refusal = (verdict: string, reason: string) => ({
      complete: false, replies: [], decision: { verdict, reason, visibility: "unknown", effects: ["none"] },
    });
    for (const question of [ticket, { ask: "enrollment" }, { ask: "getParticipantEnrollmentProof" },
      { ...state, expect: { ...listing, mode: ticket.mode } }]) {
      expect(await source.fetch(question as OrdinaryQuestion)).toEqual(refusal("invalid", "scope-invalid"));
    }
    // The joined contract rejects a retired kind before inspecting its mode or any missing reply.
    for (const question of [ticket, { ...listing, kind: ticket.kind }]) {
      const expected = refusal("unsupported", "unsupported-kind");
      expect(await source.fetch({ ...state, expect: question } as OrdinaryQuestion)).toEqual(expected);
      expect(evaluateStateEvidence({
        expect: question as OrdinaryReadExpect, limits,
        packet: { contractVersion: "1", mode: "ordinary-read", profileRevision: listing.profileRevision,
          byteLength: 0, receivedAtMs: 0, value: { status: "unavailable", detail: "missing", visibility: "unknown" } },
      })).toEqual(expected.decision);
    }
    expect(connections).toBe(0);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

it("isolates simultaneous reads of one address, a missing record, a restart and the next job", async () => {
  const calls: string[] = [];
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const open = () => createDemosSource({
    node: "https://saved.invalid", limits,
    async fetchImpl(_, init) {
      calls.push(init!.method!);
      if (init!.method === "POST") {
        if (calls.length === 1) await paused;
        return Response.json({ result: 200, response: { proofs: [{ storageAddress: address }] } });
      }
      if (calls.length === 3) return Response.json({ success: false, errorCode: "NOT_FOUND" });
      return Response.json({ success: true, storageAddress: address, data: {} });
    },
  });
  const first = open();
  const waiting = first.fetch(state);
  try {
    const missing = await first.fetch(state);
    expect(missing).toMatchObject({
      complete: false, decision: { verdict: "unknown", reason: "evidence-unavailable", effects: ["retain-evidence", "reobserve-readonly"] },
    });
    expect(missing.replies).toHaveLength(2);
  } finally {
    resume();
  }
  expect((await waiting).complete).toBe(true);
  const restarted = open();
  for (const jobId of ["01ARZ3NDEKTSV4RRFFQ69G5FAV", "01ARZ3NDEKTSV4RRFFQ69G5FAW"]) {
    const reading = await restarted.fetch({ ...state, expect: { ...listing, jobId } });
    expect(reading.complete).toBe(true);
    expect(reading.replies).toHaveLength(2);
    for (const reply of reading.replies) expect(reply.request).not.toContain(jobId);
  }
  expect(calls).toEqual(["POST", "POST", "GET", "GET", "POST", "GET", "POST", "GET"]);
});

it("binds the added result question to one transaction and refuses a different reply", async () => {
  const hash = "b".repeat(64);
  const bodies: string[] = [];
  const source = createDemosSource({
    node: "https://saved.invalid", limits,
    async fetchImpl(_, init) {
      bodies.push(String(init!.body));
      return Response.json({ result: 200, response: { hash: bodies.length === 1 ? "c".repeat(64) : hash } });
    },
  });
  expect(await source.fetch({ ask: "result", hash: "bad" })).toMatchObject({
    complete: false, decision: { reason: "input-malformed" }, replies: [],
  });
  expect(bodies).toHaveLength(0);
  expect(await source.fetch({ ask: "result", hash })).toMatchObject({
    complete: false, decision: { reason: "evidence-contradictory", effects: ["retain-evidence"] },
  });
  expect((await source.fetch({ ask: "result", hash })).complete).toBe(true);
  const request = JSON.stringify({ method: "nodeCall", params: [{ message: "getTransactionProof", data: { hash } }] });
  expect(bodies).toEqual([request, request]);
});
