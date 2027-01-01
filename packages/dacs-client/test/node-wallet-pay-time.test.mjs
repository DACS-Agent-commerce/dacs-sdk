import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { bindPaymentStore, registerPaymentClock } from '../src/wallet/payment-time.mjs';
import { agreementRequest } from './helpers/tp1-node-fixture.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';
import { spiedWorld } from './helpers/node-wallet-signing-spy.mjs';
import { assertFenceFree, openPass } from './helpers/effect-gate-world.mjs';
import { timeForPayment } from './helpers/payment-time.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';

const { createSdkWalletSession, createDevnetNativeWalletTransport } = await import('../src/public/portal/embedded-wallet/sdk-provider.mjs');

function clocks(t) {
  const time = { steady: 0, wall: Date.now() };
  t.mock.method(performance, 'now', () => time.steady);
  t.mock.method(Date, 'now', () => time.wall);
  return time;
}
async function timed(t, ms = 10_000) {
  const w = await spiedWorld(t);
  const time = clocks(t);
  await timeForPayment(w.journal(), w.request.params[0], () => ms);
  return Object.assign(w, { time });
}
const effects = w => [w.signsInsideSign, w.node.confirms.length, w.node.broadcasts.length];
async function refused(w, result) {
  assert.equal(result.error?.code, 'pay_time_over', JSON.stringify(result));
  assert.deepEqual(effects(w), [0, 0, 0]);
  await assertFenceFree(w.owner);
}
function sent(w, result) {
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(effects(w), [1, 1, 1]);
}
const duringSign = async (w, step) => (await openPass(w, { pass: { finalStop: async ({ phase }) => {
  if (phase === 'sign') step();
} } })).run(w.send);

test('Node wallet: signs a payment in the last millisecond of its time and not at the end itself', async t => {
  const w = await timed(t);
  await refused(w, await duringSign(w, () => { w.time.steady += 10_000; }));
  const sign = w.nodeDemosPrototype.sign;
  const spy = t.mock.method(w.nodeDemosPrototype, 'sign', async function (...args) {
    w.node.intercept = () => { w.time.steady += 10_000; };
    try { return await Reflect.apply(sign, this, args); } finally { w.node.intercept = null; }
  });
  await refused(w, await w.send());
  spy.mock.restore();
  sent(w, await duringSign(w, () => { w.time.steady += 9999; }));
});

test("Node wallet: the time runs out in the host's last stop check, after the SDK's last wait", async t => {
  const w = await timed(t);
  const pass = await openPass(w, { pass: { synchronousChecks: [({ phase }) => { if (phase === 'sign') w.time.steady += 10_000; }] } });
  await refused(w, await pass.run(w.send));
});

test('Node wallet: an Agreement write needs no time and is signed as before', async t => {
  const w = await timed(t), request = await agreementRequest(w);
  const pass = await openPass(w, { pass: { finalStop: () => { w.time.steady += 20_000; } } });
  sent(w, await pass.run(() => w.session.wallet.request(request)));
});

test('Node wallet: a clock that is set back and a computer that sleeps give no more time to sign', async t => {
  const w = await timed(t);
  await refused(w, await duringSign(w, () => { w.time.steady += 10_000; w.time.wall -= 1000; }));
  await refused(w, await duringSign(w, () => { w.time.steady += 10_000; }));
  await refused(w, await duringSign(w, () => { w.time.wall += 10_000; }));
});

