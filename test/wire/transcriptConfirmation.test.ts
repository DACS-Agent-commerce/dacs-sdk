import { expect, test } from "vitest";
import { counter, receipt, start, stop, T } from "../support/transcriptConfirmation.js";
import { scope } from "../support/transcriptControls.js";

const submittedAt = 2000;
const deadline = T + submittedAt;

function submitted(kind: "offer" | "abort" | "accept" = "offer") {
  const host = start();
  const row = host.queue(kind);
  host.clock.wall = submittedAt;
  host.round();
  return { ...host, row };
}

test("Confirmation uses the first attempt and verification finish for every numbered send", () => {
  for (const kind of ["offer", "accept", "abort"] as const) {
    for (const method of ["receipt", "reply"]) {
      for (const delay of [0, 1]) {
        const job = submitted(kind);
        for (const retry of [100_000, 200_000]) {
          job.clock.wall = retry;
          job.round();
        }
        expect(job.hooks.firstSubmitted(job.row.packetId)).toBe(submittedAt);
        expect(job.sends).toHaveLength(3);
        expect(new Set(job.sends).size).toBe(1);
        job.clock.wall = deadline - 10;
        const proof = receipt(job.row);
        const response = counter(job.row.sequence + 1, job.row.sequence);
        job.clock.wall = deadline + delay;
        if (method === "receipt") job.stageReceipt(proof);
        else job.stage(response);
        job.clock.wall = deadline + 1000;
        const resumed = start(job.talk, job.clock.wall);
        resumed.status();
        const own = resumed.talk.outbox[0]!;
        expect(own.state).toBe(delay ? "pending" : "acknowledged");
        if (delay) {
          expect(resumed.talk.end).toBe(kind === "abort" ? "timeout" : "channel-failure");
          expect(resumed.talk.swaps).toEqual([]);
        } else {
          expect(resumed.talk.awaitingSince).toBe(deadline + 1000);
          expect(resumed.talk.swaps).toEqual([method === "reply" ? [own.sequence, own.sequence + 1] : [own.sequence]]);
        }
        resumed.round();
        expect(resumed.sends).toHaveLength(0);
      }
    }
  }
});

test("First envelope verdict and authenticated opening govern delivery evidence", () => {
  for (const change of ["read", "order", "proposal", "author", "algorithm", "signer", "channel",
    "number", "receiver", "hash", "revoked"]) {
    const job = submitted();
    const reply = counter(2, 1);
    const proof = receipt(job.row);
    switch (change) {
      case "read":
        job.stage(reply, false);
        job.stage(reply);
        break;
      case "order": job.stage(counter(2)); break;
      case "proposal": job.propose("proposal"); break;
      case "author": job.stageReceipt(receipt(job.row, "changed")); break;
      case "algorithm":
        proof.signature.algorithm = "other";
        job.stageReceipt(proof);
        break;
      case "signer":
        proof.signature.signer = scope.buyer;
        job.stageReceipt(proof);
        break;
      case "channel": job.stageReceipt(receipt(job.row, "opening", { channelId: "other" })); break;
      case "number": job.stageReceipt(receipt(job.row, "opening", { sequence: 2 })); break;
      case "receiver": job.stageReceipt(receipt(job.row, "opening", { receiver: scope.buyer })); break;
      case "hash": job.stageReceipt(receipt(job.row, "opening", { messageHash: "other" })); break;
      case "revoked": job.stageReceipt(proof, true); break;
    }
    const resumed = start(job.talk, deadline);
    expect(resumed.status()).toBeNull();
    expect(resumed.talk.swaps).toEqual([]);
    resumed.clock.wall++;
    expect(resumed.status()).toBe("channel-failure");
    resumed.stageReceipt(receipt(job.row));
    resumed.round();
    expect(resumed.talk.swaps).toEqual([]);
    expect(resumed.sends).toHaveLength(0);
  }
  const badBody = submitted();
  badBody.stage({ ...counter(2, 1), body: {} });
  badBody.status();
  expect(badBody.talk.swaps).toEqual([[1, 2]]);
  expect(badBody.talk.receipts).toEqual([]);
});

test("Submission survives a cut before send and restart drains proof before clock expiry", () => {
  const job = start();
  const row = job.queue("offer");
  const before = start(job.talk, submittedAt);
  expect(before.hooks.firstSubmitted(row.packetId)).toBeNull();
  before.round("indeterminate", true);
  expect(before.sends).toHaveLength(0);
  const resumed = start(before.talk, submittedAt + 200_000);
  resumed.round();
  expect(resumed.sends).toEqual([row.box]);
  expect(resumed.hooks.firstSubmitted(row.packetId)).toBe(submittedAt);
  resumed.clock.wall = 1;
  resumed.clock.elapsed = 100_000;
  expect(resumed.now()).toBe(deadline);
  resumed.clock.elapsed++;
  expect(resumed.status()).toBe("channel-failure");
  const jumped = submitted();
  jumped.clock.wall = deadline + 10;
  expect(jumped.now()).toBe(deadline + 10);
  jumped.clock.wall = 0;
  expect(jumped.now()).toBe(deadline + 10);
  expect(jumped.status()).toBe("channel-failure");
  for (const method of ["receipt", "reply", "silent"]) {
    const paused = submitted();
    paused.clock.wall = deadline;
    paused.now();
    if (method === "receipt") paused.stageReceipt(receipt(paused.row));
    if (method === "reply") paused.stage(counter(2, 1));
    const restart = start(paused.talk, deadline - 1);
    expect(restart.status()).toBe(method === "silent" ? "channel-failure" : null);
    expect(restart.talk.outbox[0]?.state).toBe(method === "silent" ? "pending" : "acknowledged");
    restart.round();
    expect(restart.sends).toHaveLength(0);
  }
});

