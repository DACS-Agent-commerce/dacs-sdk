// What `listing publish` does next with a retained Listing CREATE, decided from that CREATE's dispatch history alone: the client
// boundary's records of its confirmation stage (`confirm`, `recovery-confirm`) and its broadcast stage (`dispatch`,
// `recovery-dispatch`), in commit order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { retainedCreateAction } from '../src/cli/listing-create-history.mjs';

const tx = Object.freeze({ hash: 'a'.repeat(64), content: { type: 'storageProgram', from: `0x${'b'.repeat(64)}`, nonce: 1 }, signature: { type: 'ed25519', data: `0x${'c'.repeat(128)}` } });
const acceptedAnswer = (transaction = tx) => ({ result: 200, response: { data: { valid: true, transaction, gas_operation: null } } });
const record = (state, passId, extra = {}) => ({ operationId: 'demo/artifact/TEST-listing', lane: 'TEST-lane', artifactHash: 'd'.repeat(64), passId, state, ...extra });
const signed = (passId = 'p1') => record('signed', passId, { bytes: 'TEST-bytes' });
const acknowledged = (passId, transaction = tx) => record('confirm-acknowledged', passId, { confirmation: acceptedAnswer(transaction), gasOperation: null });
const withheld = (stage, passId) => record(`${stage}-withheld`, passId, { cause: { code: 'seller_stopped' } });
const unknown = (stage, passId, code = 'effect_failed') => record(`${stage}-unknown`, passId, { cause: { code } });
const READBACK = { action: 'readback' }, DISPATCH = { action: 'dispatch' };
const unresolved = (detail) => ({ code: 'listing_publication_unresolved', detail });

test('on rerun each Listing CREATE history state takes its action for its egress stage: signed, signed-held, a withheld confirmation with no earlier dispatch, confirm-acknowledged, confirm-unknown, broadcast dispatch-started, dispatch-unknown, dispatch-acknowledged, observed, and an earlier unknown broadcast followed by a withheld replay', () => {
  const cases = {
    signed: [[signed()], DISPATCH],
    'signed-held': [[signed(), record('signed-held', 'p1', { cause: { code: 'seller_stopped' } })], { action: 'dispatch', signedHeld: true }],
    'a withheld confirmation with no earlier dispatch': [[signed(), record('confirm-started', 'p1'), withheld('confirm', 'p1')], DISPATCH],
    'a withheld broadcast with no earlier dispatch': [[signed(), signed('p2'), record('dispatch-started', 'p2'), withheld('dispatch', 'p2')], DISPATCH],
    'confirm-acknowledged': [[signed(), record('confirm-started', 'p1'), acknowledged('p1')], DISPATCH],
    'confirm-acknowledged, then a broadcast its own pass withheld': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'),
      record('dispatch-started', 'p2'), withheld('dispatch', 'p2')], DISPATCH],
    'confirm-acknowledged, then a fresh confirmation the node refused': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'),
      record('confirm-started', 'p2'), unknown('confirm', 'p2', 'stage_answer_not_accepted')], unresolved('confirmation-not-usable')],
    'confirm-acknowledged, then a fresh confirmation of other bytes': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'),
      record('confirm-started', 'p2'), unknown('confirm', 'p2', 'signed_bytes_changed')], unresolved('confirmation-not-usable')],
    'confirm-acknowledged, then a fresh confirmation whose answer was lost': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'),
      record('confirm-started', 'p2'), unknown('confirm', 'p2')], unresolved('confirmation-unknown')],
    'confirm-acknowledged, then a fresh confirmation with no answer': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'),
      record('confirm-started', 'p2')], unresolved('confirmation-unknown')],
    'confirm-acknowledged, then a fresh acknowledged confirmation naming another transaction': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'),
      signed('p2'), record('confirm-started', 'p2'), acknowledged('p2', { ...tx, hash: 'e'.repeat(64) })], unresolved('confirmation-not-usable')],
    'confirm-acknowledged, then a fresh confirmation its own pass withheld': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'),
      record('confirm-started', 'p2'), withheld('confirm', 'p2')], DISPATCH],
    'confirm-acknowledged, a refused fresh confirmation, then a withheld one': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'),
      record('confirm-started', 'p2'), unknown('confirm', 'p2', 'stage_answer_not_accepted'), signed('p3'), record('confirm-started', 'p3'), withheld('confirm', 'p3')],
      unresolved('confirmation-not-usable')],
    'confirm-acknowledged, then a fresh acknowledged confirmation with no broadcast record': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'),
      signed('p2'), record('confirm-started', 'p2'), acknowledged('p2')], DISPATCH],
    'confirm-unknown': [[signed(), record('confirm-started', 'p1'), unknown('confirm', 'p1')], unresolved('confirmation-unknown')],
    'confirm-started with no answer': [[signed(), record('confirm-started', 'p1')], unresolved('confirmation-unknown')],
    'recovery-confirm-started with no answer': [[signed(), record('recovery-confirm-started', 'p1')], unresolved('confirmation-unknown')],
    'a confirmation the node refused': [[signed(), record('confirm-started', 'p1'), unknown('confirm', 'p1', 'stage_answer_not_accepted')], unresolved('confirmation-not-usable')],
    'a confirmation of other bytes': [[signed(), record('confirm-started', 'p1'), unknown('confirm', 'p1', 'signed_bytes_changed')], unresolved('confirmation-not-usable')],
    'an acknowledged confirmation naming another transaction': [[signed(), record('confirm-started', 'p1'), acknowledged('p1', { ...tx, hash: 'e'.repeat(64) })],
      unresolved('confirmation-not-usable')],
    'an acknowledged confirmation without its gas member': [[signed(), record('confirm-started', 'p1'), record('confirm-acknowledged', 'p1', { confirmation: acceptedAnswer() })],
      unresolved('confirmation-not-usable')],
    'an acknowledged confirmation that is not valid': [[signed(), record('confirm-started', 'p1'), record('confirm-acknowledged', 'p1',
      { confirmation: { result: 200, response: { data: { valid: false, transaction: tx } } }, gasOperation: null })], unresolved('confirmation-not-usable')],
    'broadcast dispatch-started': [[signed(), record('confirm-started', 'p1'), acknowledged('p1'), signed('p2'), record('dispatch-started', 'p2')], READBACK],
    'dispatch-unknown': [[signed(), acknowledged('p1'), signed('p2'), record('dispatch-started', 'p2'), unknown('dispatch', 'p2')], READBACK],
    'dispatch-acknowledged': [[signed(), acknowledged('p1'), signed('p2'), record('dispatch-started', 'p2'), record('dispatch-acknowledged', 'p2')], READBACK],
    'recovery-dispatch-unknown': [[signed(), record('recovery-dispatch-started', 'p2'), unknown('recovery-dispatch', 'p2')], READBACK],
    observed: [[signed(), record('observed', 'p1')], READBACK],
    'an earlier unknown broadcast followed by a withheld replay': [[signed(), record('dispatch-started', 'p1'), unknown('dispatch', 'p1'), signed('p2'),
      record('confirm-started', 'p2'), withheld('confirm', 'p2'), signed('p3'), record('dispatch-started', 'p3'), withheld('dispatch', 'p3')], READBACK],
    'a broadcast started with no answer, withheld only by a later pass': [[signed(), record('dispatch-started', 'p1'), signed('p2'), record('dispatch-started', 'p2'),
      withheld('dispatch', 'p2')], READBACK],
  };
  for (const [label, [records, expected]] of Object.entries(cases)) assert.deepEqual(retainedCreateAction({ signed: { tx }, records }), expected, label);
});