// Only a saved two-sided order gives its payment a clock. An ordinary payment has none, as in phase 0.
function twoSidedOrder(t, w) {
  const { content } = w.request.params[0], db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE operations (id, account_id, status, terms, state);
    CREATE TABLE operation_events (operation_id, type, data);
    CREATE TABLE write_coordinates (operation_id, from_address, expected_nonce, payload)`);
  db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?)').run('own', 'local', 'payment_handoff', '{"protocol":{"partyCheck":"two-sided"}}', '{}');
  db.prepare('INSERT INTO write_coordinates VALUES (?, ?, ?, ?)').run('own', content.from, content.nonce, JSON.stringify({ content }));
  bindPaymentStore(w.journal(), db);
  return saved => {
    db.prepare('UPDATE write_coordinates SET payload = ?').run(JSON.stringify({ content: saved.content }));
    registerPaymentClock(db, () => 30_000);
  };
}

test('Node wallet: a payment without a time of its own is not signed', async t => {
  const w = await timed(t);
  await w.restart();
  const start = twoSidedOrder(t, w);
  await refused(w, await w.send());
  const tx = w.request.params[0], other = structuredClone(tx);
  other.content.amount = other.content.data[1].args[1] = '1000000000';
  start(other);
  await refused(w, await w.send());
  start(tx);
  assert.equal((await w.send()).success, true);
  assert.equal(w.node.broadcasts.length, 1);
});

test('Node wallet: a payment without its own timestamp names no transfer, gets no time and is not signed', async t => {
  const w = await timed(t);
  twoSidedOrder(t, w)(w.request.params[0]);
  delete w.request.params[0].content.timestamp;
  await refused(w, await w.send());
});

test('Node wallet: losing the time limit of a timed lease stops the wallet before signing', async t => {
  const w = await timed(t), json = Response.prototype.json;
  const remove = t.mock.method(Response.prototype, 'json', async function () {
    const value = await Reflect.apply(json, this, []);
    if (value?.leaseId) delete value.signWithinMs;
    return value;
  });
  for (let i = 0; i < 2; i++) await refused(w, await w.send());
  remove.mock.restore();
  sent(w, await w.send());
});

test('Node wallet: signs no payment 30 seconds after its lease request, however much time its purchase has left', async t => {
  const w = await timed(t, 900_000);
  await refused(w, await duringSign(w, () => { w.time.steady += 30_000; }));
  sent(w, await duringSign(w, () => { w.time.steady += 29_999; }));
});

test('Node wallet: a payment signed in time is sent, also when its time runs out during the confirmation or the sending', async t => {
  for (const phase of ['confirmTx', 'broadcastTx']) await t.test(phase, async row => {
    const w = await timed(row);
    w.node.intercept = ({ body }) => { if (body.params[0].extra === phase) w.time.steady += 15_000; };
    sent(w, await w.send());
    assert.equal(w.time.steady, 15_000);
  });
});

test('Node wallet: a payment the SDK signed without the last check is not sent', async t => {
  const w = await timed(t);
  const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
  t.mock.method(w.nodeDemosPrototype, 'sign', function (tx, { nonce }) { return Reflect.apply(Demos.prototype.sign, this, [tx, { nonce }]); });
  assert.equal((await w.send()).error?.code, 'sdk_error');
  assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [0, 0]);
});

for (const twoSided of [true, false]) test(`a wallet connection that can not pay for a two-sided order ${twoSided ? 'says so before it asks the owner' : 'lets an ordinary payment go on, as in phase 0'}`, async t => {
  // The real source answers the bind request. It names a time only while the store holds an open two-sided order.
  const w = nativeWorld(t, { bound: await bindFixture() }), relayOrigin = 'https://wallet.invalid';
  w.open({});
  w.request = { method: 'sendTransaction', params: [{ content: w.signedTransfer(1).content }] };
  if (twoSided) twoSidedOrder(t, w)(w.request.params[0]);
  const descriptor = { profile: 'devnet-native', network: 'testnet', rpcUrl: relayOrigin + '/portal/api/devnet-native-wallet-rpc', bindingUrl: relayOrigin + '/portal/api/devnet-native-wallet-binding' };
  let asked = 0, reads = 0;
  const phases = [];
  class Local {
    newMnemonic() { return 'TEST'; }
    async connectWallet() {}
    async connect(url) { this.rpc_url = url; }
    async nodeCall() { reads++; throw new Error('TEST no node'); }
    getAddress() { return w.address; }
    async signMessage(message) { return { type: 'ed25519', data: await w.signRpc(message) }; }
    async sign() { assert.fail('nothing is signed'); }
  }
  const wallet = createSdkWalletSession({ DemosCtor: Local, relayOrigin, transactionTransport: createDevnetNativeWalletTransport(descriptor, { relayOrigin }),
    approve: () => { asked++; }, bindingRelay: async (body, auth) => {
      phases.push(body.phase);
      return Response.json(await w.transport().walletBinding(body, auth));
    } });
  await wallet.create();
  const { error } = await wallet.request(w.request);
  assert.equal(error?.code === 'held_for_review', twoSided, JSON.stringify(error));
  assert.deepEqual([asked, phases, reads > 0], [0, ['bind'], !twoSided]);
  assert.deepEqual([w.node.confirms, w.node.broadcasts], [0, []]);
});

for (const twoSided of [true, false]) test(`a wallet connection that can not pay for a two-sided order ${twoSided ? 'signs nothing when the order opens after the bind answer' : 'still reaches the signature of an ordinary payment'}`, async t => {
  const w = nativeWorld(t, { bound: await bindFixture() }), relayOrigin = 'https://wallet.invalid';
  w.open({});
  w.request = { method: 'sendTransaction', params: [{ content: w.signedTransfer(1).content }] };
  const descriptor = { profile: 'devnet-native', network: 'testnet', rpcUrl: relayOrigin + '/portal/api/devnet-native-wallet-rpc', bindingUrl: relayOrigin + '/portal/api/devnet-native-wallet-binding' };
  let signs = 0;
  const answers = [];
  class Local {
    newMnemonic() { return 'TEST'; }
    async connectWallet() {}
    async connect(url) { this.rpc_url = url; }
    async nodeCall(message, data = {}) {
      return (await (await w.node.fetch('', { body: JSON.stringify({ method: 'nodeCall', params: [{ message, data }] }) })).json()).response;
    }
    getAddress() { return w.address; }
    async signMessage(message) { return { type: 'ed25519', data: await w.signRpc(message) }; }
    async sign() { signs++; throw new Error('TEST the signature is reached'); }
  }
  const wallet = createSdkWalletSession({ DemosCtor: Local, relayOrigin, transactionTransport: createDevnetNativeWalletTransport(descriptor, { relayOrigin }),
    approve: () => true, bindingRelay: async (body, auth) => {
      let answer;
      try { answer = await w.transport().walletBinding(body, auth); }
      catch ({ code }) { answers.push([body.phase, code]); return Response.json({ error: code }, { status: 409 }); }
      answers.push([body.phase, answer.timedPayment === true]);
      // The order opens after the source answered the bind request and before the lease is asked for.
      if (body.phase === 'bind' && twoSided) twoSidedOrder(t, w)(w.request.params[0]);
      return Response.json(answer);
    } });
  await wallet.create();
  const { error } = await wallet.request(w.request);
  // This source keeps no transfer a lease names, so it gives no lease at all while a two-sided order is open.
  assert.deepEqual(answers, [['bind', false], ...(twoSided ? [['signature', 'transfer_unreadable']] : [['signature', false], ['release', false]])], JSON.stringify(error));
  assert.deepEqual([error?.code, signs], twoSided ? ['transfer_unreadable', 0] : ['sdk_error', 1], JSON.stringify(error));
  assert.deepEqual([w.node.confirms, w.node.broadcasts, w.fence.acquired - w.fence.released], [0, [], 0]);
});

test('Node wallet: a transfer to the wallet itself needs no time', async t => {
  const w = await timed(t), { content } = w.request.params[0];
  content.to = content.data[1].args[0] = content.from;
  sent(w, await w.send());
});

test('Node wallet: the keystore wallet signs nothing at the end of the time, with a permit that is still open', async t => {
  const w = await keystoreWorld(t, keystoreDir(t).file()), counts = await buildCountingSigns(t, w);
  const time = clocks(t), request = w.request(), view = w.session.wallet;
  const { prepared, content } = await view.preparePaidWrite(request, { feeCeilingOs: '50000000000' });
  const paidApproval = await view.authorizePaidWrite(prepared, content);
  await timeForPayment(w.options.journal, request.params[0], () => 10_000);
  const result = await inPlainPass(w, () => view.request(request, { paidApproval }), '50000000000', [({ phase }) => { if (phase === 'sign') time.steady += 10_000; }]);
  assert.equal(result.error?.code, 'pay_time_over', JSON.stringify(result));
  assert.deepEqual([counts.inSign, w.effects().length], [0, 0]);
});

test('Node wallet: a seller record needs no payment time', async t => {
  const { gateWorld, inPass } = await import('./helpers/effect-gate-world.mjs');
  const { confirmThroughFacade, listingCreate, signingWallet } = await import('./helpers/seller-facade-confirm.mjs');
  const w = await gateWorld(t), wallet = await signingWallet(w);
  const record = listingCreate(w, wallet);
  const { answer, lease } = await inPass(w, () => confirmThroughFacade(w, wallet, record));
  assert.equal(Object.hasOwn(lease, 'signWithinMs'), false);
  assert.equal(answer.response.data.valid, true);
});

test('Node wallet: an unreadable lease duration leaves the payment unsigned', async t => {
  const w = await timed(t), json = Response.prototype.json;
  let duration;
  t.mock.method(Response.prototype, 'json', async function () {
    const value = await Reflect.apply(json, this, []);
    if (value?.leaseId) value.signWithinMs = duration;
    return value;
  });
  for (duration of ['10000', 1.5, 0, -1, null, undefined]) await refused(w, await w.send());
});
