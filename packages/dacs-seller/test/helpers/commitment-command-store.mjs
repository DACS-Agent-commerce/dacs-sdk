// The command store uses SQLite. The wire reservation and the seller's verified proposal are controlled here.
import assert from 'node:assert/strict';
import { paymentStore } from './payment-command-store.mjs';

export const replay = { status: 409, text: '{"error":"peer_request_replayed","message":"peer_request_replayed"}' };
export const committed = { status: 200, text: '{"status":"committed"}' };

export function commitmentStore(file) {
  const host = paymentStore(file), { db, controls, row } = host;
  db.exec(`CREATE TABLE IF NOT EXISTS kit_reservations
    (key TEXT PRIMARY KEY, buyer, jobId, operationId, route, requestHash, state, rev);
    CREATE TABLE IF NOT EXISTS kit_reservation_results (key TEXT PRIMARY KEY, result TEXT);
    CREATE TABLE IF NOT EXISTS attempts (view TEXT);
    CREATE TABLE IF NOT EXISTS effects (jobId TEXT, action TEXT);`);
  const request = () => JSON.parse(row('first').envelope).payload;
  const proposal = () => {
    const { buyer, seller, jobId, agreementHash } = request();
    return { jobId, agreementHash, stage: 'proposed', transportIdentity: { buyer, seller, jobId, agreementHash },
      sellerContribution: { signature: { value: 'TEST' } }, settlementBound: false };
  };
  const effects = () => db.prepare('SELECT action FROM effects ORDER BY rowid').all().map(({ action }) => action);
  const agent = {
    durableSessionOf: proposal, retainsCommitmentWork: () => effects().length > 0, holdsRecordedPayment: () => false,
    assertSettlementCredit() {}, revalidateCompletedAnswer() {},
  };
  controls.inspect = () => JSON.parse(db.prepare('SELECT view FROM attempts').get().view);
  controls.dispatch = () => replay;
  controls.answer = (input) => input.status === 200 ? 'TEST-answer' : controls.refusal(input);
  const ask = (id = 'first') => host.commit(id, agent, (input) => controls.answer(input));
  const askReplay = async () => {
    const answer = await ask();
    const { envelope, request: projection } = JSON.parse(Buffer.from(answer.derivedHeader, 'base64url'));
    assert.deepEqual(envelope, JSON.parse(row('first').envelope));
    assert.deepEqual(JSON.parse(answer.text), { request: projection, result: { answer: JSON.parse(replay.text) } });
    assert.equal(projection.requestId, 'first');
    assert.equal(answer.status, 409);
    assert.equal(answer.peerHeader, 'TEST-signed-refusal');
    return answer;
  };
  const reserve = (payload, result) => {
    const { jobId, buyer, path } = payload;
    const { key, requestHash, operationId, binding } = host.reservation(payload);
    db.prepare('INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, ?, ?, 2)').run(key, buyer, jobId, operationId,
      path, requestHash, result ? 'reserving' : 'new');
    if (result) db.prepare('INSERT INTO kit_reservation_results VALUES (?, ?)').run(key, JSON.stringify(result));
    const view = result && result.attempt !== 0 ? { state: 'none' }
      : { state: 'pending', attempt: 0, requestHash, binding };
    db.prepare('INSERT INTO attempts VALUES (?)').run(JSON.stringify(view));
  };
  const finish = ({ jobId }) => {
    db.prepare("INSERT INTO effects VALUES (?, 'signature'), (?, 'send')").run(jobId, jobId);
    return committed;
  };
  return { ...host, agent, ask, askReplay, effects, finish, proposal, reserve };
}
