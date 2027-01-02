// Two commands of the testnet buy driver. `talk` asks a seller about the price and buys at the agreed price; `limits` saves and shows
// the owner's own spending limits for talks. The talk itself, its rules and its payment are the client's.
// This file only shows what is saved, asks the person, and hands each answer to the client.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DatabaseSync } from 'node:sqlite';
import { baseUnits, canonicalize } from '@kynesyslabs/dacs';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { installedRelays } from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { paymentPossibleUntil, priceTalksOn } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { SIGN_WITHIN_MS, signLimit } from '../../packages/dacs-client/src/dacs/rfq-pay.mjs';
import { DELIVERY_STAGES, NO_RECEIPT_NOTICE, deliveredWithoutReceipt, purchaseDelivered } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { rangeSelection } from '../../packages/dacs-client/src/dacs/rfq-window.mjs';
import { savedNoDeal, savedUnpaid } from '../../packages/dacs-client/src/dacs/unpaid-closing.mjs';
import { createOwnListStore } from '../../packages/dacs-client/src/host/own-list-store.mjs';
import { openOwnerLimits, ownerLimitsFile, saveOwnerLimits, writeOf } from '../../packages/dacs-client/src/host/owner-limits.mjs';
import { createReadOnlyListingVerifier } from '../../packages/dacs-client/src/listing/read-only-verifier.mjs';
import { composeBuyer, readClientConfig } from '../qualification-client-driver.mjs';
import { createTerminalApproval, escapeForTerminal } from './approval.mjs';
import { readSellerEnrollment } from './buyer.mjs';
import { createRunLatch } from './limits.mjs';
import { acquirePaymentGuard, classifySavedPurchase } from './resume.mjs';
import { driveTwoSidedVetStep } from './steps.mjs';

const COMMANDS = {
  talk: ['config', 'seller-claim', 'listing-version', 'seller-enrollment-file'],
  limits: ['config', 'day', 'purchase', 'fees'],
};

const AMOUNT = /^(0|[1-9][0-9]{0,8})(\.[0-9]{0,8}[1-9])?$/;
const ENDED = new Set(['cancelled', 'expired', 'terms_changed', 'agreement_rejected', 'payment_failed', 'payment_mismatch']);
const HANDED_OUT = new Set(['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']);
const OVER = new Set(['declined', 'stopped', 'max-turns', 'expired', 'unsupported']);
// The stages that end a paid purchase, as for a fixed price: the report was checked here, or it was refused.
const refusedDelivery = stage => /-(rejected|failed)$/.test(stage);
const WAIT_MS = 1_000, LOOK_AGAIN_MS = 15_000, GO_ON_AGAIN_MS = 5_000;

export const TEXT = Object.freeze({
  off: 'Price talks are switched off in this version. A fixed price can still be bought. Nothing was started.',
  noRelay: 'This version has no message server for price talks. A fixed price can still be bought. Nothing was started.',
  noChecks: 'This version cannot check both sides of a purchase yet, and a price talk needs that. Nothing was started.',
  noTalk: 'This seller does not talk about the price of this service. Buy it at its fixed price, or choose another service. Nothing was started.',
  noListing: 'This service could not be read and checked. Look at the seller, the version and the connection, then try again. Nothing was started.',
  badConfig: 'The client config file cannot be used.',
  badEnrollment: 'The seller enrollment file is missing or cannot be used. Nothing was started.',
  notEnrolled: 'This seller is not in your seller enrollment file. Nothing was started.',
  terminal: 'This command needs a person at a terminal.',
  late: 'The time for this price talk is over. Nothing was paid.',
  used: 'Your limit is used up.',
  setLimits: 'Set your limits first: testnet-buy.mjs limits --config <file> --day <DEM> --purchase <DEM> --fees <DEM>',
  closed: 'The program was closed during this purchase. The purchase is saved and nothing was sent since then.',
  closedEarly: 'The program was closed before the talk began. That start was ended. Nothing was bought or paid. Start the command again for a new talk.',
  agreedBefore: 'Both sides have signed this price. Nothing was paid yet. You can still pay, once, or end this purchase.',
  approvalOver: 'The time for this approval is over. Nothing was paid.',
  endedByYou: 'This purchase is ended. Nothing was paid. Start the command again for a new talk.',
  paidBefore: 'The payment was already handed to the wallet. The program only looks it up now. It does not pay again.',
  waitHold: 'The closed program still holds the checks. This takes up to a minute.',
  stopped: 'The program stops here. Start the same command again to see what is possible with a saved purchase.',
  closedPayment: "The payment window has closed. Don't buy again yet: we are checking that nothing was paid.",
  unknownPayment: 'It is not known yet whether the payment arrived. Do not pay again. Start the same command again to look it up.',
  delivered: 'Paid, delivered and checked here.',
  checkingDelivery: 'The payment was verified. The delivery evidence is still being checked. Do not pay again.',
  badDelivery: 'The payment arrived, but the delivery did not pass the check here. Do not pay again.',
});

