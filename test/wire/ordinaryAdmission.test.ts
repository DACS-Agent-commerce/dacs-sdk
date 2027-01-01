import { afterAll, describe, expect, it, vi } from "vitest";

// With the Phase 1 switch off every received wire input is admitted as in Phase 0.
// With the switch on the text and module checks of the revision apply.
const marks = "a" + "\u0315".repeat(31);
const modules = '{"payload":{"profile":{"modules": {}}}}';

async function wireWith(phaseOneWire: boolean) {
  vi.resetModules();
  vi.doMock("../../src/wire/revision.js", () => ({ phaseOneWire }));
  const { admitWireJson, isAdmittedValue } = await import("../../src/wire/validate.js");
  const { admitWireRequestBody } = await import("../../src/wire/envelope.js");
  const { RawJsonAdmissionError } = await import("../../src/canonical/rawJson.js");
  return { admitWireJson, isAdmittedValue, admitWireRequestBody, RawJsonAdmissionError };
}

function thrown(action: () => unknown): unknown {
  try { action(); } catch (error) { return error; }
  throw new Error("expected a refusal");
}

afterAll(() => { vi.doUnmock("../../src/wire/revision.js"); vi.resetModules(); });

describe("admission of received wire input", () => {
  it("answers an ordinary order as in Phase 0", async () => {
    const wire = await wireWith(false);
    for (const text of [JSON.stringify({ [marks]: marks }), modules]) {
      const value = wire.admitWireJson(Buffer.from(text), 65_536, "bad_json");
      expect(value).toEqual(JSON.parse(text));
      expect(wire.isAdmittedValue(value)).toBe(true);
      expect(wire.admitWireRequestBody(Buffer.from(text))).toEqual(JSON.parse(text));
    }
    expect(wire.admitWireJson(Buffer.from("{}"), 1_048_577, "bad_json")).toEqual({});
    const error = thrown(() => wire.admitWireJson(Buffer.from('{"x":1,"x":2}'), 65_536, "bad_json")) as Error;
    expect(error).toMatchObject({ code: "bad_json", status: 400, detail: "DUPLICATE-MEMBER" });
    expect(error.cause).toBeInstanceOf(wire.RawJsonAdmissionError);
    expect(error.cause).toMatchObject({ stage: "profile", code: "DUPLICATE-MEMBER" });
  }, 30_000);

  it("keeps the Phase 1 checks behind the switch", async () => {
    const wire = await wireWith(true);
    for (const [code, status] of [
      ["wire_json_rejected", 401], ["explicit_resume_invalid", 401], ["bad_json", 400], ["response_json_rejected", 502],
      ["discovery_json_rejected", 502], ["wire_artifact_rejected", 500], ["peer_delegation_invalid", 401],
    ] as const) {
      for (const text of [JSON.stringify({ list: [{ note: marks }] }), JSON.stringify({ list: [{ [marks]: 1 }] })]) {
        expect(thrown(() => wire.admitWireJson(Buffer.from(text), 65_536, code, status)))
          .toMatchObject({ code, status, cause: { code: "canonical.combining_mark_limit" } });
        const allowed = Buffer.from(text.replace("\u0315", ""));
        expect(wire.admitWireJson(allowed, 65_536, code, status)).toEqual(JSON.parse(allowed.toString()));
      }
      expect(thrown(() => wire.admitWireJson(Buffer.from(modules), 65_536, code, status)))
        .toMatchObject({ code, status, detail: "MODULES-NOT-EXACT" });
    }
    expect(() => wire.admitWireJson(Buffer.from("{}"), 1_048_577, "bad_json")).toThrow(TypeError);
    expect(thrown(() => wire.admitWireJson(Buffer.from('{"x":1,"x":2}'), 65_536, "bad_json")))
      .toMatchObject({ detail: "DUPLICATE-MEMBER", cause: { code: "DUPLICATE-MEMBER", cause: "invalid", effect: "none", next: "stop" } });
  }, 30_000);
});
