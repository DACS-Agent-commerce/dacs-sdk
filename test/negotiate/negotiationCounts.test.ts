import { expect, test } from "vitest";
import { advanceRfqSession, openRfqSession, rfqSessionCheckpointHash } from "../../src/index.js";
import { buyer, seller, listing, message, NOW, openInput, type Party } from "../support/negotiationTalk.js";

type Move = {
  who: Party;
  type: "offer" | "counter" | "accept" | "reject" | "abort";
  sequence: number;
  price?: string;
  target?: number;
};

function model(limit: number) {
  const prices: Move[] = [];
  const saved = new Map<number, Move>();
  let status = "open";
  let last = 0;
  let agreement: number | undefined;
  function take(move: Move) {
    const { who, type, sequence, target } = move;
    if (saved.get(sequence) === move) return "repeat";
    if (sequence <= last || (status !== "open" && status !== "accepted")) return "refused";
    if (type === "abort") {
      status = "aborted";
      agreement = undefined;
    } else {
      if (status !== "open" || who !== (prices.length % 2 ? seller : buyer)) return "refused";
      if ((type === "offer") !== (prices.length === 0)) return "refused";
      if (target !== undefined && target !== prices.at(-1)?.sequence) return "refused";
      if (type === "accept") {
        status = "accepted";
        agreement = sequence;
      } else if (type === "reject") {
        status = "rejected";
      } else {
        prices.push(move);
        if (prices.length > limit) status = "max-turns";
      }
    }
    saved.set(sequence, move);
    last = sequence;
    return "saved";
  }
  return {
    take,
    view() {
      const standing = prices.length <= limit ? prices.at(-1) : undefined;
      return [limit, prices.length, status, last, standing?.sequence, standing?.price, agreement];
    },
  };
}

function moves(seed: number, limit: number) {
  const list: Move[] = [];
  const length = seed % 2 ? limit : 1 + Math.floor(seed / 2) % limit;
  let sequence = seed + 1;
  for (let i = 0; i < length; i++) {
    const proposal: Move = {
      who: i % 2 ? seller : buyer, type: i ? "counter" : "offer",
      sequence, price: String(7 + (seed + i) % 5),
    };
    if (seed % 5 === 0) list.push({ ...proposal, who: i % 2 ? buyer : seller });
    list.push(proposal);
    if (seed % 7 === 0) list.push(proposal);
    sequence += 1 + seed % 17;
  }
  const who = length % 2 ? seller : buyer;
  const target = list.at(-1)!.sequence;
  const answer: Move = { who, sequence, type: "accept", target };
  const stop: Move = { who: who === seller ? buyer : seller, sequence: sequence + 100, type: "abort" };
  switch (Math.floor(seed / 6) % 6) {
    case 0: list.push(answer, answer); break;
    case 1: list.push({ ...answer, type: "reject" }); break;
    case 2: list.push(stop, answer); break;
    case 3: list.push(answer, stop); break;
    case 4:
      if (length === limit) list.push({ ...answer, type: "counter", price: "8" }, stop);
      else list.push(answer);
      break;
    case 5: list.push({ ...answer, target: target - 1 }, answer); break;
  }
  list.push(list[0]!);
  return list;
}

test.each(Array.from({ length: 100 }, (_, i) => i))("counts and recovers fifty price talks in group %i", async (group) => {
  const maxTurns = 2 + group % 3;
  const opened = await openRfqSession({ ...openInput(listing({ maxTurns })), startedAt: NOW }, () => "pass");
  if (opened.decision !== "pass") throw new Error(opened.reason);
  for (let seed = group * 50; seed < group * 50 + 50; seed++) {
    const oracle = model(maxTurns);
    let state = opened.state;
    const saved: { sequence: number; messageHash: string }[] = [];
    for (const move of moves(seed, maxTurns)) {
      const { who, type, sequence, price, target } = move;
      const bytes = message(state.channelId, who, type, sequence, {
        ...(price ? { amount: price } : {}),
        ...(type === "accept" ? { acceptedSequence: target! } : {}),
        ...(target !== undefined && seed % 2 ? { repliesTo: target } : {}),
      });
      const result = await advanceRfqSession(state, bytes, NOW, saved);
      expect(result.decision === "pass" ? (result.repeated ? "repeat" : "saved") : "refused", String(seed))
        .toBe(oracle.take(move));
      if (result.decision === "pass" && !result.repeated) {
        state = structuredClone(result.state);
        saved.push({ sequence, messageHash: state.lastMessageHash! });
        rfqSessionCheckpointHash(state);
      }
      const standing = state.standingProposal;
      expect([state.maxTurns, state.turnCount, state.status, state.lastSequence, standing?.sequence,
        standing?.price.amount, state.agreed?.sequence], String(seed)).toEqual(oracle.view());
    }
  }
});
