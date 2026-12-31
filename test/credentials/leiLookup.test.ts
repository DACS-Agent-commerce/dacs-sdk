import { expect, test, vi } from "vitest";
import type { ClaimRequirement } from "../../src/artifacts/types.js";
import {
  indeterminateCredentials, readCredentials, type CredentialReadDeps, type CredentialReadInput,
} from "../../src/credentials/read.js";
import { inCodeDomainRecipe } from "../../src/credentials/recipes.js";
import { requiredStanding } from "../../src/credentials/requirement.js";
import { credentialWords } from "../../src/credentials/words.js";
import type { SavedPass } from "../../src/credentials/types.js";
import type { DacsPublicHttpsRequestV1 } from "../../src/rails/x402Outbound.js";

const id = "0123456789ABCDEFGHIJ";
const claim = `lei:${id}`;
const method = "consensus-backed-proxy";
const url = `https://api.gleif.org/api/v1/lei-records/${id}`;
const demand: ClaimRequirement = {
  scheme: "lei", verificationRequired: true, recipeVersion: 3, maxAge: 60,
  parameters: { verificationMethod: method },
};
const at = 1_755_000_000_000;
const account = "a".repeat(64);
const input: CredentialReadInput = {
  jobId: "job-a", checkedBy: `did:demos:agent:${"b".repeat(64)}`, signedBy: account,
  bundle: {
    bundleVersion: "1", presentedBy: `key:${account}`, presentedAt: at,
    claims: [{ ref: claim }],
    presentation: { kind: "siwd", message: "test", signature: "test", address: account },
  },
  requiredDomainMethod: null, requiredLei: demand, limits: { domain: 180, lei: 180 },
  evaluatedAt: at, earlier: null, acceptInCode: false,
};
function record(status = "ISSUED", number = id) {
  return { type: "lei-records", id: number, attributes: {
    lei: number, registration: { status },
    entity: { status: "INACTIVE", legalName: { name: "Cafe\u0301" }, jurisdiction: "DE" },
  } };
}
// The JSON:API form of an answer about one record. Not a recorded answer of the register.
const body = JSON.stringify({ data: record() });
function local(reply = () => new Response(body)) {
  const request = vi.fn<(options: Readonly<DacsPublicHttpsRequestV1>) => Promise<Response>>(async () => reply());
  const resolveHost = vi.fn<(hostname: string) => Promise<string[]>>(async () => ["8.8.8.8"]);
  const proveRead = vi.fn(() => true);
  const savedPass = vi.fn((): SavedPass | null => null);
  const leiRegistry = {
    recipe: {
      scheme: "lei", recipeVersion: 3, defaultMaxAgeSec: 120, availability: "live",
      defaultMethod: { kind: method }, governance: { anchoring: "single-signer" },
    },
    transport: {
      resolveHost: (hostname: string) => resolveHost(hostname),
      request: (options: Readonly<DacsPublicHttpsRequestV1>) => request(options),
    },
    proveRead,
  };
  const unused = async (): Promise<never> => { throw new Error("unrelated credential"); };
  const deps: CredentialReadDeps = {
    listedLinks: unused, provenLink: unused, domainRecipe: inCodeDomainRecipe(null), savedPass, leiRegistry,
  };
  return { deps, request, resolveHost, proveRead, savedPass, leiRegistry };
}

