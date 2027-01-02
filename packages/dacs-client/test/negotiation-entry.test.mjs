import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { canonicalize, contentHash, identityBundleHash } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_HEADER, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { valuesDigest } = await import('../src/dacs/rfq-approval.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');

const route = '/dacs/v1/negotiations/entry';
const moduleUrl = source => 'data:text/javascript,' + encodeURIComponent(source);
const connector = moduleUrl(`export { SellerHttpsConnectorError } from ${JSON.stringify(import.meta.resolve('../src/dacs/seller-https-connector.mjs'))};
  export const transport = {}; export const createSellerHttpsConnector = () => transport;`);
const { transport } = await import(connector);
const hook = registerHooks({
  resolve(name, context, next) {
    const protocol = context.parentURL?.endsWith('/protocol-purchases.mjs');
    if (name === '@kynesyslabs/dacs/wire' && context.parentURL?.endsWith('/protocol-purchases.mjs?absent')) {
      const wire = JSON.stringify(next(name, context).url);
      return { shortCircuit: true, url: moduleUrl(`export * from ${wire};
        import { DACS_SELLER_HTTP_ROUTES } from ${wire};
        const installed = DACS_SELLER_HTTP_ROUTES.filter(item => item.path !== '${route}');
        export { installed as DACS_SELLER_HTTP_ROUTES };`) };
    }
    if (protocol && name === './seller-https-connector.mjs') return { shortCircuit: true, url: connector };
    if (name !== '@kynesyslabs/dacs/wire' || !(protocol || context.parentURL?.endsWith('/seller-session-command-client.mjs'))) {
      return next(name, context);
    }
    const wire = JSON.stringify(next(name, context).url);
    const source = `export * from ${wire};
      export const openWireEnvelope = text => JSON.parse(Buffer.from(text, 'base64url'));
      export function verifyWireResponse(payload, { header }) {
        if (header !== 'proof') throw new Error('unverified response');
      }`;
    return { shortCircuit: true, url: moduleUrl(source) };
  },
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/protocol-purchases.mjs')) return result;
    // Inspect the three inner continuations directly, without invoking a wallet.
    return { ...result, source: String(result.source).replace('const purchases = {',
      'const purchases = { savePlan, submitAgreementCore, continueWalletAgreement,') };
  },
});
const { database, digest, end, feeLimits, generatedAt, jobId, snapshot, through } = await import('./helpers/rfq-buyer.mjs');
const { buyerEntryOf, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const local = await import('../src/dacs/protocol-purchases.mjs?absent');
hook.deregister();
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();

const allow = { talkAllowed: id => {
  assert.equal(id, jobId);
  return { ok: true, value: null };
} };
const enter = (w, gate = allow) => buyerEntryOf(w.protocol)(w.operation, jobId, gate);
const duringAdmission = (w, change) => enter(w, { async talkAllowed(id) {
  await Promise.resolve();
  change();
  return allow.talkAllowed(id);
} });
const protocolOf = w => w.read().state.protocol;

function accepted(t) {
  const w = database(t, { talk }), row = w.read(), p = row.state.protocol;
  Object.assign(row.terms.protocol, { profile: OFFLINE_AGREEMENT_PROFILE, agreementContext: AGREEMENT_CONTEXT_SOURCE });
  row.termsHash = contentHash(row.terms);
  Object.assign(snapshot(row), { termsHash: row.termsHash, valuesDigest: valuesDigest(row, feeLimits) });
  p.sessionCommandCapability.token = 'local';
  p.buyerBundle = { presentedBy: p.challengeScope.buyer };
  p.contextChallenge = { answer: { sessionNonce: 'first' } };
  p.contextAcceptance = { requestId: 'accepted', answer: { accepted: true }, resolved: { jobId } };
  w.replace(row);
  delete w.state.verify;
  const restart = () => {
    const next = w.reopen();
    delete next.state.verify;
    return next;
  };
  const sent = [], { buyer, seller, listingPin } = p.challengeScope;
  const answer = { entryVersion: '1', jobId, buyer, seller, listingRef: listingPin, origin: 'wss://relay.example.test',
    nodeKey: digest('node'), l2psUid: 'dacs-p2-testnet', entryKey: digest('entry'), expiresAt: generatedAt + 60000,
    signature: { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value: Buffer.alloc(64, 7).toString('base64url') } };
  const peer = { change() {} };
  transport.send = async ({ path, method, body, beforeTransmit }) => {
    assert.equal(path, DACS_SELLER_SESSION_PATHS.commands);
    assert.equal(method, 'POST');
    beforeTransmit();
    const text = body.toString(), command = JSON.parse(text), { requestId, bodyHash, scope, delegation } = command;
    const saved = protocolOf(w);
    assert.equal(saved.negotiationEntry.requestId, requestId);
    assert.deepEqual(saved.negotiationEntry.body, command);
    assert.equal(saved.delegatedCommandHandoffs[requestId].bodyB64, body.toString('base64url'));
    assert.equal(saved.sellerRequests[sessionRequestKey(requestId)].bodyB64, body.toString('base64url'));
    assert.deepEqual(command.body, { route, jobId, payload: { jobId } });
    assert.deepEqual(scope, { ...p.sessionBegin.scope, route, agreementHash: null });
    sent.push(text);
    const request = { requestId, method, path: route, route, bodyHash, wireBodyHash: digest(command.body), jobId, buyer, seller,
      listingPin, contextScopeHash: p.contextScopeHash, agreementHash: null, nonce: 'one', expiresAt: generatedAt + 10000, generation: 1 };
    const payload = { method, path: route, jobId, buyer, seller, listingPin, nonce: request.nonce, expiresAt: request.expiresAt,
      bodyHash: request.wireBodyHash, agreementHash: digest({ ...p.challengeScope, buyerBundleHash: identityBundleHash(p.buyerBundle) }) };
    const envelope = { payload, signature: Buffer.alloc(64, 7).toString('base64url'), delegation };
    const outer = { request: structuredClone(request), result: { answer } };
    const headers = { [DACS_SELLER_HTTP_HEADER]: 'proof' };
    await peer.change({ request, payload, outer, headers });
    headers['x-dacs-derived-request'] = Buffer.from(canonicalize({ envelope, request })).toString('base64url');
    return { status: 200, headers, body: Buffer.from(canonicalize(outer)) };
  };
  return { ...w, restart, answer, sent, peer };
}

test('Admission saves one entry after context acceptance across every write and exact answer replay', async t => {
  const events = ['protocol_seller_command_saved', 'seller_request_recorded', 'protocol_seller_command_answered', 'seller_request_recorded'];
  for (let cut = 0; cut <= events.length; cut++) {
    const w = accepted(t), before = w.read(), { transition } = w.ops;
    const { operation } = await w.protocol.sessionContextAccept(before);
    assert.deepEqual(operation, before);
    assert.equal(w.sent.length, 0);
    const seen = [];
    w.ops.transition = (...args) => {
      const { event } = args[3];
      if (seen.length === cut) throw new Error('interrupted');
      seen.push(event);
      return transition(...args);
    };
    const first = enter(w);
    if (cut < 3) await assert.rejects(first, /interrupted/);
    else assert.deepEqual(await first, w.answer);
    assert.deepEqual(seen, events.slice(0, cut));
    const saved = protocolOf(w).negotiationEntry;
    assert.equal(Boolean(saved), cut > 0);
    const again = w.restart();
    assert.deepEqual(await enter(again), w.answer);
    assert.deepEqual(await enter(w.restart()), w.answer);
    assert.equal(w.sent.length, cut === 2 ? 2 : 1);
    assert.equal(new Set(w.sent).size, 1);
    const row = again.read(), p = row.state.protocol;
    assert.equal(row.termsHash, before.termsHash);
    assert.equal(row.expiresAt, before.expiresAt);
    assert.deepEqual(p.contextAcceptance, before.state.protocol.contextAcceptance);
    if (saved) assert.deepEqual(p.negotiationEntry, saved);
    const { requestId } = p.negotiationEntry;
    assert.deepEqual(Object.keys(p.delegatedCommandHandoffs), [requestId]);
    assert.deepEqual(p.delegatedCommandHandoffs[requestId].answer.result.answer, w.answer);
  }
});

test('Admission requires the signed context hash and matching authenticated outer request', async t => {
  const w = accepted(t);
  for (const change of [
    ({ payload }) => { payload.agreementHash = digest('other'); },
    ({ outer }) => { outer.request.contextScopeHash = digest('other'); },
    ({ outer }) => { outer.request.agreementHash = digest('other'); },
    ({ outer }) => { outer.request.requestId = 'different'; },
    ({ request, outer }) => { request.generation = outer.request.generation = 2; },
    ({ headers }) => { headers[DACS_SELLER_HTTP_HEADER] = 'unverified'; },
  ]) {
    w.peer.change = change;
    await assert.rejects(enter(w.restart()), /seller command answer|unverified response/);
    const p = protocolOf(w);
    assert.equal(p.delegatedCommandHandoffs[p.negotiationEntry.requestId].answer, undefined);
  }
  w.peer.change = () => {};
  assert.deepEqual(await enter(w.restart()), w.answer);
  assert.equal(new Set(w.sent).size, 1);
});

test('Admission requires the delegated entry route before reading or reserving the purchase', async t => {
  const w = accepted(t);
  const ops = { get: () => assert.fail('unexpected purchase read') };
  const protocol = local.createProtocolPurchases({ db: w.db, ops, store: createSqlitePurchaseStore(), coordinates: {} });
  const before = w.read();
  await assert.rejects(local.buyerEntryOf(protocol)(w.operation, jobId, allow), { code: 'invalid_state', message: 'Entry is unavailable.' });
  assert.deepEqual(w.read(), before);
  assert.equal(w.sent.length, 0);
});

test('Concurrent entry requests share the saved command and require its original binding', async t => {
  const w = accepted(t);
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  w.peer.change = () => {
    arrived.resolve();
    return release.promise;
  };
  const first = enter(w);
  await Promise.race([arrived.promise, first]);
  const second = enter(w);
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), [w.answer, w.answer]);
  assert.equal(w.sent.length, 1);
  const row = w.read();
  delete row.state.protocol.negotiationEntry;
  w.replace(row);
  await assert.rejects(enter(w.restart()), { code: 'stored_request_mismatch' });
  assert.equal(w.sent.length, 1);
});

