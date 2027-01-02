import { it, expect, vi } from "vitest";
import { endpoint, other, signedProfile, version } from "../helpers/operator-route.js";
// @ts-expect-error plain JavaScript without declarations
import { createNodeTransportOwner, openKeystoreWalletSession } from "../../packages/dacs-client/src/wallet/node-wallet-session.mjs";
// @ts-expect-error plain JavaScript without declarations
import { createDevnetNativeTransport, createSourceObserver, BOUNDARY_METHODS } from "../../packages/dacs-client/src/wallet/devnet-native-transport.mjs";

// The client files load the built package, so the profile is selected there. The type check runs before the build and reads the sources.
const built = (entry: string): Promise<unknown> => import("@kynesyslabs/dacs/" + entry);
const { activeRig, withRigProfile } = await built("rig") as typeof import("../../src/wire/rig.js");
const { TP1_APPROVED_IDENTITY_RECORD } = await built("wire") as typeof import("../../src/wire/index.js");

const readPhrase = vi.hoisted(() => vi.fn(() => { throw new Error("offline keystore boundary"); }));
vi.mock("../../packages/dacs-client/src/wallet/keystore-file.mjs", () => ({ readKeystorePhrase: readPhrase }));

const address = "0x" + "ab".repeat(32);
const ordinary = { endpoint: "https://rpc.invalid/", transportAuthority: "test-owner", network: "demos-testnet",
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: "scripted" };

const profiled = (run: () => Promise<void>) => signedProfile(undefined, run, withRigProfile);
function purchase(answer: (calls: string[]) => Record<string, unknown> = () => ({}), allowLease = false, root = endpoint,
  schedule = (forks: Record<string, Record<string, unknown>>): object => forks) {
  // The form of node 6efbaae1 (forkHandlers.ts): every fork repeats the height, which moves between two answers.
  let currentHeight = 646;
  const rig = activeRig(), record = rig?.record ?? TP1_APPROVED_IDENTITY_RECORD;
  const pins = rig ? { ...ordinary, endpoint: root, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion } : ordinary;
  readPhrase.mockClear();
  const calls: string[] = [];
  const fetchImpl = async (url: URL, init: RequestInit) => {
    expect(url.href).toBe(pins.endpoint);
    expect(init.redirect).toBe("error");
    const { message, data } = JSON.parse(String(init.body)).params[0];
    calls.push(message);
    const info = message === "getNetworkInfo";
    if (!info && message !== "getChainIdentity") {
      expect(message).toBe("getBlockByNumber");
      expect(data.blockNumber).toBe(0);
    }
    const response = message === "getChainIdentity" ? rig?.chain
      : info ? { nodeVersion: { version, commit: rig?.deployment.payload.commit, dirty: false, ...answer(calls) },
        chainId: rig?.signatureChainId, forks: schedule({
          referenceBlockRoom10: { activationHeight: 0, activated: true, currentHeight: ++currentHeight },
          signatureDomain: { activationHeight: rig?.signatureDomainActivationHeight, activated: true, currentHeight },
          gasFeeSeparation: { activationHeight: 9000, activated: false, currentHeight, treasuryAddress: "0x" + "cd".repeat(32) } }) }
      : { number: 0, status: "confirmed", hash: pins.chainIdentity };
    return Response.json({ result: 200, response, require_reply: false, extra: info ? null : "" });
  };
  const owner = createNodeTransportOwner({ ...pins, fetchImpl });
  const put = vi.fn(async () => { throw new Error("unexpected journal write"); });
  const effect = vi.fn((method: string) => { throw new Error(method); });
  const boundary: Record<string, () => unknown> = Object.fromEntries(BOUNDARY_METHODS.map((method: string) => [method, () => effect(method)]));
  const hold = vi.fn(() => owner.acquireConnectionFence({ address }));
  if (allowLease) boundary.holdFence = hold;
  const lock = vi.fn((_: string, work: () => unknown) => work());
  const get = vi.fn(async () => undefined);
  const journal = { get, put, entries: async () => [], withWalletLock: lock, putPaymentPair: put,
    appendUnderLock: put, withOwnedOrAcquiredLane: lock };
  const transport = createDevnetNativeTransport({ expected: pins, transportOwner: owner, fetchImpl: owner.fetchImpl,
    boundary, journal });
  const observer = createSourceObserver({ owner, record, timeoutMs: 10000 });
  return { owner, calls, put, get, lock, effect, hold, observe: () => observer.bind(),
    open: (stopped = () => false) => openKeystoreWalletSession({ owner, journal, stopped,
      identityRecord: record, expectedAddress: address, keystorePath: "/unused",
      passphrase: "unused", approve: () => true, feeCeilingOs: "1" }),
    bind: () => transport.binding({ phase: "bind", address }),
    lease: (binding: unknown) => transport.binding({ phase: "signature", address, binding }),
    release: (leaseId: string) => transport.binding({ phase: "release", address, leaseId }),
    repair: () => transport.binding({ phase: "readback", address, hash: "12".repeat(32) }) };
}

