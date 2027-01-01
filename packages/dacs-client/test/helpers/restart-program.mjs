import { once } from 'node:events';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { transaction } from './composed-purchase-store.mjs';
import { createSellerRequestRecords } from '../../src/dacs/protocol-purchases.mjs';
import { world } from './restart-world.mjs';

const [path, step, format] = process.argv.slice(2);
const stop = () => process.kill(process.pid, 'SIGKILL');
const wait = () => once(process, 'message').then(([value]) => value);
if (step.startsWith('kill-')) {
  const request = await wait();
  const second = world(path, { elapsed: step === 'kill-expiry' ? 3600001 : step === 'kill-late' ? 600001 : 0, afterWrite(event) { if (step === 'kill-' + event) stop(); } });
  if (step === 'kill-payment_handoff' || step === 'kill-payment_uncertain') {
    const status = step.slice(5);
    second.ops.transition(request.operationId, status === 'payment_handoff' ? 'approved' : 'payment_handoff', status);
    stop();
  }
  if (step === 'kill-expiry') {
    try { await second.service.cancel(request); } catch (error) { if (error.code === 'invalid_state') stop(); throw error; }
    throw new Error('expected expiry refusal');
  }
  if (step === 'kill-read') await second.service.protocolRecheck(request);
  else await second.service.cancel(request);
  if (['kill-read', 'kill-close', 'kill-late'].includes(step)) stop();
  throw new Error('write not reached');
} else {
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const first = world(path, { instance: 'first', beforePayment() { process.send({ request }); return gate; } });
  const duplicate = step === 'duplicate' || step === 'duplicate-closed';
  const request = first.seed(duplicate ? 'sign' : step, format), stale = first.ops.get(request.accountId, request.operationId);
  if (duplicate) {
    first.db.prepare("UPDATE operation_events SET type = 'created' WHERE operation_id = ? AND seq = 2").run(stale.id);
    if (step === 'duplicate-closed') first.ops.transition(stale.id, stale.status, 'cancelled', { data: { stoppedAfterRestart: true } });
  }
  const payment = step === 'payment' ? first.pay(request).catch(error => error.code) : null;
  if (!payment) process.send({ request });
  const records = createSellerRequestRecords({ db: first.db, ops: first.ops, transaction, now: Date.now,
    holder: { get: () => stale, set() {} } });
  const action = await wait();
  if (action === 'exit') stop();
  resume();
  const result = await payment;
  if (action === 'issue') {
    process.send({ issued: result });
    if (await wait() === 'exit') stop();
  }
  try { first.protocol.signRequest(stale); first.counted.signs++; } catch (error) {
    if (error.code !== 'invalid_state') throw error;
  }
  try { records.preview(DACS_SELLER_SESSION_PATHS.commands, {}); first.counted.sends++; } catch (error) {
    if (error.code !== 'protocol_check_stale') throw error;
  }
  const retried = await first.pay(request).catch(error => error.code);
  process.send({ result, retried, counted: first.counted });
  first.close();
  process.disconnect();
}
