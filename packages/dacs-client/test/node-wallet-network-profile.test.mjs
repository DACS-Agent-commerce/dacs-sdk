// The Node wallet under a network profile that ended or was exchanged for another one: the guard at its key and the payment-evidence
// adapter's own guards refuse before anything is signed. Own-network nodes on this machine, no other network, no funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { bindProofRoute } from '@kynesyslabs/dacs/substrate';
import { ownNetwork } from './helpers/own-network.mjs';
import { causeChain } from './helpers/node-wallet-signing-spy.mjs';
import { gateWorld, openPass } from './helpers/effect-gate-world.mjs';
import { adapterWorld, assertNothingSent, evidenceInput, recordOf, releasedIds } from './helpers/payment-evidence-adapter-world.mjs';
const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
const { createPaymentEvidenceCreateAdapter } = await import('../src/wallet/node-payment-evidence-adapter.mjs');
const { networkIdentityRecord } = await import('../src/util/network-selection.mjs');

const settle = () => new Promise(resolve => setImmediate(resolve));
const carries = expected => error => causeChain(error).some(link => link.code === expected);
// A profile that ends waits for the write in progress, so its end is not awaited here.
const endProfile = async own => { void own.close(); await settle(); };
// The two ways a profile is no longer the one a call began under, with the refusal each gives.
const CHANGES = [['after the profile ended', 'ended', 'rig_profile_invalid'], ['under another profile', 'switched', 'network_profile_mismatch']];

// Two networks, and `make(own)` made under the first one's profile. Its connection read then answers under every profile, so a
// refusal here comes from the guard under test and not from that read.
async function twoNetworks(t, make) {
  const own = await ownNetwork(t), other = await ownNetwork(t), w = await own.run(() => make(own));
  w.replaceLocal(own.run(() => w.owner.currentLocal()));
  return { own, other, w };
}
// The SDK's `method` runs under `own`, except that its call of the session's guarded key runs through `atKey(call, here)`;
// `here(work)` runs work as the session called the SDK.
function callKeyThrough(t, own, method, atKey) {
  const sdkMethod = Demos.prototype[method];
  t.mock.method(Demos.prototype, method, async function (...args) {
    const here = AsyncLocalStorage.snapshot();
    const get = (target, name) => (name === 'sign' ? (...call) => atKey(() => target.sign(...call), here) : Reflect.get(target, name));
    Object.defineProperty(this, 'crypto', { configurable: true, value: new Proxy(this.crypto, { get }) });
    try { return await own.run(() => Reflect.apply(sdkMethod, this, args)); } finally { delete this.crypto; }
  });
}
async function refusedRequest(w, own, request, refusal) {
  const outcome = await own.run(() => w.session.wallet.request(request)).then(answer => answer, error => error);
  assert.notEqual(outcome.success, true);
  assert.ok(carries(refusal)(outcome instanceof Error ? outcome : w.session.internalCauseOf(outcome)), JSON.stringify(outcome));
}

for (const [title, change, refusal] of CHANGES) {
  test(`a transaction whose key call comes ${title} is refused before its final content is looked at: no signature, nothing sent`, async t => {
    const { own, other, w } = await twoNetworks(t, network => gateWorld(t, { own: network, seller: false }));
    const nodeSign = w.nodeDemosPrototype.sign;
    let looked = 0;
    t.mock.method(w.nodeDemosPrototype, 'sign', function (transaction, options) {
      const finalContent = content => { looked++; return options.finalContent(content); };
      const sign = () => Reflect.apply(nodeSign, this, [transaction, { ...options, finalContent }]);
      return change === 'switched' ? other.run(sign) : sign();
    });
    let keyCalls = 0;
    callKeyThrough(t, own, 'sign', async (call, here) => { keyCalls++; if (change === 'ended') await endProfile(own); return here(call); });
    await refusedRequest(w, own, w.request, refusal);
    assert.deepEqual([keyCalls, looked], [1, 0], 'the SDK called the key and the guard refused before every later check');
    assert.equal(w.signsInsideSign, 0, 'the key signed no transaction'); assertNothingSent(w);
  });

  test(`a message whose key call comes ${title} is not signed`, async t => {
    const { own, other, w } = await twoNetworks(t, network => gateWorld(t, { own: network, seller: false }));
    let keyCalls = 0;
    callKeyThrough(t, own, 'signMessage', async call => { keyCalls++; if (change === 'switched') return other.run(call); await endProfile(own); return call(); });
    await refusedRequest(w, own, { method: 'sign', params: ['TEST-message'] }, refusal);
    assert.equal(keyCalls, 1); assert.equal(w.innerSigns.length, 0, 'the key signed nothing'); assertNothingSent(w);
  });

  test(`the payment-evidence adapter refuses to sign, ask or send ${title}, before it looks at the input`, async t => {
    const own = await ownNetwork(t), other = await ownNetwork(t);
    const adapter = own.run(() => createPaymentEvidenceCreateAdapter({ pins: networkIdentityRecord(), demos: { getAddress: () => `0x${'1'.repeat(64)}` }, transportBinding: {}, isWalletLocked: () => false }));
    await assert.rejects(own.run(() => adapter.signCreate({})), { code: 'signer_input_invalid' }, 'under its own profile the input is what is refused');
    if (change === 'ended') await own.close();
    for (const member of ['signCreate', 'approveAhead', 'approveSendAhead', 'broadcast']) {
      await assert.rejects((change === 'ended' ? own : other).run(() => adapter[member]({})), { code: refusal }, member);
    }
  });
}

const signIn = async (w, own, input) => own.run(async () => (await openPass(w)).run(() => w.adapter.signCreate(input)));

