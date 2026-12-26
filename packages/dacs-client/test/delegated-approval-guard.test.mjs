import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { authorityReader } = await import('../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { alternateBeginReader, incompleteReader } = await import('./helpers/approval-reader.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { SELLER_ANSWER_CLASS } = await import('../src/dacs/seller-response-class.mjs');
const { begin, bootstrap, identity } = DACS_SELLER_SESSION_PATHS;
const protocol = (b, p) => b.stored(p.id).state.protocol;

async function prepared(b) {
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const { message } = await p.call('agreementBeginRequest', { address: b.address });
  const args = { buyerProofSignature: b.walletSign(message) };
  return { p, accept: () => p.call('agreementBeginAccept', args) };
}
async function laterSteps(b) {
  const { p, accept } = await prepared(b);
  await accept();
  const { delegation } = await p.call('agreementIdentity', { address: b.address });
  const delegate = () => p.call('agreementDelegation', { delegationSignature: b.walletSign(delegation.message) });
  const identify = message => p.call('agreementIdentityAccept', { presentationSignature: b.walletSign(message) });
  return { p, delegate, identify, command: () => p.call('agreementContextAccept') };
}

test('the first begin proof records the complete admission binding', async t => {
  const b = await delegatedBuyerWorld(t), { p } = await prepared(b);
  const { approvalSnapshot } = protocol(b, p).sessionBegin;
  assert.equal(approvalSnapshot.bindingDigest, sha256Hex(canonicalize(b.admission.binding)));
});

for (const change of ['authority', 'connection']) {
  test(`reopening with a different ${change} at the same endpoint refuses delegation`, async t => {
    const b = await delegatedBuyerWorld(t), { p, delegate } = await laterSteps(b);
    const { binding } = b.admission, local = { ...binding.local }, read = authorityReader();
    const saved = protocol(b, p).sessionBegin.approvalSnapshot;
    if (change === 'connection') local.connectionId = 'another-connection';
    const readAuthority = change === 'authority' ? scope => ({ ...read(scope), provenance: 'another-authority' }) : read;
    b.admission.binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority });
    b.setLocal(local);
    b.restart();
    b.control.change = (method, id, answer) => ({ ...answer, binding: b.admission.binding });
    await assert.rejects(delegate(), { code: 'approval_scope_changed' });
    assert.equal(b.sent(bootstrap).length, 0);
    assert.equal(protocol(b, p).sessionBegin.approvalSnapshot.bindingDigest, saved.bindingDigest);
  });
}

test('delegated commitments and payment claims use the authenticated seller deadline', async t => {
  const { commitments, payments } = DACS_SELLER_HTTP_PATHS;
  const b = await delegatedBuyerWorld(t, { paid: true, configure: options => ({ ...options, sellerRequestTimeoutMs: 45000 }) });
  const { p } = await plannedPurchase(b);
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(protocol(b, p).planned.agreementMessage) });
  await b.handOff(p);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  await t.test('commitment', () => assert.deepEqual(b.deadlines(commitments), [45000]));
  await t.test('payment', () => assert.deepEqual(b.deadlines(payments), [45000]));
});

test('a delegated commitment on signature gets the full default seller deadline', async t => {
  let notify;
  const b = await delegatedBuyerWorld(t, { paid: true, paidHost: { commitOnSignature: true },
    configure: options => ({ ...options, commitOnSignature: true, walletAgreement: { ...options.walletAgreement,
      onCreateAuthorized: (id, callback) => { notify = callback; } } }) });
  const { p } = await plannedPurchase(b);
  const hold = b.holdAgreementWrite();
  const submit = p.call('agreementSubmit', { agreementSignature: b.walletSign(protocol(b, p).planned.agreementMessage) });
  try {
    const { artifact, logicalAddress } = await hold.reached;
    const answered = b.whenWritten(({ event }) => event === 'protocol_seller_command_answered');
    notify(b.native.node.create(b.native.buyerKey, { logicalAddress, artifact, artifactKind: 'Agreement' }));
    await answered;
    assert.deepEqual(b.deadlines(DACS_SELLER_HTTP_PATHS.commitmentSignature), [240000]);
  } finally {
    hold.release();
    await submit;
  }
});

