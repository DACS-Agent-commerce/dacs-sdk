// demos-sr2-adapter adoptWalletAuthorization verifies the wallet signature against the network signature domain.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../src/dacs/demos-sr2-adapter.mjs';
import * as sigDomain from '../src/dacs/transaction-signature-domain.mjs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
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

test('adoptWalletAuthorization accepts bare hashes under an inactive domain or default and refuses chain-bound or forged domains', async (t) => {
  const inactive = sigDomain.signatureDomainFromNetworkInfo(inactiveInfo());

  const { adapter: a1, plan: p1, walletRecordFor: rec1 } = await setupHandoff(t);
  const defaultAdopted = await a1.adoptWalletAuthorization({
    planId: p1.planId,
    walletRecord: rec1((hash) => hash),
  });
  assert.equal(defaultAdopted.stage, 'authorization-issued');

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
