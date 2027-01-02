import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE_REQUIREMENT, compositeVerificationAddress, sha256Hex } from '@kynesyslabs/dacs';
import { createDemosSource, storageLimits, stored } from '@kynesyslabs/dacs/evidence';
import { PROVEN_NETWORK_BASE_TIMESTAMP_SEC, PROVEN_NETWORK_RELEASE } from '../../../../test/kit-client/proven-chain.mjs';
import { nodeHistoryPage, nodeSearchRow, signedCreateContent } from '../../../../test/helpers/node-transaction-answer.mjs';
import { world } from './seller-checks-world.mjs';
import { liveAdapter, registeredSource, resign, sellerWalletWorld } from './sr2-live-fixture.mjs';
import { readbackFixture } from './sr2-readback-fixture.mjs';
import { productionFixture, recordFor } from './vet-production-fixture.mjs';
import { buyer, seller } from './protocol-fixture.mjs';
import { sellerRecordProof } from '../../src/devnet-demo/seller-wallet-session.mjs';

import { deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';

// The SR-2 fixture signs with seller by default. In the joined test the
// evaluator is the actual buyer. Only recorded RPC forms reach the host.
export async function peer(t, chain, { subject = buyer, evaluator = seller } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'peer-vet-'));
  const session = await sellerWalletWorld(t);
  const { pins, transportBinding } = session.wallet.sourceCapability;
  const { buyerIdentityBundle: identityBundle } = productionFixture().input();
  const kind = 'CompositeVerificationRecord';
  const w = { reads: [], checked: [], history: [], pages: [] };
  async function create(jobId, evaluated) {
    const record = evaluated ?? await recordFor({ jobId, identityBundle, requirement: BASE_REQUIREMENT }, evaluator);
    const logicalAddress = compositeVerificationAddress(jobId, subject.claim);
    const f = readbackFixture({ artifact: record, artifactKind: kind, logicalAddress });
    f.signed.content = signedCreateContent({ ...f.signed.content, network: pins.network, chainIdentity: pins.chainIdentity },
      { referenceBlock: 0, addressLast: true });
    resign(f, c => { c.data[1].metadata.networkBinding = structuredClone(transportBinding); });
    if (evaluated) {
      const c = f.signed.content, op = c.data[1];
      c.from = c.from_ed25519_address = evaluator.address;
      c.gcr_edits[0].account = evaluator.address;
      c.to = op.storageAddress = deriveStorageAddress(evaluator.address, op.programName, c.nonce);
      f.signed.hash = sha256Hex(JSON.stringify(c));
      f.signed.signature.data = '0x' + evaluator.signBytes(Buffer.from(f.signed.hash)).toString('hex');
    }
    if (chain) {
      const height = chain.appendTx(f.signed);
      f.state.tx = chain.getTxByHash(f.signed.hash);
      f.state.status = chain.getTransactionStatus(f.signed.hash);
      f.state.block = chain.getBlockAnswer(height);
      f.state.native = chain.getStorageProgramPage(f.signed.content.to);
      f.state.rows = [nodeSearchRow(f.state.native)];
    }
    w.history.unshift(structuredClone(f.state.tx));
    w.fixture = f;
    return record;
  }
  async function fetchImpl(url, init) {
    const { message, data } = JSON.parse(init.body).params[0];
    assert.equal(message, 'getTransactionHistory');
    assert.equal(data.address, evaluator.address);
    w.pages.push(data.start);
    if (w.offline) throw new Error('offline');
    const response = nodeHistoryPage(w.history, data);
    return Response.json({ result: 200, response });
  }
  // As a real node, the fixture's node also answers for the writer's storage history.
  const node = { fetchImpl: (url, init) => (init.body && JSON.parse(init.body).params[0].message === 'getTransactionHistory'
    ? fetchImpl(url, init) : w.fixture.fetchImpl(url, init)) };
  function open() {
    const sourceCapability = registeredSource(session, { fixture: w.node ?? node });
    const adapter = liveAdapter(session, sourceCapability, { ownWriter: subject.claim });
    const reader = { ...adapter, async verifyReceipt(input) {
      w.verified = input.signedProjection;
      return adapter.verifyReceipt(input);
    }, async read(...args) {
      if (w.readError) throw w.readError.error;
      const result = await adapter.read(...args);
      w.reads.push(result);
      return result;
    } };
    const proof = sellerRecordProof({ wallet: { sourceCapability },
      release: { finalResultFrom: PROVEN_NETWORK_RELEASE.finalResultFrom } });
    const recordProof = { ...proof, readTransaction(...args) {
      if (w.offline) throw new Error('offline');
      return proof.readTransaction(...args);
    } };
    async function check(input) {
      w.checked.push(input);
      if (!chain) return false;
      const source = createDemosSource({ node: pins.endpoint, limits: storageLimits(0), fetchImpl: chain.createFetch(assert.fail) });
      return stored({ ...input, direction: 'peer', expectedWriter: evaluator.claim, source,
        start: { chain: { genesisHash: chain.genesisHash }, checkpoint: chain.startBlock, signing: chain.signing },
        clock: () => ({ evaluatedAtMs: (PROVEN_NETWORK_BASE_TIMESTAMP_SEC + 600) * 1000, clockUncertaintyMs: 0 }),
        maxFutureSkewMs: 0, finalResultFrom: PROVEN_NETWORK_RELEASE.finalResultFrom, readTransaction: recordProof.readTransaction });
    }
    const host = world(directory, { provider: { node: pins.endpoint, fetchImpl: w.node?.fetchImpl ?? fetchImpl, reader, recordProof },
      parts: { stored: check } },
    { buyer: evaluator.claim, seller: subject.claim });
    w.close = host.close;
    w.log = host.log;
    w.receipt = host.state.provider.receiptOf;
  }
  t.after(async () => { await w.close?.(); rmSync(directory, { recursive: true, force: true }); });
  return Object.assign(w, { open, create });
}