test('a delegated begin reads the approval once per stop check', async t => {
  const b = await delegatedBuyerWorld(t), { p, accept } = await prepared(b);
  const calls = alternateBeginReader(b);
  const observed = [];
  b.control.change = (method, id, answer) => {
    observed.push([method, id, b.records(id).length, b.sent(begin).length, b.control.passed]);
    return answer;
  };
  await accept();
  assert.deepEqual(observed, [[0, 0, 0], [1, 0, 0], [1, 1, 1]].map(counts => ['readBeginState', p.id, ...counts]));
  assert.deepEqual([calls.wrong, calls.selections, b.control.entered, b.sent(begin).length], [0, 2, 1, 1]);
  assert.ok(protocol(b, p).sessionBegin.claim);
  assert.ok(b.events(p.id).some(event => event.type === 'protocol_seller_session_begun'));
});

test('an expired, withdrawn or terminal approval stops begin before the first byte', async t => {
  let unsafe = false;
  const b = await delegatedBuyerWorld(t, { sessionLifetimeMs: 600_000, makeService(options, factory) {
    return factory({ ...options, now() {
      if (!unsafe) return options.now();
      unsafe = false;
      return NaN;
    } });
  } });
  for (const reason of ['expiry', 'withdrawn', 'terminal', 'clock', 'unsafe expiry']) {
    b.control.change = null;
    const { p, accept } = await prepared(b), saved = protocol(b, p).sessionBegin;
    const start = b.control.calls.length;
    if (reason === 'expiry') b.advanceBoth(saved.scope.expiresAt - b.now());
    if (reason === 'withdrawn') b.writeStore('INSERT INTO approval_withdrawals VALUES (?,?)', p.id, new Date(b.now()).toISOString());
    if (reason === 'terminal') b.seedProtocol(p.id, { sellerSessionFinalAt: b.now() });
    if (reason === 'clock') b.control.change = (method, id, answer) => { unsafe = true; return answer; };
    if (reason === 'unsafe expiry') {
      b.seedProtocol(p.id, { sessionBegin: { ...saved, scope: { ...saved.scope, expiresAt: 1.5 } } });
    }
    const code = { expiry: 'session_key_expired', withdrawn: 'approval_withdrawn', terminal: 'approval_terminal' }[reason] ?? 'approval_unreadable';
    await assert.rejects(accept(), { code }, reason);
    assert.deepEqual(b.control.calls.slice(start), [{ method: 'readBeginState', id: p.id }]);
    assert.deepEqual([protocol(b, p).sessionBegin.requestId, b.records(p.id).length, b.sent(begin).length], [saved.requestId, 0, 0]);
  }
});

test('a changed signed delegation stops the request before its first byte', async t => {
  const b = await delegatedBuyerWorld(t);
  for (const step of ['bootstrap', 'command', 'digest']) {
    b.control.change = null;
    const { p, delegate, identify, command } = await laterSteps(b);
    if (step === 'command') await identify((await delegate()).message);
    const before = b.control.passed, revision = protocol(b, p).sessionBegin.approvalSnapshot?.signedRev;
    b.control.change = (method, id, answer) => {
      const signedDelegation = { ...answer.signedDelegation, signature: 'different' };
      const rev = sha256Hex(canonicalize(signedDelegation));
      return step === 'digest' ? { ...answer, rev } : { ...answer, signedDelegation, rev };
    };
    await assert.rejects(step === 'command' ? command() : delegate(), { code: step === 'digest' ? 'approval_unreadable' : 'approval_revision_changed' });
    assert.equal(b.control.passed, before);
    if (revision) assert.equal(protocol(b, p).sessionBegin.approvalSnapshot.signedRev, revision);
  }
});

test('later delegated requests read the approval with read', async t => {
  const b = await delegatedBuyerWorld(t);
  for (const close of [1, 2, 0]) {
    b.control.change = null;
    const { p, delegate, identify, command } = await laterSteps(b);
    const offset = b.control.calls.length, writes = b.sent(bootstrap).length;
    let reads = 0;
    b.control.change = (method, id, answer) => ++reads === close ? { current: false, code: 'approval_withdrawn' } : answer;
    if (close) {
      await assert.rejects(delegate(), { code: 'approval_withdrawn' });
      const record = b.records(p.id).at(-1)[1];
      assert.deepEqual([record.lastClass, record.answer, b.sent(bootstrap).length - writes],
        [close === 1 ? SELLER_ANSWER_CLASS.NOT_SENT : SELLER_ANSWER_CLASS.UNKNOWN, undefined, close - 1]);
    } else {
      const { message } = await delegate();
      assert.equal(reads, 2);
      await identify(message);
      assert.equal(b.sent(identity).length, 1);
      const before = b.commandSends().length;
      await command();
      assert.ok(b.commandSends().length > before);
      assert.equal(reads, 4 + 2 * b.commandSends().length);
    }
    assert.deepEqual(b.control.calls.slice(offset), Array.from({ length: reads }, () => ({ method: 'read', id: p.id })));
  }
});

