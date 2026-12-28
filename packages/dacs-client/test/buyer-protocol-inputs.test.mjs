import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { DatabaseSync } from 'node:sqlite';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import * as client from '@kynesyslabs/dacs-client';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { admitTp1Authority, isDevnetAgreementTransport, isDevnetSettlementTransport, isTp1AuthorityToken } from '@kynesyslabs/dacs-client/node-wallet';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

// Load the installed factories with their own admission state before the keystore fixtures.
const { keystoreDir, keystoreOf, keystoreWorld, buildCountingSigns } = await import('./helpers/keystore-world.mjs');
const { finalizedWorld } = await import('./helpers/finalized-node-world.mjs');
const { T0 } = await import('./helpers/tp1-node-fixture.mjs');
const directoryOrigin = 'https://directory.test';
const sellerOrigin = 'https://seller.test';
const seller = createEphemeralWallet();
const listing = fixtureListing(seller, { now: T0, publicEndpoint: sellerOrigin });
const locator = fixtureLocator('TEST-listing');
const summary = summaryFor(listing, locator, { observedAt: T0 });
const selection = { listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim };
const feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS;
const now = () => T0;
const stopped = () => false;
const unexpected = () => assert.fail('unexpected external call');
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
const renamed = (object, key) => ({ ...without(object, key), other: object[key] });
const typeError = message => ({ name: 'TypeError', message });
const operationError = code => error => {
  assert.ok(error instanceof client.OperationError, error.stack);
  assert.equal(error.code, code);
  return true;
};

async function build(...args) {
  const { createBuyerProtocolInputs } = await import('@kynesyslabs/dacs-client/host/buyer-protocol-inputs');
  return createBuyerProtocolInputs(...args);
}

