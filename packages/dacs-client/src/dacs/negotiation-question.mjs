import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';

const count = value => Number.isSafeInteger(value) && value >= 0;

// The last moment of the open turn. An answer that still leads to a purchase also has to be signed by `signBy`.
export function questionEnd({ talk, lifecycle: { session }, end }) {
  const from = session.turnCount === 0 ? [talk.openedAt, session.startedAt] : [session.awaitingSince];
  return Math.min(...[end, talk.signBy, ...from.map(start => start + session.timeoutMs)].filter(count));
}

// The question that a person sees: the seller's message, its price and the end. Clock saves and restarts change
// none of these, so the id stays the same. A new message of the seller is a new question.
export function questionOf(facts, price) {
  const { talk, lifecycle: { session, channelId } } = facts;
  const content = { sequence: session.lastSequence, hash: session.lastMessageHash ?? null, price: price?.amount ?? null,
    end: questionEnd(facts) };
  return { id: sha256Hex(canonicalize({ jobId: talk.jobId, channelId, ...content })), ...content };
}

// Saves of the talk alone do not make a shown question an old one. The price talk itself must be unchanged, and the
// answer must name the message that is still open.
export function stillAsked({ revision, confirmed }, { talk, lifecycle }) {
  const { session, revision: life } = lifecycle ?? {};
  return Boolean(session) && Object.keys(revision).length === 2 && count(revision.talk) && revision.talk < talk.revision &&
    revision.lifecycle === life && confirmed.sequence === session.lastSequence &&
    confirmed.hash === (session.lastMessageHash ?? null);
}
