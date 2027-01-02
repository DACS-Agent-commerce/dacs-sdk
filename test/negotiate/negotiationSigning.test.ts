import "../wire/private/revision.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  createDurableRfqLifecycleClient, createFsDurableRfqLifecycleStore, durableRfqLifecycleTransitionViolation,
  type DurableRfqLifecycleRecord, type DurableRfqLifecycleRole, type DurableRfqLifecycleStore,
  deadlineOf, type NegotiationSignature,
} from "../../src/negotiate/index.js";
import { GENERATED_AT_SKEW_MS } from "../../src/negotiate/rfqAgreement.js";
import { approvalOf } from "../support/negotiationApproval.js";
import { agreedTalk, proposalOf, talk } from "../support/negotiationConnection.js";
import { JOB_ID, NOW, buyer, listing, seller as sellerParty } from "../support/negotiationTalk.js";

type Store = DurableRfqLifecycleStore<NegotiationSignature>;
type Saved = Readonly<DurableRfqLifecycleRecord<NegotiationSignature>>;
const unknown = { status: "indeterminate", reason: "Agreement signing outcome is unknown" };

async function signing(role: DurableRfqLifecycleRole, disk?: Store) {
  const offered = listing();
  offered.terms.deadlineSecAfterCommit = 800;
  const pair = await agreedTalk({ offered, [role]: disk ? { store: disk } : {} });
  const side = pair[role];
  const base = side.options.store;
  const approval = approvalOf(await pair.buyer.record(), NOW);
  const packet = role === "seller" ? await proposalOf(pair.buyer) : undefined;
  const hook = { afterReserve: (async () => {}) as (record: Saved) => Promise<void>, now: () => NOW };
  const store: Store = {
    ...base,
    async compareAndSwap(...args) {
      const result = await base.compareAndSwap(...args);
      if (result.status === "written" && result.record.agreementSigning === "reserved" && !result.record.agreement) {
        await hook.afterReserve(result.record);
      }
      return result;
    },
  };
  const attempt = async (target = store, agreementSigner = side.options.agreementSigner, approved = approval) => {
    const client = createDurableRfqLifecycleClient({ ...side.options, agreementSigner, store: target, nowMs: () => hook.now() });
    return packet ? client.receive(packet) : client.startAgreement(JOB_ID, approved);
  };
  return { ...side, hook, attempt, base, store, sent: pair.sent[role] };
}