test('Admission checks the job, settled context and current permission before entry and replay', async t => {
  const w = accepted(t), row = w.read();
  assert.equal(w.protocol.negotiationEntry, undefined);
  const entry = buyerEntryOf(w.protocol);
  await assert.rejects(entry(w.operation, 'different', allow), { code: 'invalid_state' });
  await assert.rejects(entry(w.operation, jobId), { code: 'invalid_state' });
  const denied = { talkAllowed: () => ({ ok: false, code: 'denied' }) };
  await assert.rejects(enter(w, denied), { code: 'approval_scope_changed' });
  for (const change of [
    p => { delete p.contextAcceptance.resolved; },
    p => { p.sellerSuspension = { id: 'pause' }; },
    p => { p.listing.pricing.kind = 'fixed'; },
    p => { p.agreementBinding = { agreementHash: digest('other'), generation: 1 }; },
    p => { p.sessionCommandCapability.scope.contextScopeHash = digest('other'); },
  ]) {
    const next = structuredClone(row);
    change(next.state.protocol);
    w.replace(next);
    await assert.rejects(enter(w), { code: /invalid_state|approval_scope_changed/ });
    assert.deepEqual(w.read(), next);
  }
  assert.equal(w.sent.length, 0);
  w.replace(row);
  assert.deepEqual(await enter(w), w.answer);
  await assert.rejects(enter(w.restart(), denied), { code: 'approval_scope_changed' });
  const changed = w.read();
  changed.state.protocol.sessionCommandCapability.token = 'other';
  w.replace(changed);
  await assert.rejects(enter(w.restart()), { code: 'stored_request_mismatch' });
  assert.equal(w.sent.length, 1);
});