test('the begin request without both reader methods or with a changed endpoint returns no wallet message and saves nothing, also when repeated', async t => {
  const b = await delegatedBuyerWorld(t), working = () => ({ endpoint: b.host.native.listing.seller.publicEndpoint, approval: b.reader });
  const p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE }), request = () => p.call('agreementBeginRequest', { address: b.address });
  for (const asked of ['first', 'repeated']) {
    for (const missing of ['both', 'begin', 'read', 'bad read', 'bad begin', 'origin']) {
      const changed = missing === 'origin', before = JSON.stringify(b.stored(p.id)), signatures = b.signatures();
      b.setEndpoint(() => (changed ? { ...working(), endpoint: 'https://other.invalid' } : { ...working(), approval: incompleteReader(b.reader, missing) }));
      await assert.rejects(request(), { code: changed ? 'seller_agent_changed' : 'seller_agent_unavailable' }, `${asked}: ${missing}`);
      assert.deepEqual([JSON.stringify(b.stored(p.id)), b.signatures(), b.records(p.id).length, b.sent(begin).length], [before, signatures, 0, 0], `${asked}: ${missing}`);
    }
    b.setEndpoint(working);
    assert.equal((await request()).message, protocol(b, p).sessionBegin.buyerProofMessage, asked);
  }
});

test('a delegated client without both reader methods is not built', async t => {
  for (const branch of ['begin', 'command']) {
    for (const missing of ['both', 'begin', 'read', 'bad read', 'bad begin', 'origin']) {
      const b = await delegatedBuyerWorld(t);
      const approval = missing === 'origin' ? b.reader : incompleteReader(b.reader, missing);
      const { p, accept, delegate, identify, command } = branch === 'begin' ? await prepared(b) : await laterSteps(b);
      if (command) await identify((await delegate()).message);
      const before = [b.records(p.id), b.control.entered, b.deadlines(begin).length, b.commandSends().length];
      const changed = approval === b.reader;
      b.setEndpoint(() => ({ endpoint: changed ? 'https://other.invalid' : b.host.native.listing.seller.publicEndpoint, approval }));
      await assert.rejects((command ?? accept)(), { code: changed ? 'seller_agent_changed' : 'seller_agent_unavailable' });
      assert.deepEqual([b.records(p.id), b.control.entered, b.deadlines(begin).length, b.commandSends().length], before);
    }
  }
});

test('a timed out Agreement state read repeats its saved bytes once within the approval', async t => {
  const { SellerHttpsConnectorError } = await import('../src/dacs/seller-https-connector.mjs');
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(b);
  const { send } = b.connector, reads = [];
  b.connector.send = options => {
    if (options.path === DACS_SELLER_SESSION_PATHS.commands && JSON.parse(options.body).body.route === DACS_SELLER_HTTP_PATHS.state) {
      reads.push(options);
      if (reads.length === 1) throw new SellerHttpsConnectorError('response-body', 'timeout', 'deadline');
    }
    return send(options);
  };
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(protocol(b, p).planned.agreementMessage) });
  assert.equal(b.stored(p.id).status, 'awaiting_approval');
  assert.deepEqual(reads[1].body, reads[0].body);
  assert.deepEqual(reads.slice(0, 2).map(read => read.deadlineMs), [15000, 15000]);
  assert.equal(reads.filter(read => read.body.equals(reads[0].body)).length, 2);
  assert.equal(b.commandSends(DACS_SELLER_HTTP_PATHS.commitments).length, 1);
});

test('a timed out commitment stays pending for recheck', async t => {
  const { SellerHttpsConnectorError } = await import('../src/dacs/seller-https-connector.mjs');
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await plannedPurchase(b);
  const { send } = b.connector, commitments = [];
  b.connector.send = options => {
    if (options.path === DACS_SELLER_SESSION_PATHS.commands && JSON.parse(options.body).body.route === DACS_SELLER_HTTP_PATHS.commitments) {
      commitments.push(options.body);
      if (commitments.length === 1) throw new SellerHttpsConnectorError('response-body', 'timeout', 'deadline');
    }
    return send(options);
  };
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(protocol(b, p).planned.agreementMessage) });
  assert.equal(b.stored(p.id).status, 'agreement_pending');
  assert.equal(commitments.length, 1);
  await p.call('protocolRecheck');
  assert.equal(b.stored(p.id).status, 'awaiting_approval');
  assert.deepEqual(commitments, [commitments[0], commitments[0]]);
});
