import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DACS_SELLER_SESSION_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { sessionRequestKey } from '../../packages/dacs-client/src/dacs/seller-session-records.mjs';

function pending(world, operationId, jobId, twoSided, packet) {
  const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT status, terms, state FROM operations WHERE id = ?').get(operationId);
    const terms = JSON.parse(row.terms).protocol;
    assert.equal(terms.jobId, jobId);
    assert.equal(terms.partyCheck === 'two-sided', twoSided);
    assert.equal(row.status, 'agreement_pending');
    const p = JSON.parse(row.state).protocol;
    assert.ok(!p.contextAcceptance.resolved);
    const { requestId } = p.contextAcceptance;
    const saved = id => p.sellerRequests[sessionRequestKey(id)];
    const command = saved(requestId);
    assert.equal(command.path, paths.commands);
    assert.ok(!command.answer);
    const reply = twoSided && saved(packet.requestId);
    if (twoSided) {
      const first = p.sessionBegin.requestId + '-reply-1';
      assert.equal(packet.requestId, p.sessionBegin.requestId + '-reply-2');
      assert.equal(packet.answer.to, first);
      assert.equal(packet.answer.status, 200);
      assert.equal(saved(first).path, paths.replies);
      assert.equal(reply.path, paths.replies);
    } else assert.equal(packet.requestId, requestId);
    return { requestId, command: command.bodyB64, packet: (reply || command).bodyB64 };
  } finally { db.close(); }
}

export function sellerQuestion(world, jobId) {
  const db = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT requestId, body FROM seller_replies WHERE jobId = ?').get(jobId);
    const saved = JSON.parse(row.body);
    assert.equal(saved.question.jobId, jobId);
    assert.equal(saved.question.kind, 'challenge');
    return { requestId: row.requestId, ...saved };
  } finally { db.close(); }
}

// Drop the old connection after the client durably prepared an answer, before
// its first byte. Ordinary sessions have no reverse poll. Lose the authenticated
// context response there, after the seller finished and before the buyer saved it.
async function disconnect(world, service, auth, twoSided) {
  const cut = Promise.withResolvers();
  const connections = new AbortController();
  let disconnected = false;
  const lost = new Promise(() => {});
  const forward = world.options.fetchImpl;
  globalThis.__dacsTestnetBuyFetchImpl = async (url, init) => {
    if (disconnected) return lost;
    const path = new URL(url).pathname;
    const capture = () => {
      disconnected = true;
      // A stopped program closes every connection it still holds.
      connections.abort();
      cut.resolve({ url, init, packet: JSON.parse(Buffer.from(init.body)) });
      return lost;
    };
    if (twoSided && path === paths.replies && JSON.parse(Buffer.from(init.body)).answer) return capture();
    const signal = init.signal ? AbortSignal.any([init.signal, connections.signal]) : connections.signal;
    const response = await forward(url, { ...init, signal }).catch(error => {
      if (disconnected) return lost;
      throw error;
    });
    if (disconnected) return lost;
    if (!twoSided && path === paths.commands && response.status === 200) return capture();
    return response;
  };
  const old = service.agreementContextAccept(auth).then(() => assert.fail('context finished before disconnection'));
  let timer;
  try {
    return await Promise.race([cut.promise, old, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('no pending context request')), 120_000);
    })]);
  } finally { clearTimeout(timer); }
}

export async function restartContext({ world, service, auth, jobId, twoSided, restartBuyer, restartSeller }) {
  const { operationId } = auth;
  const prompts = world.prompts.length;
  const { packet, url, init } = await disconnect(world, service, auth, twoSided);
  const read = () => pending(world, operationId, jobId, twoSided, packet);
  const saved = read();
  assert.ok(saved.packet === Buffer.from(init.body).toString('base64url'), 'wire bytes differ from saved request');
  if (twoSided) {
    const question = sellerQuestion(world, jobId);
    assert.equal(question.requestId, packet.answer.to);
    assert.ok(!question.answer);
    if (restartSeller) await restartSeller({ world, jobId, question, url, init, packet });
  }
  let replay;
  globalThis.__dacsTestnetBuyFetchImpl = (url, init) => {
    if (!replay && new URL(url).pathname === (twoSided ? paths.replies : paths.commands)) {
      replay = Buffer.from(init.body).toString('base64url');
    }
    return world.options.fetchImpl(url, init);
  };
  await restartBuyer();
  assert.deepEqual(read(), saved);
  assert.equal(world.prompts.length, prompts);
  assert.deepEqual(world.nativeSignatures, []);
  return operation => {
    assert.ok(replay === saved.packet, 'expected the exact saved request on the new connection');
    assert.equal(operation.state.protocol.contextAcceptance.requestId, saved.requestId);
    assert.equal(operation.terms.protocol.jobId, jobId);
    assert.equal(operation.id, operationId);
    assert.equal(world.prompts.length, prompts);
    assert.deepEqual(world.nativeSignatures, []);
  };
}
