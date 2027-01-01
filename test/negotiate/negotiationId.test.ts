import "../wire/private/revision.js";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { canonicalize } from "../../src/canonical/jcs.js";
import {
  createDurableRfqLifecycleClient,
  createFsDurableRfqLifecycleStore,
  createInMemoryDurableRfqLifecycleStore,
  createInMemoryRfqLifecycleNetwork,
  negotiationChannelId,
  openRfqSession,
  type DurableRfqLifecycleStore,
  type NegotiationSeed,
} from "../../src/negotiate/index.js";
import {
  BUYER_NONCE, JOB_ID, NOW, SELLER_NONCE,
  agreementSigner, buyer, listing, openInput, party, seller, vetted,
} from "../support/negotiationTalk.js";

const SEED: NegotiationSeed = {
  jobId: JOB_ID,
  listingRef: {
    listingId: "example-item",
    version: 3,
    contentHash: "220f0fc24d382e75f1939c9f74321cf5b780270b11f6e80f3b393fdd5e35d316",
  },
  buyer: buyer.claim,
  seller: seller.claim,
  buyerNonce: BUYER_NONCE,
  sellerNonce: SELLER_NONCE,
};

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function client(
  store: DurableRfqLifecycleStore = createInMemoryDurableRfqLifecycleStore(),
  nowMs = () => NOW,
  self = buyer,
) {
  return createDurableRfqLifecycleClient({
    role: "buyer",
    store,
    transport: createInMemoryRfqLifecycleNetwork().transport,
    signChannelMessage: () => { throw new Error("nothing is signed while a talk opens"); },
    agreementSigner: agreementSigner(self),
    verifyAgreementContribution: () => "error",
    nowMs,
  });
}

describe("the identifier of a negotiation", () => {
  test("has its fixed value for the example", () => {
    expect(negotiationChannelId(SEED)).toBe("39564c14195aa7a696fd18b95ab899589fa1a52d919ec76dc07f0001b315fc95");
  });

  test("changes with the job, the Listing, each party and each fresh value", () => {
    const { listingRef } = SEED;
    const others: NegotiationSeed[] = [
      { ...SEED, jobId: "01KD9Q0V3M0000000000000002" },
      { ...SEED, listingRef: { ...listingRef, listingId: "other-item" } },
      { ...SEED, listingRef: { ...listingRef, version: 4 } },
      { ...SEED, listingRef: { ...listingRef, contentHash: "0".repeat(64) } },
      { ...SEED, buyer: party(3).claim },
      { ...SEED, seller: party(3).claim },
      { ...SEED, buyerNonce: "3".repeat(64) },
      { ...SEED, sellerNonce: "3".repeat(64) },
      { ...SEED, buyerNonce: SELLER_NONCE, sellerNonce: BUYER_NONCE },
    ];
    expect(new Set([SEED, ...others].map(negotiationChannelId)).size).toBe(others.length + 1);
  });

  test.each(["", "1".repeat(63), "A".repeat(64), `${"1".repeat(64)}\n`])("refuses %j as a fresh value", (value) => {
    expect(() => negotiationChannelId({ ...SEED, buyerNonce: value })).toThrow(/fresh value/);
    expect(() => negotiationChannelId({ ...SEED, sellerNonce: value })).toThrow(/fresh value/);
  });
});

