import { once } from 'node:events';
import { paymentStore } from './payment-command-store.mjs';
import { retainedCreate } from './payment-retained-create.mjs';

const [file, id] = process.argv.slice(2);
const host = paymentStore(file), { ask, controls, db, row, reservation, calls, envelopes } = host;
async function request(message) {
  const reply = once(process, 'message');
  process.send(message);
  return (await reply)[0];
}
try {
  db.exec('PRAGMA busy_timeout = 5000');
  const { requestHash } = reservation(JSON.parse(row('owner').envelope).payload);
  controls.inspect = () => ({ state: 'ended', requestHash });
  const { deliver } = retainedCreate(host, send => request({ send }));
  const read = controls.retained, answers = [];
  controls.retained = async () => {
    const scope = await read();
    controls.retained = read;
    await request({ ready: true });
    return scope;
  };
  controls.dispatch = deliver;
  controls.signAnswer = ({ status }) => { answers.push(status); return 'TEST-answer'; };
  const result = await ask(id).then(({ status }) => ({ status }), ({ code, status }) => ({ code, status }));
  process.send({ ...result, calls, envelopes, answers });
} finally {
  db.close();
  process.disconnect();
}
