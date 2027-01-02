import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { validateRfqProposal } from './negotiation-core.mjs';

const words = new Map();
function describe(state, sentence, codes = state) {
  for (const code of codes.split(' ')) words.set(code, { state, sentence });
}

describe('unsupported', 'This talk is unavailable.', 'invalid listing transcript runtime size');
describe('held', 'Check the saved job.', 'missing store changed proof agreement commitment payment');
// Only for the local window: a refused action leaves the talk as it was.
describe('held', 'That answer cannot be used.', 'turn');
describe('blocked', 'This action is blocked.', 'denied limits budget busy');
export const RECHECK = 'Both checks must first be read from the network again. Nothing new was signed or paid. Try again in a moment.';
describe('held', RECHECK, 'recheck');
export const WITHDRAWN = 'A check of this order was withdrawn or replaced on the network. This purchase cannot go on. Nothing new was signed or paid. Cancel it and start a new one.';
describe('held', WITHDRAWN, 'withdrawn');
export const WITHDRAWN_COMMITTED = "A check of this order was withdrawn or replaced on the network. The other side's record is being checked. Nothing new was signed or paid. Do not buy again yet.";
describe('held', WITHDRAWN_COMMITTED, 'withdrawn-committed');
describe('offline', 'The connection is unavailable.', 'unknown relay hello entry offline');
describe('offline', "Your computer's clock went back. The connection is made again once the clock has caught up.", 'clock');
describe('paused', 'Choose Go on to continue.', 'paused cancelled lock restart unlock');
describe('opening', 'Opening the private channel.');
describe('ready', 'Choose an answer.');
describe('ready', 'Accept or decline.', 'last');
describe('waiting', 'Waiting for the other side.', 'waiting wake');
describe('review', 'A person needs to decide.', 'ask seller_deciding');
describe('unconfirmed', 'Receipt is missing.');
describe('accepted', 'Price agreed. Nothing paid.');
describe('held', 'The transport reported that delivery was refused. Your Agreement signature is saved.', 'proposal-refused');
describe('signed', "Waiting for the seller's signature.", 'propose');
describe('complete', 'Both signed. Nothing is paid.');
describe('declined', 'The price was declined.', 'rejected');
describe('stopped', 'The talk stopped.', 'aborted stopped failure channel-failure negotiation.number_conflict negotiation.order_conflict');
describe('max-turns', 'No turns remain.');
describe('expired', 'Time ran out.', 'expired timed-out timeout');
describe('expired', 'Too little time was left to finish the purchase.', 'late');
describe('committed', 'Payment needs your approval.');
describe('checking', 'Payment is being checked.');
describe('paid', 'Payment was verified.');
describe('delivered', 'Delivered and checked here.');

const time = value => Number.isSafeInteger(value) && value >= 0;

export function turnsLeft(session) {
  return time(session?.maxTurns) && time(session.turnCount) ? Math.max(0, session.maxTurns - session.turnCount) : null;
}

// Read the authenticated transcript without a Node buffer or a second signature check.
function savedMessage(entry, channelId) {
  const bytes = atob(entry.message.replaceAll('-', '+').replaceAll('_', '/'));
  if (btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') !== entry.message) {
    throw new TypeError('Expected unpadded base64url');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, c => c.charCodeAt(0)));
  const { signature, ...message } = JSON.parse(text);
  if (message.channelId !== channelId || message.sequence !== entry.sequence ||
      signature.signer !== message.sender || sha256Hex(canonicalize(message)) !== entry.messageHash) {
    throw new TypeError('Inconsistent saved message');
  }
  return message;
}

export function lastPrice({ session, channelId, transcript }, party) {
  const sender = session[party].primaryClaim;
  for (const entry of transcript.toReversed()) {
    const message = savedMessage(entry, channelId);
    if (message.sender !== sender || !['offer', 'counter'].includes(message.type)) continue;
    const { price } = validateRfqProposal({ rfqProposalVersion: '1', price: message.body.price }, session.pricing);
    return price.currency === 'DEM' ? price : null;
  }
  return null;
}

