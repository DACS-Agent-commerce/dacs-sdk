import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Supply a local release and node replies only. The history, signatures and result
// proof are checked by the production evidence reader.
const moduleOf = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
globalThis.buyerReleases = [];
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/evidence/start.js') && name === './releaseBlocks.js')
      return moduleOf('export const RELEASE_BLOCKS = globalThis.buyerReleases');
    if (context.parentURL?.endsWith('/host/two-sided-composition.mjs')) {
      if (name === '@kynesyslabs/dacs/evidence')
        return moduleOf('export * from ' + JSON.stringify(next(name, context).url) +
          '; export const createDemosSource = () => globalThis.buyerNode');
      if (name.endsWith('/sr2-receipts.mjs'))
        return moduleOf('export const createAuthenticatedReceiptReader = () => ({})');
    }
    return next(name, context);
  },
});
// Two-sided orders open only in the private build.
await import('../../../../test/wire/privateProfile.mjs');
const { world, wallet, payee } = await import('./payment-proof-world.mjs');
const { simulatedBuyerRecipes } = await import('./simulated-buyer-recipes.mjs');
const { createProvenChain, PROVEN_NETWORK_RELEASE: release } = await import('../../../../test/kit-client/proven-chain.mjs');
const { nativePaymentContent } = await import('../../../../test/helpers/node-transaction-answer.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs/canonical');
const { DACS_STANDARD_PIN } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { composeBuyerTwoSided } = await import('../../src/host/two-sided-composition.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const { paymentReader } = await import('../../src/dacs/payment-inclusion.mjs');
const { genesisHash, signing, finalResultFrom } = release;
const hash = 'a'.repeat(64), other = 'd'.repeat(64), proof = 'payment_in_signed_block';
const recipes = await simulatedBuyerRecipes();
const network = 'testnet', rpcUrl = 'https://node.invalid/';
const unexpected = () => assert.fail('unexpected wallet or seller call');

export async function buyer(t, fault) {
  const directory = mkdtempSync(join(tmpdir(), 'buyer-payment-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ledger = createProvenChain({ commitResults: true });
  const content = nativePaymentContent({ from: wallet, to: payee, amount: '100', nonce: 6, timestamp: 1000 });
  const height = ledger.appendTx({ hash, content });
  const calls = [], asks = [], errors = [];
  function readRpc(path, { method, params: [{ message, data }] }) {
    calls.push([path, method, message, data]);
    if (fault === 'unavailable') throw new Error('offline');
    if (message === 'getTxByHash') {
      const row = ledger.getTxByHash(data.hash);
      if (fault === 'payee') row.content.to = wallet;
      if (fault === 'amount') row.content.amount++;
      if (fault === 'hash') row.hash = other;
      return { result: 200, response: row };
    }
    assert.equal(message, 'getBlockByNumber');
    const block = ledger.getBlockAnswer(data.blockNumber);
    if (fault === 'fork') block.hash = other;
    return { result: 200, response: block };
  }
  function fetch({ ask, from, count, height: number, hash: requested }) {
    asks.push(ask);
    let response;
    if (ask === 'blocks') {
      response = ledger.getBlockSegment(from, from + count - 1);
      if (fault === 'unsigned') response.headers.find(b => b.number === height).signatures = {};
      if (fault === 'shallow') response.headers = response.headers.filter(b => b.number <= height);
    } else if (ask === 'validators') response = ledger.getValidatorSet(number);
    else {
      assert.equal(ask, 'result');
      response = ledger.handleNodeCall('getTransactionProof', { hash: requested }).response;
      if (fault === 'other result') response.hash = other;
      if (fault === 'damaged row') {
        w.db.prepare("UPDATE operations SET terms=json_set(terms,'$.protocol.partyCheck','broken') WHERE id=?").run(id);
      }
    }
    return { complete: true, reachedTip: true, replies: [{ httpStatus: 200, bytes: Buffer.from(JSON.stringify({ result: 200, response })) }] };
  }
  globalThis.buyerNode = { async fetch(question) {
    try { return fetch(question); }
    catch (error) { errors.push(error.message); throw error; }
  } };
  globalThis.buyerReleases.splice(0, 1, release);
  let w, id;
  async function open(rule = finalResultFrom) {
    if (w) { w.db.close(); w.journal.close(); }
    w = world(null, directory);
    const options = w.service(input => input);
    // The host gives the vetter its own identities reader. The service uses the
    // separate, authenticated wallet reader and must not inherit the helper's binding.
    const paymentChain = Object.freeze({ ...options.chain });
    const journal = { get: unexpected, put: unexpected, entries: unexpected, withWalletLock: unexpected };
    const host = await composeBuyerTwoSided({
      db: w.db, ops: w.ops, store: w.store, accountId: 'account', directory, recipes, leaseMs: 100, now: Date.now,
      evidenceChain: { genesisHash }, signing, finalResultFrom: rule,
      currentProfile: { chainIdentity: genesisHash, base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' },
      chain: { getIdentities: unexpected }, paymentChain, networkName: network, clockUncertaintyMs: 1, maxFutureSkewMs: 1,
      claimsKey: () => 'claims', credentialAges: () => undefined, protocolFor: unexpected, delegatedCommandsFor: unexpected,
      journal, walletFactoryForVet: unexpected, vetFeeCeilingOs: '1',
      walletAgreement: { rpcUrl, network, journal, obtainPaidWritePermit: unexpected,
        sourceCapability: { pins: { chainIdentity: genesisHash, network, endpoint: rpcUrl }, transportBinding: { network }, readRpc } },
    });
    if (!id) {
      id = w.seed({ txHash: hash, hint: height });
      const { height: start, hash: anchor } = ledger.startBlock;
      const digest = sha256Hex(JSON.stringify(['dacs-saved-start-v1', genesisHash, start, anchor, []]));
      const proofStart = { genesisHash, height: start, hash: anchor, refreshBlocks: [], digest };
      w.db.prepare("UPDATE operation_events SET data=? WHERE operation_id=? AND type='payment_handoff'")
        .run(JSON.stringify({ proofStart }), id);
    }
    const service = createPurchaseService({ ...options, chain: paymentChain, purchaseChecks: host.purchaseChecks });
    return { w, id, checks: host.purchaseChecks, read: paymentReader(paymentChain), prepare: () => service.prepare(w.prepare('next')) };
  }
  t.after(() => { w?.db.close(); w?.journal.close(); });
  return { open, calls, asks, errors, height, block: ledger.getBlockAnswer(height), recover() {
    if (fault === 'damaged row') {
      w.db.prepare("UPDATE operations SET terms=json_set(terms,'$.protocol.partyCheck','two-sided') WHERE id=?").run(id);
    }
    fault = null;
  } };
}

export { hash, proof, wallet, payee };