test('Entry requires buyer access before and after admission', async t => {
  const w = accepted(t), before = w.read(), denied = new Error('Access closed');
  let open = false;
  w.buyerAccess.assertWallet = () => { if (!open) throw denied; };
  await assert.rejects(enter(w, { talkAllowed: () => assert.fail('unexpected admission') }), denied);
  open = true;
  await assert.rejects(duringAdmission(w, () => { open = false; }), denied);
  assert.deepEqual(w.read(), before);
  assert.equal(w.sent.length, 0);
});

test('Entry replay respects a suspension recorded during admission', async t => {
  const w = accepted(t);
  assert.deepEqual(await enter(w), w.answer);
  const row = w.read(), p = row.state.protocol;
  p.sellerSuspension = { id: 'pause' };
  p.revision++;
  await assert.rejects(duringAdmission(w, () => w.replace(row)), { code: 'invalid_state' });
  assert.deepEqual(w.read(), row);
  assert.equal(w.sent.length, 1);
});

test('Entry checks the last signing time after admission', async t => {
  const w = accepted(t), before = w.read();
  const { timeoutSec } = before.state.protocol.listing.pipeline[0].parameters;
  w.state.time = through - timeoutSec * 1000 - 30_000;
  await assert.rejects(duringAdmission(w, () => { w.state.time++; }), { code: 'late' });
  assert.deepEqual(w.read(), before);
  assert.equal(w.sent.length, 0);
});

