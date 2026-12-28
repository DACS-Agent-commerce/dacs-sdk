// Storage-anchor wallet bridge enforcement of active OS denomination: refuses
// before any handoff when the node does not report osDenomination active,
// retires an issued handoff on a post-handoff refusal only with the full
// unsigned proof, keeps a post-signature mismatch issued, and still reads back
// an already-issued plan when the node reports inactive.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agreementConfiguration, agreementInput, readableNode, reply, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';
import { ok } from './helpers/tp1-node-fixture.mjs';

const { createDemosSr2WalletBridge, createPathOf, DemosSr2BridgeError } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { walletLane, walletLaneKey } = await import('../src/wallet/durable-journal.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
const { loadNodeDemos } = await import('../src/wallet/node-demos-loading.mjs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');

const nodeVersion = { version: '0.9.8' };
const ACTIVE_INFO = () => ok({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion });
const INACTIVE_INFO = () => ok({ forks: { osDenomination: { activated: false }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion });

function attachNetworkInfoControl(w) {
  const reads = readableNode(w.node, w.session.transport.pins.chainIdentity);
  const baseIntercept = w.node.intercept;
  const control = {
    reads,
    answer: () => ACTIVE_INFO(),
  };
  w.node.intercept = async (row) => {
    if (row.body?.method === 'nodeCall' && row.body.params?.[0]?.message === 'getNetworkInfo') {
      const next = await control.answer();
      if (next instanceof Error) throw next;
      return reply(next);
    }
    return baseIntercept(row);
  };
  return control;
}

async function approveBridgeWorld(t) {
  const w = await finalizedWorld(t);
  const counts = await buildCountingSigns(t, w);
  const control = attachNetworkInfoControl(w);
  return { w, counts, control, walletAgreement: agreementConfiguration(w) };
}

async function permitBridgeWorld(t) {
  const w = await keystoreWorld(t, keystoreDir(t).file(), { approve: async () => true });
  const counts = await buildCountingSigns(t, w);
  const control = attachNetworkInfoControl(w);
  return { w, counts, control, walletAgreement: agreementConfiguration(w) };
}

const planOf = async (w, input) => (await w.journal.entries())
  .find(([key, value]) => key.startsWith('sr2/adapter/') && value.logicalAddress === input.logicalAddress)?.[1];

function makeApproveBridge(w, walletAgreement, { onBeforeRequest, onAfterRequest, loseAnswer = false } = {}) {
  const requests = [];
  const bridge = createDemosSr2WalletBridge({
    ...walletAgreement,
    walletFactory: (options) => {
      const wallet = w.session.walletFactory(options);
      return {
        ...wallet,
        request: async (...args) => {
          requests.push(args[0]);
          await onBeforeRequest?.(args[0]);
          const answer = await wallet.request(...args);
          await onAfterRequest?.(answer);
          return loseAnswer && answer.success ? { success: false, error: { code: 'outcome_unknown' } } : answer;
        },
      };
    },
  });
  return { bridge, requests };
}

function makePermitBridge(w, walletAgreement, { onAfterPermit, onAfterRequest } = {}) {
  const requests = [];
  const bridge = createDemosSr2WalletBridge({
    ...walletAgreement,
    obtainPaidWritePermit: async (request, members) => {
      const preview = await members.preparePaidWrite(request, { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
      const permit = await members.authorizePaidWrite(preview.prepared, preview.content);
      await onAfterPermit?.(request, permit);
      return permit;
    },
    walletFactory: (options) => {
      const wallet = w.session.walletFactory(options);
      return {
        ...wallet,
        request: async (...args) => {
          requests.push(args[0]);
          const answer = await inPlainPass(w, () => wallet.request(...args), PAID_WRITE_FEE_CEILING_OS);
          await onAfterRequest?.(answer);
          return answer;
        },
      };
    },
  });
  return { bridge, requests };
}

test('approve-callback bridge refuses before handoff when osDenomination is not active and succeeds once active', async (t) => {
  const nonActiveReplies = [
    ['inactive', () => INACTIVE_INFO()],
    ['missing osDenomination', () => ok({ forks: { signatureDomain: { activated: false } }, chainId: 1 })],
    ['unreadable activated flag', () => ok({ forks: { osDenomination: { activated: 'true' }, signatureDomain: { activated: false } }, chainId: 1 })],
    ['node error', () => ({ result: 500, response: 'TEST-node-error', require_reply: false, extra: null })],
  ];
  for (const [label, replyFn] of nonActiveReplies) {
    const { w, counts, control, walletAgreement } = await approveBridgeWorld(t);
    const input = await agreementInput(w);
    const { bridge, requests } = makeApproveBridge(w, walletAgreement);
    let claims = 0;
    control.answer = replyFn;
    await assert.rejects(
      createPathOf(bridge).anchor(input, () => { claims += 1; }),
      (error) => error instanceof DemosSr2BridgeError && error.code === 'os_denomination_required',
      label,
    );
    assert.equal(counts.inSign, 0, `${label}: 0 signatures`);
    assert.equal(requests.length, 0, `${label}: wallet not asked`);
    assert.equal(claims, 0, `${label}: no claim taken`);
    assert.equal((await planOf(w, input)).stage, 'prepared', `${label}: plan stays prepared`);
    assert.equal(w.node.broadcasts.length, 0, `${label}: nothing broadcast`);

    control.answer = () => ACTIVE_INFO();
    const sent = await bridge.anchor(input);
    assert.equal(sent.status, 'native-read-visible', `${label}: ${JSON.stringify(sent)}`);
    assert.equal(counts.inSign, 1, `${label}: exactly one signature after activation`);
    assert.equal(w.node.broadcasts.length, 1, `${label}: one broadcast after activation`);
  }
});

test('bridge closes handoff by full proof when osDenomination flips before request on permit and approve paths', async (t) => {
  for (const mode of ['permit', 'approve']) {
    const { w, counts, control, walletAgreement } = mode === 'permit' ? await permitBridgeWorld(t) : await approveBridgeWorld(t);
    const input = await agreementInput(w);
    const nextInput = await agreementInput(w, SECOND_JOB);
    const first = mode === 'permit'
      ? makePermitBridge(w, walletAgreement, { onAfterPermit: () => { control.answer = () => INACTIVE_INFO(); } })
      : makeApproveBridge(w, walletAgreement, { onBeforeRequest: () => { control.answer = () => INACTIVE_INFO(); } });
    const refused = await first.bridge.anchor(input);
    assert.equal(refused.status, 'rejected', `${mode}: ${JSON.stringify(refused)}`);
    assert.equal(refused.code, 'os_denomination_required', `${mode}: refusal code`);
    assert.equal(counts.inSign, 0, `${mode}: 0 signatures`);
    assert.equal(w.node.broadcasts.length, 0, `${mode}: 0 broadcasts`);
    const retired = await planOf(w, input);
    assert.equal(retired.stage, 'denied-unsigned', `${mode}: handoff closed by proof`);
    assert.deepEqual(retired.retirement, { reason: 'refused-before-signature', observedAccountNonce: 0 }, mode);

    control.answer = () => ACTIVE_INFO();
    const second = mode === 'permit'
      ? makePermitBridge(w, walletAgreement)
      : makeApproveBridge(w, walletAgreement);
    const sent = await second.bridge.anchor(nextInput);
    assert.equal(sent.status, 'native-read-visible', `${mode}: next CREATE goes through: ${JSON.stringify(sent)}`);
    assert.equal(counts.inSign, 1, `${mode}: next CREATE signs once`);
    assert.equal(w.node.broadcasts.length, 1, `${mode}: next CREATE broadcasts once`);
  }
});

test('bridge keeps handoff issued on os_denomination_required when journal has signed copy or history is unreadable', async (t) => {
  const cases = [
    [
      'signed copy in journal',
      async (w, walletAgreement, input) => {
        const plan = await planOf(w, input);
        const key = walletLaneKey(walletLane({
          network: walletAgreement.network,
          chainIdentity: walletAgreement.sourceCapability.pins.chainIdentity,
          address: plan.owner,
        }));
        await w.journal.put(key, {
          approved: { logicalAddress: input.logicalAddress },
          nonce: plan.nonce,
          signedTransaction: { content: { nonce: plan.nonce } },
        });
      },
    ],
    [
      'unreadable history',
      async (w) => {
        const lane = nativeWalletLaneKey(w.session.transport.pins, w.session.wallet.getPublicAccount().address);
        await w.journal.put(`eb/${encodeURIComponent(lane)}/TEST`, {});
      },
    ],
  ];
  for (const mode of ['permit', 'approve']) {
    for (const [label, poison] of cases) {
      const { w, counts, control, walletAgreement } = mode === 'permit' ? await permitBridgeWorld(t) : await approveBridgeWorld(t);
      const input = await agreementInput(w);
      const nextInput = await agreementInput(w, SECOND_JOB);
      const first = mode === 'permit'
        ? makePermitBridge(w, walletAgreement, {
            onAfterPermit: () => { control.answer = () => INACTIVE_INFO(); },
            onAfterRequest: () => poison(w, walletAgreement, input),
          })
        : makeApproveBridge(w, walletAgreement, {
            onBeforeRequest: () => { control.answer = () => INACTIVE_INFO(); },
            onAfterRequest: () => poison(w, walletAgreement, input),
          });
      const refused = await first.bridge.anchor(input);
      assert.equal(refused.status, 'rejected', `${mode}/${label}: ${JSON.stringify(refused)}`);
      assert.equal(refused.code, 'os_denomination_required', `${mode}/${label}`);
      assert.equal(counts.inSign, 0, `${mode}/${label}: 0 signatures`);
      assert.equal((await planOf(w, input)).stage, 'handoff-issued', `${mode}/${label}: handoff stays issued`);

      control.answer = () => ACTIVE_INFO();
      const second = mode === 'permit'
        ? makePermitBridge(w, walletAgreement)
        : makeApproveBridge(w, walletAgreement);
      await assert.rejects(second.bridge.anchor(nextInput), { code: 'wallet-fenced' }, `${mode}/${label}: next CREATE fenced`);
      assert.equal(counts.inSign, 0, `${mode}/${label}: nothing signed`);
    }
  }
});

test('refusal after signature answers payload_mismatch, keeps handoff issued and never signs again', async (t) => {
  const { w, counts, walletAgreement } = await approveBridgeWorld(t);
  const { Demos } = await loadNodeDemos();
  const originalSign = Demos.prototype.sign;
  t.mock.method(Demos.prototype, 'sign', async function nonCanonicalAfterSign(rawTx, options) {
    const signed = await Reflect.apply(originalSign, this, [rawTx, options]);
    return { ...signed, content: { ...signed.content, amount: 0 } };
  });

  const input = await agreementInput(w);
  const nextInput = await agreementInput(w, SECOND_JOB);
  const first = makeApproveBridge(w, walletAgreement);
  const refused = await first.bridge.anchor(input);
  assert.equal(refused.status, 'rejected', JSON.stringify(refused));
  assert.equal(refused.code, 'payload_mismatch', 'post-signature non-canonical content answers payload_mismatch');
  assert.equal(counts.inSign, 1, 'key was called once');
  assert.equal((await planOf(w, input)).stage, 'handoff-issued', 'handoff stays issued');
  assert.equal(w.node.broadcasts.length, 0);

  const retry = await first.bridge.anchor(input);
  assert.notEqual(retry.status, 'native-read-visible');
  assert.equal(counts.inSign, 1, 'retrying issued plan signs nothing');
  assert.equal(first.requests.length, 1, 'retrying issued plan does not ask wallet again');

  const second = makeApproveBridge(w, walletAgreement);
  await assert.rejects(second.bridge.anchor(nextInput), { code: 'wallet-fenced' });
  assert.equal(counts.inSign, 1, 'next CREATE signs nothing');
});

test('already-issued plan is read back on a network reporting osDenomination inactive with zero new signatures', async (t) => {
  const { w, counts, control, walletAgreement } = await approveBridgeWorld(t);
  const input = await agreementInput(w);
  const first = makeApproveBridge(w, walletAgreement, { loseAnswer: true });
  const pending = await first.bridge.anchor(input);
  assert.equal(pending.status, 'indeterminate', JSON.stringify(pending));
  assert.equal(counts.inSign, 1);
  assert.equal(w.node.broadcasts.length, 1);
  assert.equal((await planOf(w, input)).stage, 'handoff-issued');

  control.answer = () => INACTIVE_INFO();
  const readBack = await first.bridge.anchor(input);
  assert.equal(readBack.status, 'native-read-visible', JSON.stringify(readBack));
  assert.equal(counts.inSign, 1, '0 new signatures on anchor readback');
  assert.equal(w.node.broadcasts.length, 1, '0 new broadcasts on anchor readback');

  const resumed = await first.bridge.resume(input);
  assert.equal(resumed.status, 'native-read-visible', JSON.stringify(resumed));
  assert.equal(counts.inSign, 1, '0 new signatures on resume readback');
});
