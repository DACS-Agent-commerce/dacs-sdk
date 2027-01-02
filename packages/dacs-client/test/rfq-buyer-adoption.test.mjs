import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { contentHash } = await import('@kynesyslabs/dacs');
const { accountId, approvalBinding, buyer, database: plainDatabase, digest, end, feeLimits, generatedAt, iso, jobId, payee, pin,
  projection, purchaseCommitment, seller, snapshot, start, terminal, through } = await import('./helpers/rfq-buyer.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const database = (t, options) => plainDatabase(t, { ...options, talk });

const { agreementHash, price, deadline } = projection;
const agreed = { hash: agreementHash, terms: { jobId, listing: pin, buyer, seller, payee, paymentPhaseIndex: 2,
  rail: 'demos-native:DEM', price: { ...price, amountOs: '1900000000' }, deadline } };
const ok = { ok: true, value: agreed };
const other = { ...projection, price: { ...price, amount: '1.900000001' } };
const values = ({ terms, termsHash }) => digest({ terms, termsHash, feeLimits });
const refused = code => ({ ok: false, code });
const otherJob = '01M5YKPJG0248H248H248H248J';

function unpaid(w) {
  const row = w.read(), p = row.state.protocol;
  assert.equal(row.status, 'agreement_pending');
  assert.equal(snapshot(row).approved, null);
  assert.equal(p.commitment, undefined);
  assert.notEqual(p.stage, 'seller-committed');
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
}

test('Adoption records the exact agreement and one event with the original approval intact', async t => {
  const w = database(t), before = w.read();
  assert.equal(before.terms.price, undefined);
  assert.equal(snapshot(before).valuesDigest, values(before));
  assert.deepEqual(await w.project(projection), ok);
  const row = w.read(), p = row.state.protocol;
  assert.deepEqual(row.terms, { ...before.terms, price: agreed.terms.price, deadline, agreementHash });
  assert.equal(row.termsHash, contentHash(row.terms));
  assert.equal(p.valuesDigest, values(row));
  assert.deepEqual(p.agreement, agreed);
  assert.deepEqual(p.agreementBinding, { agreementHash, generation: 1 });
  assert.deepEqual(snapshot(row), snapshot(before));
  assert.equal(p.revision, 4);
  assert.equal(p.progressGeneration, 3);
  assert.equal(w.events().length, 1);
  assert.deepEqual(w.events()[0].data, { jobId, generation: 1, agreementHash, termsHash: row.termsHash, valuesDigest: p.valuesDigest });
  unpaid(w);
  const again = w.reopen();
  again.state.time = through + 1;
  assert.deepEqual(await again.project(projection), ok);
  let verifications = 0;
  again.state.verify = () => { verifications++; };
  for (const change of [other, { jobId: otherJob }, { agreementHash: digest('other') }, { payee: 'other' }, { deadline: deadline + 1 }]) {
    assert.deepEqual(await again.project({ ...projection, ...change }), refused('changed'));
  }
  assert.equal(verifications, 0);
  assert.deepEqual(again.read(), row);
  assert.equal(again.events().length, 1);
});

test('Adoption takes only the five authenticated fields and a canonical price in the pinned band', async t => {
  const w = database(t), before = w.read();
  assert.deepEqual(await w.project(null), refused('missing'));
  for (const field of Object.keys(projection)) {
    const input = { ...projection };
    delete input[field];
    assert.deepEqual(await w.project(input), refused('invalid'));
  }
  for (const extra of [{ amountOs: '1' }, { artifact: {} }, { ref: {} }, { jobId: 'other' }, { agreementHash: 'A'.repeat(64) },
    { price: { ...price, amountOs: '1' } }, { price: { ...price, currency: 'other' } },
    { price: { ...price, amount: '1.90' } }, { price: { ...price, amount: '1.9000000001' } }]) {
    assert.deepEqual(await w.project({ ...projection, ...extra }), refused('invalid'));
  }
  for (const amount of ['0', '1.699999999', '2.300000001', '9007199.254740992']) {
    assert.deepEqual(await w.project({ ...projection, price: { ...price, amount } }), refused('agreement'));
  }
  for (const change of [{ payee: 'other' }, { jobId: otherJob }]) assert.deepEqual(await w.project({ ...projection, ...change }), refused('changed'));
  assert.deepEqual(await w.adoption.project({}, w.operation, projection), refused('runtime'));
  w.state.generation++;
  assert.deepEqual(await w.project(projection), refused('denied'));
  assert.deepEqual(w.read(), before);
  assert.equal(w.events().length, 0);
});

test('Adoption checks delegation, all four ends, clock skew and the last save time', async t => {
  const w = database(t, { time: start });
  const signEnd = through - 330_000;
  for (const invalid of [end, end - 1, signEnd + 7_200_001]) {
    assert.deepEqual(await w.project({ ...projection, deadline: invalid }), refused('agreement'));
  }
  w.state.time = generatedAt - 30_001;
  assert.deepEqual(await w.project(projection), refused('offline'));
  w.state.time++;
  w.state.verify = () => { throw new Error('proof'); };
  assert.deepEqual(await w.project(projection), refused('proof'));
  w.state.verify = scope => { w.state.verified = scope.deadline; };
  assert.deepEqual(await w.project(projection), ok);
  assert.equal(w.state.verified, deadline);
  const slow = database(t);
  slow.state.verify = () => { slow.state.time = through + 1; };
  assert.deepEqual(await slow.project(projection), refused('late'));
  assert.equal(slow.read().terms.price, undefined);
  slow.state.verify = () => {};
  slow.state.time = through;
  assert.deepEqual(await slow.project(projection), refused('late'));
  assert.deepEqual(await slow.reopen().project(projection), refused('late'));
  assert.equal(slow.events().length, 0);
  const timely = database(t);
  timely.state.time = through;
  assert.deepEqual(await timely.project(projection), ok);
  for (const change of [p => { p.sessionBegin.scope.expiresAt = deadline; }, p => { p.sessionBegin.approvalSnapshot.currentDeadline = deadline; },
    p => { p.sessionDelegation.payload.expiresAt = deadline; }, p => { p.sessionCommandCapability.expiresAt = deadline; }]) {
    const edge = database(t), row = edge.read();
    change(row.state.protocol);
    edge.replace(row);
    assert.deepEqual(await edge.project(projection), refused('changed'));
    assert.equal(edge.events().length, 0);
  }
});

test('Adoption compares both digests, fees, saved generation, payout, deadline and event on replay', async t => {
  const w = database(t);
  assert.deepEqual(await w.project(projection), ok);
  const saved = w.read();
  assert.deepEqual(await w.reopen('first', '2').project(projection), refused('changed'));
  for (const change of [
    p => { p.sessionBegin.approvalSnapshot.valuesDigest = digest('other'); },
    p => { p.sessionBegin.approvalSnapshot.termsHash = digest('other'); },
    p => { p.valuesDigest = digest('other'); },
    p => { p.agreementBinding.generation++; },
    p => { p.sessionCommandCapability.generation++; },
    p => { p.agreement.terms.payee = 'other'; },
    p => { p.agreement.terms.deadline++; },
    p => { delete p.agreement; },
    p => { delete p.agreement.terms.listing; },
    p => { p.agreement.terms.price.amountOs = '1'; },
    p => { p.commitment = {}; },
  ]) {
    const row = structuredClone(saved);
    change(row.state.protocol);
    w.replace(row);
    assert.deepEqual(await w.project(projection), refused('changed'));
  }
  const edited = structuredClone(saved);
  edited.terms.deadline++;
  edited.state.protocol.agreement.terms.deadline++;
  edited.termsHash = contentHash(edited.terms);
  edited.state.protocol.valuesDigest = values(edited);
  w.replace(edited);
  assert.deepEqual(await w.project({ ...projection, deadline: deadline + 1 }), refused('changed'));
  assert.equal(w.events().length, 1);
});

function worker(w, point, input = projection) {
  return new Worker(new URL('./helpers/rfq-buyer.mjs', import.meta.url),
    { workerData: { task: 'adoption', file: w.file, id: w.operation.id, point, input } });
}

test('Adoption survives interruption before the write, between row and event, and after commit', async t => {
  for (const [point, status] of [['before', 41], ['during', 42], ['after', 43]]) {
    const w = database(t), before = w.read();
    assert.deepEqual(await once(worker(w, point), 'exit'), [status]);
    const next = w.reopen();
    assert.equal(next.events().length, point === 'after' ? 1 : 0);
    if (point === 'after') assert.deepEqual(next.read().state.protocol.agreement, agreed);
    else assert.deepEqual(next.read(), before);
    assert.deepEqual(await next.project(projection), ok);
    assert.equal(next.events().length, 1);
    unpaid(next);
  }
});

test('Adoption races two connections with identical and distinct projections', async t => {
  for (const second of [projection, other]) {
    const w = database(t), inputs = [projection, second];
    const tabs = inputs.map(input => worker(w, 'race', input));
    const exits = tabs.map(tab => once(tab, 'exit'));
    const ready = await Promise.all(tabs.map(tab => once(tab, 'message')));
    const results = tabs.map(tab => once(tab, 'message'));
    for (const tab of tabs) tab.postMessage('continue');
    assert.deepEqual(ready, [['ready'], ['ready']]);
    const answers = (await Promise.all(results)).flat();
    assert.deepEqual(await Promise.all(exits), [[0], [0]]);
    assert.equal(answers.filter(answer => answer.ok).length, second === projection ? 2 : 1);
    for (const [i, answer] of answers.entries()) {
      if (answer.ok) {
        assert.deepEqual(answer.value, w.read().state.protocol.agreement);
        assert.equal(answer.value.terms.price.amount, inputs[i].price.amount);
      } else assert.deepEqual(answer, refused('changed'));
    }
    assert.equal(w.events().length, 1);
    unpaid(w);
  }
});

test('Adoption observes Stop and competing progress while verification is pending', async t => {
  for (const change of ['withdraw', 'stop', 'progress']) {
    const w = database(t), rival = w.reopen(), { id } = w.operation;
    w.state.verify = () => {
      if (change === 'withdraw') rival.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(iso(generatedAt), id);
      else if (change === 'stop') rival.ops.transition(id, 'agreement_pending', 'cancelled');
      else rival.ops.transition(id, 'agreement_pending', 'agreement_pending', { state: { note: 'saved' } });
    };
    assert.deepEqual(await w.project(projection), refused(change === 'progress' ? 'changed' : 'stopped'));
    assert.equal(w.events().length, 0);
    assert.equal(w.read().terms.price, undefined);
  }
});

test('Adoption follows one verified buyer pointer across interruption and exact replay', async t => {
  const w = database(t), { job, value, run } = await terminal(w);
  value.live = false;
  assert.deepEqual(await run(), refused('denied'));
  assert.equal(job.talk.purchase, undefined);
  value.live = true;
  w.state.verify = () => { throw new Error('interrupted'); };
  assert.deepEqual(await run(), refused('proof'));
  assert.deepEqual(job.talk.purchase, { operationId: w.operation.id, jobId, agreementHash: value.agreementHash });
  assert.equal(w.read().terms.price, undefined);
  const next = w.reopen(), result = await run(next);
  assert.deepEqual(result, { ok: true, value: { ...agreed, hash: value.agreementHash } });
  assert.deepEqual(next.read().state.protocol.agreement, result.value);
  value.live = false;
  next.state.time = through + 1;
  assert.deepEqual(await run(next), result);
  delete job.talk.purchase;
  assert.deepEqual(await run(next), refused('changed'));
  assert.equal(job.talk.revision, 2);
  assert.equal(next.events().length, 1);
  unpaid(next);
});

test('Adoption rechecks Stop and both revisions after the pointer swap', async t => {
  for (const change of ['stop', 'lifecycle', 'talk']) {
    const w = database(t), { job, run } = await terminal(w);
    w.state.verify = () => {
      if (change === 'stop') job.stopped = true;
      else job[change].revision++;
    };
    assert.deepEqual(await run(), refused(change === 'stop' ? 'stopped' : 'changed'));
    assert.equal(w.events().length, 0);
    assert.equal(w.read().terms.price, undefined);
  }
  const w = database(t), { job, host, run } = await terminal(w);
  host.swap = () => { job.stopped = true; return false; };
  assert.deepEqual(await run(), refused('stopped'));
  assert.equal(job.talk.purchase, undefined);
  assert.equal(w.events().length, 0);
});

test('Adoption requires the same job and holder renewal before and after the price save', async t => {
  const w = database(t);
  for (const [holder, priced] of [['second', false], ['third', true]]) {
    const next = w.reopen(holder), before = next.read();
    assert.deepEqual(await next.project(projection), refused('paused'));
    assert.deepEqual(next.read(), before);
    assert.match(next.renew()['seller-session'], /Nothing is paid/);
    const binding = approvalBinding(before);
    assert.equal(binding.account, accountId);
    assert.equal(binding['dacs-job'], jobId);
    assert.equal(binding.commitment, purchaseCommitment(before));
    assert.equal(Object.hasOwn(binding, 'amount'), priced);
    assert.equal(Object.hasOwn(binding, 'amount-os'), priced);
    if (priced) assert.equal(binding['amount-os'], '1900000000');
    assert.throws(() => next.renew('go-on', { ...before, termsHash: digest('other') }), { code: 'approval_scope_changed' });
    const changed = structuredClone(before);
    changed.terms.protocol.jobId = otherJob;
    changed.termsHash = contentHash(changed.terms);
    next.replace(changed);
    assert.throws(() => next.renew('go-on'), { code: 'approval_scope_changed' });
    next.replace(before);
    next.renew('go-on');
    assert.equal(snapshot(next.read()).holder, holder);
    assert.equal(snapshot(next.read()).valuesDigest, snapshot(before).valuesDigest);
    assert.deepEqual(next.read().terms, before.terms);
    assert.deepEqual(await next.project(projection), ok);
    assert.equal(next.events().length, 1);
    unpaid(next);
  }
});

test('Committed replay uses the retained agreement without talk permission', async t => {
  const w = database(t), { job, value, host, run } = await terminal(w);
  const original = await run(), priced = w.read();
  assert.equal(original.ok, true);
  job.commitment = { pattern: 'rfq', agreementHash: value.agreementHash, chain: 'local' };
  value.live = false;
  let calls = 0;
  host.talkAllowed = () => { calls++; throw new Error('unexpected permission check'); };
  assert.deepEqual(await run(), original);
  assert.equal(calls, 0);
  delete host.talkAllowed;
  assert.deepEqual(await run(), original);
  w.state.verify = () => { job.commitment.agreementHash = digest('other'); };
  assert.deepEqual(await run(), refused('commitment'));
  assert.deepEqual(w.read(), priced);
  assert.equal(w.events().length, 1);
});

test('Local adoption compares retained price, listing, price limit and each authority end', async t => {
  const w = database(t), { job, run } = await terminal(w);
  const original = structuredClone(job);
  for (const [field, value, code] of [
    ['adopted', { agreementHash, amountOs: '1' }, 'changed'], ['ends', undefined, 'denied'], ['topPrice', '1.89', 'limits'],
    ...Object.keys(job.ends).map(name => ['ends', { ...job.ends, [name]: end - 1 }, 'denied']),
  ]) {
    job[field] = value;
    assert.deepEqual(await run(), refused(code));
    assert.equal(job.talk.purchase, undefined);
    job[field] = original[field];
  }
  const rival = structuredClone(job.authority);
  rival.verifiedListing.listing.terms.deadlineSecAfterCommit++;
  job.authority = rival;
  assert.equal((await run()).ok, false);
  assert.equal(w.events().length, 0);
  assert.equal(job.talk.purchase, undefined);
  job.authority = original.authority;
  assert.equal((await run()).ok, true);
  job.adopted = { agreementHash, amountOs: '1' };
  assert.deepEqual(await run(), refused('changed'));
  assert.equal(w.events().length, 1);
});

test('A refusal at the pointer swap retains the purchase reason', async t => {
  for (const [code, change] of [
    ['stopped', w => w.ops.transition(w.operation.id, 'agreement_pending', 'cancelled')],
    ['late', w => { w.state.time = end; }],
    ['expired', w => { w.state.access = () => { throw Object.assign(new Error(), { code: 'session_key_expired' }); }; }],
    ['paused', w => { w.state.access = () => { throw Object.assign(new Error(), { code: 'approval_renewal_required' }); }; }],
  ]) {
    const w = database(t), { host, job, run } = await terminal(w);
    host.clock = () => { change(w); return generatedAt; };
    assert.deepEqual(await run(), refused(code));
    assert.equal(job.talk.purchase, undefined);
    assert.equal(w.events().length, 0);
  }
});

test('Both locked reads distinguish a terminal talk from a missing job', async t => {
  for (const code of ['late', 'expired', 'missing']) {
    for (const target of [1, 2]) {
      const w = database(t), { host, job, run } = await terminal(w);
      let reads = 0;
      w.state.verify = () => {
        host.read = () => {
          if (++reads !== target) return structuredClone(job);
          if (code === 'missing') return undefined;
          job.talk.terminal = code;
          return structuredClone(job);
        };
      };
      assert.deepEqual(await run(), refused(code));
      assert.equal(w.events().length, 0);
    }
  }
});

test('Projection reads one input snapshot under a working operation lock', async t => {
  const w = database(t);
  const holder = { withOperation: () => ok };
  assert.deepEqual(await w.adoption.project(holder, w.operation, projection), refused('runtime'));
  assert.deepEqual(await w.adoption.project(holder, null, projection), refused('invalid'));
  assert.deepEqual(await w.adoption.adopt({}, null, agreementHash), refused('invalid'));
  assert.equal(w.events().length, 0);
  let reads = 0;
  assert.deepEqual(await w.project({ ...projection, get price() { return ++reads === 1 ? price : other.price; } }), ok);
  assert.equal(reads, 1);
});

test('Projection distinguishes access, approval, endpoint and verification failures', async t => {
  const w = database(t);
  for (const [code, reason] of [['approval_missing', 'missing'], ['approval_unreadable', 'store']]) {
    w.state.closed = { current: false, code };
    assert.deepEqual(await w.project(projection), refused(reason));
  }
  delete w.state.closed;
  w.state.access = () => { throw Object.assign(new Error(), { code: 'buyer_access_closed' }); };
  assert.deepEqual(await w.project(projection), refused('denied'));
  w.state.access = () => false;
  assert.deepEqual(await w.project(projection), refused('runtime'));
  delete w.state.access;
  w.state.endpoint = 'https://other.example.test';
  assert.deepEqual(await w.project(projection), refused('changed'));
  w.state.endpoint = '';
  assert.deepEqual(await w.project(projection), refused('runtime'));
  delete w.state.endpoint;
  w.sellerTransport.declaration.delegation = false;
  assert.deepEqual(await w.project(projection), refused('changed'));
  w.sellerTransport.declaration.delegation = true;
  for (const [error, reason] of [[{ name: 'TimeoutError' }, 'expired'], [{ code: 'ECONNREFUSED' }, 'offline']]) {
    w.state.verify = () => { throw Object.assign(new Error(), error); };
    assert.deepEqual(await w.project(projection), refused(reason));
  }
  assert.equal(w.events().length, 0);
});

test('Projection uses elapsed time and the last saved purchase time', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const w = database(t);
  elapsed = through - generatedAt + 1;
  assert.deepEqual(await w.project(projection), refused('late'));
  assert.equal(w.events().length, 0);
  const next = database(t);
  next.state.time = through + 1;
  next.ops.transition(next.operation.id, 'agreement_pending', 'agreement_pending');
  next.state.time = through;
  assert.deepEqual(await next.project(projection), refused('late'));
  assert.equal(next.events().length, 0);
});