async function world(t, { directory = false, second = false } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(client.PURCHASE_STATE_SCHEMA);
  const store = client.createSqlitePurchaseStore();
  const ops = client.createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 60_000, now });
  const hostInputs = client.createBuyerHostInputs({ db, ops, selection: { listingId: listing.listingId },
    publicOrigin: 'https://buyer.test', feeCeilingOs, stopped, approval: unexpected, enrollment: { entriesFor: unexpected } });
  const sessionOptions = { approve: hostInputs.approve, listings: hostInputs.listings, purchases: hostInputs.purchases,
    participantImplementations: hostInputs.participantImplementations, feeCeilingOs };
  const dir = keystoreDir(t);
  let file = dir.file();
  if (second) {
    const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist);
    const reference = await finalizedWorld(t, { input: { key: new TextEncoder().encode(phrase) } });
    await reference.build();
    sessionOptions.expectedAddress = reference.session.wallet.getPublicAccount().address;
    await reference.close();
    file = dir.file(keystoreOf(phrase));
  }
  const wallet = await keystoreWorld(t, file, sessionOptions);
  const signs = await buildCountingSigns(t, wallet);
  const { session, journal, passOwner: owner, node } = wallet;
  const admission = { binding: session.binding, currentLocal: owner.currentLocal };
  const options = { hostInputs, session, owner, journal, directoryOrigin, buyerMandateCapOs: '100000000000' };
  const reads = [], urls = [];
  const { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;
  const chain = { getTransactionFees: unexpected, evidenceMode: 'TEST', pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity }), async readStorageProgram(address) {
    reads.push(address);
    assert.equal(address, locator);
    return { status: 'found', data: listing, owner: seller.address };
  } };
  const fetch = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    urls.push(url.href);
    assert.ok(directory);
    assert.equal(url.origin, directoryOrigin);
    assert.equal(init?.method ?? 'GET', 'GET');
    return Response.json(url.pathname === '/api/dacs/listings' ? { listings: [summary] } : listing);
  });
  const sockets = [net, tls].map(module => t.mock.method(module, 'connect', unexpected));
  const entries = await journal.entries();
  node.calls.length = 0;
  const delegatedCommandsFor = t.mock.fn(operation => {
    assert.equal(operation.terms.seller.claim, seller.claim);
    assert.equal(operation.terms.sellerAgent, sellerOrigin);
    return Object.freeze({ endpoint: sellerOrigin });
  });
  const sellerOptions = ({ authority }) => ({ authority, binding: session.binding, sessionPolicyFor: hostInputs.sessionPolicyFor,
    endpointProofFor: hostInputs.endpointProofFor, effectBoundary: session.effectBoundary, delegatedCommandsFor });
  const verifierOptions = inputs => ({ admission, directory: inputs.directory, chain, now });
  const protocolOptions = inputs => {
    const { sourceCapability, nativePaymentEvidence, nativeSellerCommitment, demDeliveryContext,
      buyerAccess, receiptFeeCeilings, buyerMandateCapOs } = inputs;
    const walletAgreement = { sourceCapability, network: sourceCapability.pins.network, rpcUrl: sourceCapability.pins.endpoint,
      journal, walletFactory: session.walletFactory };
    return { db, ops, store, coordinates: client.createCoordinateStore({ db, now }), now, admission, stopped, chain, feeCeilingOs,
      listingVerifier: client.createListingVerifier(verifierOptions(inputs)), service: { kind: 'fixed-text' },
      buyerAccess, receiptFeeCeilings, buyerMandateCapOs, dacsProtocol: {
        sellerTransport: client.createSourceDemoSellerTransport(sellerOptions(inputs)), walletAgreement,
        nativeAgreementPayment: sourceCapability, nativePaymentEvidence, nativeSellerCommitment, demDeliveryContext,
      } };
  };
  const compose = async (changes = {}) => {
    const inputs = await build({ ...options, ...changes });
    t.after(() => inputs.close());
    return inputs;
  };
  const quiet = async ({ admissionReads = false } = {}) => {
    if (!admissionReads) assert.equal(node.calls.length, 0);
    assert.equal(signs.inner, 0);
    assert.equal(delegatedCommandsFor.mock.callCount(), 0);
    for (const spy of [fetch, ...sockets]) assert.equal(spy.mock.callCount(), 0);
    assert.deepEqual(await journal.entries(), entries);
    assert.ok(node.calls.every(({ body }) => !['confirmTx', 'broadcastTx', 'execute'].includes(body.method)));
  };
  return { options, compose, admission, protocolOptions, verifierOptions, sellerOptions, quiet, node, reads, urls };
}

async function verifyListing(w, verifier) {
  assert.deepEqual(w.urls, []);
  assert.deepEqual(w.reads, []);
  const result = await verifier.verify(selection);
  assert.equal(result.evidence.directoryOrigin, directoryOrigin);
  assert.equal(result.contentHash, summary.contentHash);
  assert.deepEqual(result.checks.filter(check => !check.ok), []);
  assert.equal(result.transactable, true);
  assert.ok(w.urls.length > 0 && w.urls.every(url => url.startsWith(directoryOrigin + '/')));
  assert.deepEqual(w.reads, [locator]);
}

test('composing through the installed entries gives every member under the name its factory reads', async t => {
  assert.ok(process.execArgv.every(arg => !/^--(?:import|(?:experimental-)?loader)(?:=|$)/.test(arg)));
  const w = await world(t, { directory: true });
  const inputs = await w.compose();
  const options = w.protocolOptions(inputs);
  const protocol = client.createProtocolPurchases(options);
  assert.equal(protocol.available, true);
  assert.equal(protocol.nativePaymentReadbackAvailable, true);
  const sellerConfig = w.sellerOptions(inputs);
  for (const key of ['binding', 'sessionPolicyFor', 'endpointProofFor', 'effectBoundary']) {
    assert.throws(() => client.createSourceDemoSellerTransport(without(sellerConfig, key)),
      key === 'binding' ? operationError('authority_unbound') : TypeError);
  }
  assert.throws(() => client.createSourceDemoSellerTransport({ sessionSignerFor: unexpected }), operationError('session_signer_unsupported'));
  await w.quiet({ admissionReads: true });
  await verifyListing(w, options.listingVerifier);
});

