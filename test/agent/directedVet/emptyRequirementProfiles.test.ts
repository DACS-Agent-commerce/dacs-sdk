import { expect, it } from "vitest";

import { createOwnRecord, type VetRows } from "../../../src/agent/directedVet/ownRecord.js";
import { advancePartyVetPlan, createPartyVetPlan } from "../../../src/agent/partyVetPlan.js";
import type { BundleRequirement } from "../../../src/artifacts/types.js";
import { expectedEvaluations } from "../../../src/identity/presentationContract.js";
import { BUNDLES, BUYER, NOTHING_ASKED, OTHER_JOB, SELLER, SESSION } from "../../identity/presentationCases.js";
import { sessionRegistry } from "../inCodeSession.js";

it("keeps a DID's empty in-code failure across reopen without changing an ordinary or later check", async () => {
  const values = new Map<string, unknown>();
  const marks = new Map<string, string>();
  const rows: VetRows = {
    read<T>(key: string) { return structuredClone(values.get(key) ?? null) as T | null; },
    entries: () => [...values],
    update<T>(key: string, change: (previous: T | null) => T | undefined) {
      const previous = structuredClone(values.get(key) ?? null) as T | null;
      const next = change(previous);
      if (next === undefined) return previous;
      values.set(key, structuredClone(next));
      return next;
    },
  };
  const unexpected = () => { throw new Error("decision must not call a signer or writer"); };
  const open = () => createOwnRecord("buyerAboutSeller", {
    rows, now: () => 600_000, allowed: () => {}, jobOpen: () => {},
    mark: {
      read: job => marks.get(job) ?? null,
      keep(job, id) {
        expect(marks.has(job)).toBe(false);
        marks.set(job, id);
      },
    },
    sign: unexpected, write: unexpected, recover: unexpected,
    signatures: { resolvePublicKey: unexpected, verify: unexpected },
  });
  const bundle = BUNDLES.buyerAboutSeller;
  function ordinary() {
    return advancePartyVetPlan(createPartyVetPlan({
      jobId: SESSION.job, evaluatedParty: SELLER, identityBundle: bundle,
      verifier: { algorithm: "ed25519", signer: BUYER }, requirement: NOTHING_ASKED,
      attempts: [], presentedClaimControlled: true,
    }), []);
  }
  async function question(session: typeof SESSION, requirement: BundleRequirement) {
    const requirements = { buyerAboutSeller: requirement, sellerAboutBuyer: NOTHING_ASKED };
    const expected = expectedEvaluations(session, requirements);
    if (!expected.ok) throw new Error(expected.refusal);
    return {
      session, requirements, registry: await sessionRegistry(session.job),
      presented: { for: expected.evaluations.buyerAboutSeller, bundle, challenge: "d".repeat(64) },
    };
  }
  expect(ordinary()).toMatchObject({ status: "complete", overallDecision: "pass" });
  const first = await question(SESSION, NOTHING_ASKED);
  const own = open();
  const failure = await own.decide(first);
  expect(failure).toMatchObject({ ok: true, row: { body: { overallDecision: "fail" }, signature: null } });
  expect(await own.decide(first)).toEqual(failure);
  expect(await open().decide(first)).toEqual(failure);
  expect(ordinary()).toMatchObject({ status: "complete", overallDecision: "pass" });
  const next = await question(OTHER_JOB, {
    requirementVersion: "1", required: [{ scheme: "did", verificationRequired: false }],
  });
  expect(await open().decide(next)).toMatchObject({ ok: true, row: { body: { overallDecision: "pass" } } });
  expect(await open().decide(first)).toEqual(failure);
  expect(marks.size).toBe(2);
  expect(values.size).toBe(2);
});