test('The final clock check rolls back both writes and retains the time across restart', async t => {
  const w = database(t), before = w.read();
  w.state.time = through;
  w.state.afterEvent = () => { w.state.time++; };
  assert.deepEqual(await w.project(projection), refused('late'));
  assert.deepEqual(w.read(), before);
  assert.deepEqual(await w.reopen().project(projection), refused('late'));
  assert.equal(w.events().length, 0);
  const back = database(t);
  back.state.time = through;
  back.state.afterEvent = () => { back.state.time--; };
  assert.deepEqual(await back.project(projection), ok);
  assert.equal(back.read().updatedAt, iso(through));
});

test('Committed and paid purchases replay only the saved projection under the current lock', async t => {
  const w = database(t);
  assert.deepEqual(await w.project(projection), ok);
  const { id } = w.operation;
  for (const status of ['awaiting_approval', 'payment_handoff', 'settled_verified']) {
    const row = w.read(), p = row.state.protocol;
    p.stage = 'seller-committed';
    p.commitment = { verifiedAt: iso(generatedAt) };
    if (status !== 'awaiting_approval') w.state.answer = { approvedAt: generatedAt, approvedAmountOs: '1900000000' };
    if (status === 'settled_verified') p.transfer = { txHash: 'observed' };
    w.ops.transition(id, row.status, status, { state: row.state });
    const saved = w.read(), history = w.ops.history(id);
    assert.deepEqual(await w.project(projection), ok);
    assert.deepEqual(await w.project(other), refused('changed'));
    w.state.generation++;
    assert.deepEqual(await w.project(projection), refused('denied'));
    w.state.generation--;
    assert.deepEqual(w.read(), saved);
    assert.deepEqual(w.ops.history(id), history);
  }
  const edited = w.read();
  edited.state.protocol.valuesDigest = digest('other');
  w.replace(edited);
  assert.deepEqual(await w.project(projection), refused('changed'));
});