for (const member of ['receiptFeeCeilings', 'buyerMandateCapOs', 'sourceCapability', 'nativePaymentEvidence', 'directory', 'authority']) {
  test(`a renamed ${member} is not read by its factory`, async t => {
    const w = await world(t, { directory: member === 'directory' });
    const inputs = await w.compose();
    const options = w.protocolOptions(inputs);
    const { dacsProtocol } = options;
    const protocol = changes => client.createProtocolPurchases({ ...options, dacsProtocol: changes });
    if (member === 'directory') {
      const verifier = w.verifierOptions(inputs);
      for (const invalid of [renamed(verifier, member), without(verifier, member), without(verifier, 'chain')]) {
        await assert.rejects(client.createListingVerifier(invalid).verify(selection), error => {
          assert.ok(error instanceof client.NotConfiguredError);
          assert.match(error.message, invalid.chain ? /directory/i : /Demos chain RPC/);
          return true;
        });
      }
      await verifyListing(w, options.listingVerifier);
    } else if (member === 'authority') {
      assert.throws(() => client.createSourceDemoSellerTransport(renamed(w.sellerOptions(inputs), member)), TypeError);
    } else if (member === 'nativePaymentEvidence') {
      const noPayment = without(dacsProtocol, 'nativeAgreementPayment');
      assert.throws(() => protocol(noPayment), /evidence requires the existing native Agreement\/payment capability/);
      assert.equal(protocol(renamed(noPayment, member)).nativePaymentReadbackAvailable, false);
    } else if (member === 'sourceCapability') {
      const walletAgreement = renamed(dacsProtocol.walletAgreement, member);
      assert.throws(() => protocol({ ...dacsProtocol, walletAgreement }), client.DemosSr2BridgeError);
      // A lazy bridge defers that check to the native payment constructor.
      assert.throws(() => protocol({ ...dacsProtocol, walletAgreement: { ...walletAgreement, bridgeFor: unexpected } }),
        typeError('native Agreement payment requires the existing loopback wallet, public projection, fixture commitment, durable coordinates and the purchase history'));
    } else {
      const code = member === 'receiptFeeCeilings' ? 'receipt_fee_ceilings_invalid' : 'buyer_mandate_cap_invalid';
      assert.throws(() => client.createProtocolPurchases(renamed(options, member)), operationError(code));
    }
  });
}

// Wrap the supplied functions so even a call whose error is swallowed is counted.
function watched(options) {
  const calls = [];
  const watch = group => Object.fromEntries(Object.entries(group).map(([key, value]) => [key,
    typeof value === 'function' ? (...args) => { calls.push(key); return value(...args); } : value]));
  const { hostInputs, session, owner, journal } = options;
  return { calls, options: { ...options, hostInputs: Object.freeze(watch(hostInputs)), owner: watch(owner), journal: watch(journal),
    session: { ...session, effectBoundary: watch(session.effectBoundary), wallet: watch(session.wallet) } } };
}