it("binds an ordinary purchase to the transport owner's genesis without signing or sending", async () => {
  const world = purchase();
  try {
    const { binding, pending } = await world.bind();
    expect(pending).toBeNull();
    expect(binding.connectionId).toBe(world.owner.local.connectionId);
    expect(binding.chainIdentity).toBe(ordinary.chainIdentity);
    expect(world.calls).toContain("getBlockByNumber");
    expect(world.put).not.toHaveBeenCalled();
  } finally { world.owner.close(); }
});

it("keeps local status available and refuses mismatches before buying, opening a key or entering repair", () => profiled(async () => {
  for (const patch of [{ dirty: true }, { commit: "a".repeat(40) }, { version: "other" }, { commitShort: "bad" },
    { commit: undefined }, { dirty: undefined }, { commit: undefined, dirty: undefined }]) {
    const world = purchase(() => patch);
    try {
      expect(world.owner.currentLocal().endpoint).toBe(endpoint);
      expect(world.calls).toEqual([]);
      await expect(world.bind()).rejects.toThrow(/signed|proof connection/);
      await expect(world.repair()).rejects.toThrow(/signed|proof connection/);
      expect(world.put).not.toHaveBeenCalled();
      expect(world.calls).not.toContain("getBlockByNumber");
      expect(world.owner.getContext().endpoint).toBe(endpoint);
    } finally { world.owner.close(); }
    // Exercise both refusals on fresh owners, without a previous bind poisoning the route.
    for (const step of ["repair", "open"] as const) {
      const fresh = purchase(() => patch);
      try {
        await expect(fresh[step]()).rejects.toThrow(/signed|proof connection/);
        expect(fresh.lock).not.toHaveBeenCalled();
        expect(fresh.get).not.toHaveBeenCalled();
        expect(fresh.put).not.toHaveBeenCalled();
        expect(fresh.effect).not.toHaveBeenCalled();
        expect(readPhrase).not.toHaveBeenCalled();
      } finally { fresh.owner.close(); }
    }
  }
  const wrong = purchase(undefined, false, other);
  try {
    await expect(wrong.open()).rejects.toThrow(/signed/);
    expect(readPhrase).not.toHaveBeenCalled();
  } finally { wrong.owner.close(); }
}));

it("requires no build fields or network-info read to open an ordinary wallet", async () => {
  for (const build of [{ commit: undefined }, { commit: "a".repeat(40), dirty: undefined }, { commit: undefined, dirty: undefined }]) {
    const world = purchase(() => build);
    try {
      await world.bind();
      await expect(world.open()).rejects.toThrow("offline keystore boundary");
      expect(readPhrase).toHaveBeenCalledOnce();
      expect(world.calls).not.toContain("getNetworkInfo");
      expect(world.put).not.toHaveBeenCalled();
    } finally { world.owner.close(); }
  }
});

it("opens only on the signed endpoint and chain and keeps passive reads available", () => profiled(async () => {
  const world = purchase();
  try {
    await expect(world.open()).rejects.toThrow("offline keystore boundary");
    expect(readPhrase).toHaveBeenCalledOnce();
    await expect(world.owner.checkRoute({ chainIdentity: ordinary.chainIdentity })).rejects.toThrow(/signed/);
    expect((await world.observe()).chainIdentity).toBe(activeRig()!.chain.genesisHash);
    expect(world.calls).toContain("getBlockByNumber");
  } finally { world.owner.close(); }
}));

