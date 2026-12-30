// demos-sr2-adapter adoptWalletAuthorization verifies the wallet signature against the network signature domain.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../src/dacs/demos-sr2-adapter.mjs';
import { createDemosSr2WalletBridge } from '../src/dacs/demos-sr2-wallet-bridge.mjs';
import * as sigDomain from '../src/dacs/transaction-signature-domain.mjs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal, walletLane, walletLaneKey } from '../src/wallet/durable-journal.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { agreementConfiguration, agreementInput, readableNode, reply, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { buildCountingSigns } from './helpers/keystore-world.mjs';
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';

const OWNER = 'TEST-sr2-sig-domain';
const PINS = {
  network: 'testnet',
  chainIdentity: 'c'.repeat(64),
  pinVersion: BOUND_PIN_VERSION,
  endpoint: 'https://rpc.invalid/',
  transportAuthority: OWNER,
};
const CONTEXT = {
  network: PINS.network,
  endpoint: PINS.endpoint,
  transportAuthority: OWNER,
  connectionId: 'TEST-connection',
};
const ok = (response) => ({ result: 200, response, require_reply: false, extra: null });
const activeInfo = (chainId = 7) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});

async function setupHandoff(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sr2-sig-domain-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  const writer = createEphemeralWallet();
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const { message, data } = body.params[0];
    let answer;
    if (message === 'getBlockByNumber') {
      answer = ok({ number: data.blockNumber, status: 'confirmed', hash: PINS.chainIdentity, content: {} });
    } else if (message === 'getAddressNonce') {
      answer = ok(0);
    } else if (message === 'searchStoragePrograms') {
      answer = ok([]);
    } else {
      throw new Error(`unexpected nodeCall ${message}`);
    }
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  const transportOwner = {
    getContext: () => ({ ...CONTEXT }),
    acquireConnectionFence: () => ({ context: { ...CONTEXT }, release() {} }),
  };
  const sourceCapability = createDevnetAgreementTransport({
    expected: PINS,
    journal,
    fetchImpl,
    inclusionWaitMs: 0,
    inclusionPollMs: 1,
    sleep: async () => {},
    boundary: writingBoundary({ owner: transportOwner, journal }),
    transportOwner,
  });
  t.after(async () => {
    await sourceCapability.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const adapterJournal = createInMemoryDemosSr2Journal();
  const adapter = createDemosSr2Adapter({
    rpcUrl: PINS.endpoint,
    journal: adapterJournal,
    sourceCapability,
    fetchImpl,
    now: () => 1790000000000,
  });
  const artifact = {
    payeeBoundAgreementVersion: '1',
    jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    testPayload: 'sr2-signature-domain',
  };
  const logicalAddress = `dacs3:agreement:${artifact.jobId}`;
  const plan = await adapter.planWrite({
    logicalAddress,
    artifact,
    writer: writer.claim,
    artifactKind: 'Agreement',
  });
  const handoff = await adapter.takeStorageAnchorHandoff({
    planId: plan.planId,
    walletAddress: writer.address,
    network: PINS.network,
  });

  function walletRecordFor(messageForHash) {
    const content = structuredClone(handoff.unsignedTransaction.content);
    content.amount = '0';
    content.gcr_edits = [
      { type: 'balance', operation: 'remove', isRollback: false, account: writer.address, txhash: '', amount: '1000000000' },
      { type: 'storageProgram', target: handoff.nativeAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM' } },
      { type: 'balance', operation: 'remove', isRollback: false, account: writer.address, txhash: '', amount: '1000000000' },
      { type: 'nonce', operation: 'add', isRollback: false, account: writer.address, txhash: '', amount: 1 },
    ];
    const hash = sha256Hex(JSON.stringify(content));
    const signedTransaction = {
      hash,
      content,
      signature: { type: 'ed25519', data: writer.signHex(messageForHash(hash)) },
      status: '',
      blockNumber: null,
    };
    return {
      stage: 'broadcast-started',
      hash,
      signedTransaction,
      approved: {
        owner: writer.claim,
        logicalAddress,
        contentHash: contentHash(artifact),
        envelopeHash: sha256Hex(canonicalize(artifact)),
        artifactKind: 'Agreement',
        transaction: structuredClone(handoff.unsignedTransaction),
      },
    };
  }

  return { adapter, plan, walletRecordFor };
}

test('adoptWalletAuthorization accepts chain-bound signatures under an active domain and refuses bare hashes', async (t) => {
  const active = sigDomain.signatureDomainFromNetworkInfo(activeInfo(7));
  const { adapter: a1, plan: p1, walletRecordFor: rec1 } = await setupHandoff(t);
  const adopted = await a1.adoptWalletAuthorization({
    planId: p1.planId,
    walletRecord: rec1((hash) => `demos-tx:v1:7:${hash}`),
    domain: active,
  });
  assert.equal(adopted.stage, 'authorization-issued');

  const { adapter: a2, plan: p2, walletRecordFor: rec2 } = await setupHandoff(t);
  await assert.rejects(
    a2.adoptWalletAuthorization({
      planId: p2.planId,
      walletRecord: rec2((hash) => hash),
      domain: active,
    }),
    { code: 'authorization-required' },
  );
});

test('adoptWalletAuthorization accepts bare hashes under an inactive domain and refuses chain-bound, forged or unnamed domains', async (t) => {
  const inactive = sigDomain.signatureDomainFromNetworkInfo(inactiveInfo());

  const { adapter: a1, plan: p1, walletRecordFor: rec1 } = await setupHandoff(t);
  await assert.rejects(
    a1.adoptWalletAuthorization({
      planId: p1.planId,
      walletRecord: rec1((hash) => hash),
    }),
    { code: 'authorization-required' },
  );

  const { adapter: a2, plan: p2, walletRecordFor: rec2 } = await setupHandoff(t);
  const inactiveAdopted = await a2.adoptWalletAuthorization({
    planId: p2.planId,
    walletRecord: rec2((hash) => hash),
    domain: inactive,
  });
  assert.equal(inactiveAdopted.stage, 'authorization-issued');

  const { adapter: a3, plan: p3, walletRecordFor: rec3 } = await setupHandoff(t);
  await assert.rejects(
    a3.adoptWalletAuthorization({
      planId: p3.planId,
      walletRecord: rec3((hash) => `demos-tx:v1:7:${hash}`),
      domain: inactive,
    }),
    { code: 'authorization-required' },
  );

  // A caller-forged domain object not derived from getNetworkInfo is refused.
  const { adapter: a4, plan: p4, walletRecordFor: rec4 } = await setupHandoff(t);
  await assert.rejects(
    a4.adoptWalletAuthorization({
      planId: p4.planId,
      walletRecord: rec4((hash) => `demos-tx:v1:7:${hash}`),
      domain: { activated: true, chainId: 7 },
    }),
    { code: 'authorization-required' },
  );

  // A caller-chosen signatureChainId is refused with TypeError.
  await assert.rejects(
    a4.adoptWalletAuthorization({
      planId: p4.planId,
      walletRecord: rec4((hash) => `demos-tx:v1:7:${hash}`),
      signatureChainId: 7,
    }),
    TypeError,
  );
});

function attachDomainNode(w, initialInfo) {
  readableNode(w.node, w.session.transport.pins.chainIdentity);
  const baseIntercept = w.node.intercept;
  const control = { info: initialInfo };
  w.node.intercept = async (row) => {
    if (row.body?.method === 'nodeCall' && row.body.params?.[0]?.message === 'getNetworkInfo') {
      return reply(ok(control.info));
    }
    return baseIntercept(row);
  };
  return control;
}

function makeBridge(w, { loseAnswer = false } = {}) {
  return createDemosSr2WalletBridge({
    ...agreementConfiguration(w),
    walletFactory: (options) => {
      const wallet = w.session.walletFactory(options);
      return {
        ...wallet,
        request: async (...args) => {
          const answer = await wallet.request(...args);
          return loseAnswer && answer.success ? { success: false, error: { code: 'outcome_unknown' } } : answer;
        },
      };
    },
  });
}

function anchorLaneKey(w) {
  return walletLaneKey(walletLane({
    network: w.session.wallet.getWriteProfile().network,
    chainIdentity: w.session.transport.pins.chainIdentity,
    address: w.session.wallet.getPublicAccount().address,
  }));
}

async function planOf(w, input) {
  return (await w.journal.entries())
    .find(([key, value]) => key.startsWith('sr2/adapter/') && value.logicalAddress === input.logicalAddress)?.[1];
}

test('bridge adopts active signatureDomain CREATE via kept wallet record and allows the next CREATE', async (t) => {
  const w = await finalizedWorld(t);
  const counts = await buildCountingSigns(t, w);
  attachDomainNode(w, activeInfo(7));
  const bridge = makeBridge(w);

  const firstInput = await agreementInput(w);
  const first = await bridge.anchor(firstInput);
  assert.equal(first.status, 'native-read-visible', JSON.stringify(first));
  assert.equal(counts.inSign, 1, 'exactly one signature for first CREATE');
  assert.equal(w.node.broadcasts.length, 1, 'exactly one broadcast for first CREATE');

  const kept = await w.journal.get(anchorLaneKey(w));
  assert.deepEqual(kept.signatureDomain, { activated: true, chainId: 7 });

  const secondInput = await agreementInput(w, SECOND_JOB);
  const second = await bridge.anchor(secondInput);
  assert.equal(second.status, 'native-read-visible', JSON.stringify(second));
  assert.equal(counts.inSign, 2, 'one signature for second CREATE');
  assert.equal(w.node.broadcasts.length, 2, 'one broadcast for second CREATE');
});

test('bridge resume adopts active signatureDomain CREATE after restart between broadcast and readback', async (t) => {
  const w = await finalizedWorld(t);
  const counts = await buildCountingSigns(t, w);
  attachDomainNode(w, activeInfo(7));

  const firstInput = await agreementInput(w);
  const pending = await makeBridge(w, { loseAnswer: true }).anchor(firstInput);
  assert.equal(pending.status, 'indeterminate', JSON.stringify(pending));
  assert.equal(counts.inSign, 1);
  assert.equal(w.node.broadcasts.length, 1);
  assert.equal((await planOf(w, firstInput)).stage, 'handoff-issued');

  const restarted = await w.restart();
  attachDomainNode(restarted, activeInfo(7));
  const resumedBridge = makeBridge(restarted);

  const resumed = await resumedBridge.resume(firstInput);
  assert.equal(resumed.status, 'native-read-visible', JSON.stringify(resumed));
  assert.equal(counts.inSign, 1, '0 new signatures on resume');
  assert.equal(w.node.broadcasts.length, 1, '0 new broadcasts on resume');

  const secondInput = await agreementInput(restarted, SECOND_JOB);
  const second = await resumedBridge.anchor(secondInput);
  assert.equal(second.status, 'native-read-visible', JSON.stringify(second));
  assert.equal(w.node.broadcasts.length, 2);
});

test('bridge adopts CREATE signed under bare hash when signatureDomain is active at readback without signing again', async (t) => {
  const w = await finalizedWorld(t);
  const counts = await buildCountingSigns(t, w);
  const control = attachDomainNode(w, inactiveInfo());

  const input = await agreementInput(w);
  const pending = await makeBridge(w, { loseAnswer: true }).anchor(input);
  assert.equal(pending.status, 'indeterminate', JSON.stringify(pending));
  assert.equal(counts.inSign, 1);
  assert.equal(w.node.broadcasts.length, 1);

  control.info = {
    forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 10 } },
    chainId: 7,
  };
  const resumed = await makeBridge(w).resume(input);
  assert.equal(resumed.status, 'native-read-visible', JSON.stringify(resumed));
  assert.equal(counts.inSign, 1, 'no second signature when resuming under active domain');
  assert.equal(w.node.broadcasts.length, 1, 'no second broadcast');
});

test('bridge refuses wallet record whose kept signatureDomain disagrees with its signature or is malformed, keeping lane held', async (t) => {
  const cases = [
    ['active signature with wrong chainId', activeInfo(7), { activated: true, chainId: 8 }],
    ['active signature with inactive kept form', activeInfo(7), { activated: false, chainId: null }],
    ['bare-hash signature with active kept form', inactiveInfo(), { activated: true, chainId: 7 }],
    ['bare-hash signature with null signatureDomain', inactiveInfo(), null],
    ['bare-hash signature with negative chainId', inactiveInfo(), { activated: true, chainId: -1 }],
    ['bare-hash signature with non-null chainId and inactive flag', inactiveInfo(), { activated: false, chainId: 7 }],
    ['bare-hash signature with extra member on signatureDomain', inactiveInfo(), { activated: false, chainId: null, extra: true }],
  ];
  for (const [label, nodeInfo, badDomain] of cases) {
    const w = await finalizedWorld(t);
    const counts = await buildCountingSigns(t, w);
    attachDomainNode(w, nodeInfo);

    const input = await agreementInput(w);
    const pending = await makeBridge(w, { loseAnswer: true }).anchor(input);
    assert.equal(pending.status, 'indeterminate', `${label}: ${JSON.stringify(pending)}`);
    assert.equal(counts.inSign, 1, label);

    const key = anchorLaneKey(w);
    const saved = await w.journal.get(key);
    await w.journal.put(key, { ...saved, signatureDomain: badDomain });

    const refused = await makeBridge(w).resume(input);
    assert.equal(refused.status, 'rejected', `${label}: ${JSON.stringify(refused)}`);
    assert.equal(refused.code, 'authorization-required', label);
    assert.equal((await planOf(w, input)).stage, 'handoff-issued', `${label}: plan stays held`);
    assert.equal(counts.inSign, 1, `${label}: no second signature`);

    const nextInput = await agreementInput(w, SECOND_JOB);
    await assert.rejects(makeBridge(w).anchor(nextInput), { code: 'wallet-fenced' }, `${label}: next CREATE remains fenced`);
  }
});

test('bridge holds a wallet record missing its signatureDomain on an inactive network', async (t) => {
  const w = await finalizedWorld(t);
  const counts = await buildCountingSigns(t, w);
  attachDomainNode(w, inactiveInfo());

  const input = await agreementInput(w);
  const pending = await makeBridge(w, { loseAnswer: true }).anchor(input);
  assert.equal(pending.status, 'indeterminate', JSON.stringify(pending));
  assert.equal(counts.inSign, 1);

  const key = anchorLaneKey(w);
  const withoutDomain = { ...await w.journal.get(key) };
  delete withoutDomain.signatureDomain;
  await w.journal.put(key, withoutDomain);

  const resumed = await makeBridge(w).resume(input);
  assert.equal(resumed.status, 'rejected', JSON.stringify(resumed));
  assert.equal(resumed.code, 'authorization-required');
  assert.match(resumed.reason, /no signature domain.*remains held/);
  assert.equal((await planOf(w, input)).stage, 'handoff-issued');
  assert.deepEqual(await w.journal.get(key), withoutDomain);
  assert.equal(counts.inSign, 1, 'no second signature');
  assert.equal(w.node.broadcasts.length, 1, 'no second broadcast');

  const secondInput = await agreementInput(w, SECOND_JOB);
  await assert.rejects(makeBridge(w).anchor(secondInput), { code: 'wallet-fenced' });
  assert.equal(counts.inSign, 1);
  assert.equal(w.node.broadcasts.length, 1);
});