test("only the side demanding verification looks up the LEI, including on fallback", async () => {
  const localRead = local();
  const { deps, request, resolveHost, proveRead, savedPass } = localRead;
  const legacy = Object.fromEntries(Object.entries(input).filter(([name]) => name !== "requiredLei")) as Omit<typeof input, "requiredLei">;
  expect((await readCredentials(legacy, deps)).read.credentials[0]?.standing).toBe("claimed");
  for (const requiredLei of [null, { scheme: "lei", verificationRequired: false }]) {
    const optional = { ...input, requiredLei };
    for (const answer of [await readCredentials(optional, deps), indeterminateCredentials(optional)]) {
      const credential = answer.read.credentials[0]!;
      expect.soft(credential.standing).toBe("claimed");
      expect.soft(credentialWords(credential, "buyer", at).words).toContain("Claimed only");
    }
  }
  expect([request, resolveHost, proveRead, savedPass].map(fn => fn.mock.calls.length)).toEqual([0, 0, 0, 0]);
  const answer = await readCredentials(input, deps);
  expect.soft(request).toHaveBeenCalledTimes(1);
  expect.soft(answer.read.credentials[0]).toMatchObject({
    claim, standing: "checked", controlled: false, decision: "pass", reason: "current",
    register: { legalName: "Café", jurisdiction: "DE", registrationStatus: "ISSUED" },
    readFor: input.jobId, validUntil: at + 120_000, countsUntil: at + 60_000,
  });
  expect(resolveHost).toHaveBeenCalledWith("api.gleif.org");
  expect(request.mock.calls[0]![0]).toMatchObject({ url, approvedAddresses: ["8.8.8.8"], maxBytes: 1_048_576, timeoutMs: 5_000 });
  expect(proveRead).toHaveBeenCalledWith(expect.objectContaining({
    jobId: input.jobId, url, method: "GET", status: 200, body, recipeVersion: 3, evaluatedAt: at,
  }));
  expect(indeterminateCredentials(input).read.credentials[0]).toMatchObject({ decision: "indeterminate", reason: "register-unavailable" });
  expect(answer.keep).toHaveLength(1);
  expect(answer.keep[0]).toMatchObject({ account: null, recipeSource: "signed", claim, method, result: null });
  const requirement = { requirementVersion: "1" as const, required: [demand] };
  expect(requiredStanding(requirement, answer.read, at + 60_000)).toBe("current");
  expect(requiredStanding(requirement, answer.read, at + 60_001)).toBe("ended");
});

test.each([
  [404, "", "fail", "not-in-register"],
  [200, JSON.stringify({ data: record("LAPSED") }), "indeterminate", "not-current"],
  [200, JSON.stringify({ data: record("MERGED") }), "fail", "invalid-or-replaced"],
  [200, JSON.stringify({ data: record("ISSUED", "Z".repeat(20)) }), "error", "answer-unreadable"],
  [200, JSON.stringify({ data: { ...record(), id: "Z".repeat(20) } }), "error", "answer-unreadable"],
  [200, JSON.stringify({ data: [{ ...record(), id: "Z".repeat(20) }] }), "error", "answer-unreadable"],
  [200, JSON.stringify({ data: [record(), record("LAPSED")] }), "error", "answer-unreadable"],
  [200, JSON.stringify({ data: [[record()]] }), "error", "answer-unreadable"],
  [200, JSON.stringify({ data: record(), errors: [] }), "error", "answer-unreadable"],
  [200, JSON.stringify({ data: record(" ISSUED ") }), "error", "answer-unreadable"],
  [200, '{"data":[]}', "error", "answer-unreadable"],
  [200, '{"data":null}', "error", "answer-unreadable"],
  [200, '{"data":[],' + body.slice(1), "error", "answer-unreadable"],
  [200, "not JSON", "error", "answer-unreadable"],
  [503, body, "error", "register-unavailable"],
  [302, body, "error", "register-unavailable"],
  [0, "", "error", "register-unavailable"],
] as const)("HTTP %i, %s yields %s / %s", async (status, text, decision, reason) => {
  const { deps, request } = local(() => {
    if (!status) throw new Error("offline");
    return new Response(text, { status });
  });
  const result = await readCredentials(input, deps);
  expect(request).toHaveBeenCalledTimes(1);
  expect(result.read.credentials[0]).toMatchObject({
    decision, reason, controlled: false, validUntil: null, countsUntil: null,
  });
  expect(result.keep).toEqual([]);
  expect(result.reused).toEqual([]);
  expect(requiredStanding({ requirementVersion: "1", required: [demand] }, result.read, at)).not.toBe("current");
});

