import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { simulatedBuyerRelease } from './whole-purchase-release.mjs';
import { checkTransfer, readPayment } from './whole-restart.mjs';

const asError = ({ cause, ...plain }) => Object.assign(new Error(plain.message, cause && { cause: asError(cause) }), plain);

/** Runs the buyer's public purchase command in a process of its own until that process ends. The seller and the node stay here. */
async function runBuyer({ world, input, configPath, twoSided, recipes, end }) {
  const child = fork(new URL('./whole-buyer-process.mjs', import.meta.url), [twoSided ? 'counterparty' : 'ordinary', configPath, end], {
    serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 3, 'ipc'],
  });
  const time = () => ({ now: Date.now(), elapsed: world.clock.now() });
  const send = message => { if (child.connected) child.send({ ...message, time: time() }, () => {}); };
  let transcript, failure;
  const answers = {
    async fetch({ url, ...init }) {
      const response = await world.options.fetchImpl(url, Object.fromEntries(Object.entries(init).filter(([, value]) => value !== undefined)));
      return { status: response.status, headers: Object.fromEntries(response.headers), bytes: new Uint8Array(await response.arrayBuffer()) };
    },
    prompt(request) { world.prompts.push(request); return true; },
    signed(tx) {
      world.signedTransactions.push(tx);
      if (tx.content.type === 'native') world.nativeSignatures.push(tx.hash);
    },
    done(value) { transcript = value; },
    failed(value) { failure = asError(value); },
  };
  child.on('message', async message => {
    if (message.proof) process.send(message);
    if (message.ready) send({ begin: { input, recipes } });
    if (!message.kind) return;
    try { send({ id: message.id, answer: await answers[message.kind](message.value) }); }
    catch (error) { send({ id: message.id, error: { name: error.name, code: error.code, message: error.message } }); }
  });
  const ticks = setInterval(send, 10, {});
  let exit, signal;
  try { [exit, signal] = await once(child, 'close'); }
  finally { clearInterval(ticks); child.kill('SIGKILL'); }
  return { exit, signal, transcript, failure };
}

/**
 * Pays from a buyer process that is killed after the payment was saved and before the protocol step recorded it, then
 * starts a new process on the same store. Returns the payment hash. The caller has closed its own buyer.
 */
export async function killedPayment({ world, input, configPath, twoSided, operationId, jobId, writtenOnce, assertNotWritten }) {
  const read = check => {
    const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
    try { return check(db); } finally { db.close(); }
  };
  const { recipes, leaseMs } = twoSided ? await simulatedBuyerRelease({ early: true }) : {};
  // The closed buyer keeps its lease on the saved recipes, and until it ends another one may not approve. Let it end first.
  // No time is given to the process started after the kill.
  if (twoSided) world.clock.advance(leaseMs);
  const run = end => runBuyer({ world, input, configPath, twoSided, recipes, end });
  const asked = world.prompts.length;
  assert.deepEqual(world.nativeSignatures, []);

  const killed = await run('kill');
  if (killed.failure) throw killed.failure;
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(killed.transcript, undefined);
  const { hash } = writtenOnce(world, 'native');
  assert.deepEqual(world.nativeSignatures, [hash]);
  assertNotWritten(world, ['SettlementEvidence', 'Deliverable']);
  const saved = read(db => readPayment(db, operationId));
  assert.equal(saved.hash, hash);
  assert.equal(saved.advances, 0);
  assert.equal(saved.protocol.stage, 'seller-committed');
  for (const key of ['transfer', 'paymentEvidence', 'delivery']) assert.equal(saved.protocol[key], undefined);
  const prompts = world.prompts.length;
  assert.ok(prompts > asked, 'the payment was approved in the process that was killed');
  const signed = world.signedTransactions.length;
  process.send({ passed: 'buyer process ended by SIGKILL with the payment saved' });

  const again = await run('finish');
  if (again.failure) throw again.failure;
  assert.deepEqual([again.exit, again.signal], [0, null]);
  assert.equal(again.transcript.jobId, jobId);
  assert.equal(again.transcript.paymentTxHash, hash);
  assert.equal(world.prompts.length, prompts, 'no new wallet prompt');
  assert.deepEqual(world.nativeSignatures, [hash]);
  for (const type of ['native', 'SettlementEvidence', 'Deliverable']) writtenOnce(world, type);
  // The payment record and the delivery are the seller's. The new buyer process signed no transaction.
  for (const tx of world.signedTransactions.slice(signed)) assert.notEqual(tx.content.from, world.options.buyerAddress);
  const current = read(db => checkTransfer(db, operationId, saved));
  assert.equal(current.delivery.payloadHash, again.transcript.deliverable.payloadHash);
  assert.equal(current.paymentEvidence.txHash, hash);
  return hash;
}