describe("opening a negotiation", () => {
  const open = (parameters: Record<string, unknown>) =>
    openRfqSession({ ...openInput(listing(parameters)), startedAt: NOW }, () => "pass");

  test.each([
    { maxTurns: 5 },
    { timeoutSec: 59 },
    { timeoutSec: 14_401 },
    { rfqInitiator: "seller" },
    { channelSubnet: "a-channel-of-the-seller" },
  ])("refuses a Listing with %j", async (parameters) => {
    await expect(open(parameters)).resolves.toEqual({
      decision: "fail",
      code: "negotiation.talk_limits",
      sentence: "This Listing uses a number of turns, a time limit or a channel this app doesn't support.",
      reason: "negotiation refused: negotiation.talk_limits",
    });
    await expect(client().open(openInput(listing(parameters)))).resolves.toMatchObject({
      status: "rejected",
      code: "negotiation.talk_limits",
    });
  });

  test.each([
    { maxTurns: 2 }, { maxTurns: 4 }, { timeoutSec: 60 }, { timeoutSec: 14_400 }, { rfqInitiator: "buyer" },
  ])("accepts a Listing with %j", async (parameters) => {
    await expect(open(parameters)).resolves.toMatchObject({ decision: "pass", state: { expectedSender: buyer.claim } });
  });

  test("works out the identifier from its own data and saves both fresh values", async () => {
    const input = openInput();
    const opened = await client().open(input);
    const { listingId, version, contentHash } = input.verifiedListing.pin;
    expect(opened).toMatchObject({
      status: "ready",
      record: {
        storeVersion: 2,
        channelId: negotiationChannelId({ ...SEED, listingRef: { listingId, version, contentHash } }),
        buyerNonce: BUYER_NONCE,
        sellerNonce: SELLER_NONCE,
      },
    });
  });

  test("opening again gives the same talk, whatever the start time and the age of the identity proofs", async () => {
    const store = createInMemoryDurableRfqLifecycleStore();
    const first = await client(store).open(openInput());
    const later = client(store, () => NOW + 5_000);
    const again = await later.open({
      ...openInput(),
      buyer: vetted(buyer.claim, NOW + 4_000),
      seller: vetted(seller.claim, NOW + 4_000),
    });
    expect(first.status).toBe("ready");
    expect(again).toEqual({ status: "duplicate", record: first.record });
  });

  test("opening again ends and saves a talk whose time is over", async () => {
    const store = createInMemoryDurableRfqLifecycleStore();
    expect((await client(store).open(openInput())).status).toBe("ready");
    const later = client(store, () => NOW + 900_001);
    const again = await later.open(openInput());
    expect(again).toMatchObject({ status: "duplicate", record: { revision: 1, session: { status: "timed-out" } } });
    expect(await store.load("buyer", again.status === "duplicate" ? again.record.jobId : "")).toEqual({
      status: "ok", record: again.status === "duplicate" && again.record,
    });
  });

  test.each([
    ["another fresh value of the buyer", { buyerNonce: "3".repeat(64) }],
    ["another fresh value of the seller", { sellerNonce: "3".repeat(64) }],
    ["another version of the Listing", { verifiedListing: openInput(listing({ maxTurns: 3 })).verifiedListing }],
    ["another buyer", { buyer: vetted(party(3).claim) }, party(3)],
  ])("refuses a second talk for the same job: %s", async (_name, change, self = buyer) => {
    const store = createInMemoryDurableRfqLifecycleStore();
    const first = await client(store).open(openInput());
    const again = await client(store, () => NOW, self).open({ ...openInput(), ...change });
    expect(again).toMatchObject({
      status: "conflict",
      code: "negotiation.talk_exists",
      sentence: "This purchase already has a negotiation. Start a new purchase to negotiate again.",
    });
    expect(await store.load("buyer", JOB_ID)).toEqual({ status: "ok", record: first.record });
  });

  test("a talk that can't be saved is not opened", async () => {
    const store: DurableRfqLifecycleStore = {
      ...createInMemoryDurableRfqLifecycleStore(),
      create: () => ({ status: "unavailable", reason: "disk full" }),
    };
    await expect(client(store).open(openInput())).resolves.toMatchObject({
      status: "indeterminate",
      code: "negotiation.not_saved",
      reason: "disk full",
    });
  });

  test("a saved record of version 1 is refused and stays as it is", async () => {
    const parent = await mkdtemp(join(tmpdir(), "dacs-negotiation-id-"));
    folders.push(parent);
    const dir = join(parent, "talks");
    const integrityKey = randomBytes(32);
    const store = await createFsDurableRfqLifecycleStore({ dir, role: "buyer", integrityKey });
    await client(store).open(openInput());
    await expect(store.load("buyer", JOB_ID)).resolves.toMatchObject({ status: "ok", record: { storeVersion: 2 } });

    const path = join(dir, "records", (await readdir(join(dir, "records")))[0]!);
    const older = JSON.parse(await readFile(path, "utf8")) as { mac?: string; record: { storeVersion: number } };
    delete older.mac;
    older.record.storeVersion = 1;
    const mac = createHmac("sha256", integrityKey)
      .update(`dacs-rfq-lifecycle-local-store:v1:${canonicalize(older)}`)
      .digest("hex");
    const text = canonicalize({ ...older, mac });
    await writeFile(path, text, { mode: 0o600 });

    await expect(store.load("buyer", JOB_ID)).resolves.toEqual({ status: "unsupported", version: 1 });
    await expect(client(store).open(openInput())).resolves.toMatchObject({ status: "rejected" });
    await expect(client(store).sendAbort(JOB_ID)).resolves.toMatchObject({ status: "rejected" });
    await expect(readFile(path, "utf8")).resolves.toBe(text);
  });
});