test('missing and malformed caller inputs refuse with the named code before any effect', async t => {
  const w = await world(t);
  const { options, calls } = watched(w.options);
  const { hostInputs, session, owner, journal } = options;
  const host = changes => ({ hostInputs: Object.freeze({ ...hostInputs, ...changes }) });
  const wallet = changes => ({ session: { ...session, ...changes } });
  const reject = async (changes, code) => {
    await assert.rejects(build({ ...options, ...changes }), code === 'admission_required' ? operationError(code) : typeError(code));
    assert.deepEqual(calls, []);
    await w.quiet();
  };
  for (const [name, code] of Object.entries({ hostInputs: 'host_inputs_invalid', session: 'session_invalid',
    owner: 'owner_invalid', journal: 'journal_invalid', directoryOrigin: 'directory_origin_invalid' })) {
    for (const value of [undefined, [], null]) await reject({ [name]: value }, code);
  }
  await reject({ hostInputs: { ...hostInputs } }, 'host_inputs_invalid');
  for (const value of [undefined, '', 3]) await reject(host({ transportAuthority: value }), 'transport_authority_invalid');
  for (const value of [undefined, '', '0', '01', 1]) await reject(host({ feeCeilingOs: value }), 'fee_ceiling_os_invalid');
  for (const value of [undefined, []]) await reject(wallet({ binding: value }), 'binding_invalid');
  for (const value of [undefined, {}, []]) {
    await reject(wallet({ effectBoundary: value }), 'effect_boundary_invalid');
    await reject(wallet({ wallet: value }), 'session_wallet_invalid');
  }
  for (const key of ['currentLocal', 'getContext', 'acquireConnectionFence', 'fetchImpl']) {
    await reject({ owner: without(owner, key) }, 'owner_invalid');
  }
  for (const key of ['get', 'put', 'entries', 'withWalletLock']) await reject({ journal: without(journal, key) }, 'journal_invalid');
  await reject(wallet({ binding: {} }), 'admission_required');
  await reject({ extra: true, hostInputs: null }, 'buyer_protocol_inputs_options_invalid');
  await reject({ hostInputs: null, session: null }, 'host_inputs_invalid');
  await reject({ ...wallet({ binding: null }), owner: null }, 'binding_invalid');
  await reject({ owner: null, journal: null }, 'owner_invalid');
  await reject({ buyerMandateCapOs: '', ...host({ feeCeilingOs: '1' }) }, 'buyer_mandate_cap_malformed');
  await reject({ ...wallet({ binding: {} }), ...host({ feeCeilingOs: '1' }) }, 'receipt_fee_ceiling_mismatch');
  const cause = new Error('wallet unavailable');
  for (const answer of [cause, null, { address: 'invalid' }]) {
    const getPublicAccount = t.mock.fn(() => { if (answer === cause) throw cause; return answer; });
    await assert.rejects(build({ ...options, ...wallet({ wallet: { getPublicAccount } }) }), error => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.message, 'session_wallet_invalid');
      if (answer === cause) assert.equal(error.cause, cause);
      return true;
    });
    assert.equal(getPublicAccount.mock.callCount(), 1);
    assert.deepEqual(calls, []);
    await w.quiet();
  }
});

const excluded = ['buyerAddress', 'buyerAccess', 'nativeSellerCommitment', 'endpointProofFor', 'authentication'];
test('an unknown option or a non-object argument is refused before anything is read', async t => {
  const w = await world(t);
  const { calls, options } = watched(w.options);
  const invalid = typeError('buyer_protocol_inputs_options_invalid');
  for (const value of [null, [], 'invalid', ...[...excluded, 'extra', Symbol()].map(key => ({ ...options, [key]: true }))]) {
    await assert.rejects(build(value), invalid);
  }
  await assert.rejects(build(), invalid);
  await assert.rejects(build(options, options), invalid);
  assert.deepEqual(calls, []);
  await w.quiet();
});

test('a malformed directory origin or node endpoint is refused before any node read', async t => {
  const w = await world(t);
  const { calls, options } = watched(w.options);
  for (const value of ['http://a.test', 'https://a.test/p', 'https://a.test/', 'https://a.test?q', 'https://x@a.test', 'https://A.test', 1]) {
    await assert.rejects(build({ ...options, directoryOrigin: value }), typeError('directory_origin_invalid'));
  }
  const { session } = options;
  for (const endpoint of ['https://a.test/p', 'https://a.test/?', 'https://a.test/#', 'http://a.test/', 'https://a.test', 'invalid']) {
    const binding = { ...session.binding, local: { ...session.binding.local, endpoint } };
    await assert.rejects(build({ ...options, session: { ...session, binding } }), typeError('source_endpoint_invalid'));
  }
  assert.deepEqual(calls, []);
  await w.quiet();
});