test("Crossing peer stops freeze business and release eligible receipts in order", () => {
  for (const valid of [true, false]) {
    for (const outcome of ["unsent", "timely", "silence"]) {
      const job = start();
      const row = job.queue("offer");
      if (outcome !== "unsent") {
        job.clock.wall = submittedAt;
        job.round();
      }
      job.stage(stop(valid));
      expect(job.talk.stopped).toBe(true);
      const resume = start(job.talk, 100_000);
      resume.round();
      if (outcome === "unsent") {
        expect(resume.talk.outbox[0]?.state).toBe("rejected");
        expect(resume.sends).toHaveLength(0);
        expect(resume.talk.swaps).toEqual([[101]]);
      } else {
        expect(resume.talk.swaps).toEqual([]);
        expect(resume.talk.receipts).toEqual([]);
        expect(resume.sends).toEqual([row.box]);
        resume.clock.wall = deadline;
        if (outcome === "timely") resume.stageReceipt(receipt(row));
        resume.clock.wall++;
        resume.status();
        if (outcome === "silence") {
          expect([resume.talk.end, resume.talk.actor, resume.talk.receipts]).toEqual(["channel-failure", null, []]);
          continue;
        }
        expect(resume.talk.swaps).toEqual([[1], [101]]);
      }
      expect(resume.talk.end).toBe("aborted");
      expect(resume.talk.reason).toBe(valid ? "withdrawn" : "unspecified");
      expect(resume.talk.receipts).toEqual(valid ? [101] : []);
    }
  }
});

test("Retry order keeps a signed or draft stop behind the lower box in each round", () => {
  for (const draft of [true, false]) {
    for (const result of ["indeterminate", "rejected", "conflict", "expired"] as const) {
      const job = submitted();
      job.queue("abort", draft);
      const resume = start(job.talk, result === "expired" ? deadline + 1 : 100_000);
      resume.round(result === "expired" ? "indeterminate" : result);
      if (result === "expired") expect(resume.events).toEqual([]);
      else if (result !== "indeterminate") expect(resume.events).toEqual(["send 1"]);
      else {
        expect(resume.events).toEqual(draft ? ["send 1", "sign 101", "send 101"] : ["send 1", "send 101"]);
        const higher = resume.talk.outbox[1]!;
        resume.clock.wall = 200_000;
        resume.round();
        expect(resume.events.slice(-2)).toEqual(["send 1", "send 101"]);
        expect(resume.hooks.firstSubmitted(higher.packetId)).toBe(100_000);
        resume.stageReceipt(receipt(higher));
        const expired = start(resume.talk, deadline + 1);
        expect(expired.status()).toBe("channel-failure");
        expect([expired.talk.actor, expired.talk.stopped]).toEqual([null, true]);
        expect(expired.talk.proof[0]?.packetId).toBe(higher.packetId);
        expect(expired.talk.outbox.map(item => item.box)).toEqual(resume.sends.slice(0, 2));
      }
    }
  }
  const own = submitted("abort");
  own.stage(counter(2));
  own.status();
  expect(own.talk.receipts).toEqual([2]);
  expect(own.talk.swaps).toEqual([[2]]);
  expect(own.events).toEqual(["sign 100", "send 100"]);
  own.clock.wall = deadline + 1;
  expect(own.status()).toBe("timeout");
});

test("Adjacent proof shares a swap and intervening input retains its place", () => {
  for (const intervening of [false, true]) {
    const job = submitted();
    job.stage(counter(5, 1));
    if (intervening) job.stage(counter(2));
    job.status();
    expect(job.talk.swaps).toEqual(intervening ? [[1], [2], [5]] : [[1, 5]]);
  }
  const accept = submitted("accept");
  accept.stage({ ...counter(6, 2), type: "reject", body: { rfqBodyVersion: "1", reason: "price" } });
  expect(accept.status()).toBeNull();
  expect(accept.talk.swaps).toEqual([]);
  accept.stageReceipt(receipt(accept.row));
  expect(accept.status()).toBeNull();
  expect(accept.talk.ignored).toEqual([6]);
  expect(accept.talk.accepted).toBe(true);
});

test("Other waits preserve the queue floor, wrong turn cutoff and proposal arrival", () => {
  for (const queued of [0, 5000]) {
    const job = start();
    job.talk.awaitingSince = 3000;
    job.clock.wall = queued;
    const row = job.queue("offer");
    expect(job.limit(row)).toBe(Math.max(3000, queued) + T);
  }
  const wrong = start();
  wrong.talk.preStopDeadline = T;
  wrong.clock.wall = 200_000;
  wrong.queue("abort");
  wrong.round();
  expect(start(wrong.talk, T + 1).status()).toBe("timeout");
  const seller = start(undefined, 0, "seller");
  const accepted = seller.queue("accept");
  seller.clock.wall = submittedAt;
  seller.round();
  seller.clock.wall = 100_000;
  seller.propose("proposal");
  seller.clock.wall = 200_000;
  seller.propose("proposal");
  expect(seller.talk.swaps).toEqual([]);
  expect(seller.hooks.firstArrival("proposal")).toBe(100_000);
  expect(seller.hooks.mayConfirmReply("proposal")).toBe(false);
  expect(accepted.state).toBe("pending");
  seller.stageReceipt(receipt(accepted));
  seller.status();
  expect(accepted.state).toBe("acknowledged");
});