test("the adapter's last check before the key refuses a finalized CREATE under another profile: nothing is signed, and the reservation and its approval are freed", async t => {
  const { own, other, w } = await twoNetworks(t, network => adapterWorld(t, { own: network })), input = evidenceInput(w);
  const sdkSign = w.nodeDemosPrototype.sign;
  let checks = 0;
  const switched = t.mock.method(w.nodeDemosPrototype, 'sign', function (transaction, options) {
    return Reflect.apply(sdkSign, this, [transaction, { ...options, finalContent: content => { checks++; return other.run(() => options.finalContent(content)); } }]);
  });
  await assert.rejects(signIn(w, own, input), carries('network_profile_mismatch'));
  assert.equal(checks, 1); assert.equal(w.signsInsideSign, 0, 'the key signed no transaction');
  assert.equal((await own.run(() => recordOf(w))).active, null); assert.deepEqual(releasedIds(w), ['TEST-ledger-1']);
  switched.mock.restore();
  assert.equal((await signIn(w, own, input)).nonce, 1, 'under its own profile the same input signs');
  assert.equal(w.signsInsideSign, 1); assertNothingSent(w);
});

test("the adapter's last check before the key refuses a finalized CREATE after the profile ended: nothing is signed, and the reservation stays held", async t => {
  const own = await ownNetwork(t), w = await own.run(() => adapterWorld(t, { own })), sdkSign = w.nodeDemosPrototype.sign;
  let accepted = 0;
  t.mock.method(w.nodeDemosPrototype, 'sign', async function (transaction, options) {
    let finalized;
    await assert.rejects(Reflect.apply(sdkSign, this, [transaction, { ...options, finalContent: content => { finalized = structuredClone(content); throw new Error('TEST-finalized'); } }]));
    await endProfile(own);
    options.finalContent(finalized);
    accepted++;
    throw new Error('TEST-accepted');
  });
  await assert.rejects(signIn(w, own, evidenceInput(w)), carries('rig_profile_invalid'));
  assert.equal(accepted, 0, 'the check refused'); assert.equal(w.signsInsideSign, 0, 'the key signed no transaction');
  const { active } = await own.run(() => recordOf(w));
  assert.deepEqual([active.approvalId, active.signed], ['TEST-ledger-1', null], 'the reservation stays'); assert.deepEqual(releasedIds(w), []); assertNothingSent(w);
});

test("a node that reports another chain id after the approval is refused before the adapter asks the SDK to sign", async t => {
  const own = await ownNetwork(t), w = await own.run(() => adapterWorld(t, { own }));
  let approved = false;
  w.approval.script.push(() => { approved = true; });
  w.node.intercept = async ({ url, body }) => {
    if (!approved || body?.params[0].message !== 'getNetworkInfo') return undefined;
    const answer = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    return Response.json({ ...answer, response: { ...answer.response, chainId: answer.response.chainId + 1 } });
  };
  await assert.rejects(signIn(w, own, evidenceInput(w)), carries('identity_mismatch'));
  assert.equal(w.nodeDemosPrototype.sign.mock.callCount(), 0, 'the SDK was not asked to sign'); assert.deepEqual(releasedIds(w), ['TEST-ledger-1']); assertNothingSent(w);
});

// The wallet's own route check, given the answer of a node that is not the signed build, or a good answer that comes too late.
for (const [title, answer, late, code] of [
  ['a wrong build', { commit: '0'.repeat(40) }, false, 'deployment_unqualified'],
  ['a wrong build answered after the deadline', { commit: '0'.repeat(40) }, true, 'deployment_unqualified'],
  ['an unknown build answered after the deadline', { version: 'TEST-unknown-build' }, true, 'deployment_unqualified'],
  ['the signed build answered after the deadline', null, true, 'tp1_authority_timeout'],
  ['a connection that changes while the node answers', null, false, 'effect_gate_refused'],
]) {
  test(`a signature is refused ${code} on ${title}: no signature, nothing sent`, async t => {
    const own = await ownNetwork(t), w = await own.run(() => gateWorld(t, { own, seller: false }));
    const owner = w.currentOwner(), { checkRoute } = owner, { commit, dirty, reportedVersion } = own.rig.deployment.payload;
    const { chainId, forks } = own.rig.chain;
    let checks = 0, now = w.clock.now();
    w.clock.now = () => now;
    const result = await own.run(async () => {
      const pass = await openPass(w);
      // The reads before the gate hand over the node's answer or its absence; the gate alone asks for a fresh one.
      owner.checkRoute = (...request) => {
        if (request.length > 1) return checkRoute(...request);
        checks++;
        if (late) now += 10_001;
        if (code === 'effect_gate_refused') {
          let local = { endpoint: own.rig.deployment.payload.endpoint, connectionId: 'TEST-first' };
          return bindProofRoute(() => local, undefined, async () => {
            local = { ...local, connectionId: 'TEST-second' };
            return { chainId, forks, nodeVersion: { version: reportedVersion, commit, dirty } };
          }).checkRoute(request[0]);
        }
        return checkRoute(request[0], answer && { chainId, forks, nodeVersion: { version: reportedVersion, commit, dirty, ...answer } });
      };
      return pass.run(() => w.send());
    });
    assert.equal(checks, 1);
    assert.equal(result.error?.code, code, JSON.stringify(result));
    assert.equal(causeChain(w.session.internalCauseOf(result)).some(link => link.message === 'The node does not match the signed deployment'), answer !== null);
    assert.equal(w.signsInsideSign, 0); assertNothingSent(w);
  });
}
