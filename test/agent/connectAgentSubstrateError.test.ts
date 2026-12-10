import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DemosSdkUnavailableError,
  isMissingDemosdkError,
} from "../../src/substrate/demosSdkLoaders.js";

const ERRORS_MODULE = "../../src/errors.js";
const SUBSTRATE_MODULE = "../../src/substrate/index.js";

afterEach(() => {
  vi.doUnmock(ERRORS_MODULE);
  vi.doUnmock(SUBSTRATE_MODULE);
  vi.resetModules();
});

async function captureRejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject");
}

describe("createAgent substrate import and connect error propagation", () => {
  it("propagates unrelated substrate module evaluation failures without blaming demosdk", async () => {
    vi.resetModules();
    // Only src/substrate/AnchorWaitError.ts extends SubstrateError at top level,
    // so clearing it causes await import("../substrate/index.js") to throw a real
    // evaluation-time TypeError before connect() is reached.
    vi.doMock(ERRORS_MODULE, async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/errors.js")>();
      return {
        ...actual,
        SubstrateError: undefined,
      };
    });

    const { createAgent } = await import("../../src/agent/Agent.js");
    const caught = await captureRejection(() =>
      createAgent({ demosRpc: "https://node2.demos.sh" }),
    );

    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as Error).message).toContain("Class extends value undefined");
    expect((caught as Error).message).not.toContain("@kynesyslabs/demosdk");
  });

  it("maps missing-peer errors during adapter.connect() to install guidance", async () => {
    vi.resetModules();
    const missingCause = Object.assign(
      new Error("Cannot find package '@kynesyslabs/demosdk'"),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    const unavailable = new DemosSdkUnavailableError(
      "@kynesyslabs/demosdk/websdk",
      missingCause,
    );

    vi.doMock(SUBSTRATE_MODULE, () => ({
      DemosAdapter: class {
        async connect(): Promise<void> {
          throw unavailable;
        }
      },
      isMissingDemosdkError,
    }));

    const { createAgent } = await import("../../src/agent/Agent.js");
    const caught = await captureRejection(() =>
      createAgent({ demosRpc: "https://node2.demos.sh" }),
    );

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      "createAgent requires the optional peer @kynesyslabs/demosdk; install it to use the Demos adapter",
    );
    expect((caught as Error).cause).toBe(unavailable);
  });

  it("propagates unrelated adapter.connect() errors untouched", async () => {
    vi.resetModules();
    const rpcBoom = new Error("rpc connection refused");

    vi.doMock(SUBSTRATE_MODULE, () => ({
      DemosAdapter: class {
        async connect(): Promise<void> {
          throw rpcBoom;
        }
      },
      isMissingDemosdkError,
    }));

    const { createAgent } = await import("../../src/agent/Agent.js");
    const caught = await captureRejection(() =>
      createAgent({ demosRpc: "https://node2.demos.sh" }),
    );

    expect(caught).toBe(rpcBoom);
  });
});