test('Local committed replay still resolves the final and checks the pointer', async t => {
  const w = database(t), { job, value, host, run } = await terminal(w);
  const result = await run(), row = w.read();
  assert.equal(result.ok, true);
  job.commitment = { pattern: 'rfq', agreementHash: value.agreementHash, chain: 'local' };
  row.state.protocol.commitment = { verifiedAt: iso(generatedAt) };
  row.state.protocol.stage = 'seller-committed';
  w.ops.transition(row.id, row.status, 'awaiting_approval', { state: row.state });
  value.live = false;
  host.talkAllowed = () => { throw new Error('unexpected permission check'); };
  assert.deepEqual(await run(), result);
  host.resolve = () => refused('missing');
  assert.deepEqual(await run(), refused('missing'));
  assert.equal(w.events().length, 1);
});

test('Suspension pauses adoption and an expired session refuses replay before verifying', async t => {
  const w = database(t), row = w.read();
  row.state.protocol.sellerSuspension = { id: 'hold' };
  w.replace(row);
  assert.deepEqual(await w.project(projection), refused('paused'));
  assert.deepEqual(await (await terminal(w)).run(), refused('paused'));
  assert.equal(w.events().length, 0);
  delete row.state.protocol.sellerSuspension;
  w.replace(row);
  assert.deepEqual(await w.project(projection), ok);
  w.state.time = end;
  w.state.verify = () => { throw new Error('unexpected verification'); };
  assert.deepEqual(await w.project(projection), refused('expired'));
  assert.equal(w.events().length, 1);
});

