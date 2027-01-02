import { sha256Hex } from "../../src/canonical/index.js";
import { rfqLifecyclePacketId } from "../../src/negotiate/durableRfqLifecycle.js";
import { buildNegotiationMessage } from "../../src/negotiate/negotiationMessage.js";
import { binding, boxFor, encode, marker, scope } from "./transcriptControls.js";

export const T = 300_000;
const { jobId, channelId } = binding;
const opening = { author: "opening", algorithm: "ed25519" };
type Kind = "offer" | "accept" | "abort";
type Pending = {
  kind: Kind; sequence: number; packetId: string; messageHash: string; queuedAt: number;
  firstSubmitted: number | null; state: "pending" | "acknowledged" | "rejected";
  box: ReturnType<typeof boxFor> | null; signedBytes: Uint8Array; message: object; recipient: string;
};
type Peer = {
  type: "counter" | "reject" | "abort"; sequence: number; refs?: { repliesTo: number };
  body: object; sender: string; channelId: string;
};
type Reading = {
  message: Peer; messageHash: string; passed: boolean; verifiedAt: number; eligible: boolean; consumed: boolean;
};

function initial() {
  return {
    last: 0, awaitingSince: 0, preStopDeadline: Infinity, stopped: false, accepted: false,
    outbox: [] as Pending[], staged: [] as Reading[], proposal: null as null | { packetId: string; arrivedAt: number },
    proof: [] as { packetId: string; disposition: "acknowledged"; verifiedAt: number }[],
    swaps: [] as number[][], receipts: [] as number[], ignored: [] as number[],
    end: null as null | "timeout" | "channel-failure" | "aborted" | "rejected",
    actor: null as null | string, reason: null as null | string,
  };
}

export function receipt(row: Pending, author = opening.author, changes: Record<string, unknown> = {}) {
  const unsigned = {
    channelReceiptVersion: "1", channelId, sequence: row.sequence, messageHash: row.messageHash,
    receiver: row.recipient, ...changes,
  };
  const bytes = new TextEncoder().encode("dacs-channel-receipt:v1:" + sha256Hex(encode(unsigned)));
  return { ...unsigned, signature: {
    signatureVersion: "1", signer: row.recipient, algorithm: opening.algorithm, value: marker(author, bytes),
  } };
}

export function counter(sequence: number, repliesTo?: number): Peer {
  return {
    type: "counter", channelId, sequence, sender: scope.seller,
    body: { rfqBodyVersion: "1", price: { amount: "2.3", currency: "DEM" } },
    ...(repliesTo ? { refs: { repliesTo } } : {}),
  };
}

export function stop(valid: boolean): Peer {
  return { ...counter(101), type: "abort", body: valid ? { rfqBodyVersion: "1", reason: "withdrawn" } : {} };
}

