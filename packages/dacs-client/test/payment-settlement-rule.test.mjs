// Right before a two-sided order's payment is handed out, the node's own getNetworkInfo answer must show l2psSettlement in force on the
// signed genesis. Refused, the order stays approved with nothing saved. Real purchase service, protocol, stores and source; scripted node.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { timedLane } from './helpers/two-sided-order.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { transferClaimsKey } = await import('../src/wallet/devnet-native-transport.mjs');
const HELD = 'network_identity_unverified', active = { activated: true, activationHeight: 0, currentHeight: 3 };
const rule = (fork, more) => () => { const info = releaseNetworkInfo(); info.forks.l2psSettlement = fork; if (fork === undefined) delete info.forks.l2psSettlement; return { ...info, ...more }; };
const good = rule(active);

// An approved order whose hand-over can be asked again. `asked` lists every message this source's node gets.
async function order(t, { twoSided = true, domain = false } = {}) {
  const base = await retainedLaneWorld(t, standIns, { fileBacked: true }), w = twoSided ? await timedLane(base) : base;
  const p = await w.seedCommitted('TEST-rule'), ask = { operationId: p.operationId, token: p.token }, asked = [];
  const node = { info: good, fault: undefined };
  w.readNode = (message) => {
    asked.push(message);
    if (message === 'getNetworkInfo') return node.fault ? node.fault() : Response.json({ result: 200, response: node.info() });
    return message === 'getAddressNonce' ? Response.json({ result: 200, response: w.chainNonce }) : undefined;
  };
  if (domain) node.info = () => ({ ...good(), chainId: 1, forks: { ...good().forks, signatureDomain: active } });
  const challenge = await w.service.issueApprovalChallenge({ ...ask, address: w.wallet.address });
  const approval = { ...ask, challengeId: challenge.challengeId, signature: w.wallet.signHex(challenge.message) };
  asked.length = 0;
  const row = () => w.ops.get(w.accountId, p.operationId);
  return { w, p, node, asked, row, approve: () => w.service.approve(approval), again: () => w.service.prepareHandoff(ask),
    infoReads: () => asked.filter(message => message === 'getNetworkInfo').length,
    saved: async () => ({ coordinates: w.coordinates.get(p.operationId), rows: await w.durable.entries(), broadcasts: w.counters.broadcasts }) };
}

// The one payment of this order: handed out once, and only read back afterwards.
async function paysOnce(o, given) {
  assert.ok(given.payload, given.refused);
  assert.equal(o.row().status, 'payment_handoff');
  const coordinates = o.w.coordinates.get(o.p.operationId);
  assert.deepEqual(given.payload, coordinates.payload);
  const back = await o.again();
  assert.deepEqual([back.payload, back.refused, o.w.coordinates.get(o.p.operationId)], [null, 'native_payment_already_issued', coordinates]);
  assert.equal(o.w.counters.broadcasts, 0);
}

test('the rule is active: the payment is handed out, with one network question', async t => {
  const o = await order(t), given = await o.approve();
  assert.equal(o.infoReads(), 1);
  await paysOnce(o, given);
});

for (const [name, info] of Object.entries({
  'the fork is not listed': rule(undefined),
  'the fork is not active': rule({ activated: false, activationHeight: null, currentHeight: 3 }),
  'the fork is active only from a later block': rule({ activated: true, activationHeight: 50, currentHeight: 3 }),
  'the answer names another genesis': rule(active, { genesisHash: 'e'.repeat(64) }),
})) test(`no payment is handed out while ${name}: nothing is signed, sent or saved, and the order can be paid afterwards`, async t => {
  const o = await order(t), before = await o.saved();
  o.node.info = info;
  for (const ask of [o.approve, o.again]) {
    const refused = await ask();
    assert.deepEqual([refused.payload, refused.refused, o.row().status], [null, HELD, 'approved']);
    assert.match(refused.refusal, /does not show the settlement rule.*Nothing was signed or sent/);
    assert.deepEqual(await o.saved(), before);
  }
  o.w.clock += 60_000;
  await o.w.restart();
  assert.equal((await o.again()).refused, HELD);
  assert.deepEqual(await o.saved(), before);
  o.node.info = good;
  await paysOnce(o, await o.again());
});

for (const [name, change] of Object.entries({
  'there is no answer': { fault: () => { throw new Error('TEST no answer'); } },
  'the node is busy': { fault: () => Response.json({ result: 503, response: null }) },
  'the answer has no forks': { info: () => ({ ...good(), forks: null }) },
  'the fork state is malformed': { info: rule({ ...active, activated: 'yes' }) },
  'the fork height is malformed': { info: rule({ ...active, activationHeight: null }) },
  'a later start comes without the node\'s own height': { info: rule({ activated: true, activationHeight: 2 }) },
})) test(`the payment is refused for now while ${name}, and the next try pays once`, async t => {
  const o = await order(t), before = await o.saved();
  Object.assign(o.node, change);
  const refused = await o.approve();
  assert.deepEqual([refused.payload, refused.refused, o.row().status], [null, HELD, 'approved']);
  assert.match(refused.refusal, /no clear answer.*Nothing was signed or sent/);
  assert.deepEqual(await o.saved(), before);
  Object.assign(o.node, { info: good, fault: undefined });
  await paysOnce(o, await o.again());
});

test('an answer that an earlier step of the hand-over read is used again', async t => {
  const { refreshUnpaidDomain } = await import('../src/dacs/unpaid-closing.mjs');
  const o = await order(t, { domain: true }), { w } = o, { native, wallet, durable } = w;
  let refreshed = 0;
  // The wallet keeps domain-signed rows without their domain, so this step has to ask the node before it can read them.
  w.protocol.refreshUnpaidDomain = async (_operation, seen) => {
    const rows = await durable.entries();
    for (const [key, row] of rows) {
      if (!row.signedTransaction) continue;
      const signature = { ...row.signedTransaction.signature, data: wallet.signHex(`demos-tx:v1:1:${row.hash}`) };
      await durable.put(key, { ...row, signedTransaction: { ...row.signedTransaction, signature } });
    }
    const before = o.infoReads(), claimsKey = transferClaimsKey(native.source.pins, wallet.address);
    const answer = await refreshUnpaidDomain(native.source, native.journal, { wallet: wallet.address, claimsKey, now: w.clock, seen });
    refreshed = o.infoReads() - before;
    for (const [key, row] of rows) await durable.put(key, row);
    return answer;
  };
  const given = await o.approve();
  assert.deepEqual([refreshed, o.infoReads()], [1, 1]);
  await paysOnce(o, given);
});

test('an ordinary payment asks the node the same as before, whatever the rule', async t => {
  for (const info of [good, rule(undefined)]) {
    const o = await order(t, { twoSided: false });
    o.node.info = info;
    await paysOnce(o, await o.approve());
    assert.deepEqual(o.asked, []);
  }
});