test('A durable buyer pointer can finish only the same adoption through the inclusive cutoff', async t => {
  const w = database(t), tab = worker(w, 'pointer'), exit = once(tab, 'exit');
  assert.deepEqual(await exit, [44]);
  const { DatabaseSync } = await import('node:sqlite');
  const talks = new DatabaseSync(w.file + '.talk', { readOnly: true });
  const talk = JSON.parse(talks.prepare('SELECT body FROM talk WHERE job = ?').get(jobId).body);
  talks.close();
  const next = w.reopen(), local = await terminal(next);
  assert.deepEqual(talk.purchase, { operationId: w.operation.id, jobId, agreementHash: local.value.agreementHash });
  assert.equal(next.read().terms.price, undefined);
  assert.equal(next.events().length, 0);
  local.job.talk = talk;
  next.state.time = through;
  local.host.swap = () => assert.fail('the saved pointer must not be written again');
  const expected = { ok: true, value: { ...agreed, hash: local.value.agreementHash } };
  assert.deepEqual(await local.run(), expected);
  assert.deepEqual(next.read().terms.price, expected.value.terms.price);
  assert.deepEqual(await local.run(), expected);
  assert.equal(next.events().length, 1);
  assert.equal(local.job.talk.revision, 2);
  assert.equal(next.state.walletCalls, 0);
  unpaid(next);

  const row = next.read();
  local.job.commitment = { pattern: 'rfq', agreementHash: local.value.agreementHash, chain: 'local' };
  row.state.protocol.commitment = { verifiedAt: iso(through) };
  row.state.protocol.stage = 'seller-committed';
  next.ops.transition(row.id, row.status, 'awaiting_approval', { state: row.state });
  local.value.live = false;
  const committed = next.read();
  assert.deepEqual(await local.run(), expected);
  assert.deepEqual(next.read(), committed);
  assert.equal(next.events().length, 1);
  assert.equal(next.state.walletCalls, 0);
});