test('the mandate cap is required and only canonical decimal text passes', async t => {
  const w = await world(t);
  const { options, calls } = watched(w.options);
  await assert.rejects(build(without(options, 'buyerMandateCapOs')), typeError('buyer_mandate_cap_required'));
  await assert.rejects(build({ ...options, buyerMandateCapOs: undefined }), typeError('buyer_mandate_cap_required'));
  for (const buyerMandateCapOs of ['', '-1', '1.5', '01', '1e3', 1, '1'.repeat(79)]) {
    await assert.rejects(build({ ...options, buyerMandateCapOs }), typeError('buyer_mandate_cap_malformed'));
  }
  assert.deepEqual(calls, []);
  await w.quiet();
  for (const buyerMandateCapOs of ['0', '1'.repeat(78)]) assert.equal((await w.compose({ buyerMandateCapOs })).buyerMandateCapOs, buyerMandateCapOs);
});

test('both receipt fee ceilings are the one reviewed paid-write ceiling', async t => {
  const w = await world(t);
  const hostInputs = Object.freeze({ ...w.options.hostInputs, feeCeilingOs: '1' });
  await assert.rejects(build({ ...w.options, hostInputs }), typeError('receipt_fee_ceiling_mismatch'));
  await w.quiet();
  const { receiptFeeCeilings } = await w.compose();
  assert.deepEqual(receiptFeeCeilings, { payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs });
  assert.ok(Object.isFrozen(receiptFeeCeilings));
});

test('the buyer access answers only for the opened wallet and never asynchronously', async t => {
  const w = await world(t);
  const { session } = w.options;
  const getPublicAccount = t.mock.fn(() => session.wallet.getPublicAccount());
  const inputs = await w.compose({ session: { ...session, wallet: { getPublicAccount } } });
  const address = client.normalizeDemosAddress(session.wallet.getPublicAccount().address);
  const { buyerAccess } = inputs;
  assert.ok(Object.isFrozen(buyerAccess));
  assert.deepEqual(Object.keys(buyerAccess), ['assertWallet']);
  assert.notEqual(buyerAccess.assertWallet.constructor.name, 'AsyncFunction');
  assert.equal(buyerAccess.assertWallet(address), undefined);
  const closed = error => {
    operationError('buyer_access_closed')(error);
    assert.equal(error.message, 'this buyer accepts only its own opened wallet; this step signed and sent nothing');
    assert.equal(error.details, undefined);
    return true;
  };
  for (const other of [address.toUpperCase(), address.slice(2), ' ' + address, seller.address, 'invalid', null, 2, {}]) {
    assert.throws(() => buyerAccess.assertWallet(other), closed);
  }
  const options = w.protocolOptions(inputs);
  const operation = { terms: { protocol: { sellerCommitment: client.DEVNET_NATIVE_COMMITMENT_MARKER } } };
  const protocol = client.createProtocolPurchases(options);
  assert.equal(protocol.assertBuyerAccess(address, operation), undefined);
  assert.throws(() => protocol.assertBuyerAccess(seller.address, operation), closed);
  const control = client.createProtocolPurchases(without(options, 'buyerAccess'));
  assert.throws(() => control.assertBuyerAccess(address, operation), { code: 'buyer_access_closed', details: { buyerAccessMissing: true } });
  assert.equal(getPublicAccount.mock.callCount(), 1);
  await w.quiet({ admissionReads: true });
  const second = await world(t, { second: true });
  const other = (await second.compose()).buyerAccess;
  const otherAddress = second.options.session.wallet.getPublicAccount().address;
  assert.notEqual(address, otherAddress);
  assert.equal(other.assertWallet(otherAddress), undefined);
  assert.throws(() => other.assertWallet(address), closed);
  assert.throws(() => buyerAccess.assertWallet(otherAddress), closed);
});

