// One side of a price negotiation in its own process, started by test/negotiate/negotiationRestart.test.ts.
// argv[2] is its work as JSON. It counts every save, signature and sending, and kills itself right after the one
// that `stopAfter` names. What was signed and sent stays in two files, so a second process can be compared.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ed25519Sign, privateKeyFromSeed } from "../../src/crypto/ed25519.js";
import {
  createDurableRfqLifecycleClient,
  createFsDurableRfqLifecycleStore,
  type DurableRfqLifecycleStore,
  type NegotiationSignature,
} from "../../src/negotiate/index.js";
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
    if (result.status === "written") step("save");
    return result;
  },
};

const key = privateKeyFromSeed(Uint8Array.from(work.seed));
const client = createDurableRfqLifecycleClient<NegotiationSignature>({
  role: work.role,
  store,
  transport: {
    async publish(packet) {
      appendFileSync(file("sent"), `${JSON.stringify(packet)}\n`);
      step("send");
      return { disposition: "acknowledged" };
    },
    async reconcile({ packetId }) {
      const arrived = lines("sent").some((line) => (JSON.parse(line) as { packetId: string }).packetId === packetId);
      return { disposition: arrived ? "acknowledged" : "absent" };
    },
  },
  signChannelMessage({ message, messageHash, signedBytes }) {
    const value = Buffer.from(ed25519Sign(signedBytes, key)).toString("base64url");
    appendFileSync(file("signed"), `${message.sequence} ${messageHash}\n`);
    step("sign");
    return { signatureVersion: "1", signer: message.sender, algorithm: "ed25519", value };
  },
  agreementSigner: {
    party: work.claim,
    algorithm: "ed25519",
    sign() {
      throw new Error("a negotiation signs no Agreement");
    },
  },
  verifyAgreementContribution: () => "invalid",
  nowMs: () => work.now,
});

const { jobId } = work.input;
await client.open(work.input);
await client.resumeOutbox(jobId);
for (const move of work.moves) {
  const status = await client.getStatus(jobId);
  if (status.status !== "ok") throw new Error(status.status);
  if ("receive" in move) await client.receive(move.receive);
  else if (!status.record.transcript.some(({ sequence }) => sequence === move.number)) {
    if (move.send === "accept") await client.sendAccept(jobId);
    else {
      const proposal = { rfqProposalVersion: "1" as const, price: { amount: move.amount, currency: "DEM" } };
      await (move.send === "offer" ? client.sendOffer(jobId, proposal) : client.sendCounter(jobId, proposal));
    }
  }
}
const status = await client.getStatus(jobId);
if (status.status !== "ok") throw new Error(status.status);
const { session, transcript, numberGiven, draft } = status.record;
const answer: ChildAnswer = {
  steps, status: session.status, turnCount: session.turnCount, numberGiven, drafts: draft === undefined ? 0 : 1,
  ...(session.agreed === undefined ? {} : { agreed: session.agreed.amount }),
  numbers: transcript.map(({ sequence }) => sequence),
};
process.stdout.write(JSON.stringify(answer));
