import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { contentHash, partyVetCompositeAddress } from '@kynesyslabs/dacs';
import { T0 } from './tp1-node-fixture.mjs';
import { agreementConfiguration, listedBuild, readableNode, reply, SECOND_JOB } from './agreement-bridge-world.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './keystore-world.mjs';
import { TP1_DELIVERY_SOURCE_OPTIONS } from '@kynesyslabs/dacs-client/wallet/devnet-delivery-transport';
import { DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY } from '@kynesyslabs/dacs-client/node-wallet';
import { buyerRecordClaim } from '../../src/wallet/buyer-record-create.mjs';
import { createDemosSr2WalletBridge, createPathOf } from '../../src/dacs/demos-sr2-wallet-bridge.mjs';
import { recordPorts } from '../../src/host/two-sided-composition.mjs';

// The record ports keep their proof starts in the purchase store, from one release checkpoint.
export function recordStore() {
  return { db: new DatabaseSync(':memory:'), start: { chain: { genesisHash: 'a'.repeat(64) }, checkpoint: { height: 1 } } };
}

export async function buyerWallet(t, path) {
  const controls = {};
  const w = await keystoreWorld(t, keystoreDir(t).file(), { stopped: () => !!controls.stopped, deliverySource: { ...TP1_DELIVERY_SOURCE_OPTIONS,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', phaseIndex: 2, railId: 'demos-native:DEM' },
    deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3 } } }, { path });
  const counts = await buildCountingSigns(t, w);
  const wallet = w.session.wallet.getPublicAccount().address, writer = 'did:demos:agent:' + wallet.slice(2);
  const seller = 'did:demos:agent:' + '2'.repeat(64);
  const limit = '50000000000';
  Object.assign(w.node, listedBuild);
  readableNode(w.node, w.session.transport.pins.chainIdentity);
  const normal = w.node.intercept;
  w.node.intercept = async row => {
    const { message, data } = row.body?.params[0] ?? {};
    if (!w.node.applied.has(data?.hash)) {
      if (message === 'getTransactionStatus') return reply({ result: 404, response: { state: 'unknown', checkedThroughBlock: w.node.head }, require_reply: false, extra: { reason: 'not_found' } });
      if (message === 'getTxByHash') return reply({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: w.node.head } });
    }
    return normal(row);
  };
  const operationFor = jobId => ({
    id: 'order-' + jobId,
    terms: { buyer: { wallet }, seller: { claim: seller }, protocol: { partyCheck: 'two-sided', jobId } },
    state: { protocol: { versionAdmission: { jobId, role: 'seller', party: seller, admittedAt: T0 } } },
  });
  const walletAgreement = agreementConfiguration(w);
  const allow = ceiling => async (request, members) => {
    counts.approvals++;
    const preview = await members.preparePaidWrite(request, { feeCeilingOs: ceiling });
    return members.authorizePaidWrite(preview.prepared, preview.content);
  };
  counts.approvals = 0;
  const walletFactory = ceiling => options => {
    const view = w.session.walletFactory(options);
    return { ...view, request: (...args) => inPlainPass(w, async () => {
      if (controls.skip) return { success: false, error: { code: 'writes_stopped' } };
      controls.beforeRequest?.();
      const answer = await view.request(...args);
      await controls.afterRequest?.(answer);
      return answer;
    }, ceiling, controls.checks) };
  };
  async function recordFor(jobId = SECOND_JOB, generatedAt = T0) {
    const body = { recordVersion: '1', jobId, evaluatedParty: seller, generatedAt, bundleHash: 'a'.repeat(64),
      requirementHash: 'b'.repeat(64), overallDecision: 'pass', freshness: [], supplementary: [], dealSpecific: [] };
    const hex = await counts.signHex('dacs-composite:v1:' + contentHash(body));
    return { ...body, signature: { algorithm: 'ed25519', signer: writer, value: Buffer.from(hex.slice(2), 'hex').toString('base64url') } };
  }
  // The product's own record ports, as the joined check calls them. `answer` is the person's answer to the fee question.
  function port(name, record, { answer = () => true, lastCheck = () => {} } = {}) {
    const permit = allow(limit);
    const ports = recordPorts({ ...recordStore(), operationFor, now: () => T0, vetFeeCeilingOs: limit, walletFactoryForVet: walletFactory(limit),
      walletAgreement: { ...walletAgreement, async obtainPaidWritePermit(...question) {
        if (await answer(...question)) return permit(...question);
        counts.approvals++;
        return null;
      } } });
    return ports[name]({ record, logicalAddress: partyVetCompositeAddress(record.jobId, seller), lastCheck });
  }
  async function buy(jobId = SECOND_JOB, ceiling = limit) {
    const artifact = await recordFor(jobId);
    const bridge = createDemosSr2WalletBridge({ ...walletAgreement, obtainPaidWritePermit: allow(ceiling), walletFactory: walletFactory(ceiling) });
    return createPathOf(bridge).anchor({ writer, logicalAddress: partyVetCompositeAddress(jobId, seller), artifactKind: 'CompositeVerificationRecord', artifact },
      buyerRecordClaim(operationFor(jobId), artifact, () => {}, ceiling), ceiling);
  }
  const read = (record, pending = true) => recordPorts({ ...recordStore(), operationFor, walletAgreement, now: () => T0,
    walletFactoryForVet: () => assert.fail('readback opened a wallet'), vetFeeCeilingOs: limit }).records.fetch(record.jobId, pending ? record : undefined);
  return { ...w, counts, buy, read, controls, recordFor, port, walletAgreement };
}

if (process.argv[2] === 'stop-record') test('cut a live buyer write', async t => {
  const [, , , at, file] = process.argv;
  const { node, journal, path, buy, counts, controls } = await buyerWallet(t);
  if (at === 'refused') controls.afterRequest = answer => {
    assert.equal(answer.error.code, 'write-fee-cap');
    const plan = journal.entriesSync().find(([, row]) => row?.stage === 'handoff-issued')[1];
    assert.equal(counts.inSign, 0);
    writeFileSync(file, JSON.stringify({ path, tx: plan.payload }));
    process.exit(77);
  };
  function cut() {
    // The SDK sign has returned, but the caller has not received its result yet.
    const calls = journal.entriesSync().map(([, row]) => row).filter(row => row?.stage === 'key-called');
    assert.equal(calls.length, 1);
    assert.equal(counts.inSign, at === 'key' ? 1 : 0);
    assert.equal(counts.approvals, 1);
    const [{ hash, contentJson }] = calls;
    writeFileSync(file, JSON.stringify({ path, tx: { hash, content: JSON.parse(contentJson) } }));
    process.exit(77);
  }
  if (at === 'key') counts.held = { then: cut };
  if (at === 'before-key') controls.checks = [() => {
    if (journal.entriesSync().some(([, row]) => row?.stage === 'key-called')) cut();
  }];
  const normal = node.intercept;
  node.intercept = async row => {
    const call = row.body?.params[0];
    const tx = call?.extra === 'confirmTx' ? call.data : call?.extra === 'broadcastTx' ? call.data.response.data.transaction : node.broadcasts[0];
    if (at === 'signed' && call?.extra === 'confirmTx' || at === 'sending' && call?.extra === 'broadcastTx'
      || at === 'accepted' && node.broadcasts.length) {
      assert.equal(counts.inSign, 1);
      assert.equal(counts.approvals, 1);
      writeFileSync(file, JSON.stringify({ path, tx }));
      process.exit(77);
    }
    return normal(row);
  };
  await buy(undefined, at === 'refused' ? '1' : undefined);
  assert.fail('did not reach ' + at);
});