test('the authority is the token admitted for the session binding and no other binding accepts it', async t => {
  const w = await world(t);
  const inputs = await w.compose();
  const options = w.sellerOptions(inputs);
  assert.ok(isTp1AuthorityToken(inputs.authority));
  assert.match(inputs.authority.label, /^TP1-/);
  const transport = client.createSourceDemoSellerTransport;
  assert.ok(transport(options));
  assert.throws(() => transport({ ...options, binding: { ...options.binding } }), operationError('authority_unbound'));
  assert.throws(() => transport({ ...options, authority: inputs.authority.label }), operationError('authority_unbound'));
  assert.throws(() => transport({ ...options, binding: {}, sessionSignerFor: unexpected }), operationError('session_signer_unsupported'));
  await w.quiet({ admissionReads: true });
});

test("the source capability serves the wallet, the native payment and the evidence with the session's node pins", async t => {
  const w = await world(t);
  const { session } = w.options;
  const inputs = await w.compose();
  const { sourceCapability } = inputs;
  assert.ok(isDevnetAgreementTransport(sourceCapability));
  assert.ok(isDevnetSettlementTransport(sourceCapability));
  assert.equal(sourceCapability.pins.endpoint, session.binding.local.endpoint);
  assert.ok(client.createProtocolPurchases(w.protocolOptions(inputs)).nativePaymentReadbackAvailable);
  assert.equal(sourceCapability.journal, w.options.journal);
  const { settlementPublication, deliveryPublication } = sourceCapability;
  assert.equal(settlementPublication.phaseIndex, listing.pipeline.findIndex(step => step.kind === 'pay-dem'));
  assert.equal(deliveryPublication.phaseIndex, listing.pipeline.findIndex(step => step.kind === 'deliver-storage-program'));
  const effectBoundary = without(session.effectBoundary, 'dispatchPass');
  assert.equal(typeof effectBoundary.signerFor, 'function');
  await assert.rejects(build({ ...w.options, session: { ...session, effectBoundary } }),
    typeError('the effect boundary needs holdFence, withOperation, signPass, dispatchPass, signAuthentication'));
  await w.quiet({ admissionReads: true });
});

test("building the inputs makes only the authority's node reads and no write", async t => {
  const w = await world(t);
  await w.compose();
  await w.quiet({ admissionReads: true });
  const control = await world(t);
  await admitTp1Authority(control.admission);
  assert.ok(control.node.calls.length > 0);
  assert.deepEqual(w.node.calls.map(call => call.body), control.node.calls.map(call => call.body));
});

test("the native seller commitment carries the token's label and the factory accepts it", async t => {
  const w = await world(t);
  const inputs = await w.compose();
  const { nativeSellerCommitment: commitment, authority } = inputs;
  assert.equal(commitment.authority, authority.label);
  assert.equal(commitment.source, client.DEVNET_NATIVE_COMMITMENT_MARKER);
  assert.ok(commitment.publicProjection && Object.isFrozen(commitment));
  assert.equal('anchor' in commitment, false);
  const options = w.protocolOptions(inputs);
  assert.ok(client.createProtocolPurchases(options).nativePaymentReadbackAvailable);
  const { dacsProtocol } = options;
  assert.throws(() => client.createProtocolPurchases({ ...options, dacsProtocol: without(dacsProtocol, 'nativeSellerCommitment') }),
    /native Agreement payment requires/);
  assert.throws(() => client.createProtocolPurchases({ ...options,
    dacsProtocol: { ...dacsProtocol, nativeSellerCommitment: Object.freeze({ ...commitment }) } }), /requires a constructed capability/);
  assert.throws(() => client.createDevnetNativeCommitmentCapability({ authority, binding: { ...w.admission.binding } }),
    operationError('authority_unbound'));
});

test("the payment evidence consumer is bound to the source capability's endpoint", async t => {
  const w = await world(t);
  const options = w.protocolOptions(await w.compose());
  assert.ok(client.createProtocolPurchases(options).nativePaymentReadbackAvailable);
  options.dacsProtocol.walletAgreement.rpcUrl = 'https://other.test/';
  assert.throws(() => client.createProtocolPurchases(options), /Demos SR-2 requires a literal HTTP loopback root endpoint/);
});

test('the directory member reads only its configured origin', async t => {
  const w = await world(t, { directory: true });
  const inputs = await w.compose();
  await verifyListing(w, client.createListingVerifier(w.verifierOptions(inputs)));
});