export function unconfirmed({ talk, lifecycle, unclearMessage }) {
  const session = lifecycle?.session;
  return unclearMessage || !Array.isArray(lifecycle?.outbox) ||
    (talk?.reviewResult === 'unconfirmed' && talk.review?.sequence === session?.lastSequence &&
      talk.review?.hash === (session?.lastMessageHash ?? null)) ||
    lifecycle.outbox.some(entry => !['acknowledged', 'rejected'].includes(entry?.state));
}

export const refusedProposal = life => Boolean(life?.agreement && !life.agreement.finalized && life.failure?.class === 'transport');

function status(facts, closed, remaining) {
  const { talk, lifecycle, payment, code, reason } = facts;
  const session = lifecycle?.session;
  const checkHeld = code === 'recheck' || code === 'withdrawn';
  if (['checking', 'paid', 'delivered'].includes(payment) || (payment === 'committed' && !checkHeld)) return payment;
  if (payment === 'committed' && code === 'withdrawn') return 'withdrawn-committed';
  if (talk?.terminalCause) return talk.terminalCause;
  if (closed) return checkHeld || ['commitment', 'payment', 'late'].includes(code) ? code : 'complete';
  if (talk?.buyerStopped || talk?.heldPeerAbort) return 'stopped';
  if (refusedProposal(lifecycle)) return 'proposal-refused';
  if (lifecycle?.failure) return lifecycle.failure.class === 'timeout' ? 'timeout' : 'failure';
  if (session && !['open', 'accepted'].includes(session.status)) return session.status;
  if (words.get(talk?.reviewResult)?.state === 'stopped') return 'stopped';
  if (talk?.stop) return 'stopped';
  if (checkHeld) return code;
  if (talk?.paused) return 'paused';
  if (session && (remaining === null || !Array.isArray(lifecycle.outbox))) return 'store';
  if (code === 'unknown' && reason === 'clock') return 'clock';
  if (!closed && (facts.unclearMessage || (lifecycle && !lifecycle.agreement && unconfirmed(facts)))) return 'unconfirmed';
  if (code && code !== 'complete' && (code !== 'turn' || !talk)) return code;
  if (!session) return 'opening';
  if (lifecycle.agreement?.contributions.length) return 'propose';
  if (session.status === 'accepted') return 'accepted';
  if (session.expectedSender !== session.buyer.primaryClaim) return 'waiting';
  return remaining === 0 ? 'last' : 'ready';
}

function project(facts) {
  const { talk, lifecycle, end, unpaidClosed } = facts;
  const session = lifecycle?.session;
  const remaining = turnsLeft(session);
  const closed = time(talk?.closedAt) && lifecycle?.agreement?.finalized != null;
  const code = status(facts, closed, remaining);
  const { state, sentence } = words.get(code) ?? words.get('store');
  const suffix = unpaidClosed === true && code !== 'agreement' && !facts.payment ? ' Nothing was bought or paid.' : '';
  const sellerPrice = session ? lastPrice(lifecycle, 'seller')?.amount ?? null : null;
  const result = { state, sellerPrice, turnsLeft: remaining, end: time(end) ? end : null, sentence: facts.notice ?? sentence + suffix };
  const pointer = talk?.purchase;
  if (closed && pointer && session.status === 'accepted' &&
      [pointer.jobId, pointer.operationId, pointer.agreementHash].every(id => typeof id === 'string' && id.length > 0) &&
      pointer.jobId === talk.jobId && pointer.jobId === session.jobId && pointer.jobId === lifecycle.jobId &&
      pointer.operationId === talk.operationId &&
      pointer.agreementHash === lifecycle.agreement.plan.agreementHash && session.agreed?.currency === 'DEM') {
    const price = { currency: 'DEM', amount: session.agreed.amount };
    result.agreedPrice = validateRfqProposal({ rfqProposalVersion: '1', price }, session.pricing).price.amount;
  }
  return result;
}

export function view(facts) {
  try { return project(facts); }
  catch { return { ...words.get('store'), sellerPrice: null, turnsLeft: null, end: null }; }
}
