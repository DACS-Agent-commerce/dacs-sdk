// The payment work is still waiting for its send decision when the command answers.
import { paymentStore } from './payment-command-store.mjs';

const { ask, controls, db } = paymentStore(process.argv[2]);
controls.dispatch = () => {
  db.exec('CREATE TABLE delivery (hash TEXT PRIMARY KEY, disposition TEXT)');
  db.prepare("INSERT INTO delivery VALUES (?, 'prepared')").run('a'.repeat(64));
  return { status: 200, text: '{"status":"held","reason":"payment_in_progress"}' };
};
await ask('payment', false);
process.kill(process.pid, 'SIGKILL');
