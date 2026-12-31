import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerHooks } from 'node:module';
import { advanceStart } from '../../../../dist/substrate/evidence/start.js';
import { canonicalize, contentHash, generateCanonicalJobId, ed25519Sign, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex } from '@kynesyslabs/dacs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';
import { inTransaction } from './sqlite-engine-floor.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';

installPurchaseAdmissionHook();
export const { setPurchaseAdmission } = await loadAdmissionDouble();
setPurchaseAdmission('testnet-tp1');

// Supply the display, measured margin and Vet call at the service boundary for these offline purchases.
const facts = new URL('./approval-display.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './purchase-display-facts.mjs' && context.parentURL.endsWith('/dacs/approval-steps.mjs')) return { url: facts, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/dacs-client/src/purchases.mjs')) return result;
    const source = result.source.toString().replace('  if (!passive || twoSided) Object.assign(service, createApprovalSteps({', `
  service.vetStep = protocol.vetStep;
  {
  const buildDisplayInput = operation => ({ operation, config, ops, approvalBinding, feeCeilingOs });
  const requireInclusionMargin = operation => fixture.requireInclusionMargin(operation, config);
  const { projectPurchaseDisplay, displaySnapshot } = fixture;
  if (!passive || twoSided) Object.assign(service, createApprovalSteps({`).replace('  stopRefusalRecorders.set(service,', '  }\n  stopRefusalRecorders.set(service,');
    return { ...result, source: 'import * as fixture from "' + facts + '";\n' + source };
  },
});
export const client = await import('../../src/index.mjs');
const { openDatabase, createOperationStore } = await import('./composed-purchase-store.mjs');
const { bindHostStop } = await import('../../src/host-stop.mjs');
const { emptyWalletChecks, NO_PAYMENT_REQUEST } = await import('./unpaid-world.mjs');
const { createPurchaseService: inner, bindPublicService } = await import('../../src/purchases.mjs');
const { requestFeeCeilingOf } = await import('../../src/wallet/signed-write-fees.mjs');

export const account = 'buyer', payee = '0x' + 'b'.repeat(64);
const requirement = { requirementVersion: '1', required: [], preferredPresentation: 'any' };
const requirementHash = sha256Hex(canonicalize(requirement));
const digest = '3'.repeat(64), price = { amount: '2', amountOs: '2000000000' };
export const remaining = '14999999900';

export function testBuyer(seed) {
  const key = privateKeyFromSeed(seed);
  const address = '0x' + Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex');
  const sign = message => Buffer.from(ed25519Sign(Buffer.from(message, 'utf8'), key)).toString('hex');
  const deadline = Date.now() + 3600000;
  const terms = { approvalExpiresAt: new Date(deadline).toISOString(), network: 'test-chain', rail: 'demos-native:DEM', buyer: { accountId: account, wallet: address },
    seller: { payee, claim: 'example' }, listing: { listingId: 'item', version: 1, contentHash: digest }, price,
    domain: { network: 'test-chain', mode: 'public-chain-read', chainIdentity: digest, rail: 'demos-native:DEM' },
    protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment',
      sellerAgreementProjection: 'public-signed-create', partyCheck: 'two-sided', jobId: '01HZY3K8V9Q2W4E6R7T8Y9X0AB' } };
  const content = { from: address, transaction_fee: { network_fee: '100', rpc_fee: 0, additional_fee: 0 },
    gcr_edits: ['1000000000', '2000000000'].map(amount => ({ type: 'balance', operation: 'remove', account: address, amount })) };
  const hash = sha256Hex(JSON.stringify(content));
  const committed = { agreement: { artifact: { terms: { deadline } }, signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } }, hash },
    commitment: { contentHash: digest, signer: 'seller' } };
  return { address, sign, terms, committed };
}