test("a list of one record, as in the example of DACS-2 §7.4.1, gives the same pass", async () => {
  const listed = await readCredentials(input, local(() => new Response(JSON.stringify({ data: [record()] }))).deps);
  expect(listed.read).toEqual((await readCredentials(input, local().deps)).read);
  expect(listed.read.credentials[0]).toMatchObject({ decision: "pass", reason: "current" });
});

test("no public connection for a mixed address set and no pass from an unproved or oversized answer", async () => {
  const denied = local();
  denied.resolveHost.mockResolvedValue(["8.8.8.8", "127.0.0.1"]);
  const blocked = await readCredentials(input, denied.deps);
  expect(denied.request).not.toHaveBeenCalled();
  expect(blocked.read.credentials[0]).toMatchObject({ reason: "register-unavailable" });
  const huge = local(() => new Response(body + " ".repeat(1_048_576)));
  expect((await readCredentials(input, huge.deps)).read.credentials[0]).toMatchObject({ reason: "register-unavailable" });
  expect(huge.proveRead).not.toHaveBeenCalled();
  const unproven = local();
  unproven.proveRead.mockReturnValue(false);
  const answer = await readCredentials(input, unproven.deps);
  expect(answer.read.credentials[0]).toMatchObject({
    decision: "indeterminate", reason: "read-not-provable", register: null,
  });
  expect(answer.keep).toEqual([]);
});

test("no lookup for an ambiguous LEI, a mismatched recipe, method or unrecognised predicate", async () => {
  const { deps, request, savedPass, resolveHost } = local();
  const claims = [{ ref: claim }, { ref: `lei:${"Z".repeat(20)}` }];
  await readCredentials({ ...input, bundle: { ...input.bundle, claims } }, deps);
  await readCredentials({ ...input, bundle: { ...input.bundle, claims: [{ ref: claim + "/bad" }] } }, deps);
  for (const requiredLei of [
    { ...demand, recipeVersion: 4 },
    { ...demand, parameters: { verificationMethod: "other" } },
    { ...demand, parameters: { verificationMethod: method, extra: true } },
  ]) {
    const result = await readCredentials({ ...input, requiredLei }, deps);
    expect(result.read.credentials[0]).toMatchObject({ decision: "error", reason: "recipe-not-usable" });
  }
  expect([request, resolveHost, savedPass].map(fn => fn.mock.calls.length)).toEqual([0, 0, 0]);
});

test("the release without a live, signed LEI recipe makes no requests", async () => {
  const { deps, leiRegistry, savedPass, resolveHost, request } = local();
  leiRegistry.recipe.availability = "disabled";
  const answer = await readCredentials(input, deps);
  expect(answer.read.credentials[0]).toMatchObject({ decision: "error", reason: "recipe-not-usable" });
  expect([request, resolveHost, savedPass].map(fn => fn.mock.calls.length)).toEqual([0, 0, 0]);
});

