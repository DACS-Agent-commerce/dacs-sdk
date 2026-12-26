/** Why a negotiation refuses a message or a request, and the sentence the user reads. */
const SENTENCES = {
  "negotiation.talk_unknown": "This negotiation wasn't found here.",
  "negotiation.talk_exists": "This purchase already has a negotiation. Start a new purchase to negotiate again.",
  "negotiation.talk_limits": "This Listing uses a number of turns, a time limit or a channel this app doesn't support.",
  "negotiation.talk_ended": "This negotiation is over. The late message was ignored.",
  "negotiation.talk_accepted": "A price was already agreed. The new message was ignored.",
  "negotiation.number_conflict": "The other side sent two different messages with the same number. Only the first counts.",
  "negotiation.number_old": "An old message arrived again. It was ignored.",
  "negotiation.turn_late": "The answer came after the time limit. The negotiation is over.",
  "negotiation.turn_not_yours": "A message came out of turn. It was ignored.",
  "negotiation.turn_type": "This kind of message isn't possible at this point. It was ignored.",
  "negotiation.turn_reply": "A message answers an older price, not the latest one. It was ignored.",
  "negotiation.turn_last": "This is the last turn. You can only accept or decline.",
  "negotiation.price_range": "This price is outside the range in the Listing.",
  "negotiation.price_mismatch": "The other side accepted a different price than the one offered. It was ignored.",
  "negotiation.not_saved": "The negotiation couldn't be saved, so the message wasn't accepted.",
  "negotiation.agreement_not_approved": "The Agreement isn't the one you approved, so it wasn't signed.",
  "negotiation.seller_deciding": "The seller hasn't decided yet.",
} as const;

export type NegotiationTurnCode = keyof typeof SENTENCES;
export const turnCodes = Object.keys(SENTENCES) as readonly NegotiationTurnCode[];

export interface NegotiationTurnRefusal {
  readonly decision: "fail";
  readonly code: NegotiationTurnCode;
  /** What the user reads. It holds no text from the other side. */
  readonly sentence: string;
  /** For logs. */
  readonly reason: string;
}

export const nothingHappened = (sentence: string): string => `${sentence} Nothing was bought or paid.`;

export function refuseTurn(code: NegotiationTurnCode): NegotiationTurnRefusal {
  const open = code === "negotiation.turn_type" || code === "negotiation.turn_last" ||
    code === "negotiation.price_range" || code === "negotiation.price_mismatch";
  const sentence = open ? nothingHappened(SENTENCES[code]) : SENTENCES[code];
  return { decision: "fail", code, sentence, reason: `negotiation refused: ${code}` };
}
