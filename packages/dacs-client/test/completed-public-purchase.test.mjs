import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DACS_SELLER_DISCOVERY_PATH } from '@kynesyslabs/dacs/wire';
import { installPackedPair } from './helpers/packed-install.mjs';
import { openWorld, runCompletedPurchase, runCompletedPurchaseForTest } from './helpers/completed-purchase-world.mjs';
import { observeCompletedPurchase } from './helpers/completed-purchase-observer.mjs';

const { driveCompletedPublicPurchase: drive, PAID_WRITE_FEE_CEILING_OS, createDevnetNativeCommitmentCapability } = await import('../src/index.mjs');

test("the packed client root exports the completed purchase driver without loading the wallet implementation", async t => {
  const { importAudit } = await import('../scripts/check-imports.mjs');
  assert.deepEqual(importAudit().failures, []);
  const { app, run } = installPackedPair(t);
  run(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(name, context, next) {
      const result = next(name, context);
      if (result.url.endsWith('/node-wallet-session.mjs')) throw Error(name);
      return result;
    } });
    const api = await import('@kynesyslabs/dacs-client');
    if (typeof api.driveCompletedPublicPurchase !== 'function') throw Error('missing driver');
  `], app);
});

function walk(entry, seen = new Set()) {
  const url = new URL(entry, import.meta.url);
  if (seen.has(url.pathname)) return seen;
  seen.add(url.pathname);
  const source = readFileSync(url, 'utf8');
  for (const [, path] of source.matchAll(/(?:from\s+|import\s*\(?\s*)['"](\.[^'"]+\.mjs(?:\?[^'"]*)?)['"]/g)) {
    assert.ok(!path.includes('?stored-flow'));
    if (path.endsWith('/stored-request-flow-loader.mjs')) assert.match(url.pathname, /seller-stand-in\.mjs$/);
    walk(new URL(path, url), seen);
  }
  return seen;
}

// The practice deployment replaces one thing in all the modules of the shipped client and seller: the seller host's read of its order
// deployment. Every other module, the admission included, is served as shipped to every importer.
async function onlyOrderDeployment(path) {
  const registered = [...readFileSync(path, 'utf8').matchAll(/\bregister(?:Hooks)?\((.*)\);/g)].map(([, call]) => call);
  assert.deepEqual(registered, ["new URL('../../../dacs-seller/test/helpers/order-deployment-hook.mjs', import.meta.url)"]);
  const { resolve } = await import('../../dacs-seller/test/helpers/order-deployment-hook.mjs');
  const [host, deployment, admission, guard] = ['host', 'devnet-demo/deployment-qualification', '../../dacs-client/src/dacs/purchase-admission-state', 'kit-operation-guard']
    .map(name => new URL('../../dacs-seller/src/' + name + '.mjs', import.meta.url).href);
  const modules = walk('../src/index.mjs', walk('../../dacs-seller/src/host.mjs'));
  // Include lazy imports and entry points outside the two static import graphs.
  for (const root of ['../src/', '../../dacs-seller/src/']) {
    const directory = new URL(root, import.meta.url);
    for (const file of readdirSync(directory, { recursive: true })) {
      if (file.endsWith('.mjs')) modules.add(new URL(file, directory).pathname);
    }
  }
  const shipped = [...modules].map(file => new URL(file, import.meta.url).href);
  for (const url of [host, deployment, admission, guard]) assert.ok(shipped.includes(url), url);
  const replaced = [];
  for (const parentURL of shipped) for (const url of shipped) {
    const served = await resolve(url, { parentURL }, () => ({ url }));
    if (served.url !== url) replaced.push({ parentURL, url, served: served.url });
  }
  assert.deepEqual(replaced.map(({ parentURL, url }) => [parentURL, url]), [[host, deployment]]);
  const real = await import(deployment), served = await import(replaced[0].served);
  assert.deepEqual(Object.keys(served), Object.keys(real));
  assert.deepEqual(Object.keys(real).filter(name => served[name] !== real[name]), ['readOrderDeployment']);
  // A seller started without the practice deployment reads the packaged record, as shipped.
  const terms = { deadlineSecAfterCommit: 3600 };
  assert.deepEqual(await served.readOrderDeployment(terms), await real.readOrderDeployment(terms));
}

test("a completed purchase reaches verified Deliverable with no admission hook or setter on the shipped client and seller", async () => {
  const files = walk('./helpers/completed-purchase-world.mjs');
  for (const name of ['', '-guards', '-sessions']) walk('./completed-public-purchase' + name + '.test.mjs', files);
  assert.ok([...walk('./helpers/tp1-node-fixture.mjs')].some(path => path.endsWith('purchase-admission-hook.mjs')));
  const control = [...walk('../../../test/kit-client/client-purchase.mjs')];
  for (const file of ['purchase-admission-hook.mjs', 'stored-request-flow-loader.mjs']) assert.ok(control.some(p => p.endsWith(file)));
  const hooks = [...files].filter(p => /\b(?:moduleApi|module)\.register(?:Hooks)?\(/.test(readFileSync(p, 'utf8')));
  assert.deepEqual(hooks.map(p => p.split('/').pop()), ['seller-stand-in.mjs', 'practice-deployment.mjs']);
  await onlyOrderDeployment(hooks[1]);
  assert.ok(![...files].some(p => /admission-(hook|double)|guard-(hook|double)/.test(p)));
  assert.doesNotMatch([...process.execArgv, process.env.NODE_OPTIONS].join(' '), /--(?:import|require|(?:experimental-)?loader)\b/);
  const guards = ['../src/dacs/purchase-admission-state.mjs', '../../dacs-seller/src/kit-operation-guard.mjs'];
  for (const [i, key] of ['PURCHASE_ADMISSION', 'KIT_OPERATION_GUARD'].entries()) {
    const mod = await import(guards[i]);
    assert.equal(mod[key], 'testnet-tp1');
    assert.ok(readFileSync(new URL(guards[i], import.meta.url), 'utf8').includes(key + " = 'testnet-tp1'"));
    if (i) assert.equal(mod.kitOperationAdmitted(), true);
  }
  const world = await runCompletedPurchase();
  try {
    assert.equal(observeCompletedPurchase(world).deliverable.status, 'delivered');
    // Two nonce reads per seller anchor CREATE. The payment evidence wallet signs separately.
    const { anchorReads, creates, signatures } = world.seller.events;
    assert.deepEqual({ anchorReads, sellerCreates: creates.length, buyerSignatures: signatures.length, sends: world.node.arrivals.length },
      { anchorReads: 10, sellerCreates: 5, buyerSignatures: 5, sends: 8 });
    assert.ok(world.seller.events.paths.length > 0);
    assert.deepEqual(world.seller.events.paths, world.seller.events.received);
    assert.ok(world.seller.events.received.includes(DACS_SELLER_DISCOVERY_PATH));
  } finally { await world.close(); }
});

test("a completed non-linkable replay gets its token from the same operations store, authenticates the portal read, returns the retained job and makes no second payment", async t => {
  const w = await openWorld(t);
  const first = await drive(w.inputs);
  assert.deepEqual(await drive(w.inputs), first);
  await w.reopen();
  const before = w.counts();
  assert.deepEqual(await drive(w.inputs), first);
  assert.deepEqual(w.counts(), before);
  assert.deepEqual(w.events.calls.slice(-3), ['prepare', 'portalOperation', 'verifyDeal']);
  assert.equal(w.events.prepared.created, false);
  assert.equal(w.events.prepared.approvalUrl, null);
  assert.equal(w.events.prepared.verification, null);
  for (const token of ['wrong', undefined]) {
    await assert.rejects(drive({ ...w.inputs, handoffTokenFor: () => token }), { code: 'not_found' });
    assert.equal(w.events.calls.at(-1), 'portalOperation');
  }
  w.expireToken();
  await assert.rejects(drive(w.inputs));
  assert.equal(w.events.calls.at(-1), 'portalOperation');
  assert.deepEqual(w.counts(), before);
});

test("a refused challenge or fee gate makes no Agreement or payment write", async t => {
  const capped = await openWorld(t);
  capped.fee(BigInt(PAID_WRITE_FEE_CEILING_OS) + 1n);
  await assert.rejects(drive(capped.inputs), { code: 'write-fee-cap' });
  assert.equal(capped.node.applied.size, 0);
  for (const method of ['agreementBeginRequest', 'agreementDelegation']) {
    const w = await openWorld(t);
    const error = new Error('refused');
    await assert.rejects(drive(w.replace(method, () => { throw error; })), error);
    assert.equal(w.node.applied.size, 0);
    assert.equal(w.events.permits.length, 0);
  }
});

test("a seller answer with no verified challenge stops before the wallet signs the identity presentation", async t => {
  for (const challenge of [null, [], { sessionNonce: '' }]) {
    const w = await openWorld(t);
    await assert.rejects(drive(w.change('agreementDelegation', p => { p.challenge = challenge; })), { code: 'challenge_unverified' });
    assert.equal(w.events.signatures.length, 2);
  }
});

test("missing or unverified seller Vet references stop before Agreement CREATE", async t => {
  const changed = await openWorld(t);
  const input = changed.change('protocolRecheck', p => {
    p.planned.draft.parties[0].vetRecordRef.anchor.locator += '/other';
  });
  await assert.rejects(drive(input), { code: 'vet_ref_unverified' });
  for (const mutate of [parties => delete parties[0].vetRecordRef, parties => delete parties[1].vetRecordRef,
    parties => { parties[1].role = parties[0].role; }, parties => { parties[0].vetRecordRef = parties[1].vetRecordRef; }]) {
    const w = await openWorld(t);
    await assert.rejects(drive(w.change('agreementPlan', p => mutate(p.planned.draft.parties))), { code: 'vet_ref_unverified' });
    assert.equal(w.events.signatures.length, 3);
    assert.equal(w.events.permits.length, 0);
  }
});

test("a Vet reference not signed by the seller as orchestrator stops before Agreement CREATE with the service's own code and nothing after it runs", async t => {
  const w = await openWorld(t, { wrongSigner: true });
  await assert.rejects(drive(w.inputs), error => error.code === w.events.refusal?.code && Boolean(error.code));
  assert.equal(w.events.permits.length, 0);
  assert.ok(!w.events.calls.includes('agreementSubmit'));
});

test("an unverified Agreement CREATE stops before payment", async t => {
  const refused = await openWorld(t, { noAgreementPermit: true });
  const failure = Object.assign(Error('no permit callback'), { code: 'paid-write-callback-required' });
  await assert.rejects(drive(refused.replace('agreementSubmit', () => { throw failure; })), error => error === failure);
  // A bridge refusal is retained as an Agreement attempt when submit returns normally.
  await assert.rejects(drive(refused.inputs), error => {
    assert.equal(error.code, 'agreement_create_unverified');
    assert.deepEqual(error.cause, refused.operation().state.protocol.attempts.at(-1));
    assert.match(error.cause.reason, /paid-write-callback-required/);
    return true;
  });
  assert.ok(!refused.events.calls.includes('issueApprovalChallenge'));
  assert.equal(refused.counts().payments, 0);
  assert.equal([...refused.node.applied.values()].filter(tx => tx.content.data[1]?.metadata?.artifactKind === 'Agreement').length, 0);
  for (const mutate of [(p, op) => { op.status = 'agreement_pending'; }, p => { p.agreement.anchorReceipt.transactionRef.value = 'invalid'; }]) {
    const w = await openWorld(t);
    await assert.rejects(drive(w.change('agreementSubmit', mutate)), { code: 'agreement_create_unverified' });
    assert.ok(!w.events.calls.includes('issueApprovalChallenge'));
    assert.equal(w.counts().payments, 0);
  }
});

test("an unknown payment outcome stays pending and never sends again", async t => {
  const w = await openWorld(t, { losePayment: true });
  await assert.rejects(drive(w.inputs), { code: 'payment_unresolved' });
  await w.reopen();
  await assert.rejects(drive(w.inputs), { code: 'payment_unresolved' });
  assert.equal(w.events.attempts, 1);

  const paid = await openWorld(t);
  const stopped = Error('interrupted before report');
  await assert.rejects(drive(paid.replace('reportWalletResult', () => { throw stopped; })), stopped);
  assert.equal(paid.counts().payments, 1);
  await paid.reopen();
  const recovered = await drive(paid.inputs);
  assert.ok(paid.node.applied.has(recovered.transcript.paymentTxHash));
  assert.equal(paid.events.attempts, 1);
});

test("a payment readback that differs from the purchase terms is refused and nothing is sent again", async t => {
  const w = await openWorld(t);
  await drive(w.inputs);
  const before = w.counts();
  for (const key of ['status', 'txHash', 'payer', 'payee', 'amountOs']) {
    for (const live of [false, true]) {
      const inputs = live ? { ...w.inputs, protocolPurchases: { ...w.inputs.protocolPurchases, observeReportedPayment: async hash =>
        ({ ...await w.inputs.protocolPurchases.observeReportedPayment(hash), [key]: 'different' }) } }
        : w.change('verifyDeal', (p, op, result) => { const v = result.verification;
          Object.assign(v, v.observation);
          v.observation[key] = 'different'; });
      await assert.rejects(drive(inputs), { code: 'payment_unverified' });
    }
  }
  for (const observeReportedPayment of [async () => ({ status: 'unavailable' }), async () => { throw Error('timeout'); }]) {
    await assert.rejects(drive({ ...w.inputs, protocolPurchases: { ...w.inputs.protocolPurchases, observeReportedPayment } }),
      { code: 'payment_unverified' });
  }
  for (const mutate of [r => { r.verification = null; }, r => { r.verification.observation = null; }, r => { r.verification.outcome = 'readback_only'; },
    r => { r.operation.id += 'other'; }, r => { r.operation.accountId += 'other'; }, r => { r.operation.terms.price.amountOs = '1'; }]) {
    await assert.rejects(drive(w.change('verifyDeal', (p, op, result) => mutate(result))), { code: 'payment_unverified' });
  }
  assert.deepEqual(w.counts(), before);
});

test("an unverified Deliverable cannot become a completed transcript", async t => {
  const w = await openWorld(t);
  await drive(w.inputs);
  for (const mutate of [p => { p.delivery = null; }, p => { p.stage = 'pending'; }, p => delete p.delivery.payloadHash,
    p => p.attempts.push({ step: 'chain-readback', outcome: 'indeterminate' })]) {
    await assert.rejects(drive(w.change('verifyDeal', mutate)), { code: 'deliverable_unverified' });
  }
  assert.equal(w.counts().payments, 1);
});

test("verified delivery uses the protocol stage even without a matching delivery status", async t => {
  const w = await openWorld(t);
  const { transcript } = await drive(w.change('protocolRecheck', p => { delete p.delivery.status; }));
  for (const stage of ['delivery-ready', 'delivered']) {
    for (const status of [undefined, 'pending']) {
      const result = await drive(w.change('verifyDeal', p => {
        p.stage = stage;
        p.delivery.status = status;
      }));
      assert.deepEqual(result.transcript.deliverable, { status: stage, payloadHash: transcript.deliverable.payloadHash });
    }
  }
  assert.equal(w.counts().payments, 1);
});

const invalidTranscript = key => ({ code: 'transcript_invalid', message: new RegExp(key) });

test("a completed transcript refuses extra missing or mismatched keys", async t => {
  const w = await openWorld(t);
  await drive(w.inputs);
  for (const role of ['buyer', 'seller']) {
    for (const mutate of [
      party => { party.vetRecordRef.extra = true; },
      party => delete party.vetRecordRef.anchor.kind,
      party => delete party.vetRecordRef.contentHash,
      party => delete party.vetRecordRef,
    ]) {
      const input = w.change('verifyDeal', p => mutate(p.planned.draft.parties.find(row => row.role === role)));
      await assert.rejects(drive(input), invalidTranscript(role + 'VetRef'));
    }
  }
  await assert.rejects(drive(w.change('verifyDeal', p => {
    const [first, second] = p.planned.draft.parties;
    first.vetRecordRef = second.vetRecordRef;
  })), invalidTranscript('sellerVetRef'));
  await assert.rejects(drive(w.change('verifyDeal', (p, op) => { op.terms.protocol.jobId += 'other'; })), { code: 'payment_unverified' });
});

test("each of the seven transcript keys refuses an empty or wrongly typed value", async t => {
  const w = await openWorld(t);
  await assert.rejects(drive(w.change('protocolRecheck', p => { delete p.challenge; })), invalidTranscript('challenge'));
  for (const [key, mutate] of [
    ['challenge', p => { p.challenge.sessionNonce = ''; }],
    ['challenge', p => { p.challenge = null; }],
    ['buyerVetRef', p => { p.planned.draft.parties.find(row => row.role === 'buyer').vetRecordRef.signer = 0; }],
    ['sellerVetRef', p => { p.planned.draft.parties.find(row => row.role === 'seller').vetRecordRef.anchor.locator = ''; }],
    ['agreementCreateTxHash', p => { p.agreement.anchorReceipt.transactionRef.value = ''; }],
    ['agreementCreateTxHash', p => { delete p.agreement.anchorReceipt; }],
  ]) await assert.rejects(drive(w.change('verifyDeal', mutate)), invalidTranscript(key));
  await assert.rejects(drive(w.change('verifyDeal', (p, op, r) => { r.verification.txHash = null; })), { code: 'payment_unverified' });
  await assert.rejects(drive(w.change('verifyDeal', p => { p.delivery.payloadHash = []; })), { code: 'deliverable_unverified' });
  await assert.rejects(drive(w.change('verifyDeal', (p, op) => { op.terms.protocol.jobId = ''; })), { code: 'payment_unverified' });
  assert.equal(w.counts().payments, 1);
});

test("fixture observation detects a fabricated driver terminal answer or omitted public call", async t => {
  const fixture = await openWorld(t);
  const { jobId, transcript } = await drive(fixture.inputs);
  const w = { jobId, seller: fixture.seller, node: fixture.node };
  const actual = observeCompletedPurchase(w);
  for (const key of Object.keys(actual)) assert.notDeepEqual(actual, { ...transcript, [key]: null });
  const duplicate = [...w.node.applied.values()].find(tx => tx.content.type === 'native');
  w.node.applied.set('duplicate', duplicate);
  assert.throws(() => observeCompletedPurchase(w));
  w.node.applied.delete('duplicate');
  const calls = w.seller.events.calls;
  calls.splice(calls.indexOf('agreementContextAccept'), 1);
  assert.throws(() => observeCompletedPurchase(w));
});

test("the world runner owns all host and fixture cleanup on success and partial construction", async () => {
  const w = await runCompletedPurchase();
  await Promise.all([w.close(), w.close()]);
  const { closed, leaseOpened, leaseClosed } = w.seller.events;
  assert.deepEqual(leaseClosed, [...leaseOpened].reverse());
  assert.deepEqual(closed, ['permits', 'source', 'owner', 'wallet journal', 'database', 'host', 'node', 'directory']);
  assert.ok(!existsSync(w.seller.dataDirectory));
  const factory = Error('factory'), started = Error('after host');
  for (const [options, expected] of [
    [{ hostChanges: { listener: { mode: 'proxy' } } }, { code: 'listener_invalid' }],
    [{ factoryFault: () => { throw factory; } }, factory],
    [{ afterHost: () => { throw started; } }, started],
  ]) {
    await assert.rejects(runCompletedPurchaseForTest(options), expected);
  }
  const order = [], failure = Error('closer');
  const other = await runCompletedPurchaseForTest({ registerCloser: ({ after }) => {
    after(() => order.push(1));
    after(() => { order.push(2); throw failure; });
  } });
  await assert.rejects(other.close(), error => error.errors[0] === failure);
  assert.deepEqual(order, [2, 1]);
  assert.ok(!existsSync(other.seller.dataDirectory));
});

test("the seller world publishes its signed artifacts on the shared node before reporting delivery", async t => {
  const w = await openWorld(t);
  const { jobId, transcript } = await drive(w.inputs);
  const observed = { seller: w.seller, node: w.node, jobId };
  assert.deepEqual(observeCompletedPurchase(observed), transcript);
  assert.equal(w.operation().status, 'settled_verified');
  assert.equal(w.operation().state.protocol.stage, 'delivered');
  assert.deepEqual(w.seller.events.commitmentArgumentKeys, ['authority', 'binding']);
  assert.throws(() => createDevnetNativeCommitmentCapability({ ...w.seller.commitmentOptions, anchor: {} }),
    { name: 'TypeError', message: 'native commitment takes no seller artifact anchor' });
  const before = w.node.applied.size;
  await w.seller.reconcile();
  assert.equal(w.node.applied.size, before);
  for (const [hash, tx] of [...w.node.applied]) {
    w.node.receive(JSON.stringify(tx));
    assert.equal(w.node.applied.size, before);
    assert.throws(() => w.node.receive(JSON.stringify({ ...tx, hash: '0'.repeat(64) })));
    w.node.applied.delete(hash);
    assert.throws(() => observeCompletedPurchase(observed));
    w.node.applied.set(hash, tx);
  }
  for (const fault of ['publish', 'broadcast', 'delivery', 'readback', 'noProjection']) {
    const other = await openWorld(t, { fault });
    await assert.rejects(drive(other.inputs));
    if (fault === 'broadcast') {
      assert.ok(other.events.signed);
      assert.ok(!other.node.applied.has(other.events.signed));
    }
  }
});
test("one completed purchase through the route caller and the shipped seller host matches an independent seller and node transcript key by key", async t => {
  const w = await openWorld(t);
  try {
    const result = await drive(w.inputs);
    const { jobId, transcript } = result;
    const { seller, node } = w;
    const operation = w.operation();
    const session = seller.host.sessions.state(jobId);
    assert.equal(session.claim, operation.state.protocol.sessionBegin.claim);
    assert.equal(jobId, operation.terms.protocol.jobId);
    assert.deepEqual(transcript, observeCompletedPurchase({ seller, node, jobId }));
    for (const value of [result, transcript, transcript.buyerVetRef.anchor, transcript.deliverable]) {
      assert.ok(Object.isFrozen(value));
    }
  } finally { await w.close(); }
});
