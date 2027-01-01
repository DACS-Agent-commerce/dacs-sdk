import { useNextProfile } from '../../packages/dacs-client/test/helpers/next-profile.mjs';

const [, , initJson] = process.argv;
const init = JSON.parse(initJson);
Date.now = () => init.now;
useNextProfile(init.earlier);

const { openCompletedBuyerWorld, savedOperation, sellerRequestsOf, sellerRoutesOf, textSignaturesOf } = await import('./client-purchase.mjs');
const { bindFixture } = await import('../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs');
const { requestOf } = await import('./restart-steps.mjs');

let nextId = 1;
const waiting = new Map();
process.on('message', (message) => {
  if (message?.type !== 'reply') return;
  const entry = waiting.get(message.id);
  if (!entry) return;
  waiting.delete(message.id);
  if (message.error) entry.reject(new Error(message.error));
  else entry.resolve(message);
});

const callParent = (payload) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  process.send({ ...payload, id });
});

async function forward(target, url, reqInit) {
  const headers = reqInit?.headers instanceof Headers ? Object.fromEntries(reqInit.headers.entries()) : { ...(reqInit?.headers ?? {}) };
  const body = reqInit?.body === undefined ? null : Buffer.from(typeof reqInit.body === 'string' ? reqInit.body : reqInit.body).toString('base64');
  const reply = await callParent({ type: 'fetch', target, url: String(url), method: reqInit?.method ?? 'GET', headers, body });
  return new Response(reply.body ? Buffer.from(reply.body, 'base64') : null, { status: reply.status, headers: reply.headers });
}

const node = { endpoint: init.nodeEndpoint, sellerAuthority: init.sellerAuthority, sellerRoute: init.sellerRoute, buyerEnrollment: { entries: new Map() }, fetch: (url, reqInit) => forward('node', url, reqInit),
  sellerEndpointProof: async () => ({ assertCurrent: async () => {}, proof: { ready: true, payload: { expiresAt: init.now + 600_000 } } }) };
const bound = await bindFixture();
const fixture = { ...init.fixture, buyerFixtureIdentity: { mnemonic: Uint8Array.from(init.fixture.buyerFixtureIdentity.mnemonic) },
  profileBinding: bound.binding, currentLocal: bound.currentLocal, fetchAsHost: () => (url, reqInit) => forward('seller', url, reqInit) };

let world;
try {
  world = await openCompletedBuyerWorld({ ...init.paths, fixture, node, now: () => init.now, guardedSeller: true });
  let refusal = null;
  try {
    await world.service.protocolRecheck(requestOf(init.purchase));
    for (let turn = 0; turn < 12 && savedOperation(world, init.purchase.operationId).state.protocol.stage === 'delivered-evidence-pending'; turn++) {
      const pending = savedOperation(world, init.purchase.operationId).state.protocol.deliveredPending;
      await callParent({ type: 'waitEvidence', retryAt: pending?.retryAt });
      if (pending?.retryAt && pending.retryAt > init.now) init.now = pending.retryAt;
      await world.service.protocolRecheck(requestOf(init.purchase));
    }
  } catch (error) {
    refusal = error?.code ?? error?.message;
  }
  const op = savedOperation(world, init.purchase.operationId);
  const asked = { signatures: textSignaturesOf(world) + world.approver.seen.length, routes: sellerRoutesOf(sellerRequestsOf(world)) };
  process.send({ type: 'done', refusal, state: [op.status, op.state.protocol.stage], lastReason: op.state.protocol.attempts.at(-1)?.reason ?? null, asked });
} finally {
  await world?.close();
  process.disconnect();
}
