import type { Demos } from "@kynesyslabs/demosdk/websdk";
import { describe, expect, it } from "vitest";

import type { DemosBackedAdapter } from "../../src/agent/Agent.js";
import {
  defaultParserEngine,
  type PredicateResult,
} from "../../src/agent/parserSpec.js";
import {
  termsMatchD402,
  type D402TermsMatchResult,
} from "../../src/rails/payD402.js";
import {
  termsMatch,
  type TermsMatchResult,
} from "../../src/rails/x402.js";
import type { DemosRawClient } from "../../src/substrate/DemosAdapter.js";

type IsAny<Value> = 0 extends (1 & Value) ? true : false;
type Assert<Value extends true> = Value;
type Assignable<Left, Right> = [Left] extends [Right] ? true : false;

type _DemosFitsRawClient = Assert<Assignable<Demos, DemosRawClient>>;
type _ManualRawIsClient = Assert<Assignable<DemosBackedAdapter["raw"], DemosRawClient>>;
type _ManualRawIsNotAny = Assert<
  IsAny<DemosBackedAdapter["raw"]> extends false ? true : false
>;

type RawReturn<Method extends (...args: never[]) => unknown> = Awaited<ReturnType<Method>>;
type _SignUnknown = Assert<
  IsAny<RawReturn<DemosRawClient["storagePrograms"]["sign"]>> extends false ? true : false
>;
type _ReadUnknown = Assert<
  IsAny<RawReturn<DemosRawClient["storagePrograms"]["read"]>> extends false ? true : false
>;
type _ConfirmUnknown = Assert<
  IsAny<RawReturn<DemosRawClient["tx"]["confirm"]>> extends false ? true : false
>;
type _BroadcastUnknown = Assert<
  IsAny<RawReturn<DemosRawClient["tx"]["broadcast"]>> extends false ? true : false
>;
type _IdentityUnknown = Assert<
  IsAny<RawReturn<DemosRawClient["crypto"]["getIdentity"]>> extends false ? true : false
>;
type _DahrUnknown = Assert<
  IsAny<RawReturn<DemosRawClient["web2"]["createDahr"]>> extends false ? true : false
>;

type _TermsSuccess = Assert<Assignable<{ ok: true }, TermsMatchResult>>;
type _TermsFailure = Assert<Assignable<{ ok: false; reason: string }, TermsMatchResult>>;
type _TermsSuccessReasonRejected = Assert<
  Assignable<{ ok: true; reason: string }, TermsMatchResult> extends false ? true : false
>;
type _TermsFailureReasonRequired = Assert<
  Assignable<{ ok: false }, TermsMatchResult> extends false ? true : false
>;
type _D402SuccessReasonRejected = Assert<
  Assignable<{ ok: true; reason: string }, D402TermsMatchResult> extends false ? true : false
>;

type _ParsedMatch = Assert<Assignable<{ parseError: false; matched: boolean }, PredicateResult>>;
type _ParseError = Assert<Assignable<{ parseError: true }, PredicateResult>>;
type _MatchWithoutParseErrorRejected = Assert<
  Assignable<{ matched: true }, PredicateResult> extends false ? true : false
>;
type _OptionalParseErrorRejected = Assert<
  Assignable<{ parseError?: false; matched: boolean }, PredicateResult> extends false ? true : false
>;

const NETWORK = "eip155:84532";
const RECIPIENT = "0x1111111111111111111111111111111111111111";

describe("F-32 boolean results", () => {
  it("termsMatch success has no reason, and failure always has one", () => {
    const matched = termsMatch(
      { network: NETWORK, recipientEvm: RECIPIENT, amount: "1000000" },
      { network: NETWORK, payTo: RECIPIENT, amount: "1000000" },
    );
    expect(matched).toEqual({ ok: true });
    if (!matched.ok) throw new Error("expected a match");
    const mismatched = termsMatch(
      { network: NETWORK, recipientEvm: RECIPIENT, amount: "1000000" },
      { network: NETWORK, payTo: RECIPIENT, amount: "1" },
    );
    expect(mismatched.ok).toBe(false);
    if (mismatched.ok) throw new Error("expected a mismatch");
    expect(mismatched.reason).toMatch(/amount/);
  });

  it("termsMatchD402 success has no reason, and failure always has one", () => {
    const matched = termsMatchD402(
      { recipient: "demos1payee", amount: "10" },
      { recipient: "DEMOS1PAYEE", amount: "010" },
    );
    expect(matched).toEqual({ ok: true });
    const mismatched = termsMatchD402(
      { recipient: "demos1payee", amount: "10" },
      { recipient: "demos1other", amount: "10" },
    );
    expect(mismatched.ok).toBe(false);
    if (mismatched.ok) throw new Error("expected a mismatch");
    expect(mismatched.reason).toMatch(/recipient/);
  });

  it("a parsed predicate sets parseError false, including a non-match", () => {
    expect(defaultParserEngine.evalPredicate("json", "$.a", JSON.stringify({ a: 1 }))).toEqual({
      parseError: false,
      matched: true,
    });
    expect(defaultParserEngine.evalPredicate("json", "$.missing", JSON.stringify({ a: 1 }))).toEqual({
      parseError: false,
      matched: false,
    });
    expect(defaultParserEngine.evalPredicate("json", "$.a", "not-json")).toEqual({
      parseError: true,
    });
  });
});