it("grants a purchase signature lease on the bound connection without a signature or dispatch", async () => {
  const world = purchase(undefined, true);
  try {
    const { binding } = await world.bind();
    const lease = await world.lease(binding);
    expect(lease.binding.connectionId).toBe(world.owner.local.connectionId);
    expect(lease.leaseId).toMatch(/^[a-f0-9]{32}$/);
    expect(world.hold).toHaveBeenCalledOnce();
    expect(world.effect).not.toHaveBeenCalled();
    expect(world.put).not.toHaveBeenCalled();
    expect(await world.release(lease.leaseId)).toEqual({ released: true });
    await expect(world.open()).rejects.toThrow("offline keystore boundary");
    expect(readPhrase).toHaveBeenCalledOnce();
    expect(world.calls).not.toContain("getNetworkInfo");
  } finally { world.owner.close(); }
});

it("rechecks the stop after waiting for the node and before reading the key", () => profiled(async () => {
  let stopped = false;
  const world = purchase(() => { stopped = true; return {}; });
  try {
    await expect(world.open(() => stopped)).rejects.toMatchObject({ code: "writes_stopped" });
    expect(readPhrase).not.toHaveBeenCalled();
  } finally { world.owner.close(); }
}));

it("refuses a route change after binding, before a lease, repair lock or key, and still reads", () => profiled(async () => {
  for (const step of ["lease", "repair", "open", "bind"] as const) {
    let builtAt = "one";
    const world = purchase(() => ({ builtAt }));
    try {
      const { binding } = await world.bind();
      world.get.mockClear();
      builtAt = "two";
      await expect(step === "lease" ? world.lease(binding) : world[step]()).rejects.toThrow(/signed|proof connection/);
      expect(world.effect).not.toHaveBeenCalled();
      expect(world.lock).not.toHaveBeenCalled();
      expect(world.get).not.toHaveBeenCalled();
      expect(world.put).not.toHaveBeenCalled();
      expect(readPhrase).not.toHaveBeenCalled();
      expect((await world.observe()).connectionId).toBe(binding.connectionId);
    } finally { world.owner.close(); }
  }
}));

type Forks = Record<string, Record<string, unknown>>;
for (const [what, change] of [
  ["its activation height", forks => { forks.gasFeeSeparation!.activationHeight = 9001; }],
  ["its state", forks => { forks.gasFeeSeparation!.activated = true; }],
  ["its treasury", forks => { forks.gasFeeSeparation!.treasuryAddress = "0x" + "ef".repeat(32); }],
  ["its name", forks => { forks.renamed = forks.gasFeeSeparation!; delete forks.gasFeeSeparation; }],
  ["the number of rules", forks => { delete forks.gasFeeSeparation; }],
  ["an additional rule", forks => { forks.additional = { activationHeight: 9000, activated: false, currentHeight: 1 }; }],
  ["an additional field", forks => { forks.gasFeeSeparation!.additional = 1; }],
  ["a height under another name", forks => { forks.gasFeeSeparation!.currentheight = 1; }],
] as [string, (forks: Forks) => void][]) {
  it(`keeps the signed route while blocks arrive, and refuses a later change of a rule: ${what}`, () => profiled(async () => {
    let changed = false;
    const world = purchase(undefined, true, endpoint, forks => { if (changed) change(forks); return forks; });
    try {
      const { binding } = await world.bind();
      for (let block = 0; block < 3; block++) {
        const lease = await world.lease(binding);
        expect(await world.release(lease.leaseId)).toEqual({ released: true });
      }
      expect(world.calls.filter(call => call === "getNetworkInfo").length).toBeGreaterThan(3);
      changed = true;
      await expect(world.lease(binding)).rejects.toThrow(/signed|proof connection/);
      changed = false;
      await expect(world.lease(binding)).rejects.toThrow(/proof connection/);
      expect(world.effect).not.toHaveBeenCalled();
      expect(world.put).not.toHaveBeenCalled();
    } finally { world.owner.close(); }
  }));
}

it("does not return a binding when the node answer changes during the genesis read", () => profiled(async () => {
  const world = purchase(calls => ({ builtAt: calls.includes("getBlockByNumber") ? "two" : "one" }));
  try {
    await expect(world.bind()).rejects.toThrow(/signed|proof connection/);
    expect(world.calls).toContain("getBlockByNumber");
    expect(world.get).not.toHaveBeenCalled();
    expect(world.put).not.toHaveBeenCalled();
    expect(world.effect).not.toHaveBeenCalled();
  } finally { world.owner.close(); }
}));


it("refuses a redirected answer without a profile", async () => {
  const owner = createNodeTransportOwner({ ...ordinary, fetchImpl: async () => ({ redirected: true }) });
  try {
    await expect(owner.fetchImpl(new URL(ordinary.endpoint), {})).rejects.toThrow();
  } finally { owner.close(); }
});