export async function connect(path, { address, sign, terms, committed }, effects = {}) {
  const db = openDatabase(path, { twoSided: true }), store = client.createSqlitePurchaseStore();
  const savedOps = createOperationStore({ db, handoffSecret: ['TEST', 'approval', 'steps', 'only', ''].join('-').repeat(2) });
  const ops = { ...savedOps, appendEvent(...args) {
    savedOps.appendEvent(...args);
    if (args[1] === 'approval_step_claimed') effects.checkpoint?.('uncommitted');
  } };
  const coordinates = client.createCoordinateStore({ db });
  const config = { demAmountEncoding: 'os-string', version: 'matched', measured: true };
  const { binding, currentLocal, current, authority } = await bindFixture();
  const calls = [], signed = [], sends = [], permits = [];
  const stopped = () => config.stopped === true;
  const get = id => ops.get(account, id);
  const patch = (op, change, status = op.status) => ops.transition(op.id, op.status, status,
    { state: { protocol: { ...op.state.protocol, ...change } }, event: 'saved' });
  function saveStage(op, changes, stage, status) {
    const operation = patch(op, changes, status);
    effects.checkpoint?.(stage);
    return operation;
  }
  const { chainIdentity } = binding.profile;
  function seed(status = 'awaiting_approval', state = {}, key = 'order') {
    db.prepare('INSERT OR IGNORE INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(account, 'example', account, new Date().toISOString());
    const jobId = generateCanonicalJobId();
    const saved = { ...terms, domain: { ...terms.domain, chainIdentity },
      protocol: { ...terms.protocol, jobId, wireProfile: binding.profile, requirement, requirementHash } };
    const pending = status === 'agreement_pending';
    return ops.createIdempotent({ accountId: account, kind: 'purchase', status, jobId, terms: saved, termsHash: contentHash(saved), request: {}, idempotencyKey: key,
      state: { protocol: { stage: pending ? 'identity' : 'committed', paymentRequest: NO_PAYMENT_REQUEST, ...(pending ? {} : committed), ...state } }, expiresAt: terms.approvalExpiresAt }).operation;
  }
  const scope = { listing: 'item' };
  const handoff = new AsyncLocalStorage();
  // The fixture has no expiring credentials. Recheck the saved purchase before issuing its Pay challenge.
  function payStep(op, signal, save) {
    return store.transaction(db, () => {
      signal.throwIfAborted();
      const current = get(op.id);
      assert.equal(current.terms.protocol.jobId, op.terms.protocol.jobId);
      assert.equal(current.terms.protocol.partyCheck, 'two-sided');
      assert.equal(current.status, 'awaiting_approval');
      assert.equal(purchaseChecks.provenUnpaid(current), true);
      return save();
    });
  }
  const protocol = {
    usePaymentClock(read) { this.paymentClock = read; },
    refreshCredentials: (op, { signal }) => payStep(op, signal, () => true),
    twoSidedStep: (op, save, { signal }) => payStep(op, signal, save),
    available: true, assertBuyerAccess() {}, recheckCommitment() { if (config.rejected) throw new client.OperationError(config.rejected, 'held'); },
    assertSellerReceiptReservation() {}, withNativePaymentLane: (op, run) => handoff.run(op, run), nativePaymentTermsCancelled: () => false,
    readNativePaymentLane(op) {
      assert.ok(coordinates.get(op.id));
      patch(op, { nativePaymentLaneIssued: true });
      effects.checkpoint?.('lane');
    },
    nativePaymentRefused: () => false, readIssuedPaymentForHandoff: () => ({ status: 'unknown' }),
    sessionBeginRequest(op) {
      calls.push('begin');
      return { operation: op, message: 'begin\n' };
    },
    sessionBeginAccept(op, signature) {
      const begin = { scope, body: { scope, buyerProof: { signature } } };
      calls.push('claim');
      if (config.wait) {
        patch(op, { sessionBegin: { ...begin, refusal: true } });
        throw new client.OperationError(config.wait, 'waiting');
      }
      return { operation: saveStage(op, { sessionBegin: { ...begin, claim: true } }, 'begin') };
    },
    identityRequest() { calls.push('identity'); return { delegation: { message: 'delegate' } }; },
    agreementDelegation(op, saved) {
      calls.push('delegate');
      const operation = patch(op, { sessionDelegation: { signature: saved }, identity: { message: 'private' }, challenge: { sessionNonce: 'private' } });
      effects.checkpoint?.('identity');
      return { operation, message: config.lost ? null : 'present' };
    },
    sessionIdentityAccept(op, saved) {
      calls.push('present');
      return { operation: saveStage(op, { contextChallenge: { answer: true },
        buyerBundle: { sessionNonce: 'private', presentation: { signatures: [{ signature: saved }] } } }, 'presentation') };
    },
    sessionContextAccept(op) {
      calls.push('context');
      return { operation: saveStage(op, { contextAcceptance: { resolved: !config.unresolved } }, 'context') };
    },
    vetStep({ signature }) { calls.push(signature ? 'vet signed' : 'vet'); return { message: signature ? null : 'check' }; },
    planRequest(op) {
      calls.push('plan');
      return { operation: saveStage(op, { planned: {} }, 'plan'), request: { agreementMessage: 'agreement' } };
    },
    submitAgreement(op) {
      calls.push('submit');
      if (config.pending) return saveStage(op, committed, 'submit', op.status);
      return saveStage(op, { ...committed, stage: 'seller-committed' }, 'submit', 'awaiting_approval');
    },
  };
  bindHostStop(protocol, stopped);
  const purposes = { APPROVE_PURCHASE: 'approve-purchase' };
  const real = client.createPurchaseChallenges({ db, store, purpose: purposes.APPROVE_PURCHASE, origin: 'https://buyer.invalid', ttlMs: 60000 });
  const challenges = {
    issue(request) {
      const row = real.issue(request);
      effects.checkpoint?.('challenge');
      if (config.badBinding) row.binding.payee = address;
      return row;
    },
    verifyAndConsume(input) {
      assert.match(input.signature, /^0x[0-9a-f]{128}$/);
      return real.verifyAndConsume(input);
    },
  };
  const chain = { network: terms.network, pinnedIdentity: chainIdentity, getAddressNonce: () => 1,
    networkIdentity() { calls.push('chain'); return { identity: chainIdentity, mode: 'public-chain-read' }; },
    getAddressBalance: () => 100000000000n, getTransactionFees() { effects.checkpoint?.('approved'); return 0n; } };
  const unexpected = () => { throw new Error('an approval review must not open the payment proof reader'); };
  function requireHandoff(op = handoff.getStore()) {
    if (!inTransaction(db) || !op || op.id !== handoff.getStore()?.id || op.status !== 'approved') unexpected();
  }
  const purchaseChecks = { ...emptyWalletChecks(db),
    admission(op) { requireHandoff(op); return { status: config.version === 'matched' ? 'ok' : config.version === 'ended' ? 'ended' : 'unknown' }; },
    requiredCredentials(op) { requireHandoff(op); return op.terms.protocol.requirementHash === requirementHash ? 'current' : 'unknown'; },
    proofStart() {
      requireHandoff();
      const checkpoint = { height: 100, hash: 'c'.repeat(64) };
      return advanceStart({ chain: { genesisHash: chainIdentity }, checkpoint }, [{ number: checkpoint.height, hash: checkpoint.hash }]);
    },
    walletFactsSync: unexpected, closeUnpaid: unexpected, closingText: unexpected, provePayment: unexpected };
  const options = { db, ops, store, coordinates, purchaseChecks, config, chain, challenges, purposes, stopped, protocol, paymentInclusionMarginMs: 180_000,
    accounts: { listWallets: () => config.unlinked ? [] : [{ address }] }, feeCeilingOs: '18000000000',
    verifier: { verify: () => ({ price, payee, contentHash: digest, transactable: true, evidence: { chainMode: 'public-chain-read' } }) },
    admission: { binding, currentLocal } };
  const service = client.createPurchaseService(options);
  const passive = client.createPurchaseService({ ...options, passiveOnly: true });
  const internal = inner(options);
  bindPublicService(internal, service);
  const prompt = id => service.readApprovalPrompt(account, id);
  function step(id) {
    const { operationId, jobId, step, revision, hash, expiresAt } = prompt(id);
    return { account, operationId, jobId, step, revision, hash, expiresAt };
  }
  const permit = {};
  const ports = {
    authorizePaidSend(request, limit) {
      permits.push({ request, limit, bound: requestFeeCeilingOf(request) });
      effects.checkpoint?.('handoff');
      if (config.stopAfterPermit) config.stopped = true;
      if (config.disconnect) current.connectionId = 'changed';
      return config.denied ? null : permit;
    },
    wallet: { async request(request, options) {
      if (request.method === 'sign') {
        signed.push(request.params[0]);
        await effects.sign?.();
        return { success: true, data: { signature: sign(request.params[0]) } };
      }
      sends.push({ request, options, status: db.prepare('SELECT status FROM operations').get().status,
        coordinates: db.prepare('SELECT count(*) n FROM write_coordinates').get().n });
      effects.checkpoint?.('sent');
      throw new Error('dropped');
    } },
  };
  const send = (input, via = service) => via.sendApprovedStep(input, ports);
  const claims = id => ops.history(id).filter(e => e.type === 'approval_step_claimed');
  return { path, db, ops, get, seed, claims, config, service, prompt, passive, step, send, permits, permit, ports, calls, signed, sends, current,
    internal, patch, authority, coordinates, challenges, override(methods) { bindPublicService(internal, { ...service, ...methods }); } };
}