test('Local adoption refuses a first or interrupted price save after the cutoff', async t => {
  for (const pointed of [false, true]) {
    const w = database(t), { job, value, run } = await terminal(w);
    if (pointed) job.talk.purchase = { operationId: w.operation.id, jobId, agreementHash: value.agreementHash };
    w.state.time = through + 1;
    assert.deepEqual(await run(), refused('late'));
    assert.equal(Boolean(job.talk.purchase), pointed);
    assert.equal(w.events().length, 0);
    assert.equal(w.read().terms.price, undefined);
  }
});

test('Only the page projection applies the handoff clock skew limit', async t => {
  const w = database(t, { time: start });
  const { job, run } = await terminal(w);
  w.state.time = generatedAt - 30_001;
  job.queuedAt = job.talk.closedAt = w.state.time;
  assert.equal((await run()).ok, true);
  assert.equal(w.events().length, 1);
});

test('Projection accepts the first strict deadline and checks preparation independently', async t => {
  const w = database(t);
  assert.equal((await w.project({ ...projection, deadline: end + 1 })).ok, true);
  const longer = database(t, { duration: 7500 });
  assert.deepEqual(await longer.project({ ...projection, deadline: start + 7_500_000 - 1 }), refused('agreement'));
  assert.equal(longer.events().length, 0);
  assert.equal((await longer.project({ ...projection, deadline: start + 7_500_000 })).ok, true);
});

test('Projection derives both inclusive integer price bounds from the saved range', async t => {
  for (const [amount, amountOs] of [['0.000000001', '1'], ['9007199.254740991', '9007199254740991']]) {
    const w = database(t, { amount });
    const result = await w.project({ ...projection, price: { ...price, amount } });
    assert.equal(result.ok, true);
    assert.deepEqual(w.read().terms.price, { amount, currency: 'DEM', amountOs });
  }
});

