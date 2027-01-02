// One ordinary talk with a person at the buyer's window. The window starts the talk once. After that the buyer program repeats
// its own steps, and the person only answers what the program shows: a question about a price, or the finished Agreement.
import assert from 'node:assert/strict';
import { buyerTalk } from './price-talk-restart.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Lets the shared clock of this world follow the real time that has passed. The repeats of both programs wait by it. One look
 * moves it by half a second at most. Both programs share one processor here and a step can take longer than the first repeats,
 * so a clock that kept up with a slow machine would send every message twice.
 */
export function followTime(clock) {
  let seen = process.hrtime.bigint(), at = Date.now();
  return () => {
    const next = process.hrtime.bigint(), real = Math.min(500, Number((next - seen) / 1_000_000n));
    clock.advance(Math.max(0, real - (Date.now() - at)));
    [seen, at] = [next, Date.now()];
  };
}

export function personAt({ service, auth, jobId, firstOffer, stateDir, follow, advance, readyForAgreement, afterApproval }) {
  const said = [];
  let started = false;
  const act = (action, more) => service().talkStep({ ...auth, jobId, action, ...more });
  // Every look at the window checks both saved records again. The person looks only when the saved talk waits for this side.
  function called() {
    const { talk, life } = buyerTalk(stateDir, jobId), session = life?.session;
    assert.equal(talk.paused, false, 'talk_waits_for_go_on');
    if (!session || talk.closedAt !== undefined || talk.purchase) return false;
    if (session.status === 'accepted') return Boolean(talk.plan && !talk.plan.approvedAgreementHash);
    return session.status === 'open' && session.expectedSender === session.buyer.primaryClaim
      && life.outbox.every(entry => entry.state === 'acknowledged') && !(talk.review?.sequence === session.lastSequence);
  }
  // Every answer names the question that was shown. If the talk moved on, the person looks again and answers again.
  async function answer({ revision, question, agreementHash, state }) {
    if (question) {
      const { sequence, hash, price } = question;
      const chosen = price === null ? { action: 'offer', amount: firstOffer } : { action: 'accept', amount: price, repliesTo: sequence };
      const result = await act('run', { request: { revision, confirmed: { sequence, hash, answer: chosen } } });
      // The answer is saved and sent before the seller's receipt has arrived.
      if (result.ok || result.code === 'unconfirmed') said.push(chosen.action);
    } else if (state === 'accepted' && agreementHash && readyForAgreement()) {
      const result = await act('approveAgreement', { revision, agreementHash });
      if (result.ok) {
        said.push('agreement ' + agreementHash);
        assert.equal(buyerTalk(stateDir, jobId).talk.plan.approvedAgreementHash, agreementHash);
        await afterApproval();
      }
    }
  }
  async function next() {
    if (!started) {
      started = true;
      await act('run');
    } else if (called()) {
      const shown = await act('status');
      if (shown.ok) await answer(shown.value);
      else assert.ok(['busy', 'changed'].includes(shown.code), shown.code);
    }
    await pause(1_000);
    follow();
  }
  // Repeats one step until its answer is the awaited one, as the window does while the person waits.
  async function until(action, ready) {
    let last;
    for (let i = 0; i < 30; i++) {
      last = await act(action);
      if (last.ok && ready(last.value, last)) return last.value;
      await pause(500);
      follow();
      if (i > 2) advance(5_000);
    }
    assert.fail(action + ' ' + JSON.stringify([last?.code, last?.value?.state ?? last?.value?.stage, last?.order]));
  }
  return { act, next, said, until };
}
