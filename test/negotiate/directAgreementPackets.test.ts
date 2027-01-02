import { expect, test } from "vitest";
import { canonicalize } from "../../src/canonical/index.js";
import {
  agreementPackets, readDirectInner, verifyDirectExchange,
} from "../../src/negotiate/directAgreementPackets.js";
import { createFixedPriceAgreementSigningPlan } from "../../src/negotiate/fixedPriceExchange.js";
import { digest } from "../support/directAgreement.js";
import { purchase, rules } from "../support/directAgreementExamples.js";

test("Exact bytes for each one-hour draft bind the plan, contributions, packets and two inner messages", async () => {
  for (const fixture of [rules, purchase]) {
    const { draft, signatures, agreementHash, planHash, buyerHash, sellerHash, proposalId, responseId } = fixture;
    const separator = "dacs-payee-bound-agreement:v1:";
    const requiredSigners = draft.parties.map(({ role, primaryClaim: party }) => ({ role, party }));
    const plan = createFixedPriceAgreementSigningPlan(draft);
    expect(plan).toStrictEqual({
      planVersion: "1", draft, agreementHash, planHash, separator,
      signedBytes: [...Buffer.from(separator + agreementHash)], requiredSigners,
    });
    const [buyer, seller] = signatures;
    const channelId = draft.derivedFromChannel!.subnet;
    const base = { packetVersion: "1", jobId: draft.jobId, channelId };
    const proposal = {
      ...base, packetId: proposalId, sender: buyer!.party, recipient: seller!.party, kind: "agreement-proposal", plan,
      buyerContribution: { contributionVersion: "1", planHash, role: "buyer", party: buyer!.party,
        signature: buyer, contributionHash: buyerHash },
    };
    const response = {
      ...base, packetId: responseId, sender: seller!.party, recipient: buyer!.party, kind: "agreement-contribution",
      sellerContribution: { contributionVersion: "1", planHash, role: "seller", party: seller!.party,
        signature: seller, contributionHash: sellerHash },
    };
    for (const kind of ["propose", "complete"] as const) {
      const expected = { directVersion: "1", channelId, kind,
        agreement: { ...draft, signatures: signatures.slice(0, kind === "propose" ? 1 : 2) } };
      const bytes = Buffer.from(canonicalize(expected));
      expect(readDirectInner(bytes)).toStrictEqual({ ok: true, value: expected });
      const exchange = agreementPackets(plan, expected.agreement.signatures);
      expect(exchange).toStrictEqual({ proposal, ...(kind === "complete" ? { response } : {}), inner: expected });
      expect(digest(exchange.inner)).toBe(fixture[kind]);
      expect(await verifyDirectExchange(exchange, () => "valid")).toEqual({ ok: true, value: true });
    }
  }
});

test("Inner limits count containers outside strings and bytes before parsing", () => {
  const nested = (n: number) => Buffer.from("[".repeat(n) + JSON.stringify('["\\{') + "]".repeat(n));
  const sized = (tail: string) => Buffer.from(JSON.stringify("é".repeat(8189) + tail));
  expect(readDirectInner(nested(16)).ok).toBe(true);
  expect(readDirectInner(nested(17))).toEqual({ ok: false, code: "size" });
  expect(readDirectInner(sized("")).ok).toBe(true);
  expect(readDirectInner(sized("x"))).toEqual({ ok: false, code: "size" });
  for (const bytes of [
    Buffer.of(34, 255, 34),
    Buffer.of(0xef, 0xbb, 0xbf, 123, 125),
    Buffer.from('{"a":1,"a":1}'),
    Buffer.from('{"a":1,"\\u0061":1}'),
    Buffer.from("{} "),
    Buffer.from('{"b":0,"a":1}'),
    Buffer.from('"e\\u0301"'),
    Buffer.from('"\\ud800"'),
    Buffer.from("-0"),
    Buffer.from("1.0"),
    Buffer.from("1e0"),
  ]) {
    expect(readDirectInner(bytes)).toEqual({ ok: false, code: "agreement" });
  }
  const big = new Uint8Array(20_000);
  big[0] = 123;
  big[1] = 125;
  expect(readDirectInner(big.subarray(0, 2))).toStrictEqual({ ok: true, value: {} });
  expect(readDirectInner(new Proxy(big.subarray(0, 2), {}))).toEqual({ ok: false, code: "agreement" });
  expect(readDirectInner("{}" as unknown as Uint8Array)).toEqual({ ok: false, code: "agreement" });
});

test("Proposal verification freezes the verifier context and checks the buyer contribution", async () => {
  const plan = createFixedPriceAgreementSigningPlan(rules.draft);
  const exchange = agreementPackets(plan, rules.signatures.slice(0, 1));
  let sawThis: unknown;
  let sawFrozen = false;
  const result = await verifyDirectExchange(exchange, function (this: unknown, input) {
    sawThis = this;
    sawFrozen = Object.isFrozen(input);
    return "valid";
  });
  expect(result).toEqual({ ok: true, value: true });
  expect(Object.isFrozen(sawThis)).toBe(true);
  expect(sawFrozen).toBe(true);
  const tampered = structuredClone(exchange);
  tampered.proposal.buyerContribution.contributionHash = "0".repeat(64);
  expect(await verifyDirectExchange(tampered, () => "valid")).toEqual({ ok: false, code: "agreement" });
  const badPlan = structuredClone(exchange);
  badPlan.proposal.buyerContribution.planHash = "0".repeat(64);
  expect(await verifyDirectExchange(badPlan, () => "valid")).toEqual({ ok: false, code: "agreement" });
  expect(await verifyDirectExchange(exchange, () => "maybe" as "valid")).toEqual({ ok: false, code: "proof" });
});