test('Exact replay requires a single matching end and adoption event', async t => {
  for (const type of ['purchase_talk_end', 'protocol_agreement_adopted']) {
    for (const extra of [true, false]) {
      const w = database(t), { id } = w.operation;
      assert.deepEqual(await w.project(projection), ok);
      const before = w.read(), event = w.ops.history(id).find(e => e.type === type);
      if (extra) w.ops.record(id, type, event.data);
      else w.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND type = ?').run(id, type);
      assert.deepEqual(await w.project(projection), refused('changed'));
      assert.deepEqual(w.read(), before);
    }
  }
});

test('An ended holder transfers with the price save and an exact replay stays read only', async t => {
  for (const local of [false, true]) {
    const w = database(t), before = w.read(), previous = snapshot(before);
    const buyer = local && await terminal(w);
    const save = connection => local ? buyer.run(connection) : connection.project(projection);
    const next = w.reopen('next');
    next.state.previous = 'ended';
    const result = await save(next);
    assert.equal(result.ok, true);
    const priced = next.read(), current = snapshot(priced);
    assert.equal(current.holder, 'next');
    assert.notEqual(current.bindingDigest, previous.bindingDigest);
    assert.deepEqual(current, { ...previous, holder: 'next', bindingDigest: current.bindingDigest });
    assert.equal(next.events().length, 1);
    unpaid(next);
    const again = w.reopen('later'), history = again.ops.history(before.id);
    again.state.previous = 'ended';
    assert.deepEqual(await save(again), result);
    assert.deepEqual(again.read(), priced);
    assert.deepEqual(again.ops.history(before.id), history);
  }
});

test('A late price save also rolls back the holder change', async t => {
  const w = database(t), next = w.reopen('next'), before = w.read();
  next.state.previous = 'ended';
  next.state.afterEvent = () => { next.state.time = through + 1; };
  assert.deepEqual(await next.project(projection), refused('late'));
  assert.deepEqual(w.read(), before);
  assert.equal(w.events().length, 0);
});

test('Both approval reader methods are required before the pointer or price save', async t => {
  for (const method of ['read', 'readBeginState']) {
    const w = database(t), local = await terminal(w);
    delete w.approval[method];
    assert.deepEqual(await w.project(projection), refused('runtime'));
    assert.deepEqual(await local.run(), refused('runtime'));
    assert.equal(local.job.talk.purchase, undefined);
    assert.equal(w.events().length, 0);
  }
});

test('Unpriced projection and adoption at or after session end return late and keep the clock across restart', async t => {
  const clocks = w => w.ops.history(w.operation.id).filter(e => e.type === 'purchase_clock');
  const w = database(t);
  let verified = 0;
  w.state.time = end;
  w.state.verify = scope => {
    verified++;
    if (scope.time >= end) throw Object.assign(new Error(), { code: 'peer_delegation_expired' });
  };
  assert.deepEqual(await w.project(projection), refused('late'));
  assert.equal(verified, 0);
  assert.equal(clocks(w).length, 1);
  assert.equal(clocks(w)[0].data.lastClock, end);
  assert.deepEqual(await w.project(projection), refused('late'));
  assert.equal(clocks(w).length, 1);
  const rolled = w.reopen();
  rolled.state.time = through;
  assert.deepEqual(await rolled.project(projection), refused('late'));
  assert.equal(clocks(rolled).length, 1);
  assert.equal(rolled.read().terms.price, undefined);
  assert.equal(rolled.events().length, 0);

  const local = database(t), { job, run } = await terminal(local);
  local.state.time = end;
  assert.deepEqual(await run(), refused('late'));
  assert.equal(job.talk.purchase, undefined);
  assert.equal(clocks(local).length, 1);
  assert.equal(clocks(local)[0].data.lastClock, end);
  const localRolled = local.reopen();
  localRolled.state.time = through;
  assert.deepEqual(await run(localRolled), refused('late'));
  assert.deepEqual(await localRolled.project(projection), refused('late'));
  assert.equal(localRolled.read().terms.price, undefined);
  assert.equal(localRolled.events().length, 0);

  const swapped = database(t), swapCase = await terminal(swapped);
  swapCase.host.clock = () => { swapped.state.time = end; return generatedAt; };
  assert.deepEqual(await swapCase.run(), refused('late'));
  assert.equal(swapCase.job.talk.purchase, undefined);
  assert.equal(clocks(swapped).length, 1);
  assert.equal(clocks(swapped)[0].data.lastClock, end);
  const swapRolled = swapped.reopen();
  swapRolled.state.time = through;
  assert.deepEqual(await swapRolled.project(projection), refused('late'));
  assert.equal(swapRolled.events().length, 0);
});

test('Unpriced projection persists the clock if verification fails or returns after the cutoff', async t => {
  const clocks = w => w.ops.history(w.operation.id).filter(e => e.type === 'purchase_clock');
  for (const mode of ['timeout-past-b', 'timeout-at-end', 'return-at-end']) {
    const w = database(t), at = mode === 'timeout-past-b' ? through + 1 : end;
    w.state.time = through;
    w.state.verify = () => {
      w.state.time = at;
      if (mode !== 'return-at-end') throw Object.assign(new Error(), { name: 'TimeoutError' });
    };
    assert.deepEqual(await w.project(projection), refused('late'));
    assert.equal(clocks(w).length, 1);
    assert.equal(clocks(w)[0].data.lastClock, at);
    const rolled = w.reopen();
    rolled.state.time = through;
    assert.deepEqual(await rolled.project(projection), refused('late'));
    assert.equal(rolled.read().terms.price, undefined);
    assert.equal(rolled.events().length, 0);
  }
});