test('the inputs give the ten members in order and no proof resolver or seller client authentication', async t => {
  const w = await world(t);
  const hostInputs = Object.freeze({ ...w.options.hostInputs, get endpointProofFor() { return unexpected(); } });
  for (const key of excluded) await assert.rejects(build({ ...w.options, hostInputs, [key]: true }), typeError('buyer_protocol_inputs_options_invalid'));
  await w.quiet();
  const inputs = await w.compose({ hostInputs });
  assert.deepEqual(Reflect.ownKeys(inputs), ['authority', 'sourceCapability', 'nativePaymentEvidence', 'demDeliveryContext',
    'directory', 'receiptFeeCeilings', 'buyerMandateCapOs', 'close', 'nativeSellerCommitment', 'buyerAccess']);
  await w.quiet({ admissionReads: true });
});

test('the Agreement context is the route caller with no host resolver', async t => {
  const w = await world(t);
  const inputs = await w.compose();
  assert.deepEqual(inputs.demDeliveryContext, { source: client.DEM_DELIVERY_CONTEXT_SOURCE, authority: inputs.authority.label });
  const options = w.protocolOptions(inputs);
  options.dacsProtocol.agreementContext = client.createAgreementContextResolver({ authority: 'test-buyer' });
  assert.throws(() => client.createProtocolPurchases(options), /configure one Agreement context capability/);
});

test('the inputs object and each nested group are frozen', async t => {
  const w = await world(t);
  const inputs = await w.compose();
  for (const group of [inputs, ...Object.values(inputs).filter(value => typeof value === 'object')]) {
    assert.ok(Object.isFrozen(group));
    assert.throws(() => { group.extra = true; }, TypeError);
  }
});

test('closing the inputs closes the source capability once and leaves the session, owner and journal open', async t => {
  const w = await world(t);
  const { session, journal, owner } = w.options;
  const inputs = await w.compose();
  const abort = t.mock.method(AbortController.prototype, 'abort');
  const closing = inputs.close();
  assert.equal(inputs.close(), closing);
  await closing;
  assert.equal(inputs.close(), closing);
  assert.equal(abort.mock.callCount(), 1);
  abort.mock.restore();
  await assert.rejects(inputs.sourceCapability.readRpc('/'), { code: 'transport_closed' });
  assert.ok(session.wallet.getPublicAccount().address);
  await journal.get('TEST-unused');
  assert.deepEqual(owner.currentLocal(), session.binding.local);

  const failing = await build(w.options);
  const cause = new Error('close failed');
  const fault = t.mock.method(AbortController.prototype, 'abort', () => { throw cause; });
  const rejected = failing.close();
  await assert.rejects(rejected, error => error === cause);
  assert.equal(failing.close(), rejected);
  assert.equal(fault.mock.callCount(), 1);
  fault.mock.restore();
});

test('the module is reachable only through its subpath', async () => {
  assert.equal('createBuyerProtocolInputs' in client, false);
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.deepEqual(Object.keys(manifest.exports).filter(key => manifest.exports[key] === './src/host/buyer-protocol-inputs.mjs'),
    ['./host/buyer-protocol-inputs']);
  const entry = await import('@kynesyslabs/dacs-client/host/buyer-protocol-inputs');
  assert.deepEqual(Object.keys(entry), ['createBuyerProtocolInputs']);
});

test('two inputs built from one session are independent', async t => {
  const w = await world(t);
  const first = await w.compose(), second = await w.compose();
  assert.notEqual(first.sourceCapability, second.sourceCapability);
  assert.notEqual(first.authority, second.authority);
  assert.ok(isTp1AuthorityToken(first.authority) && isTp1AuthorityToken(second.authority));
  await first.close();
  const { address } = w.options.session.wallet.getPublicAccount();
  assert.equal(first.sourceCapability.isWalletIdle(address), false);
  assert.equal(second.sourceCapability.isWalletIdle(address), true);
});
