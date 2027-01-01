// A real child process for the lock-recovery tests: it runs one send on a journal the parent prepared and stops at a chosen history record,
// still holding the journal's lane lock, until the parent kills it. With the cut 'recover-race' it resumes the retained confirmation instead,
// which the transport answers from the retained record, and stops at the first record it writes: the signed record of its broadcast pass.
// 'second-start' stops at the dispatch start of a second send, after a stop withheld the first at its last check, behind its lane and intent
// rows. 'other-start' stops at the dispatch start of the same payment signed with another time.
import { finalizedWorld, cutHistory } from './finalized-node-world.mjs';
const { resumeRetainedConfirmation } = await import('./resume-retained-confirmation.mjs');
const { OS_IDENTITY } = await import('../../src/wallet/holder-incarnation.mjs');

const [path, cut] = process.argv.slice(2);
const cutState = { 'recover-race': 'signed', 'second-start': 'dispatch-started', 'other-start': 'dispatch-started' }[cut] ?? cut;
process.on('message', () => {});
let signed, starts = 0;
const intentKey = hash => 'devnet/native-transfer/' + hash;
const signedTx = record => JSON.parse(Buffer.from(record.bytes, 'base64').toString());
const nativeRows = async (lane, hash) => (await world.journal.entries()).filter(([k]) => k === lane || k === intentKey(hash));
const world = await finalizedWorld({ after() {} }, { path, journalOptions: { lockTimeoutMs: 0 }, journalWrap: cutHistory(async record => {
  if (record.state === 'signed') signed = record;
  if (cut === 'signed-held' && record.state === 'signed') world.state.stopped = true;
  if (cut === 'dispatch-withheld' && record.state === 'dispatch-started') world.state.stopped = true;
  if (cut === 'second-start' && record.state === 'dispatch-started' && ++starts === 1) return;
  if (record.state !== cutState) return;
  const rows = signed ? await nativeRows(record.lane, signedTx(signed).hash) : [];
  await new Promise(resolve => process.send({ event: 'cut', record, namespace: OS_IDENTITY.self, signed, rows, effects: world.effects(), now: world.clock.now() }, resolve));
  await new Promise(() => {}); // The parent kills us while the lane callback still owns the lock.
}) });
await world.build();
if (cut === 'recover-race') {
  const answer = await resumeRetainedConfirmation(world).then(() => ({ success: true }), () => ({ success: false }));
  process.send({ event: 'done', success: answer.success });
  await new Promise(() => {});
}
if (cut === 'second-start') {
  world.state.onStop = async () => { if (signed && await world.journal.get(intentKey(signedTx(signed).hash))) world.state.stopped = true; };
  await world.send();
  Object.assign(world.state, { onStop: undefined, stopped: false });
}
if (cut === 'other-start') {
  const { timeForPayment } = await import('./payment-time.mjs');
  const request = world.request();
  request.params[0].content.timestamp += 1000;
  await timeForPayment(world.options.journal, request.params[0]);
  const answer = await world.send(request);
  throw new Error('TEST-history-cut-not-reached', { cause: world.session.internalCauseOf(answer) ?? answer });
}
if (cut === 'reopen') {
  const { openDatabase } = await import('./composed-purchase-store.mjs');
  const { bindPaymentLane } = await import('../../src/wallet/payment-proof-lane.mjs');
  const { nativePayloadDigest } = await import('../../src/wallet/payload-helpers.mjs');
  const db = openDatabase(process.argv[4]);
  const { transport, withheldReopen } = world.session;
  bindPaymentLane({}, transport, db);
  const records = await world.records();
  const first = records.find(r => r.state === 'signed'), { operationId, lane } = first;
  const { hash, content } = signedTx(first);
  const scope = { operationId, lane, hash };
  const address = content.from, payload = { content };
  world.clock.advance(Number(process.argv[5] ?? 60_000));
  const { status } = await withheldReopen.eligibility(scope);
  const capability = withheldReopen.register({ ...scope, operationClass: 'job-resume', currentAuthorization: () => true });
  let requests = 0, proofs = 0;
  const signRpc = () => { requests++; throw Object.assign(new Error('TEST-stop'), { code: 'TEST_stop' }); };
  const error = await withheldReopen.reopen({ capability, signRpc }).then(() => null, cause => cause.code);
  const claimed = await transport.nativeTransferClaimed(address, payload);
  const cancellations = [];
  let leaseError, sent, unnamed, otherSent;
  if (records.at(-1).state === 'dispatch-started') {
    const unissued = async () => { proofs++; return true; };
    for (const closing of [false, true]) cancellations.push(await transport.cancelNativeTransfer({ address, operationId, payload, unissued, closing }));
    const { binding } = await transport.binding({ phase: 'bind', address });
    const transfer = { nonce: content.nonce, to: content.to, amountOs: String(content.amount), payloadDigest: await nativePayloadDigest(content) };
    leaseError = await transport.binding({ phase: 'signature', address, binding, transfer }).then(() => null, cause => cause.code);
    // The saved payment itself, then the same transfer with this process's own time once the store is bound to the journal as a service binds it.
    const saved = world.request();
    saved.params[0].content.timestamp = content.timestamp;
    sent = (await world.send(saved)).success;
    // A lease that names no transfer meets the same start at its confirmation. Its authentication needs a later time than the send's.
    world.clock.advance(1000);
    const { confirmThroughFacade, signingWallet } = await import('./seller-facade-confirm.mjs');
    unnamed = await confirmThroughFacade(world, await signingWallet(world), signedTx(first)).then(() => null, cause => cause.code);
    const { bindPaymentStore } = await import('../../src/wallet/payment-time.mjs');
    bindPaymentStore(world.options.journal, db);
    world.clock.advance(1000);
    otherSent = (await world.send()).success;
  }
  const rows = await nativeRows(lane, hash);
  const result = { status, error, requests, claimed, proofs, cancellations, leaseError, sent, unnamed, otherSent, records, after: await world.records(), rows, effects: world.effects() };
  await world.close();
  db.close();
  await new Promise(resolve => process.send(result, resolve));
  process.disconnect();
} else {
  await world.send();
  throw new Error('TEST-history-cut-not-reached');
}