test('Entry requires delegation time at dispatch', async t => {
  const w = accepted(t), before = w.read();
  await assert.rejects(duringAdmission(w, () => {
    w.buyerAccess.assertWallet = () => { w.state.time = end - 1; };
  }), { code: 'seller_delegation_expiring' });
  assert.deepEqual(w.read(), before);
  assert.equal(w.sent.length, 0);
});

test('Entry requires an unpriced purchase, challenge answer, buyer bundle and capability', async t => {
  const w = accepted(t), before = w.read();
  for (const change of [
    (p, terms) => { terms.price = { amount: '2', currency: 'DEM' }; },
    p => { delete p.contextChallenge.answer; },
    p => { delete p.buyerBundle; },
    p => { p.sessionCommandCapability.token = ''; },
  ]) {
    const row = structuredClone(before);
    change(row.state.protocol, row.terms);
    w.replace(row);
    await assert.rejects(enter(w), { code: 'invalid_state' });
    assert.deepEqual(w.read(), row);
  }
  assert.equal(w.sent.length, 0);
});

test('Entry checks each capability binding before admission', async t => {
  const w = accepted(t), before = w.read();
  for (const change of [
    (scope, capability) => { scope.generation = capability.generation = 0; },
    scope => { scope.generation++; },
    scope => { scope.expiresAt--; },
    scope => { scope.agreementHash = digest('other'); },
    ...['jobId', 'buyer', 'seller', 'listingPin'].map(field => scope => { scope[field] = 'other'; }),
    (scope, capability, p) => {
      p.sessionDelegation.payload.expiresAt--;
      p.sessionBegin.approvalSnapshot.signedRev = digest(p.sessionDelegation);
    },
  ]) {
    const row = structuredClone(before), p = row.state.protocol, capability = p.sessionCommandCapability;
    change(capability.scope, capability, p);
    w.replace(row);
    await assert.rejects(enter(w, { talkAllowed: () => assert.fail('unexpected admission') }), { code: 'approval_scope_changed' });
    assert.deepEqual(w.read(), row);
  }
  assert.equal(w.sent.length, 0);
});

test('Entry accepts only the exact admission result', async t => {
  const w = accepted(t), before = w.read();
  for (const result of [{ ok: true, value: null, extra: true }, { ok: true, value: true }]) {
    await assert.rejects(enter(w, { talkAllowed: () => result }), { code: 'approval_scope_changed' });
    assert.deepEqual(w.read(), before);
  }
  assert.equal(w.sent.length, 0);
});

test('Entry replay requires one handoff with the original generation and bytes', async t => {
  const w = accepted(t);
  assert.deepEqual(await enter(w), w.answer);
  const before = w.read();
  for (const change of [
    saved => { saved.generation++; },
    saved => { delete saved.body; },
    (saved, handoff) => { handoff.request.generation++; },
    (saved, handoff) => { delete handoff.bodyB64; },
    (saved, handoff) => { handoff.bodyB64 = Buffer.from('{').toString('base64url'); },
    (saved, handoff) => { handoff.bodyB64 = Buffer.from(canonicalize(saved.body) + ' ').toString('base64url'); },
    (saved, handoff, entries) => { entries.second = structuredClone(handoff); },
  ]) {
    const row = structuredClone(before), { negotiationEntry, delegatedCommandHandoffs } = row.state.protocol;
    change(negotiationEntry, delegatedCommandHandoffs[negotiationEntry.requestId], delegatedCommandHandoffs);
    w.replace(row);
    await assert.rejects(enter(w.restart()), { code: 'stored_request_mismatch' });
    assert.deepEqual(w.read(), row);
  }
  assert.equal(w.sent.length, 1);
});

test('Fixed Agreement steps refuse range purchases including saved plans and retained writes', async t => {
  const w = accepted(t), before = w.read();
  const blocked = { code: 'invalid_state', message: 'The fixed-price Agreement steps do not apply to this purchase. Check the purchase status.' };
  for (const repeat of [false, true]) {
    const row = structuredClone(before);
    if (repeat) Object.assign(row.state.protocol, { stage: 'agreement-signing', planned: {}, signatures: {}, walletAnchor: {} });
    for (const name of ['planRequest', 'savePlan', 'submitAgreement', 'submitAgreementCore', 'continueWalletAgreement']) {
      await assert.rejects(w.protocol[name](row), blocked, name);
    }
    assert.throws(() => w.protocol.signRequest(row), blocked);
  }
  assert.deepEqual(w.read(), before);
  assert.equal(w.sent.length, 0);
});