describe.each(["buyer", "seller"] as const)("%s signing reservation", (role) => {
  test("a failed last clock read gives only this attempt back and a retry signs once", async () => {
    const { hook, attempt, record, signAgreement } = await signing(role);
    hook.afterReserve = async () => { hook.now = () => { throw new Error("clock unavailable"); }; };
    expect((await attempt()).status).toBe("indeterminate");
    expect(signAgreement).not.toHaveBeenCalled();
    expect((await record()).agreementSigning).toBe("unattempted");
    hook.now = () => NOW;
    hook.afterReserve = async () => {};
    expect((await attempt()).status).toBe("ready");
    expect((await attempt()).status).toBe("duplicate");
    expect(signAgreement).toHaveBeenCalledTimes(1);
  });

  test("an exception inside the signer never gives the reservation back", async () => {
    const { attempt, record, signAgreement } = await signing(role);
    signAgreement.mockImplementationOnce(() => { throw new Error("signer stopped"); });
    expect(await attempt()).toMatchObject(unknown);
    expect(await attempt()).toMatchObject(unknown);
    expect((await record()).agreementSigning).toBe("reserved");
    expect(signAgreement).toHaveBeenCalledTimes(1);
  });

  test("restart with only the saved reservation gives no authority to undo it", { timeout: 30_000 }, async () => {
    const parent = await mkdtemp(join(tmpdir(), "rfq-reservation-"));
    try {
      const options = { dir: join(parent, "records"), role, integrityKey: randomBytes(32) };
      const disk = () => createFsDurableRfqLifecycleStore<NegotiationSignature>(options);
      const { hook, attempt, record, signAgreement } = await signing(role, await disk());
      hook.afterReserve = async () => { throw new Error("lost process after disk write"); };
      expect((await attempt()).status).toBe("indeterminate");
      const saved = await record();
      expect(saved.agreementSigning).toBe("reserved");
      const restarted = await disk();
      expect((await restarted.compareAndSwap(role, JOB_ID, saved.revision, {
        ...saved, revision: saved.revision + 1, agreementSigning: "unattempted",
      })).status).toBe("corrupt");
      expect(await attempt(restarted)).toMatchObject(unknown);
      expect(await record()).toEqual(saved);
      expect(signAgreement).not.toHaveBeenCalled();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("a different writer's revision survives a failed last check", async () => {
    const { hook, attempt, base, record, signAgreement } = await signing(role);
    let other: Saved | undefined;
    hook.afterReserve = async saved => {
      const result = await base.compareAndSwap(role, JOB_ID, saved.revision, {
        ...saved, revision: saved.revision + 1,
      });
      if (result.status === "written") other = result.record;
      hook.now = () => { throw new Error("clock unavailable"); };
    };
    await attempt();
    expect(other?.agreementSigning).toBe("reserved");
    expect(await record()).toEqual(other);
    hook.now = () => NOW;
    expect(await attempt()).toMatchObject(unknown);
    expect(signAgreement).not.toHaveBeenCalled();
  });
});

test("a failed final check releases both buyer reservations before an aggregate signature", async () => {
  const { hook, attempt, record } = await signing("buyer");
  let calls = 0;
  const signer = {
    party: buyer.claim, algorithm: "sr1-aggregate" as const,
    sign: () => { calls += 1; return new Uint8Array(64); },
  };
  hook.afterReserve = async (saved) => {
    expect(saved.proposalPending).toBe(true);
    hook.now = () => { throw new Error("clock unavailable"); };
  };
  expect((await attempt(undefined, signer)).status).toBe("indeterminate");
  expect(calls).toBe(0);
  const released = await record();
  expect(released.agreementSigning).toBe("unattempted");
  expect(released.proposalPending).toBeUndefined();
  hook.now = () => NOW;
  hook.afterReserve = async () => {};
  expect((await attempt(undefined, signer)).status).toBe("ready");
  expect(calls).toBe(1);
});

test("buyer skew before signing permits a retry with a new approval even across filesystem snapshots", { timeout: 30_000 }, async () => {
  const parent = await mkdtemp(join(tmpdir(), "rfq-clock-"));
  try {
    const disk = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
      dir: join(parent, "records"), role: "buyer", integrityKey: randomBytes(32),
    });
    const { hook, attempt, record, signAgreement } = await signing("buyer", disk);
    hook.afterReserve = async () => { hook.now = () => NOW + GENERATED_AT_SKEW_MS + 1; };
    expect(await attempt()).toMatchObject({
      status: "rejected", code: "negotiation.turn_late", record: { agreementSigning: "unattempted" },
    });
    expect(signAgreement).not.toHaveBeenCalled();
    expect((await record()).agreementSigning).toBe("unattempted");
    hook.now = () => NOW;
    // The record keeps the later time it was released at, so the first approval stays too old.
    expect(await attempt(disk)).toMatchObject({
      status: "rejected", reason: "RFQ agreement generation time is too far from this side's clock",
    });
    expect(signAgreement).not.toHaveBeenCalled();
    const renewed = approvalOf(await record(), NOW + GENERATED_AT_SKEW_MS + 1);
    expect((await attempt(disk, undefined, renewed)).status).toBe("ready");
    expect((await attempt(disk, undefined, renewed)).status).toBe("duplicate");
    expect(signAgreement).toHaveBeenCalledTimes(1);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test.each([
  ["clock skew", () => NOW + GENERATED_AT_SKEW_MS + 1],
  ["delivery deadline", () => NOW + 800_001],
  ["unavailable clock", () => { throw new Error("clock unavailable"); }],
] as const)("buyer reports unknown after signing followed by %s", async (_reason, clock) => {
  const { hook, attempt, record, signAgreement, sent } = await signing("buyer");
  signAgreement.mockImplementationOnce(bytes => {
    const signature = buyer.sign(bytes);
    hook.now = clock;
    return signature;
  });
  expect(await attempt()).toMatchObject(unknown);
  hook.now = () => NOW;
  expect(await attempt()).toMatchObject(unknown);
  const saved = await record();
  expect(saved.agreementSigning).toBe("reserved");
  expect(saved.agreement).toBeUndefined();
  expect(signAgreement).toHaveBeenCalledTimes(1);
  expect(sent).not.toContain("agreement-proposal");
});

test("a late seller signature stays unknown through replay and the review timeout", async () => {
  const { hook, attempt, record, signAgreement, sent, options } = await signing("seller");
  signAgreement.mockImplementationOnce(bytes => {
    const signature = sellerParty.sign(bytes);
    hook.now = () => NOW + 800_001;
    return signature;
  });
  expect(await attempt()).toMatchObject(unknown);
  expect(await attempt()).toMatchObject(unknown);
  const saved = await record();
  expect(saved.agreementSigning).toBe("reserved");
  expect(saved.agreement).toBeUndefined();
  const limit = saved.agreementProposal!.arrivedAt + saved.session.timeoutMs;
  hook.now = () => limit + 1;
  const restarted = createDurableRfqLifecycleClient({ ...options, nowMs: hook.now });
  expect(await restarted.getStatus(JOB_ID)).toMatchObject({
    status: "ok", record: {
      session: { status: "timed-out" }, failure: { class: "timeout" }, agreementSigning: "reserved",
    },
  });
  expect(await attempt()).toMatchObject(unknown);
  expect(signAgreement).toHaveBeenCalledTimes(1);
  expect(sent).not.toContain("agreement-contribution");
  expect((await record()).outbox).toEqual(saved.outbox);
});

async function pendingAccept() {
  const pair = await talk({ seller: { mayCosign: () => true } });
  await pair.offered("9");
  pair.fates.seller.push("answer lost");
  await pair.seller.client.sendAccept(JOB_ID);
  await pair.buyer.deliver();
  expect((await pair.seller.record()).session.status).toBe("open");
  return { ...pair, packet: await proposalOf(pair.buyer) };
}

test("the seller's own refused stop ends the talk, and the buyer's proposal cannot overrule it", async () => {
  const { seller, fates, packet } = await pendingAccept();
  const client = createDurableRfqLifecycleClient({
    ...seller.options,
    transport: {
      ...seller.options.transport,
      reconcile: async () => ({ disposition: "indeterminate", reason: "still no accept receipt" }),
    },
  });
  fates.seller.push("refused");
  await client.sendAbort(JOB_ID);
  const stopped = {
    session: { status: "aborted" },
    outbox: [{ state: "indeterminate" }, { state: "rejected" }],
    agreementSigning: "unattempted",
  };
  expect(await seller.record()).toMatchObject(stopped);
  for (const receiver of [client, seller.client]) {
    expect((await receiver.receive(packet)).status).toBe("rejected");
    const saved = await seller.record();
    expect(saved).toMatchObject(stopped);
    expect(saved.agreement).toBeUndefined();
  }
  expect(seller.signAgreement).not.toHaveBeenCalled();
});

test("a revision change while open retries verification before the one seller signature", async () => {
  const { seller, packet } = await pendingAccept();
  let openChecks = 0;
  let update: string | undefined;
  const client = createDurableRfqLifecycleClient({
    ...seller.options,
    async verifyAgreementContribution(input) {
      const current = await seller.record();
      if (input.role === "buyer" && current.session.status === "open" && ++openChecks === 1) {
        const written = await seller.options.store.compareAndSwap("seller", JOB_ID, current.revision, {
          ...current, revision: current.revision + 1,
        });
        update = written.status;
      }
      return seller.options.verifyAgreementContribution(input);
    },
  });
  const result = await client.receive(packet);
  expect(update).toBe("written");
  expect(result.status).toBe("ready");
  expect(openChecks).toBe(2);
  expect(seller.signAgreement).toHaveBeenCalledTimes(1);
  expect((await seller.record()).agreement?.finalized?.signatures).toHaveLength(2);
});

test("authenticated clock skew cannot hide an expired first-arrival review", async () => {
  const pair = await talk({ offered: { ...listing(), terms: { deadlineSecAfterCommit: 3_600 } } });
  await pair.offered();
  await pair.countered();
  pair.clock(NOW + 100_000);
  await pair.buyer.client.sendAccept(JOB_ID);
  await pair.seller.deliver();
  const before = await pair.seller.record();
  const arrival = NOW + 25_000;
  const packet = await proposalOf(pair.buyer, arrival + GENERATED_AT_SKEW_MS + 1);
  const client = createDurableRfqLifecycleClient({
    ...pair.seller.options, numberFloor: () => 0, mayConfirmReply: () => true,
    firstArrival: () => arrival, firstSubmitted: () => null,
  });
  const limit = arrival + before.session.timeoutMs;
  pair.clock(limit);
  expect((await client.receive(packet)).status).toBe("indeterminate");
  expect(await pair.seller.record()).toEqual(before);
  pair.clock(limit + 1);
  expect(await client.receive(packet)).toMatchObject({ status: "rejected", code: "negotiation.turn_late" });
  const ended = await pair.seller.record();
  expect(ended.failure?.class).toBe("timeout");
  expect(ended.agreementProposal).toBeUndefined();
  expect(ended.draft).toBeUndefined();
  expect(pair.seller.signAgreement).not.toHaveBeenCalled();
});

test("preflight and locked validation can check the same pre-signer undo", async () => {
  const { base, attempt, hook, record, signAgreement, store } = await signing("buyer");
  let saved: Saved | undefined;
  let preflight: string | null | undefined;
  let after: (() => string | null) | undefined;
  hook.afterReserve = async prior => {
    saved = prior;
    hook.now = () => { throw new Error("clock unavailable"); };
  };
  const checking: Store = {
    ...store,
    async compareAndSwap(...args) {
      const next = args[3];
      if (saved && next.agreementSigning === "unattempted") {
        const prior = saved;
        after = AsyncLocalStorage.bind(() => durableRfqLifecycleTransitionViolation(prior, next));
        preflight = after();
        if (preflight) return { status: "corrupt", reason: preflight };
      }
      return store.compareAndSwap(...args);
    },
  };
  expect((await attempt(checking)).status).toBe("indeterminate");
  expect(preflight).toBeNull();
  expect((await record()).agreementSigning).toBe("unattempted");
  expect(after!()).toBe("Agreement signing state cannot be reset");
  expect(signAgreement).not.toHaveBeenCalled();
  hook.now = () => NOW;
  expect((await attempt(base)).status).toBe("ready");
  expect(signAgreement).toHaveBeenCalledTimes(1);
});

test.each(["buyer", "seller"] as const)("%s undo saves the last trusted time before signing", async role => {
  const { hook, attempt, record, signAgreement } = await signing(role);
  const late = NOW + 800_001;
  hook.afterReserve = async () => { hook.now = () => late; };
  expect(await attempt()).toMatchObject({ status: "rejected", code: "negotiation.turn_late" });
  expect(await record()).toMatchObject({ agreementSigning: "unattempted", updatedAt: late });
  hook.now = () => NOW;
  expect((await attempt()).status).toBe("rejected");
  expect(signAgreement).not.toHaveBeenCalled();
});

test("a refused buyer stop cannot obscure an unresolved signature", async () => {
  const pair = await agreedTalk();
  const { buyer: ours } = pair;
  const approval = approvalOf(await ours.record(), NOW);
  ours.signAgreement.mockImplementationOnce(() => { throw new Error("signer stopped"); });
  expect(await ours.client.startAgreement(JOB_ID, approval)).toMatchObject(unknown);
  pair.fates.buyer.push("refused");
  await ours.client.sendAbort(JOB_ID);
  const saved = await ours.record();
  expect(saved.session.status).toBe("accepted");
  expect(saved.outbox.at(-1)?.state).toBe("rejected");
  expect(await ours.client.startAgreement(JOB_ID, approval)).toMatchObject(unknown);
  expect(await ours.record()).toEqual(saved);
  expect(ours.signAgreement).toHaveBeenCalledTimes(1);
});

test.each(["buyer", "seller"] as const)("%s cannot prove refusal from a lost signature write", async role => {
  const { base, attempt, record, signAgreement, sent } = await signing(role);
  const losing: Store = {
    ...base,
    async compareAndSwap(...args) {
      if (args[3].agreement) return { status: "missing" };
      return base.compareAndSwap(...args);
    },
  };
  expect((await attempt(losing)).status).toBe("indeterminate");
  expect(await attempt()).toMatchObject(unknown);
  expect((await record()).agreementSigning).toBe("reserved");
  expect(signAgreement).toHaveBeenCalledTimes(1);
  expect(sent).not.toContain(role === "buyer" ? "agreement-proposal" : "agreement-contribution");
});

test("a signed proposal that cannot fit is reported as too long, never sent and never signed again", async () => {
  const { attempt, record, sent, client } = await signing("buyer");
  let calls = 0;
  const signer = {
    party: buyer.claim, algorithm: "sr1-aggregate" as const,
    sign: () => { calls += 1; return new Uint8Array(13_000); },
  };
  const tooLong = { status: "rejected", code: "negotiation.message_too_large", sentence: "Your Agreement proposal is too long. It wasn't sent." };
  expect(await attempt(undefined, signer)).toMatchObject(tooLong);
  expect(await attempt(undefined, signer)).toMatchObject(tooLong);
  expect(await client.resumeOutbox(JOB_ID)).toMatchObject(tooLong);
  expect(await record()).toMatchObject({ agreementSigning: "reserved", failure: { class: "proposal" } });
  expect(calls).toBe(1);
  expect(sent).not.toContain("agreement-proposal");
});

test("a channel signer error leaves the saved draft outcome unknown", async () => {
  const { seller, sent } = await agreedTalk();
  seller.signMessage.mockImplementationOnce(() => { throw new Error("signer stopped"); });
  const count = sent.seller.length;
  expect((await seller.client.sendAbort(JOB_ID)).status).toBe("indeterminate");
  expect((await seller.record()).draft?.type).toBe("abort");
  expect(sent.seller).toHaveLength(count);
});

test("an unreadable buyer reservation cannot prove a refusal after restart", async () => {
  const { base, attempt, record, signAgreement } = await signing("buyer");
  signAgreement.mockImplementationOnce(() => { throw new Error("signer stopped"); });
  expect(await attempt()).toMatchObject(unknown);
  const saved = await record();
  const unreadable: Store = { ...base, load: () => ({ status: "missing" }) };
  expect((await attempt(unreadable)).status).toBe("indeterminate");
  expect(await record()).toEqual(saved);
  expect(await attempt(base)).toMatchObject(unknown);
  expect(signAgreement).toHaveBeenCalledTimes(1);
});

describe.each(["turn", "agreement-proposal"] as const)("signed %s", kind => {
  test.each([
    "missing before publish", "corrupt after publish", "unsupported after publish",
    "lost receipt write", "receipt conflicts", "expired before publish", "delivery refused",
  ] as const)("%s cannot turn a signature into a rejection", async fault => {
    const { buyer: ours, sent, fates } = await agreedTalk();
    const before = await ours.record();
    const count = sent.buyer.length;
    const signer = kind === "turn" ? ours.signMessage : ours.signAgreement;
    signer.mockClear();
    const base = ours.options.store;
    let staged = false;
    let now = NOW;
    const store: Store = {
      ...base,
      load(...args) {
        if (staged && fault === "missing before publish") return { status: "missing" };
        if (sent.buyer.length > count) {
          if (fault === "corrupt after publish") return { status: "corrupt", reason: "unreadable" };
          if (fault === "unsupported after publish") return { status: "unsupported", version: 99 };
        }
        return base.load(...args);
      },
      async compareAndSwap(...args) {
        if (staged && fault === "lost receipt write") return { status: "missing" };
        if (staged && fault === "receipt conflicts") return { status: "stale" };
        const saved = await base.compareAndSwap(...args);
        if (saved.status === "written" && saved.record.outbox.length > before.outbox.length) {
          staged = true;
          if (fault === "expired before publish") now = deadlineOf(saved.record) + 1;
        }
        return saved;
      },
    };
    if (fault === "delivery refused") fates.buyer.push("refused");
    const client = createDurableRfqLifecycleClient({ ...ours.options, store, nowMs: () => now });
    const result = kind === "turn"
      ? await client.sendAbort(JOB_ID)
      : await client.startAgreement(JOB_ID, approvalOf(before, NOW));
    const saved = await ours.record();
    const entry = saved.outbox.at(-1)!;
    expect(entry.packet.kind).toBe(kind);
    expect(signer).toHaveBeenCalledTimes(1);
    expect(sent.buyer).toHaveLength(count + (fault.endsWith("before publish") ? 0 : 1));
    expect(result.status).toBe("indeterminate");
    if (fault === "expired before publish") {
      expect(saved.failure?.class).toBe("timeout");
    } else if (fault === "delivery refused") {
      expect(entry.state).toBe("rejected");
      if (kind === "agreement-proposal") {
        expect(saved.failure?.class).toBe("transport");
      } else {
        now = deadlineOf(saved) + 1;
        expect(await client.getStatus(JOB_ID)).toMatchObject({ status: "ok", record: { failure: { class: "timeout" } } });
      }
    } else {
      expect(entry.state).toBe("pending");
      expect((await ours.client.resumeOutbox(JOB_ID)).status).toBe("ready");
      expect((await ours.record()).outbox.at(-1)).toMatchObject({ state: "acknowledged", packet: entry.packet });
      expect(sent.buyer).toHaveLength(count + 1);
    }
    expect(signer).toHaveBeenCalledTimes(1);
  });
});

test.each(["ed25519", "sr1-aggregate"] as const)("a reserved %s buyer reaches timeout without signing again", async algorithm => {
  const { attempt, record, options } = await signing("buyer");
  let calls = 0;
  const signer = { party: buyer.claim, algorithm, sign: () => { calls++; throw new Error("signer stopped"); } };
  expect(await attempt(undefined, signer)).toMatchObject(unknown);
  const saved = await record();
  expect(saved.proposalPending).toBe(algorithm === "ed25519" ? undefined : true);
  const client = createDurableRfqLifecycleClient({ ...options, agreementSigner: signer, nowMs: () => deadlineOf(saved) + 1 });
  expect(await client.getStatus(JOB_ID)).toMatchObject({
    status: "ok", record: { failure: { class: "timeout" }, session: { status: "timed-out" }, agreementSigning: "reserved" },
  });
  expect((await record()).proposalPending).toBeUndefined();
  expect(await client.startAgreement(JOB_ID, approvalOf(saved, NOW))).toMatchObject(unknown);
  expect(calls).toBe(1);
});

test("a draft with unknown signing outcome can time out without another call", async () => {
  const { seller } = await agreedTalk();
  seller.signMessage.mockClear().mockImplementationOnce(() => { throw new Error("signer stopped"); });
  expect((await seller.client.sendAbort(JOB_ID)).status).toBe("indeterminate");
  const saved = await seller.record();
  expect(saved.draft?.type).toBe("abort");
  const client = createDurableRfqLifecycleClient({ ...seller.options, nowMs: () => deadlineOf(saved) + 1 });
  expect(await client.getStatus(JOB_ID)).toMatchObject({
    status: "ok", record: { failure: { class: "timeout" }, session: { status: "timed-out" } },
  });
  await client.resumeOutbox(JOB_ID);
  expect(seller.signMessage).toHaveBeenCalledTimes(1);
});
