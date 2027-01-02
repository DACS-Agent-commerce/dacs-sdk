// One side of a price negotiation in its own process, started by test/negotiate/negotiationRestart.test.ts.
// argv[2] is its work as JSON. It counts every save, signature and sending, and kills itself right after the one
// that `stopAfter` names. What was signed and sent stays in two files, so a second process can be compared.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { sha256Hex } from "../../src/canonical/hash.js";
import { ed25519Sign, privateKeyFromSeed } from "../../src/crypto/ed25519.js";
import { ed25519Verify, publicKeyFromRaw } from "../../src/crypto/ed25519Verify.js";
import {
  createDurableRfqLifecycleClient,
  createFsDurableRfqLifecycleStore,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
  type RfqLifecyclePacket,
} from "../../src/negotiate/index.js";
import { agreementPacketOf, approvalOf } from "../support/negotiationApproval.js";
import type { ChildAnswer, ChildWork } from "../support/negotiationChild.js";

const work = JSON.parse(process.argv[2] ?? "") as ChildWork;
const steps: string[] = [];

function step(name: string): void {
  steps.push(name);
  if (steps.length === work.stopAfter) process.kill(process.pid, "SIGKILL");
}

const file = (name: string) => join(work.dir, name);
const lines = (name: string) =>
  existsSync(file(name)) ? readFileSync(file(name), "utf8").split("\n").filter((line) => line !== "") : [];

const saved = await createFsDurableRfqLifecycleStore<NegotiationSignature>({
  dir: join(work.dir, "records"),
  role: work.role,
  integrityKey: new Uint8Array(32).fill(7),
});
const store: DurableRfqLifecycleStore<NegotiationSignature> = {
  load: (...values) => saved.load(...values),
  async create(record) {
    const result = await saved.create(record);
    if (result.status === "created") step("save opening");
    return result;
  },
  async compareAndSwap(...values) {
    const result = await saved.compareAndSwap(...values);
    const { agreementProposal, agreement } = values[3];
    const waits = agreementProposal !== undefined && agreement === undefined;
    if (result.status === "written") step(waits ? "save proposal" : "save");
    return result;
  },
};

const signer = (claim: string, seed: number[]) => {
  const privateKey = privateKeyFromSeed(Uint8Array.from(seed));
  return {
    party: claim,
    algorithm: "ed25519" as const,
    sign: (bytes: Uint8Array) => Uint8Array.from(ed25519Sign(bytes, privateKey)),
  };
};
const own = signer(work.claim, work.seed);
/** What the other side says to a packet that arrived. */
const answerTo = (packet: RfqLifecyclePacket<NegotiationSignature>) => {
  const stop = packet.kind === "turn" && Buffer.from(packet.message, "base64url").includes('"type":"abort"');
  if (stop && work.stopRefused) return { disposition: "rejected" as const, reason: "a price was agreed" };
  if (packet.kind !== "turn" && work.agreementAnswer) return { disposition: work.agreementAnswer, reason: "no receipt" };
  return work.silent || (work.loseTurns && packet.kind === "turn")
    ? { disposition: "indeterminate" as const, reason: "no answer" }
    : packet.kind === "turn" ? verify(packet.packetId) : { disposition: "acknowledged" as const };
};
const times = (name: string) => new Map(lines(name).map((line) => JSON.parse(line) as [string, number]));
const submitted = times("submitted");
const proofs = times("proofs");
function stamp(name: string, id: string, savedTimes: Map<string, number>) {
  if (!savedTimes.has(id)) {
    appendFileSync(file(name), JSON.stringify([id, work.now]) + "\n");
    savedTimes.set(id, work.now);
    step(name);
  }
  return savedTimes.get(id)!;
}

function verify(id: string) {
  return { disposition: "acknowledged" as const, verifiedAt: stamp("proofs", id, proofs) };
}