const REASONS = new Map([
  ...['late', 'expired', 'timeout', 'timed-out', 'payment_time_too_short', 'not_found'].map(code => [code, TEXT.late]),
  ['budget', 'The price and the highest fee do not fit in your limits or in the balance of the wallet. Nothing was paid.'],
  ['limits', 'These amounts do not fit the price range of this service. Nothing was started.'],
  ['denied', 'This step was not approved, or it is blocked. Nothing was paid.'],
  ['turn', 'That answer cannot be used. Choose another one.'],
  ['changed', 'The talk has changed in the meantime. Look at it again.'],
  ['busy', 'Another purchase of this wallet is still open. Finish that one first.'],
  ['previous_purchase_open', 'Another purchase of this wallet is still open. Finish that one first.'],
  ['entry', 'The seller did not open the talk. Nothing was bought or paid. Try again later.'],
  ['not_opened', 'The wallet and the saved purchases could not be opened. Check the passphrase and the client config file, then try again. Nothing was signed.'],
  ['offline', 'The connection is unavailable. Nothing was paid.'],
  ['writes_stopped', TEXT.stopped],
]);
const reason = code => REASONS.get(code) ?? `This step did not work (${typeof code === 'string' && /^[\w-]{1,64}$/.test(code) ? code : 'unknown'}). Nothing was paid.`;
const problem = (code, message) => Object.assign(new Error(message), { code });

/** An OS amount as DEM text. */
export function dem(os) {
  const text = String(os).padStart(10, '0'), rest = text.slice(-9).replace(/0+$/, '');
  return text.slice(0, -9) + (rest && '.' + rest);
}
const units = amount => BigInt(baseUnits(amount, 9));
const smaller = (a, b) => a < b ? a : b;