test('Local adoption requires host.withJob to run its callback and return its result', async t => {
  const w = database(t), { value, host, run } = await terminal(w);
  host.withJob = () => ({ ok: true, value });
  assert.deepEqual(await run(), refused('runtime'));
  assert.equal(w.read().terms.price, undefined);
  assert.equal(w.events().length, 0);
});

test('Unpriced projection passes the checked time into the approval check', async t => {
  const clocks = w => w.ops.history(w.operation.id).filter(e => e.type === 'purchase_clock');
  const w = database(t);
  const originalRead = w.approval.read.bind(w.approval);
  w.state.time = through;
  w.approval.read = () => {
    w.state.time = end;
    return originalRead();
  };
  assert.deepEqual(await w.project(projection), refused('late'));
  assert.equal(clocks(w).length, 1);
  assert.equal(clocks(w)[0].data.lastClock, end);
  const rolled = w.reopen();
  rolled.state.time = through;
  assert.deepEqual(await rolled.project(projection), refused('late'));
  assert.equal(rolled.read().terms.price, undefined);
  assert.equal(rolled.events().length, 0);
});

test('Exact replay expires and keeps the clock when a slow call crosses session end', async t => {
  const clocks = w => w.ops.history(w.operation.id).filter(e => e.type === 'purchase_clock');
  for (const mode of ['approval-return', 'current-true', 'verify-throw', 'adopt-approval-return']) {
    const w = database(t);
    assert.deepEqual(await w.project(projection), ok);
    const beforeClocks = clocks(w).length;
    const local = mode === 'adopt-approval-return' ? await terminal(w) : null;
    if (local) {
      local.job.talk.purchase = { operationId: w.operation.id, jobId, agreementHash };
      local.job.adopted = { agreementHash, amountOs: agreed.terms.price.amountOs };
    }
    const originalRead = w.approval.read.bind(w.approval);
    w.state.time = end - 1;
    let result;
    if (mode === 'approval-return' || mode === 'adopt-approval-return') {
      w.approval.read = () => {
        w.state.time = end;
        return originalRead();
      };
      result = local ? await local.run() : await w.project(projection);
    } else if (mode === 'verify-throw') {
      w.state.verify = () => {
        w.state.time = end;
        throw new Error('proof');
      };
      result = await w.project(projection);
    } else {
      const page = { withOperation: (owner, purchase, run) => run(() => {
        w.state.time = end;
        return true;
      }) };
      result = await w.adoption.project(page, w.operation, projection);
    }
    assert.deepEqual(result, refused('expired'), mode);
    assert.equal(clocks(w).length, beforeClocks + 1, mode);
    assert.equal(clocks(w).at(-1).data.lastClock, end, mode);
    const rolled = w.reopen();
    rolled.state.time = end - 1;
    assert.deepEqual(await rolled.project(projection), refused('expired'), mode);
    if (local) {
      const rolledLocal = await terminal(rolled);
      rolledLocal.job.talk.purchase = { operationId: w.operation.id, jobId, agreementHash };
      rolledLocal.job.adopted = { agreementHash, amountOs: agreed.terms.price.amountOs };
      assert.deepEqual(await rolledLocal.run(), refused('expired'), mode);
    }
    assert.equal(clocks(rolled).length, beforeClocks + 1, mode);
    assert.equal(rolled.events().length, 1, mode);
  }
});

test('Unpriced checks and recheck persist the clock when they cross the cutoff', async t => {
  const clocks = w => w.ops.history(w.operation.id).filter(e => e.type === 'purchase_clock');
  const timeout = () => Object.assign(new Error(), { name: 'TimeoutError' });
  const expired = () => Object.assign(new Error(), { code: 'session_key_expired' });
  const withdrawn = () => Object.assign(new Error(), { code: 'approval_withdrawn' });
  for (const [mode, at] of [
    ['project-approval-timeout', through + 1],
    ['project-approval-expired', end],
    ['project-approval-withdrawn', through + 1],
    ['project-access-expired', through + 1],
    ['project-current-false', through + 1],
    ['project-current-throw', through + 1],
    ['adopt-precheck-timeout', through + 1],
    ['adopt-swap-timeout', through + 1],
    ['adopt-swap-return', through + 1],
    ['adopt-recheck-throw', through + 1],
    ['adopt-clock-past-b', through + 1],
  ]) {
    const w = database(t), local = mode.startsWith('adopt-') ? await terminal(w) : null;
    const originalRead = w.approval.read.bind(w.approval);
    w.state.time = through;
    let swapCalls = 0;
    if (local) {
      const originalSwap = local.host.swap.bind(local.host);
      local.host.swap = (...args) => { swapCalls++; return originalSwap(...args); };
    }
    let result;
    if (mode === 'project-approval-timeout') {
      w.approval.read = () => { w.state.time = at; throw timeout(); };
      result = await w.project(projection);
    } else if (mode === 'project-approval-expired') {
      w.approval.read = () => { w.state.time = at; throw expired(); };
      result = await w.project(projection);
    } else if (mode === 'project-approval-withdrawn') {
      w.approval.read = () => { w.state.time = at; throw withdrawn(); };
      result = await w.project(projection);
    } else if (mode === 'project-access-expired') {
      w.state.access = () => { w.state.time = at; throw expired(); };
      result = await w.project(projection);
    } else if (mode === 'project-current-false' || mode === 'project-current-throw') {
      const page = { withOperation: (owner, purchase, run) => run(() => {
        w.state.time = at;
        if (mode === 'project-current-throw') throw new Error('boom');
        return false;
      }) };
      result = await w.adoption.project(page, w.operation, projection);
    } else if (mode === 'adopt-precheck-timeout') {
      w.approval.read = () => { w.state.time = at; throw timeout(); };
      result = await local.run();
    } else if (mode === 'adopt-swap-timeout' || mode === 'adopt-swap-return') {
      let reads = 0;
      w.approval.read = () => {
        if (++reads === 2) {
          w.state.time = at;
          if (mode === 'adopt-swap-timeout') throw timeout();
        }
        return originalRead();
      };
      result = await local.run();
    } else if (mode === 'adopt-recheck-throw') {
      const originalHostRead = local.host.read.bind(local.host);
      let reads = 0;
      local.host.read = id => {
        if (++reads === 3) {
          w.state.time = at;
          throw timeout();
        }
        return originalHostRead(id);
      };
      result = await local.run();
    } else {
      local.host.clock = () => at;
      result = await local.run();
    }
    assert.deepEqual(result, refused('late'), mode);
    if (local && mode !== 'adopt-recheck-throw') assert.equal(swapCalls, 0, mode);
    assert.equal(clocks(w).length, 1, mode);
    assert.equal(clocks(w)[0].data.lastClock, at, mode);
    const rolled = w.reopen();
    rolled.state.time = through;
    assert.deepEqual(await rolled.project(projection), refused('late'), mode);
    assert.equal(rolled.read().terms.price, undefined, mode);
    assert.equal(rolled.events().length, 0, mode);
  }
});