// One locked talk record and the peer's opening. Times are offsets from preparation.
export function start(saved = initial(), startWall = 0, role: "buyer" | "seller" = "buyer") {
  const sender = scope[role];
  const recipient = role === "buyer" ? scope.seller : scope.buyer;
  const talk = structuredClone(saved);
  const clock = { wall: startWall, elapsed: 0 };
  const events = [] as string[];
  const sends = [] as Pending["box"][];
  let behind = startWall < talk.last;
  function now() {
    return talk.last = Math.max(talk.last, clock.wall, startWall + clock.elapsed);
  }
  const pending = () => talk.outbox.filter(row => row.state === "pending").sort((a, b) => a.sequence - b.sequence);
  const limit = (row: Pending) => Math.min(talk.preStopDeadline,
    (row.firstSubmitted ?? Math.max(talk.awaitingSince, row.queuedAt)) + T);

  const hooks = {
    numberFloor: (id: string) => id === jobId ? Math.max(0, ...talk.outbox.map(row => row.sequence),
      ...talk.staged.map(row => row.message.sequence)) : 0,
    firstSubmitted: (id: string) => talk.outbox.find(row => row.packetId === id)?.firstSubmitted ?? null,
    firstArrival: (id: string) => talk.proposal?.packetId === id ? talk.proposal.arrivedAt : null,
    mayConfirmReply(hash: string) {
      const reading = talk.staged.find(row => row.messageHash === hash);
      if (!reading?.passed) return false;
      const own = pending().find(row => row.sequence === reading.message.refs?.repliesTo);
      return !!own && own.firstSubmitted !== null && reading.message.sequence > own.sequence &&
        reading.verifiedAt >= own.firstSubmitted && reading.verifiedAt <= limit(own);
    },
  };

  function sign(row: Pending) {
    events.push("sign " + row.sequence);
    const signature = { signatureVersion: "1", signer: sender, algorithm: "ed25519",
      value: marker(sender, row.signedBytes) };
    const bytes = encode({ ...row.message, signature });
    const packet = { packetVersion: "1", jobId, channelId, sender, recipient,
      kind: "turn", message: Buffer.from(bytes).toString("base64url") } as const;
    row.packetId = rfqLifecyclePacketId(packet);
    row.box = boxFor(bytes, row.sequence);
  }

  function queue(kind: Kind, draft = false) {
    const sequence = kind === "abort" ? hooks.numberFloor(jobId) + 100 : kind === "accept" ? 3 : 1;
    const common = { canonicalChannelMessageVersion: "1", channelId, sequence, sender, sentAt: now() } as const;
    const { message, messageHash, signedBytes } = buildNegotiationMessage(kind === "offer" ?
      { ...common, type: kind, body: { rfqBodyVersion: "1", price: { amount: "2.1", currency: "DEM" } } } :
      kind === "accept" ? { ...common, type: kind, body: { rfqBodyVersion: "1", acceptedSequence: 2 },
        refs: { repliesTo: 2 } } :
        { ...common, type: kind, body: { rfqBodyVersion: "1", reason: "withdrawn" } });
    const row: Pending = { kind, recipient, sequence, messageHash, signedBytes, message, box: null, packetId: "",
      queuedAt: now(), firstSubmitted: null, state: "pending" };
    if (!draft) sign(row);
    talk.outbox.push(row);
    if (kind === "abort") talk.stopped = true;
    return row;
  }

  function stageReceipt(value: ReturnType<typeof receipt>, revoked = false) {
    const row = pending().find(own => own.sequence === value.sequence);
    if (!row || row.firstSubmitted === null || revoked ||
        sha256Hex(encode(value)) !== sha256Hex(encode(receipt(row)))) return;
    if (!talk.proof.some(proof => proof.packetId === row.packetId)) {
      talk.proof.push({ disposition: "acknowledged", packetId: row.packetId, verifiedAt: now() });
    }
  }

  function stage(message: Peer, passed = true) {
    if (message.sender !== recipient || message.channelId !== channelId) return;
    const messageHash = sha256Hex(encode(message));
    if (talk.staged.some(row => row.messageHash === messageHash)) return;
    talk.staged.push({ message, messageHash, verifiedAt: now(), passed,
      eligible: "rfqBodyVersion" in message.body, consumed: false });
    if (message.type !== "abort" || !passed) return;
    talk.stopped = true;
    for (const own of pending()) {
      if (own.sequence < message.sequence && own.firstSubmitted === null) own.state = "rejected";
    }
  }

  function apply(row: Reading, joint = false) {
    const { type, sequence } = row.message;
    row.consumed = true;
    if (joint) talk.swaps.at(-1)!.push(sequence);
    else talk.swaps.push([sequence]);
    if (type === "abort") {
      talk.actor = recipient;
      talk.reason = row.eligible ? "withdrawn" : "unspecified";
      talk.end = "aborted";
    } else if (talk.accepted) talk.ignored.push(sequence);
    else if (!talk.end && type === "reject") talk.end = "rejected";
    if (row.eligible) talk.receipts.push(sequence);
  }

  function status() {
    const reading = now();
    while (!talk.end) {
      const own = pending()[0];
      const waiting = talk.staged.filter(row => row.passed && !row.consumed)
        .sort((a, b) => a.message.sequence - b.message.sequence);
      const next = waiting[0];
      if (next && (!own || next.message.sequence < own.sequence)) {
        apply(next);
        continue;
      }
      if (!own) break;
      const reply = waiting.find(row => row.message.refs?.repliesTo === own.sequence && hooks.mayConfirmReply(row.messageHash));
      const confirmed = talk.proof.find(p => p.packetId === own.packetId &&
        own.firstSubmitted !== null && p.verifiedAt >= own.firstSubmitted && p.verifiedAt <= limit(own));
      if (confirmed || reply) {
        own.state = "acknowledged";
        talk.swaps.push([own.sequence]);
        talk.awaitingSince = reading;
        if (own.kind === "accept") talk.accepted = true;
        if (own.kind === "abort") talk.end = "aborted";
        if (reply && next === reply) apply(reply, true);
        continue;
      }
      if (behind || reading > limit(own)) {
        talk.end = own.kind === "abort" ? "timeout" : "channel-failure";
        talk.stopped = true;
      }
      break;
    }
    behind = false;
    return talk.end;
  }

  function round(result: "indeterminate" | "rejected" | "conflict" = "indeterminate", cut = false) {
    if (status()) return;
    for (const row of pending()) {
      if (now() > limit(row) || (row.kind === "abort" && talk.staged.some(r => r.passed && r.message.type === "abort"))) return;
      if (!row.box) sign(row);
      row.firstSubmitted ??= now();
      if (cut) return;
      sends.push(row.box);
      events.push("send " + row.sequence);
      if (result === "rejected" || result === "conflict") return;
    }
  }

  function propose(packetId: string) {
    talk.proposal ??= { packetId, arrivedAt: now() };
  }
  return { talk, clock, now, hooks, queue, status, stageReceipt, stage, round, events, sends, propose, limit };
}
