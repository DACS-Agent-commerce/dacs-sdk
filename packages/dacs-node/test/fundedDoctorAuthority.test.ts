import { describe, expect, it } from "vitest";

import {
  createDacsFundedDoctorExecutorV1,
  prepareDacsFundedDoctorV1,
  type DacsDemosActorRuntimeV1,
} from "../src/index.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const VALID_AUTHORITY = `did:demos:agent:${"33".repeat(32)}`;
const AUTHORITY_ERROR = /canonical did:demos:agent:<64-hex> DID/;

function prepared(walletAuthority: string) {
  return prepareDacsFundedDoctorV1({
    runId: JOB_ID,
    disposableWallet: "disposable-alpha",
    walletAuthority,
    network: "demos:testnet",
    actionMaximumDebitDem: "2",
    maximumTotalDebitDem: "2",
  });
}

/** Construction never touches the adapter, so a bare runtime is enough. */
function runtime(authority: string): Readonly<DacsDemosActorRuntimeV1> {
  return {
    role: "buyer",
    authority,
    adapter: {},
  } as unknown as Readonly<DacsDemosActorRuntimeV1>;
}

describe("funded doctor executor authority", () => {
  it("refuses a bare hex wallet authority at construction", () => {
    const authority = `0x${"33".repeat(32)}`;
    const value = prepared(authority);
    expect(() => createDacsFundedDoctorExecutorV1({
      prepared: value,
      runtime: runtime(authority),
    })).toThrow(TypeError);
    expect(() => createDacsFundedDoctorExecutorV1({
      prepared: value,
      runtime: runtime(authority),
    })).toThrow(AUTHORITY_ERROR);
  });

  it.each([
    ["uppercase hex", `did:demos:agent:${"AB".repeat(32)}`],
    ["too short", `did:demos:agent:${"33".repeat(31)}`],
    ["too long", `did:demos:agent:${"33".repeat(33)}`],
  ])("refuses a %s DID at construction", (_name, authority) => {
    const value = prepared(authority);
    expect(() => createDacsFundedDoctorExecutorV1({
      prepared: value,
      runtime: runtime(authority),
    })).toThrow(AUTHORITY_ERROR);
  });

  it("refuses a runtime whose authority is a bare hex address", () => {
    expect(() => createDacsFundedDoctorExecutorV1({
      prepared: prepared(VALID_AUTHORITY),
      runtime: runtime(`0x${"33".repeat(32)}`),
    })).toThrow(TypeError);
  });

  it("constructs an executor for a canonical lowercase DID", () => {
    const executor = createDacsFundedDoctorExecutorV1({
      prepared: prepared(VALID_AUTHORITY),
      runtime: runtime(VALID_AUTHORITY),
    });
    expect(typeof executor).toBe("function");
  });
});