const client = createDurableRfqLifecycleClient<NegotiationSignature>({
  role: work.role,
  store,
  numberFloor: () => 0,
  firstArrival: () => work.now,
  firstSubmitted: (id) => submitted.get(id) ?? null,
  mayConfirmReply: () => true,
  transport: {
    async publish(packet) {
      if (packet.kind === "turn") stamp("submitted", packet.packetId, submitted);
      appendFileSync(file("sent"), `${JSON.stringify(packet)}\n`);
      step("send");
      if (work.receipt) return { disposition: work.receipt, reason: "delivery unknown" };
      return answerTo(packet);
    },
    async reconcile(packet) {
      // The loss scenario models a transport that can prove the turn never arrived.
      if (work.loseTurns && packet.kind === "turn") return { disposition: "absent" };
      const arrived = lines("sent").some((line) => (JSON.parse(line) as { packetId: string }).packetId === packet.packetId);
      return arrived ? answerTo(packet) : { disposition: "absent" };
    },
  },
  signChannelMessage({ message, messageHash, signedBytes }, { resumed }) {
    const price = "price" in message.body ? Number(message.body.price.amount) : 0;
    if (resumed && price > (work.most ?? Infinity)) throw new Error("above the limit");
    const value = Buffer.from(own.sign(signedBytes)).toString("base64url");
    appendFileSync(file("signed"), `${message.sequence} ${messageHash}\n`);
    step("sign");
    return { signatureVersion: "1", signer: message.sender, algorithm: "ed25519", value };
  },
  agreementSigner: {
    ...own,
    algorithm: work.aggregateBytes === undefined ? own.algorithm : "sr1-aggregate",
    sign(bytes) {
      if (work.locked) throw new Error("the signer is locked");
      const signature = work.aggregateBytes === undefined ? own.sign(bytes) : new Uint8Array(work.aggregateBytes);
      appendFileSync(file("signed"), `agreement ${sha256Hex(bytes)}\n`);
      step("sign");
      return signature;
    },
  },
  verifyAgreementContribution: ({ party, value, signedBytes }) =>
    ed25519Verify(signedBytes, Buffer.from(value, "base64url"), publicKeyFromRaw(Buffer.from(party.slice(-64), "hex")))
      ? "valid"
      : "invalid",
  mayCosign: () => !work.decline,
  nowMs: () => work.now,
});

const { jobId } = work.input;
let proposalStatus: string | undefined;
let refusal: ChildAnswer["refusal"];
await client.open(work.input);
for (const [id, verifiedAt] of proofs) {
  await client.applySavedProof!(jobId, id, { disposition: "acknowledged", verifiedAt });
}
await client.resumeOutbox(jobId);
for (const move of work.moves) {
  const status = await client.getStatus(jobId);
  if (status.status !== "ok") throw new Error(status.status);
  if ("receive" in move) await client.receive(move.receive);
  else if ("approve" in move) {
    const result = await client.startAgreement(jobId, approvalOf(status.record, move.approve));
    if (work.aggregateBytes !== undefined) proposalStatus = result.status;
  }
  else if ("signedByOther" in move) {
    const other = work.role === "buyer" ? "seller" : "buyer";
    const result = await client.receive(
      await agreementPacketOf(status.record, other, signer(move.claim, move.seed), move.signedByOther),
    );
    if (result.status === "rejected" && result.code && result.sentence) {
      refusal = { code: result.code, sentence: result.sentence, reason: result.reason };
    }
  }
  else if (!status.record.transcript.some(({ sequence }) => sequence === move.number)) {
    if (move.send === "accept") await client.sendAccept(jobId);
    else if (move.send === "abort") await client.sendAbort(jobId);
    else {
      const proposal = { rfqProposalVersion: "1" as const, price: { amount: move.amount, currency: "DEM" } };
      await (move.send === "offer" ? client.sendOffer(jobId, proposal) : client.sendCounter(jobId, proposal));
    }
  }
}
const status = await client.getStatus(jobId);
if (status.status !== "ok") throw new Error(status.status);
const { session, transcript, numberGiven, draft, agreementProposal, agreement } = status.record;
const answer: ChildAnswer = {
  steps, status: session.status, turnCount: session.turnCount, numberGiven, drafts: draft === undefined ? 0 : 1,
  ...(session.agreed === undefined ? {} : { agreed: session.agreed.amount }),
  numbers: transcript.map(({ sequence }) => sequence),
  signatures: agreement?.finalized?.signatures.length ?? 0,
  ...(proposalStatus && { proposalStatus }),
  ...(work.receipt && { delivery: { state: status.record.outbox[0]!.state } }),
  ...(refusal && { refusal }),
  ...(session.terminalReason && { terminalReason: session.terminalReason }),
  ...(status.record.failure && { failureReason: status.record.failure.reason }),
  ...(agreementProposal === undefined ? {} : { arrivedAt: agreementProposal.arrivedAt }),
};
process.stdout.write(JSON.stringify(answer));
