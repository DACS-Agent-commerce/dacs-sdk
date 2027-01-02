// One talk is ended at every saved step in turn, right before or right after the save, and started again on the same
// files. Whatever the step, each number carries one text and the buyer gets one opening, one answer and one receipt.
import assert from 'node:assert/strict';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { talkWorld, until } = await import('./helpers/talk-seller.mjs');

const STEPS = ['number for proof', 'signature of proof', 'draft opening', 'number for opening', 'signature of opening', 'sealed opening', 'channel',
  'record of the talk', 'box of the buyer', 'message of the buyer', 'message taken', 'decision', 'draft answer', 'number for turn', 'signature of turn',
  'signed answer', 'time of sending', 'number for receipt', 'signature of receipt', 'receipt of the buyer', 'answer received'];
const texts = (w, start) => new Set(w.signed.filter(text => text.startsWith(start)));
const one = list => assert.equal(new Set(list.map(item => JSON.stringify(item))).size, 1);

for (const side of ['before', 'after']) {
  test(`the seller ends ${side} each saved step and goes on from it`, { timeout: 500_000 }, async t => {
    const w = await talkWorld(t);
    await w.peer.sendOpening();
    for (const step of STEPS) {
      w.cut(side + ' ' + step);
      await w.open();
      if (step === 'box of the buyer') {
        await w.peer.gotReply();
        await w.peer.offer('7.5');
      }
      if (step === 'receipt of the buyer') {
        await until(() => w.peer.turns.length, 'answer', 40_000);
        await w.peer.receipt(w.peer.turns[0]);
      }
      await until(() => w.wasCut, 'end ' + side + ' ' + step, 60_000);
      await w.stop();
    }
    await w.open();
    const record = await until(async () => { const r = await w.life(); return r.outbox[0]?.state === 'acknowledged' && r; }, 'received answer', 60_000);
    await until(() => w.peer.receipts.length, 'receipt', 40_000);
    assert.equal(record.outbox.length, 1);
    assert.equal(texts(w, 'dacs-x-rfq-open:v1:').size, 1);
    assert.equal(texts(w, 'dacs-canonical-channel-message:v1:').size, 1);
    assert.equal(texts(w, 'dacs-channel-receipt:v1:').size, 1);
    one(w.peer.openings);
    one(w.peer.turns);
    one(w.peer.receipts);
    assert.deepEqual(w.peer.other, []);
    const taken = await w.peer.take(w.peer.turns[0]);
    assert.equal(taken.session.standingProposal.price.amount, w.peer.turns[0].value.body.price.amount);
  });
}