test("repeat, restart and next purchase only reuse a referenced pass within both age bounds", async () => {
  const first = local();
  const initial = await readCredentials(input, first.deps);
  first.savedPass.mockReturnValue(initial.keep[0]!);
  const repeated = await readCredentials({ ...input, earlier: initial.read }, first.deps);
  expect(first.request).toHaveBeenCalledTimes(2); // No signed result yet.
  expect(repeated.reused).toEqual([]);
  const signed: SavedPass = JSON.parse(JSON.stringify({
    ...initial.keep[0], result: { address: "dacs2:job-a:lei:v3", contentHash: "a".repeat(64) },
  }));
  const restart = local();
  restart.savedPass.mockReturnValue(signed);
  const resumed = await readCredentials({ ...input, earlier: structuredClone(initial.read) }, restart.deps);
  expect(resumed.reused).toEqual([signed]);
  const next = { ...input, jobId: "job-b", evaluatedAt: at + 60_000 };
  const reused = await readCredentials(next, restart.deps);
  expect(reused.read).toMatchObject({ jobId: "job-b", credentials: [{ readFor: "job-a", countsUntil: at + 60_000 }] });
  expect(reused.reused).toEqual([signed]);
  const optional = { ...next, requiredLei: null, earlier: reused.read };
  // The same job keeps its earlier answer through the last moment it counts.
  expect((await readCredentials(optional, restart.deps)).read).toEqual(reused.read);
  expect((await readCredentials({ ...optional, evaluatedAt: at + 60_001 }, restart.deps)).read.credentials[0]?.standing).toBe("claimed");
  expect(restart.savedPass).toHaveBeenCalledTimes(2);
  expect(restart.request).not.toHaveBeenCalled();
  for (const change of [
    { evaluatedAt: at + 60_001 },
    { limits: { domain: 180, lei: 59 } },
    { requiredLei: { ...demand, maxAge: 180 }, evaluatedAt: at + 120_001 },
  ]) {
    const refreshed = await readCredentials({ ...next, earlier: reused.read, ...change }, restart.deps);
    expect(refreshed.reused).toEqual([]);
    expect(refreshed.read.credentials[0]).toMatchObject({ decision: "pass", readFor: "job-b" });
  }
  expect(restart.request).toHaveBeenCalledTimes(3);
  restart.savedPass.mockReturnValue({ ...signed, recipeVersion: 2 });
  expect((await readCredentials(next, restart.deps)).reused).toEqual([]);
  expect(restart.request).toHaveBeenCalledTimes(4);
});

test("rejects an oversized legal name as an unreadable answer", async () => {
  const oversized = JSON.stringify({
    data: [{
      id,
      attributes: {
        lei: id,
        registration: { status: "ISSUED" },
        entity: { status: "ACTIVE", legalName: { name: "A".repeat(20_000) }, jurisdiction: "DE" },
      },
    }],
  });
  const { deps, request, proveRead } = local(() => new Response(oversized));
  const result = await readCredentials(input, deps);
  expect(request).toHaveBeenCalledTimes(1);
  expect(proveRead).not.toHaveBeenCalled();
  expect(result.read.credentials[0]).toMatchObject({
    decision: "error", reason: "answer-unreadable", controlled: false, validUntil: null, countsUntil: null,
  });
  expect(result.keep).toEqual([]);
  expect(result.reused).toEqual([]);
});

test("rejects a nested kept field and drops unused nested entity status", async () => {
  let nested: Record<string, unknown> = { leaf: "x" };
  for (let i = 0; i < 35; i += 1) nested = { child: nested };
  const nestedName = JSON.stringify({
    data: [{
      id,
      attributes: {
        lei: id,
        registration: { status: "ISSUED" },
        entity: { status: "ACTIVE", legalName: { name: nested }, jurisdiction: "DE" },
      },
    }],
  });
  const rejected = local(() => new Response(nestedName));
  const bad = await readCredentials(input, rejected.deps);
  expect(rejected.request).toHaveBeenCalledTimes(1);
  expect(rejected.proveRead).not.toHaveBeenCalled();
  expect(bad.read.credentials[0]).toMatchObject({
    decision: "error", reason: "answer-unreadable", controlled: false, validUntil: null, countsUntil: null,
  });
  expect(bad.keep).toEqual([]);
  expect(bad.reused).toEqual([]);

  const nestedUnusedStatus = JSON.stringify({
    data: [{
      id,
      attributes: {
        lei: id,
        registration: { status: "ISSUED" },
        entity: { status: nested, legalName: { name: "Cafe\u0301" }, jurisdiction: "DE" },
      },
    }],
  });
  const accepted = local(() => new Response(nestedUnusedStatus));
  const good = await readCredentials(input, accepted.deps);
  expect(good.read.credentials[0]).toMatchObject({ decision: "pass", reason: "current" });
  expect(good.keep).toHaveLength(1);
  expect(good.keep[0]!.data).toEqual({
    registrationStatus: "ISSUED",
    legalName: "Café",
    jurisdiction: "DE",
  });
  expect(Object.hasOwn(good.keep[0]!.data, "entityStatus")).toBe(false);
});