test('Recheck persists a clock reading past the cutoff or session end when the following read fails', async t => {
  const clocks = w => w.ops.history(w.operation.id).filter(e => e.type === 'purchase_clock');
  const timeout = () => Object.assign(new Error(), { name: 'TimeoutError' });
  for (const [mode, replay, readMode] of [
    ['unpriced-read-throw', false, 'throw'],
    ['unpriced-read-stopped', false, 'stopped'],
    ['replay-read-throw', true, 'throw'],
  ]) {
    const w = database(t), local = await terminal(w);
    if (replay) assert.equal((await local.run()).ok, true, mode);
    const beforeClocks = clocks(w).length;
    const base = replay ? end - 1 : through;
    const past = replay ? end : through + 1;
    const expectedProjection = replay ? { ...projection, agreementHash: local.value.agreementHash } : projection;
    w.state.time = base;
    let clockCalls = 0;
    local.host.clock = () => ++clockCalls === 1 ? base : past;
    const originalRead = local.host.read.bind(local.host);
    let readCalls = 0;
    local.host.read = id => {
      if (++readCalls === 4) {
        if (readMode === 'throw') throw timeout();
        const stopped = originalRead(id);
        stopped.stopped = true;
        return stopped;
      }
      return originalRead(id);
    };
    const expected = replay ? 'expired' : 'late';
    assert.deepEqual(await local.run(), refused(expected), mode);
    assert.equal(clockCalls, 2, mode);
    assert.equal(readCalls, 4, mode);
    assert.equal(clocks(w).length, beforeClocks + 1, mode);
    assert.equal(clocks(w).at(-1).data.lastClock, past, mode);
    const rolled = w.reopen();
    rolled.state.time = base;
    assert.deepEqual(await rolled.project(expectedProjection), refused(expected), mode);
    if (replay) {
      local.host.clock = () => rolled.state.time;
      local.host.read = originalRead;
      assert.deepEqual(await local.run(rolled), refused(expected), mode);
      assert.equal(rolled.events().length, 1, mode);
    } else {
      assert.equal(rolled.read().terms.price, undefined, mode);
      assert.equal(rolled.events().length, 0, mode);
    }
  }
});

test('Failed purchaseDeal calls return late or expired after crossing the cutoff or session end', async t => {
  const clocks = w => w.ops.history(w.operation.id).filter(e => e.type === 'purchase_clock');
  const timeout = () => Object.assign(new Error(), { name: 'TimeoutError' });
  for (const [mode, replay] of [
    ['unpriced-clock-throw', false],
    ['unpriced-read-throw', false],
    ['unpriced-swap-throw', false],
    ['replay-clock-throw', true],
  ]) {
    const w = database(t), local = await terminal(w);
    if (replay) assert.equal((await local.run()).ok, true, mode);
    const beforeClocks = clocks(w).length;
    const base = replay ? end - 1 : through;
    const past = replay ? end : through + 1;
    const expectedProjection = replay ? { ...projection, agreementHash: local.value.agreementHash } : projection;
    w.state.time = base;
    if (mode.endsWith('clock-throw')) {
      local.host.clock = () => { w.state.time = past; throw timeout(); };
    } else if (mode === 'unpriced-read-throw') {
      const originalRead = local.host.read.bind(local.host);
      let readCalls = 0;
      local.host.read = id => {
        if (++readCalls === 2) { w.state.time = past; throw timeout(); }
        return originalRead(id);
      };
    } else {
      local.host.swap = () => { w.state.time = past; throw new Error('swap'); };
    }
    const expected = replay ? 'expired' : 'late';
    assert.deepEqual(await local.run(), refused(expected), mode);
    assert.equal(clocks(w).length, beforeClocks + 1, mode);
    assert.equal(clocks(w).at(-1).data.lastClock, past, mode);
    const rolled = w.reopen();
    rolled.state.time = base;
    assert.deepEqual(await rolled.project(expectedProjection), refused(expected), mode);
  }
});