test('a confirmation of a Listing CREATE signed with its own attrs is usable for exactly those bytes', () => {
  const own = { ...tx, attrs: { note: 'TEST-own-attrs' } };
  const action = (transaction) => retainedCreateAction({ signed: { tx: own }, records: [signed(), record('confirm-started', 'p1'), acknowledged('p1', transaction)] });
  assert.deepEqual(action(own), DISPATCH);
  for (const other of [tx, { ...tx, attrs: { note: 'TEST-other-attrs' } }, null]) assert.deepEqual(action(other), unresolved('confirmation-not-usable'), JSON.stringify(other));
});

test('a Listing CREATE the client held right after its signature, with nothing after the held pass, takes its one first send; with anything after it, a possible broadcast is read back, an unsure confirmation is unresolved and everything else stays held without asking', () => {
  const heldPass = [signed(), record('signed-held', 'p1', { cause: { code: 'seller_stopped' } })];
  const HELD = { code: 'listing_publication_held', detail: 'outcome_unknown' };
  const cases = {
    'the held pass alone': [heldPass, { action: 'dispatch', signedHeld: true }],
    'a held record of a later pass': [[signed(), record('confirm-started', 'p1'), withheld('confirm', 'p1'), record('signed-held', 'p1')], HELD],
    'the held pass, then a usable acknowledged confirmation': [[...heldPass, signed('p2'), record('confirm-started', 'p2'), acknowledged('p2')], HELD],
    'the held pass, then a broadcast its own pass withheld': [[...heldPass, signed('p2'), record('dispatch-started', 'p2'), withheld('dispatch', 'p2')], HELD],
    'the held pass, then a confirmation its own pass withheld': [[...heldPass, signed('p2'), record('confirm-started', 'p2'), withheld('confirm', 'p2')], HELD],
    'the held pass, then two confirmations their own passes withheld': [[...heldPass, signed('p2'), record('confirm-started', 'p2'), withheld('confirm', 'p2'),
      signed('p3'), record('confirm-started', 'p3'), withheld('confirm', 'p3')], HELD],
    'the held pass, then a confirmation its own pass withheld and a broadcast its own pass withheld': [[...heldPass, signed('p2'), record('confirm-started', 'p2'),
      withheld('confirm', 'p2'), signed('p3'), record('dispatch-started', 'p3'), withheld('dispatch', 'p3')], HELD],
    'the held pass, then a confirmation its own pass withheld and one whose answer was lost': [[...heldPass, signed('p2'), record('confirm-started', 'p2'),
      withheld('confirm', 'p2'), signed('p3'), record('confirm-started', 'p3'), unknown('confirm', 'p3')], unresolved('confirmation-unknown')],
    'the held pass, then a broadcast started': [[...heldPass, signed('p2'), record('dispatch-started', 'p2')], READBACK],
    'the held pass, then an acknowledged broadcast': [[...heldPass, signed('p2'), record('dispatch-started', 'p2'), record('dispatch-acknowledged', 'p2')], READBACK],
    'the held pass, then a confirmation whose answer was lost': [[...heldPass, signed('p2'), record('confirm-started', 'p2'), unknown('confirm', 'p2')], unresolved('confirmation-unknown')],
    'the held pass, then a refused confirmation': [[...heldPass, signed('p2'), record('confirm-started', 'p2'), unknown('confirm', 'p2', 'stage_answer_not_accepted')],
      unresolved('confirmation-not-usable')],
  };
  for (const [label, [records, expected]] of Object.entries(cases)) assert.deepEqual(retainedCreateAction({ signed: { tx }, records }), expected, label);
});