function timeLeft(until, now) {
  const seconds = Math.max(0, Math.floor((until - now) / 1000));
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s (until ${new Date(until).toISOString().slice(11, 19)} UTC)`;
}

/** What the person sees before each yes. The service name comes from the seller, so it is shown without control characters. */
export function summary({ service, seller, amount, fees, until }, now) {
  return ['', `Service:      ${escapeForTerminal(service)}`, `Seller:       ${seller}`, `Amount:       ${amount}`,
    `Highest fee:  ${fees}`, `Time left:    ${timeLeft(until, now)}`].join('\n');
}

function parse(argv) {
  const [command, ...rest] = argv, allowed = COMMANDS[command], values = Object.create(null);
  if (!allowed) throw problem('cli_usage', 'unknown command');
  for (let i = 0; i < rest.length; i += 2) {
    const name = String(rest[i]).slice(2), value = rest[i + 1];
    if (!String(rest[i]).startsWith('--') || !allowed.includes(name) || Object.hasOwn(values, name) || value === undefined || value.startsWith('--')) {
      throw problem('cli_usage', `unusable option: ${String(rest[i])}`);
    }
    values[name] = value;
  }
  if (!values.config || !isAbsolute(values.config)) throw problem('cli_usage', '--config must be an absolute path');
  if (command === 'talk' && (!values['seller-claim'] || !/^[1-9][0-9]{0,8}$/.test(values['listing-version'] ?? ''))) {
    throw problem('cli_usage', '--seller-claim and --listing-version are required');
  }
  if (command === 'talk' && !isAbsolute(values['seller-enrollment-file'] ?? '')) throw problem('cli_usage', '--seller-enrollment-file must be an absolute path');
  const amounts = ['day', 'purchase', 'fees'].filter(name => Object.hasOwn(values, name));
  if (![0, 3].includes(amounts.length) || !amounts.every(name => AMOUNT.test(values[name]))) {
    throw problem('cli_usage', '--day, --purchase and --fees go together, each an amount in DEM');
  }
  return { command, values, amounts };
}

function runLimits({ values, amounts, config, now, say }) {
  const file = ownerLimitsFile(config.buyerKeystorePath), wallet = config.buyerAddress;
  if (amounts.length) {
    saveOwnerLimits({ file, wallet, dayOs: String(units(values.day)), purchaseOs: String(units(values.purchase)), feeOs: String(units(values.fees)) });
    say('Your limits are saved. They count for a price talk. They do not count for a fixed price.');
  }
  const limits = openOwnerLimits({ file, wallet, now });
  try {
    const { dayRemainingOs, purchaseRemainingOs, remainingFeeOs } = limits.remaining('');
    say(`Left in the last 24 hours: ${dem(dayRemainingOs)} DEM\nFor one purchase, fees included: ${dem(purchaseRemainingOs)} DEM\nFor the fees of one purchase: ${dem(remainingFeeOs)} DEM`);
  } finally { limits.close(); }
  return 0;
}

// The newest purchase of this state directory that is not over yet, or null. Reads only.
export function savedPurchase(directory) {
  const file = join(directory, 'purchases.sqlite');
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, status, terms, state FROM operations WHERE kind = 'purchase' ORDER BY created_at DESC, id").all();
    return rows.map(row => ({ id: row.id, status: row.status, terms: JSON.parse(row.terms), state: JSON.parse(row.state) }))
      .find(row => row.terms.protocol?.substrate === 'source-pinned-native-rfq' && !ENDED.has(row.status)
        && !(row.status === 'settled_verified' && (purchaseDelivered(row) || refusedDelivery(row.state.protocol.stage)))) ?? null;
  } finally { db.close(); }
}

// The Listing to buy from: the saved one of an open purchase, or the chosen one, read and checked without a wallet.
async function chooseListing({ config, values, saved, now, say }) {
  if (saved) return { listing: saved.state.protocol.listing, seller: saved.terms.seller.claim, ...saved.terms.listing };
  const selected = { listingId: config.listingId, version: Number(values['listing-version']), seller: values['seller-claim'] };
  let found;
  try {
    found = await createReadOnlyListingVerifier({ directoryOrigin: config.directoryOrigin, rpcUrl: config.chainRpcOrigin + '/', network: 'testnet',
      pinnedIdentity: networkIdentityRecord().chainIdentity, now }).verify(selected);
  } catch { say(TEXT.noListing); return null; }
  return { ...selected, listing: found.listing, contentHash: found.contentHash, anchor: found.anchor };
}

/** Asks one line. Resolves the trimmed text, or null at the end of the input and after a stop. */
function askLine({ input, output, latch }, question) {
  return new Promise(resolve => {
    if (latch.stopped() || input.readableEnded) { resolve(null); return; }
    const decoder = new StringDecoder('utf8');
    let typed = '', done = false, unsubscribe;
    const settle = answer => {
      if (done) return;
      done = true;
      for (const [name, listener] of listeners) input.off(name, listener);
      input.pause();
      unsubscribe?.();
      resolve(answer);
    };
    const closed = () => settle(null);
    const listeners = [['end', closed], ['close', closed], ['error', closed], ['data', chunk => {
      typed += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const end = typed.indexOf('\n');
      if (end !== -1) settle(typed.slice(0, end).trim());
      else if (typed.length > 256) settle('');
    }]];
    unsubscribe = latch.subscribe(closed);
    if (done) { unsubscribe(); return; }
    output.write(question);
    for (const [name, listener] of listeners) input.on(name, listener);
    input.resume();
  });
}

/**
 * The payment note beside the keystore, asked and written as for a fixed price: an order whose payment was started is never paid
 * again from an older copy of its directory. Without `id` it only marks the first start of this directory. One directory holds
 * every talk of its wallet, so a purchase that has ended makes room for the next one.
 */
export async function guardTalkPayment({ stateDir, keystore, intent, db }, id = null) {
  const guard = await acquirePaymentGuard({ stateDir, keystore, intent, unpaidId: id });
  try {
    if (!id) { guard.release(); return null; }
    for (const { id: other, status, state, terms } of db.prepare("SELECT id, status, state, terms FROM operations WHERE kind = 'purchase' AND id <> ?").all(id)) {
      if (classifySavedPurchase({ status, state: JSON.parse(state), terms: JSON.parse(terms) }).state === 'ended') guard.delivered(other);
    }
    guard.reserve(id);
    return guard;
  } catch (error) { guard.release(); throw error; }
}

// One purchase at the person's terminal.
export function createTalk({ buyer, limits, chosen, choice, terminal, say: write, ask, pause, now, latch, leaseMs, shared, guardPayment }) {
  const { purchase: { purchaseService: service, wallet, accountId, handoffTokenFor }, db, ops } = buyer;
  const { listing, seller, listingId, version, contentHash } = chosen, address = wallet.getPublicAccount().address;
  let auth, jobId, resumed = false, unresolved = false;
  // After this code the wallet's own record may hold a signed transfer that the order does not show. So no later text speaks of money.
  const heard = answer => { unresolved ||= answer?.code === 'unresolved_payment'; return answer; };
  const say = text => write(unresolved ? withoutMoneyPart(text) : text);
  // False when the note holds the payment. Its own text says why and what to do.
  async function guarded(id) {
    try { shared.guard = await guardPayment(id); return true; }
    catch (error) { if (heard(error)?.code !== 'unresolved_payment') throw error; say(error.message); return false; }
  }

  const operation = () => ops.get(accountId, auth.operationId);
  const savedTalk = () => { const row = db.prepare('SELECT talk FROM buyer_talks WHERE job_id = ?').get(jobId); return row && JSON.parse(row.talk); };
  // What a person has to know of the saved talk, as one text. It only answers whether a new look is due and decides nothing.
  function talkState() {
    const row = db.prepare('SELECT talk, lifecycle FROM buyer_talks WHERE job_id = ?').get(jobId);
    const { paused, stop, terminalCause, closedAt, channelId, plan } = JSON.parse(row.talk), life = row.lifecycle && JSON.parse(row.lifecycle);
    return JSON.stringify([operation().status, paused, stop?.reason, terminalCause, closedAt, channelId, plan?.agreementHash, life?.failure,
      life?.session?.status, life?.session?.lastSequence, life?.outbox?.every(entry => entry.state === 'acknowledged')]);
  }
  // The client's own ceiling for all fees of one purchase, or the owner's limit when that is lower.
  const highestFee = left => smaller(BigInt(PAID_WRITE_FEE_CEILING_OS), BigInt(left));
  const feesLeft = () => `${dem(highestFee(limits.remaining(auth?.operationId ?? '').remainingFeeOs))} DEM in all, for this purchase`;
  const show = (amount, until, fees = feesLeft()) => { shared.view = { service: listing.offering.title, seller, amount, fees, until }; };
  const yes = async question => (say(summary(shared.view, now())), await ask(question)) === 'yes';
  async function act(action, more) {
    try { return heard(await service.talkStep({ ...auth, jobId, action, ...more })); }
    catch (error) {
      if (typeof error?.code !== 'string') throw error;
      return heard({ ok: false, code: error.code });
    }
  }
  async function sign(message) {
    const reply = await wallet.request({ method: 'sign', params: [message] });
    if (!reply.success) throw problem(reply.error?.code === 'user_rejected' ? 'denied' : reply.error?.code ?? 'denied', 'the wallet did not sign');
    return reply.data.signature;
  }
  function open({ id, terms }) {
    auth = { operationId: id, token: handoffTokenFor(id) };
    jobId = terms.protocol.jobId;
    shared.operationId = id;
  }

  async function amounts() {
    const lower = units(choice.range.lower), upper = units(choice.range.upper);
    say(`The seller of "${escapeForTerminal(listing.offering.title)}" talks about the price, from ${choice.range.lower} to ${choice.range.upper} DEM. You make the first offer.`);
    for (;;) {
      const firstOffer = await ask('Your first offer in DEM: ');
      if (!firstOffer) return null;
      const topPrice = await ask('The most you would pay in DEM, without fees: ');
      if (!topPrice) return null;
      if (AMOUNT.test(firstOffer) && AMOUNT.test(topPrice) && units(firstOffer) >= lower && units(topPrice) > lower
        && units(firstOffer) <= smaller(units(topPrice), upper)) return { firstOffer, topPrice };
      say(`Choose a first offer from ${choice.range.lower} to ${choice.range.upper} DEM, and a highest price that is not below it.`);
    }
  }

  // The same sum that the payment holds later: the price and the highest fee that is still allowed.
  function fits(topPrice) {
    const { dayRemainingOs, purchaseRemainingOs, remainingFeeOs } = limits.remaining('');
    const sum = units(topPrice) + highestFee(remainingFeeOs);
    if (remainingFeeOs !== '0' && sum <= BigInt(purchaseRemainingOs) && sum <= BigInt(dayRemainingOs)) return true;
    say(`${TEXT.used} This needs up to ${dem(sum)} DEM with fees. Left for one purchase: ${dem(purchaseRemainingOs)} DEM. Left in the last 24 hours: ${dem(dayRemainingOs)} DEM. Left for fees: ${dem(remainingFeeOs)} DEM. Nothing was started.`);
    return false;
  }

  async function start() {
    const wanted = await amounts();
    if (!wanted || !fits(wanted.topPrice)) return false;
    const { firstOffer, topPrice } = wanted, length = Math.min(7_200_000, listing.terms.deadlineSecAfterCommit * 1000);
    const amount = `first offer ${firstOffer} DEM, at most ${topPrice} DEM`;
    show(amount, Math.min(now() + length, listing.validity?.notAfter ?? Infinity));
    if (!(await yes('Type yes to put this seller on your own list and ask with this offer. Anything else ends the command: '))) return false;
    if (!(await guarded())) return false;
    createOwnListStore({ db, accountId }).add(seller, now());
    const { operation: prepared } = await service.prepare({ accountId, listingId, version, seller, protocol: OFFLINE_AGREEMENT_MODE,
      idempotencyKey: randomUUID(), walletAddress: address });
    open(prepared);
    const until = Date.parse(prepared.terms.approvalExpiresAt);
    const started = await service.startTalk({ ...auth, jobId, consent: { initiator: 'buyer', oneAgreement: true },
      limits: { answerMode: 'ask', firstOffer, topPrice, until, listing: { listingId, version, contentHash }, seller, item: listing.offering.title, currency: 'DEM', jobId } });
    if (!heard(started).ok) { await service.cancel({ accountId, operationId: auth.operationId }); throw problem(started.code, 'the talk did not start'); }
    show(amount, until);
    const begin = await service.agreementBeginRequest({ ...auth, address });
    await service.agreementBeginAccept({ ...auth, buyerProofSignature: await sign(begin.message) });
    const identity = await service.agreementIdentity({ ...auth, address });
    const presentation = await service.agreementDelegation({ ...auth, delegationSignature: await sign(identity.delegation.message) });
    await service.agreementIdentityAccept({ ...auth, presentationSignature: await sign(presentation.message) });
    await checkBothSides();
    return true;
  }

  // Both sides check each other and publish their result. This can be repeated: the client goes on with the request it saved.
  async function checkBothSides() {
    say('Both sides now check each other. Your own result is published, which costs a fee.');
    // A seller that has not decided yet answers later to the same saved request.
    const accept = () => service.agreementContextAccept(auth).then(() => true, error => {
      if (error?.code === 'seller_command_answer_invalid' && error.details?.unsignedStatus === 503) return false;
      throw error;
    });
    for (let checked = false; !latch.stopped(); await pause(WAIT_MS)) {
      const accepted = await accept();
      if (operation().state.protocol.contextAcceptance?.resolved) return;
      if (now() >= shared.view.until) throw problem('late', 'the time is over');
      if (!accepted || checked) continue;
      await driveTwoSidedVetStep({ operation: operation(), ...auth, sign, vetStep: input => service.vetStep(input) });
      checked = true;
    }
  }

  // The client's repeats can save the talk between a look and the answer to it. The answer names exactly what the person saw, so it
  // is handed in again as long as `same` finds that unchanged. Anything else goes back to the person.
  async function handIn(action, value, same, more) {
    for (let tries = 0; ; tries++) {
      const sent = await act(action, more(value.revision));
      if (sent.ok || !['changed', 'busy'].includes(sent.code) || tries === 20 || latch.stopped()) return sent;
      await pause(WAIT_MS);
      const again = await act('status');
      if (again.ok && !same(again.value)) return sent;
      if (again.ok) value = again.value;
    }
  }

  // The first offer had its yes at the start. After a restart it is asked again.
  async function answerQuestion(value, firstYes) {
    const { turnsLeft, question: { id, sequence, hash, price, end } } = value;
    const { limits: { firstOffer, topPrice } } = savedTalk();
    let answer;
    if (price === null) {
      show(`first offer ${firstOffer} DEM`, end);
      if (!firstYes && !(await yes(`Type yes to offer ${firstOffer} DEM. Anything else ends the command: `))) return 'leave';
      answer = { action: 'offer', amount: firstOffer };
    } else {
      show(`${price} DEM, asked by the seller`, end);
      say(summary(shared.view, now()));
      const line = await ask(`The seller asks ${price} DEM. Answers left after yours: ${turnsLeft}. Your highest price is ${topPrice} DEM.\n`
        + `Type yes to agree to ${price} DEM, a lower amount to offer that, no to decline, or stop to end the talk: `);
      if (line === null) return 'leave';
      if (line === 'stop') { await act('stop'); return 'said'; }
      if (line === 'yes') answer = { action: 'accept', amount: price, repliesTo: sequence };
      else if (line === 'no') answer = { action: 'decline', reason: 'price' };
      else if (AMOUNT.test(line)) answer = { action: 'counter', amount: line };
      else { say('Type yes, no, stop or an amount in DEM.'); return 'again'; }
    }
    const sent = await handIn('run', value, ({ question }) => question?.id === id && question.hash === hash,
      revision => ({ request: { revision, confirmed: { sequence, hash, answer } } }));
    // The answer is saved and sent before the seller's receipt has arrived.
    if (sent.ok || sent.code === 'unconfirmed') return 'said';
    say(ending(reason(sent.code)));
    return 'again';
  }

  async function approveAgreement(value) {
    const { agreementHash } = value, { plan, end } = savedTalk(), { price } = plan.draft.terms;
    if (plan.agreementHash !== agreementHash) return 'again';
    show(`${price.amount} DEM`, end);
    say(summary(shared.view, now()));
    if (!(await terminal.promptExact(canonicalize({ action: 'sign the Agreement', agreementHash, price }),
      'Your yes signs this Agreement at this price. Nothing is paid by it.'))) return 'leave';
    const saved = await handIn('approveAgreement', value, now => now.state === 'accepted' && now.agreementHash === agreementHash, revision => ({ revision, agreementHash }));
    if (saved.ok) return 'said';
    say(ending(reason(saved.code)));
    return 'again';
  }

  const savedLife = () => JSON.parse(db.prepare('SELECT lifecycle FROM buyer_talks WHERE job_id = ?').get(jobId)?.lifecycle ?? null);
  // The money part of a text stays only with the saved proof: nothing was handed out, and for "bought" there is no deal either.
  const ending = text => auth && !unresolved && savedUnpaid(db, auth.operationId)
    && (!text.includes('bought') || savedNoDeal(operation(), true, savedLife())) ? text : withoutMoneyPart(text);
  // Shows the saved talk until both have signed and the seller has committed. True then, false when the talk is over.
  async function talk() {
    let last = '', answered, approved, firstYes = !resumed;
    const holdEnds = resumed ? now() + leaseMs + 5_000 : 0;
    let looked = '', lookAgain = 0;
    if (!resumed) await act('run');
    for (; !latch.stopped(); await pause(WAIT_MS)) {
      // Each look checks both saved records again. So it waits for a change of the saved talk, or for a while without one.
      const at = talkState();
      if (at === looked && now() < lookAgain) continue;
      [looked, lookAgain] = [at, now() + LOOK_AGAIN_MS];
      const { status } = operation();
      if (status === 'awaiting_approval') return true;
      if (status !== 'agreement_pending') { say(ending(status === 'expired' ? TEXT.late : 'The talk ended. Nothing was bought or paid.')); return false; }
      const step = await act('status');
      if (!step.ok) {
        looked = '';
        if (step.code === 'denied' && now() < holdEnds) { if (last !== TEXT.waitHold) say(last = TEXT.waitHold); continue; }
        if (['busy', 'changed', 'registry_unknown'].includes(step.code)) continue;
        say(ending(reason(step.code)));
        return false;
      }
      const { value } = step, { state, sentence, question, agreementHash } = value;
      if (OVER.has(state)) {
        say(sentence);
        await act('run');
        return false;
      }
      if (state === 'paused') {
        // An earlier try may have started the client's repeats. This ends them, so the state that goes on is the one just read.
        const still = await act('pause'), next = still.ok ? await act('goOn', { revision: still.value.revision }) : still;
        looked = '';
        if (next.ok) continue;
        if (now() >= holdEnds) { say(ending(reason(next.code))); return false; }
        if (last !== TEXT.waitHold) say(last = TEXT.waitHold);
        await pause(GO_ON_AGAIN_MS);
        continue;
      }
      let result;
      if (question && question.id !== answered) {
        result = await answerQuestion(value, firstYes);
        if (result === 'said') answered = question.id;
        if (question.price === null) firstYes = false;
      } else if (state === 'accepted' && agreementHash && agreementHash !== approved) {
        result = await approveAgreement(value);
        if (result === 'said') approved = agreementHash;
      } else if (state === 'complete') {
        if (sentence !== last) say(last = sentence);
        // Both have signed. The client's repeats end here; the seller's commitment comes only when it is asked for.
        await act('run');
        looked = '';
      } else if (sentence !== last && !question) say(last = sentence);
      if (result === 'leave') return false;
      if (result) looked = '';
    }
    return false;
  }

  const agreedPrice = () => operation().terms.price;
  async function offerPayment() {
    const offered = await act('offer');
    if (!offered.ok) return offered;
    const { value: quote, approval } = offered;
    show(`${agreedPrice().amount} DEM`, Math.min(Date.parse(approval.expiresAt), paymentPossibleUntil(operation())), `${dem(quote.feeOs)} DEM`);
    say('\nFirst approval of the payment: the purchase at this price.');
    const signature = await sign(approval.message);
    return { ok: true, termsHash: quote.termsHash, proof: { purpose: 'pay', challengeId: approval.challengeId, signature, signer: address, approvedAt: now(), approvalHash: approval.approvalHash } };
  }

  // The first approval that a closed program saved, with the terms of its signed quote. The client checks it again, also its age, so it
  // is not asked for twice.
  function savedApproval() {
    const row = db.prepare('SELECT payment FROM buyer_payments WHERE operation_id = ?').get(auth.operationId);
    const { stage, approval, quote } = row ? JSON.parse(row.payment) : {};
    return stage === 'approved' ? { proof: approval, termsHash: quote.termsHash } : {};
  }

  // True once the payment was handed to the wallet. Everything before that can be tried again.
  async function pay() {
    const holdEnds = resumed ? now() + leaseMs + 5_000 : 0;
    let { proof, termsHash } = resumed ? savedApproval() : {}, kept = Boolean(proof), waited = false;
    while (!latch.stopped()) {
      const { status, expiresAt } = operation();
      if (HANDED_OUT.has(status)) return true;
      if (ENDED.has(status)) { say(ending(TEXT.late)); return false; }
      if (!shared.guard && !(await guarded(auth.operationId))) return false;
      shared.refusal = undefined;
      shared.asked = false;
      shared.approved = undefined;
      let result;
      try {
        if (!proof) {
          result = await offerPayment();
          ({ proof, termsHash } = result);
        }
        if (proof) {
          shared.termsHash = termsHash;
          shared.signUntil = signLimit(paymentPossibleUntil(operation()), proof.approvedAt);
          result = await act('pay', { proof });
        }
      } catch (error) {
        if (typeof error?.code !== 'string') throw error;
        result = heard({ ok: false, code: error.code });
      } finally {
        shared.approved = undefined;
        shared.termsHash = undefined;
      }
      if (result.ok || HANDED_OUT.has(operation().status)) return true;
      // Nobody was asked yet, so this is the hold of the closed program on the checks.
      if (!shared.asked && ['denied', 'held', 'recheck'].includes(result.code) && now() < holdEnds) {
        if (!waited) say(TEXT.waitHold);
        waited = true;
        await pause(GO_ON_AGAIN_MS);
        continue;
      }
      if (operation().status !== 'approved') proof = undefined;
      const approvalOver = result.code === 'expired' && operation().status === 'awaiting_approval' && paymentPossibleUntil(operation()) > now();
      say(shared.refusal ?? ending(approvalOver ? TEXT.approvalOver : reason(result.code)));
      // The saved first approval was too old, and the person saw no question yet. The loop asks for a new one.
      if (approvalOver && kept && !shared.asked) { kept = false; continue; }
      if (ENDED.has(operation().status)) return false;
      show(`${agreedPrice().amount} DEM`, paymentPossibleUntil(operation()));
      if (!(await yes('Type yes to try the payment again. Anything else ends the command: '))) {
        say(ending(`Nothing was paid. The purchase ends by itself at ${expiresAt.slice(11, 19)} UTC. Until then, start the same command again to pay or to end it.`));
        return false;
      }
    }
    return false;
  }

  async function follow() {
    let last = '', checksLeft = LOOK_AGAIN_MS / WAIT_MS, checking = false;
    for (; !latch.stopped(); await pause(WAIT_MS)) {
      const found = await act('recover'), row = operation(), { status, state: { protocol: p } } = row;
      if (status === 'settled_verified') {
        const settled = found.ok && found.value.stage === 'settled_verified';
        if (refusedDelivery(p.stage) || p.delivery?.evidenceHold?.status === 'rejected') {
          say(settled ? `${TEXT.badDelivery}\nPayment: ${found.value.txHash}` : TEXT.badDelivery);
          return false;
        }
        if (settled && purchaseDelivered(row, found.order)) {
          const message = deliveredWithoutReceipt(row) ? NO_RECEIPT_NOTICE : TEXT.delivered;
          say(`${message}\nPayment: ${found.value.txHash}`);
          return true;
        }
        checking ||= DELIVERY_STAGES.includes(p.stage) || Boolean(p.chainReadbackHeld || p.delivery?.evidenceHold) || found.order?.ok === false;
        if (checking && checksLeft-- <= 0) break;
      } else if (['payment_handoff', 'payment_uncertain'].includes(status)) {
        // The same end used by negotiated recovery. It only schedules a check, never a release.
        const end = p.sessionBegin?.scope?.expiresAt;
        if (Number.isSafeInteger(end) && now() >= end) {
          let answer;
          try { answer = await service.cancel({ accountId, operationId: auth.operationId }); }
          catch (error) { heard(error); /* No answer leaves the payment held. */ }
          if (operation().status === 'settled_verified') continue;
          say(answer?.cancelled === true && operation().status === 'cancelled' ? ending(TEXT.late) : TEXT.closedPayment);
          return false;
        }
      } else if (!found.ok && ['late', 'expired'].includes(found.code)) { say(ending(TEXT.late)); return false; }
      if (!checking && !found.ok && !['busy', 'store', 'changed'].includes(found.code)) break;
      if (['payment_failed', 'payment_mismatch'].includes(status)) { say('The payment did not go through. Look at the wallet before you buy again.'); return false; }
      const text = status === 'settled_verified' ? 'The payment was verified. Waiting for the delivery.' : 'The payment is being checked.';
      if (text !== last) say(last = text);
    }
    say(checking ? TEXT.checkingDelivery : TEXT.unknownPayment);
    return false;
  }

  // Goes on where the closed program stopped. Returns false when there is nothing left to go on with.
  async function resume(saved) {
    open(saved);
    resumed = true;
    const { status, expiresAt, terms: { price }, state: { protocol: p } } = operation(), talkNow = savedTalk(), handed = HANDED_OUT.has(status);
    say(handed ? TEXT.paidBefore : TEXT.closed);
    if (handed) return true;
    if (status === 'agreement_pending' && !(talkNow && p.sessionCommandCapability)) {
      await service.cancel({ accountId, operationId: auth.operationId });
      say(ending(TEXT.closedEarly));
      return false;
    }
    show(price ? `${price.amount} DEM` : `at most ${talkNow.limits.topPrice} DEM`, price ? paymentPossibleUntil(operation()) : talkNow.end);
    if (shared.view.until <= now()) {
      // The client may have ended it by itself at this look.
      await service.cancel({ accountId, operationId: auth.operationId })
        .catch(error => { heard(error); if (!ENDED.has(operation().status)) { say(ending(TEXT.late)); throw error; } });
      say(ending(TEXT.late));
      return false;
    }
    // Both have signed and the seller has committed. The client proves that again before it offers the payment.
    if (['awaiting_approval', 'approved'].includes(status)) {
      const ends = `${expiresAt.slice(11, 19)} UTC`;
      say(ending(TEXT.agreedBefore));
      say(summary(shared.view, now()));
      const line = await ask(`Type yes to go on to the payment, or stop to end this purchase now. Anything else leaves it, and it ends by itself at ${ends}: `);
      if (line === 'yes') return true;
      if (line !== 'stop') return false;
      await service.cancel({ accountId, operationId: auth.operationId }).catch(error => { if (typeof heard(error)?.code !== 'string') throw error; });
      say(ending(ENDED.has(operation().status) ? TEXT.endedByYou : `This purchase could not be ended now. Nothing was paid. It ends by itself at ${ends}.`));
      return false;
    }
    say(summary(shared.view, now()));
    const line = await ask(price ? 'Type yes to go on with this purchase. Anything else ends the command: '
      : 'Type yes to go on with the talk, or stop to end it. Anything else ends the command: ');
    if (line === 'stop' && !price) {
      const sent = await act('stop'), stopSaved = sent.ok ? sent.value?.state === 'stopped' : sent.code === 'stopped';
      say(stopSaved ? ending('The talk is stopped. Nothing was bought or paid.')
        : 'The Stop could not be saved now, so the talk may still be open. Start the same command again to stop it.');
      return false;
    }
    if (line !== 'yes') return false;
    if (status === 'agreement_pending' && !p.contextAcceptance?.resolved) await checkBothSides();
    return true;
  }

  async function run(saved) {
    if (!(await (saved ? resume(saved) : start()))) return false;
    const { status } = operation();
    if (status === 'agreement_pending' && !(await talk())) return false;
    if (!HANDED_OUT.has(operation().status) && !(await pay())) return false;
    const done = await follow();
    if (done) shared.guard?.delivered(auth.operationId);
    return done;
  }
  // A purchase that ended before anything went to the wallet gives its counted payment back. The fees that were paid stay counted.
  function settle() {
    if (!auth || !['cancelled', 'expired'].includes(operation().status)) return;
    if (!ops.history(auth.operationId).some(entry => entry.type === 'payment_handoff')) limits.release(auth.operationId);
  }
  return { run: saved => run(saved).catch(error => { throw heard(error); }), settle, ending, release: () => shared.guard?.release() };
}

export const withoutMoneyPart = text => text.replace(/(?:^| )Nothing (?:was (?:bought or )?|is |new was signed or )?paid(?: yet)?\./g, '').replace(/^ /, '');

// The terms are those of the signed quote. The second approval covers one transfer at no more than its shown fee.
export function matchesApproval(approved, { operationId, termsHash, nonce, feeOs }) {
  return Boolean(approved && approved.operationId === operationId && approved.termsHash === termsHash
    && approved.nonce === nonce && BigInt(feeOs) <= BigInt(approved.feeOs));
}

// The two answers a wallet asks for. A text of the talk was already allowed by the person's saved answer and by the client's own
// check of it, so it is not asked again. Every other text and every paid write is shown in full, after the summary.
export function createApproval({ terminal, limits, shared, say, now }) {
  return async request => {
    if (request?.method === 'sign' && shared.texts.delete(request.message)) return true;
    if (!shared.view) return false;
    const transfer = request?.content?.action === 'native DEM transfer';
    if (transfer && !shared.termsHash) return false;
    shared.asked = true;
    if (transfer) shared.view = { ...shared.view, fees: `${dem(request.content.feeCeilingOs)} DEM`, until: Math.min(now() + SIGN_WITHIN_MS, shared.signUntil) };
    if (transfer) say('\nSecond approval of the payment: exactly this transfer. The wallet waits for it only as long as the time left below.');
    say(summary(shared.view, now()));
    if (request?.method === 'sign') return terminal.approve(request);
    const note = `Highest fee: ${request.content.feeCeilingOs} OS. Only the current block height is still filled in when the wallet signs; everything else stays as shown.`;
    if (!(await terminal.promptExact(canonicalize(request), note))) return false;
    const write = writeOf(request);
    try {
      limits.reserve({ operationId: shared.operationId, ...write });
      if (transfer) shared.guard.handOut(shared.operationId);
    } catch (error) { say(shared.refusal = error.message); return false; }
    if (transfer) shared.approved = { operationId: shared.operationId, termsHash: shared.termsHash, nonce: request.content.nonce, feeOs: write.feeOs };
    return true;
  };
}

/**
 * runTalk({ argv, io, readPassphrase, release, pause }) runs `talk` or `limits` and resolves the exit code: 0 for shown or saved limits
 * and for a delivered purchase, 1 for every other end, 2 for unusable options. `io` is `{ stdin, stdout, stderr, now }`. `release`
 * resolves the two-sided settings of composeBuyer, the same as `buy` gets, or null while the switch is off. Nothing opens a wallet before all plain answers
 * that need none were ruled out.
 */
export async function runTalk({ argv, io, readPassphrase, release = async () => null, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const { stdin: input, stdout: output, stderr = output, now = Date.now } = io;
  const say = text => output.write(`${text}\n`);
  let parsed, config, limits;
  try {
    parsed = parse(argv);
    try { config = readClientConfig(parsed.values.config); }
    catch (error) { throw problem('cli_usage', error.code === 'payment_margin_unmeasured' ? error.message : TEXT.badConfig); }
    if (parsed.command === 'limits') return runLimits({ ...parsed, config, now, say });
    if (!priceTalksOn()) { say(TEXT.off); return 1; }
    if (installedRelays.length !== 1) { say(TEXT.noRelay); return 1; }
    if (input.isTTY !== true || output.isTTY !== true) throw problem('cli_usage', TEXT.terminal);
    limits = openOwnerLimits({ file: ownerLimitsFile(config.buyerKeystorePath), wallet: config.buyerAddress, now });
  } catch (error) {
    if (error.code === 'cli_usage') { stderr.write(`${error.message}\n`); return 2; }
    if (!String(error.code).startsWith('owner_limit')) { say('The wallet file of this config cannot be read. Nothing was started.'); return 1; }
    say(error.message);
    if (error.code === 'owner_limits_missing') say(TEXT.setLimits);
    return 1;
  }

  const latch = createRunLatch(), stop = () => latch.stop('operator-interrupt');
  process.on('SIGINT', stop).on('SIGTERM', stop);
  let buyer, talk, saved = null;
  try {
    const twoSided = await release();
    if (!twoSided) { say(TEXT.noChecks); return 1; }
    const sellerEnrollment = await readSellerEnrollment({ file: parsed.values['seller-enrollment-file'] }).catch(() => null);
    if (!sellerEnrollment) { say(TEXT.badEnrollment); return 1; }
    saved = savedPurchase(config.durableStoreDir);
    const chosen = await chooseListing({ config, values: parsed.values, saved, now, say });
    if (!chosen) return 1;
    const { listing, listingId, version, seller, contentHash, anchor } = chosen;
    // As for `buy`: a payment that was handed out is looked up whatever the file says now.
    if (!HANDED_OUT.has(saved?.status) && !sellerEnrollment.entriesFor(seller).length) { say(TEXT.notEnrolled); return 1; }
    let choice;
    try { choice = rangeSelection(listing, { listingId, version, contentHash }); } catch { /* It has a fixed price. */ }
    if (choice?.initiator !== 'buyer') { say(TEXT.noTalk); return 1; }
    const terminal = createTerminalApproval({ input, output, latch }), shared = { texts: new Set() };
    const endpoint = listing.seller.publicEndpoint;
    // The talk's own signer has checked these exact bytes against the saved answer before it asks.
    async function sign(bytes) {
      const text = Buffer.from(bytes).toString('utf8');
      shared.texts.add(text);
      try {
        const reply = await buyer.purchase.wallet.request({ method: 'sign', params: [text] });
        if (!reply.success) throw problem(reply.error?.code ?? 'denied', 'the wallet did not sign');
        return Buffer.from(reply.data.signature, 'hex');
      } finally { shared.texts.delete(text); }
    }
    const passphrase = await readPassphrase({ input, output, latch });
    if (latch.stopped()) { say(TEXT.stopped); return 1; }
    buyer = await composeBuyer({ configPath: parsed.values.config, passphrase, stopped: latch.stopped, twoSided, sellerEnrollment,
      input: { sellerOrigin: endpoint, buyerPublicOrigin: config.publicOrigin, pinnedIdentity: networkIdentityRecord().chainIdentity,
        terms: { protocol: { partyCheck: 'two-sided' } }, listing: { listingId, version, seller, contentHash, endpoint, provenance: { anchor } } },
      approval: createApproval({ terminal, limits, shared, say, now }),
      priceTalk: { sign, spend: row => {
        try { return limits.remaining(row.id); } catch (error) { shared.refusal = error.message; throw error; }
      },
      rfqPaymentScreen: request => matchesApproval(shared.approved, request) } }).catch(error => {
      throw problem('not_opened', error?.code);
    });
    talk = createTalk({ buyer, limits, chosen, choice, terminal, say, pause, now, latch, shared, leaseMs: twoSided.leaseMs,
      guardPayment: id => guardTalkPayment({ stateDir: config.durableStoreDir, keystore: config.buyerKeystorePath, db: buyer.db,
        intent: { accountId: buyer.purchase.accountId, terms: { buyer: { wallet: config.buyerAddress }, seller: { claim: seller }, listing: { listingId } } } }, id),
      ask: question => askLine({ input, output, latch }, question) });
    const done = await talk.run(saved);
    if (!done && latch.stopped()) say(TEXT.stopped);
    return done ? 0 : 1;
  } catch (error) {
    say(latch.stopped() ? TEXT.stopped : saved && HANDED_OUT.has(saved.status) ? TEXT.unknownPayment : (talk?.ending ?? withoutMoneyPart)(reason(error?.code)));
    if (error?.code === 'not_opened') say(`The reason inside the program: ${error.message}`);
    return 1;
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    try { talk?.settle(); } catch { /* It stays counted. */ }
    await buyer?.purchase.purchaseService.closeTalks?.();
    await buyer?.close();
    talk?.release();
    limits.close();
  }
}
