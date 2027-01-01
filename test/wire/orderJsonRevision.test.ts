import { describe, expect, it, vi } from "vitest";

it.each([false, true])("body and artifact admission with Phase 1 = %s", async phaseOneWire => {
  vi.resetModules();
  vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
  const { admitOutgoingBody, admitWireResponseBody } = await import("../../src/wire/envelope.js");
  const { admitWireArtifact } = await import("../../src/wire/commitment.js");
  const { isAdmittedValue } = await import("../../src/wire/validate.js");
  for (const text of [
    JSON.stringify({ child: { text: "a" + "\u0315".repeat(31) } }),
    '{"child":{},"payload":{"profile":{"modules": {}}}}',
  ]) {
    const bytes = Buffer.from(text);
    const outgoing = () => admitOutgoingBody(text, 1024);
    if (phaseOneWire) {
      expect(outgoing).toThrow("outgoing_body_rejected");
      expect(() => admitWireResponseBody(bytes)).toThrow("response_json_rejected");
      expect(() => admitWireArtifact(bytes)).toThrow("wire_artifact_rejected");
    } else {
      expect(outgoing()).toEqual(bytes);
      for (const value of [admitWireResponseBody(bytes), admitWireArtifact(bytes)] as { child: object }[]) {
        expect(value).toEqual(JSON.parse(text));
        expect(Object.isFrozen(value.child)).toBe(true);
        expect(isAdmittedValue(value.child)).toBe(true);
        expect(isAdmittedValue(structuredClone(value))).toBe(false);
      }
    }
  }
  expect(() => admitWireArtifact(Buffer.from('{"a":1,"a":2}'))).toThrow("wire_artifact_rejected");
}, 30_000);

describe.each([false, true])("received wire JSON with Phase 1 = %s", (phaseOneWire) => {
  const load = async () => {
    vi.resetModules();
    vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
    const { admitWireJson, isAdmittedValue } = await import("../../src/wire/validate.js");
    const { RawJsonAdmissionError } = await import("../../src/canonical/rawJson.js");
    const thrown = (action: () => unknown) => { try { action(); } catch (error) { return error as Error; } throw new Error("expected a refusal"); };
    return { admitWireJson, isAdmittedValue, RawJsonAdmissionError, thrown };
  };

  it.each([
    ["wire_json_rejected", 401], ["explicit_resume_invalid", 401], ["bad_json", 400],
    ["discovery_json_rejected", 502], ["peer_delegation_invalid", 401],
  ] as const)("text and module versions, refused as %s with status %i", async (code, status) => {
    const { admitWireJson, isAdmittedValue, thrown } = await load();
    const texts = [
      [{ list: [{ note: "a" + "\u0315".repeat(31) }] }, { cause: { code: "canonical.combining_mark_limit" } }],
      [{ list: [{ ["a" + "\u0315".repeat(31)]: "ok" }] }, { cause: { code: "canonical.combining_mark_limit" } }],
    ].map(([value, refused]) => [JSON.stringify(value), refused] as const);
    for (const [text, refused] of [...texts, ['{"payload":{"profile":{"modules": {}}}}', { detail: "MODULES-NOT-EXACT" }] as const]) {
      const admit = () => admitWireJson(Buffer.from(text), 65_536, code, status);
      if (phaseOneWire) expect(thrown(admit)).toMatchObject({ code, status, ...refused });
      else {
        expect(admit()).toEqual(JSON.parse(text));
        expect(isAdmittedValue(admit())).toBe(true);
      }
    }
    const allowed = JSON.stringify({ ["a" + "\u0315".repeat(30)]: "a" + "\u0315".repeat(30) });
    expect(admitWireJson(Buffer.from(allowed), 65_536, code, status)).toEqual(JSON.parse(allowed));
  }, 30_000);

  it("the cause of a refusal and the largest byte bound", async () => {
    const { admitWireJson, RawJsonAdmissionError, thrown } = await load();
    const refused = thrown(() => admitWireJson(Buffer.from('{"x":1,"x":2}'), 65_536, "bad_json"));
    expect(refused).toMatchObject({ code: "bad_json", status: 400, detail: "DUPLICATE-MEMBER" });
    expect(refused.cause instanceof RawJsonAdmissionError).toBe(!phaseOneWire);
    expect(refused.cause).toMatchObject(phaseOneWire
      ? { code: "DUPLICATE-MEMBER", cause: "invalid", effect: "none", next: "stop" } : { code: "DUPLICATE-MEMBER", stage: "profile" });
    const wide = () => admitWireJson(Buffer.from("{}"), 1_048_577, "bad_json");
    if (phaseOneWire) expect(wide).toThrow(TypeError);
    else expect(wide()).toEqual({});
    expect(() => admitWireJson(Buffer.from("{}"), 0, "bad_json")).toThrow(TypeError);
  }, 30_000);
});
