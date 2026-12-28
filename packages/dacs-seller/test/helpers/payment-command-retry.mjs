// The original command has read its pending request. Let the other process finish delivery before reading the result.
import { once } from 'node:events';
import { paymentStore } from './payment-command-store.mjs';

const { ask, calls, controls, db, envelopes } = paymentStore(process.argv[2]);
try {
  controls.dispatch = async () => {
    const ready = once(process, 'message');
    process.send('opened');
    await ready;
    return db.prepare('SELECT status, text FROM delivery').get();
  };
  const answer = await ask('payment', false);
  process.send({ status: answer.status, text: answer.text, calls, envelopes });
} finally {
  db.close();
  process.disconnect();
}
