import assert from "node:assert/strict";
import test from "node:test";

test("the browser reads an intent profile from source without Node globals", async () => {
  const processDescriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
  const bufferDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
  try {
    delete globalThis.process;
    delete globalThis.Buffer;
    const intent = await import("../../packages/dacs-client/src/public/portal-intent/intent.mjs");
    const result = intent.intentProfile({
      protocol: { profile: intent.FIXTURE_PROFILE, jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
      domain: { mode: "simulated-fixture" },
    });
    assert.equal(result?.kind, "fixture");
    assert.equal(intent.canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
  } finally {
    Object.defineProperty(globalThis, "process", processDescriptor);
    Object.defineProperty(globalThis, "Buffer", bufferDescriptor);
  }
});
