import { once } from 'node:events';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { createSellerRequestRecords } from '../../src/dacs/protocol-purchases.mjs';
import { transaction } from './composed-purchase-store.mjs';
import { openIntent, prepare } from './restart-intent.mjs';

const [dir, step] = process.argv.slice(2);
const stop = () => process.kill(process.pid, 'SIGKILL');
const wait = async () => (await once(process, 'message'))[0];
if (step.startsWith('close-')) {
  const request = await wait();
  const w = openIntent(dir, 'open', { afterWrite(event) { if (step === 'close-' + event) stop(); } });
  await w.service.cancel(request);
  if (step === 'close-committed') stop();
  throw new Error('expected cancellation save');
} else {
  const race = step === 'race';
  const w = openIntent(dir, race ? 'open' : 'create');
  const request = race ? await wait() : w.save(), stale = w.row(request);
  const issue = step === 'intent' ? null : await prepare(w, stale);
  const records = createSellerRequestRecords({ db: w.db, ops: w.ops, transaction, now: Date.now,
    holder: { get: () => stale, set() {} } });
  process.send({ request, action: w.status(request).stoppedAfterRestart });
  const action = await wait();
  if (action === 'stop') stop();
  let result;
  try {
    await issue(() => { if (step === 'claimed') stop(); });
    if (step === 'issued') stop();
    result = 'issued';
  } catch (error) {
    if (error.code !== 'create-not-claimed') throw error;
    result = error.code;
  }
  if (action === 'late') {
    try { w.protocol.signRequest(stale); w.counted.signs++; } catch (error) { if (error.code !== 'invalid_state') throw error; }
    try { records.preview(DACS_SELLER_SESSION_PATHS.commands, {}); w.counted.sends++; }
    catch (error) { if (error.code !== 'protocol_check_stale') throw error; }
  }
  process.send({ result, counted: w.counted });
  w.close();
  process.disconnect();
}
