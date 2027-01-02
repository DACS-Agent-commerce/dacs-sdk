import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { negotiation, usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks({ relay: true });
const { installStatusReadSpy, snapshotTree, writesWith } = await import('./helpers/status-read-spy.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const rules = await import('../src/dacs/negotiation-rules.mjs');
const { initial, jobId, lifecycleRecord, opened, saved: transferred } = await import('./helpers/negotiation-store.mjs');

// Register before loading the CLI and store, which both import the guard transitively.
await import('./helpers/kit-guard-fixture.mjs');
const { main } = await import('../src/cli/main.mjs');
const { SELLER_CONFIG_FORMAT, SELLER_KEY_FILE } = await import('../src/cli/config.mjs');
const { createTalkStore, readTalkSnapshot } = await import('../src/dacs/negotiation/store.mjs');
const { parseTalkAction, pendingTalkAction, publishTalkAction } = await import('../src/cli/talk-requests.mjs');
const { review } = await import('../src/dacs/negotiation/decisions.mjs');
const { offerReview } = await import('../src/dacs/negotiation/policy.mjs');
const { question, talkView } = await import('../src/dacs/negotiation/view.mjs');
const { reviews } = await import('./helpers/negotiation-reviews.mjs');
const { REPORT_DIRECTORY_MAX_ENTRIES, STATUS_ROW_LIMIT } = await import('../src/cli/report-limits.mjs');

const cliTalks = new URL('../src/cli/talk-approvals.mjs', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === cliTalks.href && specifier === '../dacs/negotiation/store.mjs') {
      return next(new URL('./helpers/negotiation-reviews.mjs', import.meta.url).href, context);
    }
    return next(specifier, context);
  },
});
// The command loads its CLI modules lazily. Keep the fixture scoped to that
// caller without requiring the optional CLI at recovery test discovery.
test.after(() => hooks.deregister());

const { rules: example } = JSON.parse(readFileSync(new URL('./fixtures/negotiation/examples.json', import.meta.url)));
const now = initial().lastClock;
const price = amount => ({ amount, currency: 'DEM' });
const decisionId = randomUUID();

async function offered() {
  const talk = initial();
  const record = structuredClone(await lifecycleRecord());
  const { session, channelId } = record;
  const sender = talk.binding.buyer;
  const value = price(example.offer);
  const fields = { canonicalChannelMessageVersion: '1', channelId, sequence: 1, sender, sentAt: now,
    type: 'offer', body: { rfqBodyVersion: '1', price: value } };
  const messageHash = sha256Hex(canonicalize(fields));
  const signature = { signer: sender, value: 'sample-proof' };
  const message = Buffer.from(JSON.stringify({ ...fields, signature })).toString('base64url');
  record.transcript.push({ sequence: 1, messageHash, message });
  Object.assign(session, { lastSequence: 1, lastMessageHash: messageHash, turnCount: 1, expectedSender: talk.binding.seller,
    standingProposal: { rfqProposalVersion: '1', price: value, sequence: 1, proposer: sender } });
  talk.reviewTarget = { ...offerReview(rules, record, talk.settings), revision: talk.revision, lifecycleRevision: record.revision,
    decisionId, expiresAt: now + session.timeoutMs, settingsRevision: talk.settingsRevision };
  return { talk, record };
}

test('Offer review binds the two revisions, settings, target and inclusive deadline', async () => {
  const { talk, record } = await offered();
  const target = talk.reviewTarget;
  const view = talkView(talk, record, null, now);
  assert.equal(view.decisionId, decisionId);
  assert.equal(view.turnsLeft, 3);
  assert.equal(view.buyerPrice, example.offer);
  assert.equal(view.sellerPrice, null);
  assert.deepEqual(view.range, example.range);
  assert.equal(view.detail, 'Offer 8 DEM for Quote is waiting for your answer.');
  assert.equal(question(talk, record, target.expiresAt)?.decisionId, decisionId);
  assert.equal(question(talk, record, target.expiresAt + 1), null);
  assert.equal(question(talk, record, now - 1), null);
  for (const patch of [{ revision: 1 }, { lifecycleRevision: null }, { settingsRevision: 'next' }, { approved: true }, { expiresAt: talk.B + 1 },
    { sequence: 2 }, { hash: 'another' }, { input: {} }]) {
    assert.equal(question({ ...talk, reviewTarget: { ...target, ...patch } }, record, now), null);
  }
  for (const patch of [{ stopped: true }, { purchase: {} }, { terminalCause: 'late' }, { paused: true },
    { signatureSlots: { abort: {} } }, { signatureSlots: { agreement: {} } }]) {
    assert.equal(question({ ...talk, ...patch }, record, now), null);
  }
  assert.equal(question(talk, { ...record, session: { ...record.session, expectedSender: talk.binding.buyer } }, now), null);
  assert.equal(question(talk, { ...record, agreement: {} }, now), null);
  assert.equal(question(talk, { ...record, draft: {} }, now), null);
  assert.equal(question(talk, { ...record, outbox: [{ state: 'pending' }] }, now), null);
});

test('A question outlives clock saves of the talk. An automatic or approved answer does not', async () => {
  const { talk, record } = await offered();
  const shown = question(talk, record, now), later = { ...talk, revision: 7, lastClock: now + 5 };
  assert.deepEqual(question(later, record, now + 5), shown);
  assert.equal(talkView(later, record, null, now + 5).decisionId, decisionId);
  for (const patch of [{ revision: 8 }, { approved: true }, { code: undefined, answer: { action: 'accept' } }, { hash: 'another' }]) {
    assert.equal(question({ ...later, reviewTarget: { ...talk.reviewTarget, ...patch } }, record, now + 5), null);
  }
  assert.equal(question(later, { ...record, revision: 1 }, now + 5), null);
});

test('A saved talk timeout expires the review without a lifecycle failure', async () => {
  const { talk, record } = await offered();
  talk.terminalCause = 'timeout';
  const view = talkView(talk, record, null, now);
  assert.equal(view.state, 'expired');
  assert.equal(view.sentence, 'Time ran out.');
  assert.equal(view.next, null);
  talk.terminalCause = 'late';
  assert.equal(talkView(talk, record, null, now).sentence, 'Too little time was left to finish the purchase.');
});

test('The saved end takes priority over a crossing timeout', async () => {
  const { talk, record } = await offered();
  record.failure = { class: 'timeout' };
  assert.equal(talkView(talk, record, null, now).state, 'expired');
  for (const [terminalCause, state, sentence] of [
    ['channel-failure', 'stopped', 'The talk stopped.'], ['aborted', 'stopped', 'The talk stopped.'],
    ['max-turns', 'max-turns', 'No turns remain.'], ['rejected', 'declined', 'The price was declined.'],
  ]) {
    const view = talkView({ ...talk, terminalCause }, record, null, now);
    assert.deepEqual([view.state, view.sentence, view.next], [state, sentence, null]);
  }
});

test('An offer without usable input shows the local explanation without a decision', async () => {
  const { talk, record } = await offered();
  record.session.standingProposal = null;
  for (const reviewTarget of [talk.reviewTarget, null]) {
    const view = talkView({ ...talk, reviewTarget }, record, null, now);
    assert.equal(view.detail, rules.SELLER_SENTENCES.ask_input.replace('[item]', 'Quote'));
    assert.equal(view.state, 'review');
    assert.equal(view.decisionId, null);
  }
  record.authority.verifiedListing.listing.offering.title = null;
  assert.equal(talkView(talk, record, null, now).detail, rules.SELLER_SENTENCES.ask_input.replace('[item]', ''));
});

test('Automatic answers are shown only for the current live offer', async () => {
  const { talk, record } = await offered();
  talk.settings = { answerMode: 'rules', lowestPrice: '7', aimPrice: '8' };
  Object.assign(talk.reviewTarget, offerReview(rules, record, talk.settings));
  const view = () => talkView(talk, record, null, now);
  assert.equal(view().source, 'rules');
  assert.match(view().detail, /Accepted by your rules/);
  const hidden = ({ source, answer, amount, expiresAt, detail, decisionId }) =>
    assert.deepEqual([source, answer, amount, expiresAt, detail, decisionId], Array(6).fill(null));
  hidden(talkView(talk, record, stop, now));
  hidden(talkView({ ...talk, revision: 1 }, record, null, now));
  hidden(talkView({ ...talk, terminalCause: 'aborted' }, record, null, now));
  delete talk.reviewTarget.input;
  hidden(view());
});

async function proposed() {
  const { talk, record } = await offered();
  const { session } = record;
  const messageHash = 'accept-id';
  const agreementHash = 'a'.repeat(64);
  const packetId = 'proposal';
  const terms = { price: price(example.counter), deadline: now + 21600000,
    rail: { railId: 'demos-native:DEM', railVersion: 1 }, deliverable: { hash: 'content', deliverableType: 'attested-payload' },
    payoutBindings: [{ phaseIndex: 2, railId: 'demos-native:DEM', payeeAddress: 'shop' }] };
  const draft = { jobId, generatedAt: now, payeeBoundAgreementVersion: '1', listingRef: session.listingPin,
    parties: [session.buyer, session.seller], derivedFromPattern: 'rfq', terms,
    derivedFromChannel: { subnet: record.channelId, lastMessageHash: messageHash } };
  const plan = { draft, agreementHash, signedBytes: 'sample-proof' };
  const message = { sender: talk.binding.seller, type: 'counter', body: { price: terms.price } };
  record.transcript.push({ sequence: 2, message: Buffer.from(JSON.stringify(message)).toString('base64url') });
  Object.assign(session, { status: 'accepted', turnCount: 2, agreed: { sequence: 3, messageHash, ...terms.price } });
  record.agreementProposal = { packet: { packetId, plan }, arrivedAt: now };
  talk.reviewTarget = { revision: 0, lifecycleRevision: 0, settingsRevision: talk.settingsRevision, expiresAt: talk.B,
    sequence: 3, hash: messageHash, decisionId, packetId, source: 'person', approval: { agreementHash, generatedAt: now } };
  return { talk, record, plan, terms, agreementHash };
}

test('Agreement review shows the exact proposal and preserves closure and payment priority', async t => {
  const { talk, record, plan, terms, agreementHash } = await proposed();
  const view = () => talkView(talk, record, null, now);
  assert.equal(view().state, 'review');
  assert.equal(question(talk, { ...record, agreement: { plan } }, now), null);
  assert.equal(question({ ...talk, signatureSlots: { agreement: {} } }, record, now), null);
  const declined = await directory(t);
  assert.deepEqual(await publishTalkAction(declined, talk, record, decline, () => now), { ok: true });
  assert.deepEqual(await pendingTalkAction(declined, talk, record, now), decline);
  assert.equal(view().agreement.agreementHash, agreementHash);
  assert.deepEqual(view().agreement.terms, terms);
  assert.equal(view().sellerPrice, example.counter);
  assert.equal(view().agreedPrice, example.counter);
  assert.doesNotMatch(JSON.stringify(view()), /sample-proof|signatures|identityBundle/);
  const dir = await directory(t);
  const approve = hash => publishTalkAction(dir, talk, record, parseTalkAction([decisionId, 'approveAgreement', hash]), () => now);
  assert.deepEqual(await approve('b'.repeat(64)), changed);
  assert.deepEqual(await approve(agreementHash), { ok: true });
  assert.equal((await pendingTalkAction(dir, talk, record, now)).agreementHash, agreementHash);
  talk.reviewTarget.approval.generatedAt++;
  assert.equal(view().decisionId, null);
  record.agreement = { plan, finalized: { signatures: ['sample-proof', 'second'] } };
  assert.equal(view().state, 'held');
  talk.heldAbort = true;
  record.failure = { class: 'timeout' };
  assert.equal(view().state, 'stopped');
  talk.closedAt = now;
  assert.equal(view().sentence, 'Both signed. Nothing is paid.');
  const stopped = talkView(talk, record, stop, now);
  assert.deepEqual([stopped.state, stopped.next, stopped.source, stopped.expiresAt], ['complete', null, null, null]);
  talk.purchase = { jobId, operationId: jobId, agreementHash };
  assert.equal(view().state, 'complete');
  assert.equal(view().sentence, 'Both signed.');
  for (const state of ['paid', 'delivered']) {
    talk.purchase.state = state;
    assert.equal(view().state, state);
    assert.equal(view().next, null);
  }
});

const accept = parseTalkAction([decisionId, 'accept']);
const decline = parseTalkAction([decisionId, 'decline']);
const stop = parseTalkAction([jobId, 'stop']);
const changed = { ok: false, code: 'changed' };

async function directory(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'TEST-requests-')));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  return root;
}

test('Talk operands distinguish amounts, reasons, hashes and job stops', () => {
  assert.deepEqual(decline, { kind: 'decline', decisionId, reason: 'unspecified' });
  assert.deepEqual(accept, { kind: 'answer', decisionId, answer: { action: 'accept' } });
  assert.equal(parseTalkAction([decisionId, 'counter', example.counter]).answer.amount, example.counter);
  assert.equal(parseTalkAction([decisionId, 'approveAgreement', 'c'.repeat(64)]).agreementHash, 'c'.repeat(64));
  for (const value of ['0.000000001', '999999999999999999.999999999']) {
    assert.equal(parseTalkAction([decisionId, 'counter', value]).answer.amount, value);
  }
  for (const reason of rules.REJECT_REASONS) assert.equal(parseTalkAction([decisionId, 'decline', reason]).reason, reason);
  for (const args of [[jobId, 'accept'], [decisionId, 'stop'], [jobId, 'stop', 'again'], [decisionId, 'accept', '8'],
    [decisionId, 'approveAgreement', 'other'], [decisionId, 'decline', 'other'], [decisionId, 'counter'],
    [decisionId, 'decline', undefined],
    ...['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)].map(value => [decisionId, 'approveAgreement', value]),
    ...['0', '8.0', '8.50', '-1', '+1', '1.', '.5', '01', '1e2', '1.0000000001', '1234567890123456789'].map(amount => [decisionId, 'counter', amount])]) {
    assert.throws(() => parseTalkAction(args), { code: 'cli_usage' });
  }
});

test('Exclusive decisions replay by exact action and a job Stop wins every scan', async t => {
  const dir = await directory(t);
  const { talk, record } = await offered();
  const publish = action => publishTalkAction(dir, talk, record, action, () => now);
  const results = await Promise.all([publish(accept), publish(decline)]);
  const winner = results[0].ok ? accept : decline;
  const loser = winner === accept ? decline : accept;
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.deepEqual(await publish(loser), changed);
  assert.deepEqual(await publish(winner), { ok: true });
  const path = join(dir, 'decisions', decisionId + '.json');
  assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
  const saved = JSON.parse(await fs.readFile(path, 'utf8'));
  assert.deepEqual(saved, { target: question(talk, record, now), action: winner });
  const scan = () => pendingTalkAction(dir, structuredClone(talk), structuredClone(record), now);
  assert.deepEqual(await scan(), winner);
  assert.equal(talkView(talk, record, winner, now).state, 'waiting');
  await fs.writeFile(path, canonicalize({ ...saved, target: { ...saved.target, hash: 'another' } }));
  await assert.rejects(scan, /changed/);
  await fs.writeFile(path, canonicalize(saved));
  assert.deepEqual(await publish(stop), { ok: true });
  assert.deepEqual(await scan(), stop);
  talk.revision++;
  assert.deepEqual(await publish(winner), changed);
  talk.consumed = [{ action: winner, result: { ok: true } }];
  assert.deepEqual(await publish(winner), { ok: true });
  assert.deepEqual(await publish(loser), changed);
  assert.deepEqual(await publish(stop), { ok: true });
  assert.deepEqual(await scan(), stop);
  await fs.chmod(join(dir, 'stop.json'), 0o644);
  await assert.rejects(scan, /store/);
});

test('A saved decision contains exactly its bound target and a valid action', async t => {
  const dir = await directory(t);
  const { talk, record } = await offered();
  const publish = () => publishTalkAction(dir, talk, record, accept, () => now);
  assert.deepEqual(await publish(), { ok: true });
  const path = join(dir, 'decisions', decisionId + '.json');
  const saved = { target: question(talk, record, now), action: accept };
  for (const invalid of [{ ...saved, extra: true }, { target: saved.target }, ...[null, [], {}, { ...accept, answer: {} }]
    .map(action => ({ ...saved, action }))]) {
    await fs.writeFile(path, canonicalize(invalid));
    await assert.rejects(pendingTalkAction(dir, talk, record, now), /store/);
    assert.deepEqual(await publish(), { ok: false, code: 'store' });
  }
});

test('Stop takes priority over a fresh decision and a damaged Stop holds the job', async t => {
  const dir = await directory(t);
  const { talk, record } = await offered();
  const publish = action => publishTalkAction(dir, talk, record, action, () => now);
  assert.deepEqual(await publish(stop), { ok: true });
  assert.deepEqual(await publish(accept), changed);
  await assert.rejects(fs.stat(join(dir, 'decisions', decisionId + '.json')), { code: 'ENOENT' });
  const path = join(dir, 'stop.json');
  await fs.writeFile(path, canonicalize({ ...stop, jobId: 'other' }));
  for (const action of [stop, accept]) assert.deepEqual(await publish(action), { ok: false, code: 'store' });
  await assert.rejects(pendingTalkAction(dir, talk, record, now), /store/);
});

test('Interrupted decision and Stop publication recover only the linked request', async t => {
  for (const action of [accept, stop]) {
    for (const cut of ['before', 'linked', 'synced']) {
      const dir = await directory(t);
      const { talk, record } = await offered();
      const write = () => publishTalkAction(dir, structuredClone(talk), structuredClone(record), action, () => now);
      const name = action === stop ? 'stop.json' : decisionId + '.json';
      const link = fs.link;
      let reached = false;
      const hook = t.mock.method(fs, 'link', async (from, to) => {
        if (basename(to) !== name) return link(from, to);
        reached = true;
        if (cut !== 'before') await link(from, to);
        if (cut !== 'synced') throw new Error('interrupted');
      });
      syncBuiltinESMExports();
      try {
        assert.equal((await write()).ok, cut === 'synced');
        assert.equal(reached, true);
      } finally { hook.mock.restore(); syncBuiltinESMExports(); }
      const restart = () => pendingTalkAction(dir, structuredClone(talk), structuredClone(record), now);
      if (cut === 'linked') {
        const parent = action === stop ? dir : join(dir, 'decisions');
        const temp = join(parent, '.' + name + '.' + 'b'.repeat(48) + '.tmp');
        await fs.link(join(parent, name), temp);
        await assert.rejects(pendingTalkAction(dir, talk, record, now, false), /store/);
        assert.equal((await fs.stat(temp)).nlink, 2);
      }
      assert.deepEqual(await restart(), cut === 'before' ? null : action);
      assert.deepEqual(await write(), { ok: true });
      assert.deepEqual(await restart(), action);
    }
  }
});

async function cli(dataDirectory, ...command) {
  const sink = () => ({ text: '', write(value) { this.text += value; } });
  const stdout = sink(), stderr = sink();
  const code = await main([...command, '--data-dir', dataDirectory], { stdout, stderr });
  return { code, out: stdout.text, error: stderr.text };
}

async function configured(t) {
  const dataDirectory = await directory(t);
  const config = { format: SELLER_CONFIG_FORMAT, dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE),
    rpcUrl: null, publicOrigin: null, listener: null, directoryOrigin: null, listing: null, service: null, sellerApproval: null, negotiation };
  await fs.writeFile(join(dataDirectory, 'seller.json'), JSON.stringify(config));
  return dataDirectory;
}

async function savedDraft(t) {
  const dataDirectory = await configured(t);
  const store = await createTalkStore({ dataDirectory });
  const { buyer, seller } = initial().binding;
  const target = { entryVersion: '1', jobId, buyer, seller, listingRef: { listingId: 'quote', version: 1, contentHash: '1'.repeat(64) },
    origin: 'wss://relay.example.invalid', nodeKey: '2'.repeat(64), l2psUid: 'dacs-p2-testnet', entryKey: '3'.repeat(64), expiresAt: now + 1 };
  const slot = { bytes: 'slot-bytes', domain: 'dacs-x-rfq-entry:v1:', signer: seller, target, approval: { entryHash: sha256Hex(canonicalize(target)) } };
  const talk = { ...initial(), secrets: { openingSecret: 'opening-part' }, signatureSlots: { entry: slot } };
  const record = await lifecycleRecord();
  record.numberGiven = 100;
  record.draft = { canonicalChannelMessageVersion: '1', channelId: record.channelId, sequence: 100,
    sender: talk.binding.seller, sentAt: now, type: 'abort', body: { rfqBodyVersion: '1', reason: 'withdrawn' } };
  assert.equal((await store.talk.create(talk)).status, 'created');
  assert.equal((await store.lifecycle.create(record)).status, 'created');
  const job = join(dataDirectory, 'seller', 'negotiation', sha256Hex('seller\0' + jobId));
  return { dataDirectory, job, record };
}

test('A malformed lifecycle authentication tag holds the snapshot for storage review', async t => {
  const { dataDirectory, job } = await savedDraft(t);
  const path = join(job, 'lifecycle', 'records', basename(job) + '.json');
  const saved = JSON.parse(await fs.readFile(path, 'utf8'));
  await fs.writeFile(path, canonicalize({ ...saved, mac: 'short' }));
  await assert.rejects(readTalkSnapshot(join(dataDirectory, 'seller', 'negotiation'), basename(job)), /store/);
});

test('Passive status and list preserve the saved draft and review across restarts', async t => {
  const { dataDirectory, job, record } = await savedDraft(t);
  const before = snapshotTree(dataDirectory);
  const read = async () => {
    const spy = installStatusReadSpy();
    try {
      const status = await cli(dataDirectory, 'status');
      const list = await cli(dataDirectory, 'approvals', 'list');
      assert.equal(status.code, 0, status.error);
      assert.equal(list.code, 0, list.error);
      const { talks } = JSON.parse(list.out);
      assert.equal(talks.state, 'ok');
      assert.equal(talks.open, 1);
      assert.equal(talks.questions, 0);
      assert.equal(talks.entries[0].jobId, jobId);
      assert.equal(talks.entries[0].settingsRevision, 'one');
      assert.deepEqual(talks.entries[0].draft, { type: 'abort', sequence: 100, amount: null });
      assert.ok(status.out.includes(JSON.stringify(talks.entries[0])));
      assert.doesNotMatch(status.out + list.out, /opening-part|slot-bytes|signature|buyerNonce|sellerNonce|privateKey/);
      assert.deepEqual(spy.changes, []);
      assert.deepEqual(spy.opens.filter(entry => writesWith(entry.flags)), []);
      return talks;
    } finally { spy.restore(); }
  };
  const first = await read();
  const reopened = await createTalkStore({ dataDirectory });
  assert.deepEqual((await reopened.lifecycle.load('seller', jobId)).record, record);
  assert.deepEqual(await read(), first);
  assert.deepEqual(snapshotTree(dataDirectory), before);
  const path = join(job, 'lifecycle', 'records', basename(job) + '.json');
  const saved = JSON.parse(await fs.readFile(path, 'utf8'));
  saved.record.draft.body.reason = 'timeout';
  await fs.writeFile(path, canonicalize(saved));
  const report = JSON.parse((await cli(dataDirectory, 'approvals', 'list')).out);
  assert.equal(report.complete, false);
  assert.deepEqual(report.talks, { state: 'unreadable', cause: 'store' });
});

test('Local talk commands report conflicts and publish job Stop separately from write approvals', async t => {
  const { dataDirectory, job } = await savedDraft(t);
  const command = (...args) => cli(dataDirectory, 'approvals', 'talk', ...args);
  const stale = await command(decisionId, 'accept');
  assert.equal(stale.code, 1);
  assert.deepEqual(JSON.parse(stale.error), { code: 'changed', sentence: rules.SELLER_SENTENCES.changed });
  assert.equal((await command(jobId, 'accept')).code, 2);
  assert.equal((await command(jobId, 'stop')).code, 0);
  const path = join(job, 'stop.json');
  const first = await fs.stat(path);
  assert.equal(first.mode & 0o777, 0o600);
  assert.equal((await command(jobId, 'stop')).code, 0);
  assert.equal((await fs.stat(path)).ino, first.ino);
  const list = JSON.parse((await cli(dataDirectory, 'approvals', 'list')).out);
  assert.equal(list.talks.entries[0].state, 'stopped');
  assert.deepEqual(list.asks.entries, []);
  assert.ok(!(await fs.readdir(dataDirectory)).includes('approvals'));
  const { talk } = await createTalkStore({ dataDirectory });
  const { record } = await talk.load('seller', jobId);
  const consumed = [{ action: decline, result: { ok: true } }];
  assert.equal((await talk.compareAndSwap('seller', jobId, 0, { ...record, revision: 1, consumed })).status, 'written');
  assert.equal((await command(decisionId, 'decline')).code, 0);
  assert.equal((await command(decisionId, 'decline', 'price')).code, 1);
  assert.equal((await command(jobId, 'stop')).code, 0);
});

const unexpected = () => assert.fail('unexpected effect');
function decisionHost(talk, record) {
  const lifecycle = { sendAccept: unexpected, sendCounter: unexpected, sendReject: unexpected,
    sendAbort: unexpected, receive: unexpected, resumeOutbox: unexpected };
  const host = { rules, lifecycle, nowMs: () => now, readSettings: () => talk.settings, deadlineOf: () => now + record.session.timeoutMs,
    directAgreement: unexpected, proposalBytes: unexpected, reserveAgreement: unexpected,
    live: () => true, talkAllowed: () => true, store: {
      lifecycle: { load: () => ({ status: 'ok', record: structuredClone(record) }) },
      talk: { load: () => ({ status: 'ok', record: structuredClone(talk) }),
        compareAndSwap(role, id, revision, next) {
          assert.deepEqual([role, id, revision], ['seller', jobId, talk.revision]);
          Object.assign(talk, next);
          return { status: 'written', record: structuredClone(talk) };
        } },
    } };
  return host;
}

test('A clock save keeps the question and an approved answer. A changed price talk asks again', async () => {
  const { talk, record } = await offered();
  const host = decisionHost(talk, record), save = () => { talk.revision++; };
  save();
  const kept = structuredClone(talk);
  assert.equal((await review(host, jobId)).decisionId, decisionId);
  assert.deepEqual(talk, kept, 'asking again saves nothing');
  assert.deepEqual(await review(host, jobId, parseTalkAction([decisionId, 'accept'])), { ok: true });
  save();
  const again = await review(host, jobId);
  assert.deepEqual([again.source, again.approved, again.answer, again.revision], ['person', true, { action: 'accept' }, talk.revision]);
  assert.deepEqual(talk.answerReview, again);
  assert.equal(question(talk, record, now), null, 'an approved answer is not asked again');
  record.revision++;
  const next = await review(host, jobId);
  assert.deepEqual([next.code, Boolean(next.approved), Boolean(next.answer)], ['ask_mode', false, false]);
  assert.notEqual(next.decisionId, again.decisionId);
  assert.deepEqual(await review(host, jobId, parseTalkAction([again.decisionId, 'accept'])), changed);
});

test('Refused counter renews a timely question and only the fresh answer is queued', async t => {
  const dir = await directory(t);
  const { talk, record } = await offered();
  const host = decisionHost(talk, record);
  const counter = parseTalkAction([decisionId, 'counter', example.offer]);
  assert.deepEqual(await publishTalkAction(dir, talk, record, counter, host.nowMs), { ok: true });
  const scan = () => pendingTalkAction(dir, talk, record, now);
  assert.deepEqual(await review(host, jobId, await scan()), { ok: false, code: 'rule_not_above_offer' });
  assert.equal(await scan(), null);
  const renewed = talkView(structuredClone(talk), record, null, now);
  assert.equal(renewed.detail, rules.SELLER_SENTENCES.rule_not_above_offer);
  const fresh = renewed.decisionId;
  assert.notEqual(fresh, decisionId);
  assert.deepEqual(await publishTalkAction(dir, talk, record, accept, host.nowMs), changed);
  const answer = parseTalkAction([fresh, 'accept']);
  assert.deepEqual(await publishTalkAction(dir, talk, record, answer, host.nowMs), { ok: true });
  assert.deepEqual(await scan(), answer);
  assert.deepEqual(await review(host, jobId, await scan()), { ok: true });
  assert.equal(talk.reviewTarget.refused, undefined);
  assert.equal(await scan(), null);
  assert.deepEqual(await publishTalkAction(dir, talk, record, answer, () => talk.B + 1), { ok: true });
});

const { setKitOperationGuardForTest: setRecoveryGuard } = await import('../src/kit-operation-guard.mjs');
const { classifyDataDirectoryEntry } = await import('../src/cli/backup-allowlist.mjs');
const { createTalkWorker } = await import('../src/dacs/negotiation/worker.mjs');
const {
  canPruneEntrySecret, classifyDurablePoint, classifyRepeatedProposal, findTimelyProof,
  orderStaged, repairMarkers, validateSavedPair,
} = await import('../src/dacs/negotiation/recovery-checks.mjs');
const { recoverTalkJob } = await import('../src/dacs/negotiation/recovery.mjs');

const T_CUT = 300_000;
const { buyer: cutBuyer, seller: cutSeller } = initial().binding;
const cutHash = value => sha256Hex(canonicalize(value));

function cutTurn(sequence, type, sender = cutBuyer, extra = {}) {
  const channelId = extra.channelId ?? cutHash('ch');
  const unsigned = {
    canonicalChannelMessageVersion: '1', channelId, sequence, sender, sentAt: extra.sentAt ?? now,
    type, body: { rfqBodyVersion: '1', ...extra.body },
    ...(extra.refs ? { refs: extra.refs } : {}),
  };
  const message = { ...unsigned, signature: { algorithm: 'ed25519', signer: sender, value: 'sig-' + sequence } };
  return {
    packet: { kind: 'turn', packetVersion: '1', packetId: extra.packetId ?? ('pkt-' + sequence),
      jobId, channelId, sender, recipient: sender === cutBuyer ? cutSeller : cutBuyer,
      message: Buffer.from(JSON.stringify(message)).toString('base64url') },
    unsigned,
    messageHash: cutHash(unsigned),
  };
}

function memoryWorld(talkPatch = {}, lifePatch = {}, baseLife) {
  const state = {
    keyPresent: true,
    secretPresent: true,
    crashOn: null,
    talk: {
      ...initial(),
      channelId: baseLife.channelId,
      openings: { buyer: 'b-open', seller: 's-open' },
      secrets: { openingSecret: 'open-part', talkKey: 'talk-part' },
      processedMessages: [], highestProcessed: 0, highestAuthentic: 0, highestReserved: 0,
      arrivals: {}, submissions: {}, proofs: {}, first: {}, staged: [], evidence: [], contradictions: [],
      ...talkPatch,
    },
    record: { ...baseLife, ...lifePatch },
  };
  let lockDepth = 0;
  const makeStore = () => ({
    state,
    talk: {
      async withJob(_id, run) {
        lockDepth++;
        try { return await run(); } finally { lockDepth--; }
      },
      async load(_role, id) {
        if (!state.keyPresent || !state.secretPresent) return { status: 'corrupt' };
        if (!state.talk || state.talk.jobId !== id) return { status: 'missing' };
        return { status: 'ok', record: structuredClone(state.talk) };
      },
      async compareAndSwap(_role, id, expected, next) {
        if (!state.keyPresent || !state.secretPresent) return { status: 'unavailable' };
        if (!state.talk || state.talk.jobId !== id || state.talk.revision !== expected || next.revision !== expected + 1) {
          return { status: 'stale' };
        }
        if (state.crashOn?.match(next)) {
          const { after } = state.crashOn;
          state.crashOn = null;
          if (after) state.talk = structuredClone(next);
          return { status: 'unavailable' };
        }
        state.talk = structuredClone(next);
        return { status: 'written', record: structuredClone(state.talk) };
      },
    },
    lifecycle: {
      async load(_role, id) {
        if (!state.keyPresent) return { status: 'corrupt' };
        if (!state.record || state.record.jobId !== id) return { status: 'missing' };
        return { status: 'ok', record: structuredClone(state.record) };
      },
    },
  });
  const store = makeStore();
  return { state, store, talk: store.state.talk, record: store.state.record, reopen: makeStore, lockDepth: () => lockDepth };
}

function recoveryHost(store, overrides = {}) {
  const clock = { wall: now, elapsed: 0, startWall: now };
  return {
    clock,
    host: {
      talk: store.talk,
      lifecycle: store.lifecycle,
      wall: () => clock.wall,
      elapsed: () => clock.elapsed,
      startWall: clock.startWall,
      readStop: () => false,
      verifyFinal: () => true,
      verifyEndEvidence: () => ({ blocker: false }),
      verifyTurn: () => ({ authenticated: true, reflected: false, peerAbort: false }),
      ...overrides,
    },
  };
}

test('recovery refuses missing dependencies and guard-off before any effect', async () => {
  const called = [];
  const noop = () => { called.push('called'); };
  assert.deepEqual(await recoverTalkJob({}, jobId), { ok: false, code: 'runtime' });
  const partial = { talk: { withJob: noop, load: noop, compareAndSwap: noop }, lifecycle: { load: noop },
    wall: () => now, elapsed: () => 0, startWall: now, readStop: () => false, verifyFinal: () => true,
    verifyEndEvidence: () => ({ blocker: false }) };
  assert.deepEqual(await recoverTalkJob(partial, jobId), { ok: false, code: 'runtime' });
  assert.deepEqual(called, []);
  setRecoveryGuard('off');
  try {
    assert.deepEqual(await recoverTalkJob({ ...partial, verifyTurn: () => ({}) }, jobId), { ok: false, code: 'kit_operation_guard_off' });
  } finally { setRecoveryGuard('testnet-tp1'); }
  assert.deepEqual(called, []);
});

test('recovery-checks reject earlier formats, inconsistent histories and missing secrets', async () => {
  const talk = { ...initial(), secrets: { openingSecret: 'o', talkKey: 'k' }, openings: { buyer: 'b', seller: 's' } };
  const record = await lifecycleRecord();
  assert.deepEqual(validateSavedPair(talk, record), { ok: true, value: true });
  assert.equal(validateSavedPair({ ...talk, storeVersion: 0 }, record).code, 'unsupported');
  assert.equal(validateSavedPair(talk, { ...record, storeVersion: 1 }).code, 'unsupported');
  assert.equal(validateSavedPair({ ...talk, closedAt: now }, record).reason, 'closed_without_final');
  assert.deepEqual(validateSavedPair({ ...talk, closedAt: now, terminalCause: 'stopped' }, { ...record, agreement: { finalized: true } }), { ok: true, value: true });
  assert.deepEqual(validateSavedPair({ ...talk, closedAt: now, terminalCause: 'late' }, { ...record, agreement: { finalized: true } }), { ok: true, value: true });
  assert.equal(validateSavedPair({ ...talk, closedAt: now, terminalCause: 'aborted' }, { ...record, agreement: { finalized: true } }).code, 'store');
  assert.equal(validateSavedPair({ ...talk, closedAt: now, terminalCause: 'stopped', purchase: { jobId, operationId: jobId, agreementHash: 'a'.repeat(64) } }, { ...record, agreement: { finalized: true } }).code, 'store');
  assert.equal(validateSavedPair({ ...talk, closedAt: null }, { ...record, agreement: { finalized: true } }).code, 'store');
  assert.equal(validateSavedPair({ ...talk, purchase: { jobId, operationId: jobId, agreementHash: 'a'.repeat(64) } }, record).code, 'store');
  assert.equal(validateSavedPair({ ...talk, entry: { unsigned: {} }, secrets: { talkKey: 'k' } }, record).reason, 'missing_entry_secret');
  assert.equal(validateSavedPair({ ...talk, secrets: { openingSecret: 'o' } }, record).reason, 'missing_talk_key');
  const h1 = '1'.repeat(64);
  const h2 = '2'.repeat(64);
  assert.equal(validateSavedPair({ ...talk, processedMessages: [{ sequence: 1, messageHash: h1 }, { sequence: 1, messageHash: h2 }] }, record).reason, 'processed_conflict');
  record.transcript = [{ sequence: 1, messageHash: h2, message: 'x' }];
  assert.equal(validateSavedPair({ ...talk, processedMessages: [{ sequence: 1, messageHash: h1 }] }, record).reason, 'transcript_conflict');
  assert.equal(repairMarkers({ ...talk, processedMessages: [{ sequence: 1, messageHash: h1 }] }, record).conflict.sequence, 1);

  const ignored = { sequence: 4, messageHash: '4'.repeat(64), disposition: 'ignored' };
  const repaired = repairMarkers({ ...talk, processedMessages: [ignored], highestProcessed: 1, highestAuthentic: 1, highestReserved: 0,
    signatureSlots: { 'turn:7': {} } }, { ...record, numberGiven: 5, transcript: [{ sequence: 1, messageHash: h1, message: 'x' }] });
  assert.equal(repaired.changed, true);
  assert.equal(repaired.patch.highestProcessed, 4);
  assert.equal(repaired.patch.highestAuthentic, 4);
  assert.equal(repaired.patch.highestReserved, 7);
  assert.equal(repaired.patch.processedMessages.length, 2);

  const s5 = cutTurn(5, 'offer').packet;
  const s3 = cutTurn(3, 'offer').packet;
  assert.deepEqual(orderStaged([s5, s3]).map(p => p.packetId), ['pkt-3', 'pkt-5']);
  const { openings } = opened;
  const sealed = { entry: { buyerBox: 'in', sealedReply: 'out' }, openings, secrets: { entrySecret: 'e', talkKey: 'k' } };
  assert.equal(canPruneEntrySecret(sealed), true);
  assert.equal(canPruneEntrySecret({ ...sealed, entry: { buyerBox: 'in' } }), false);
  for (const side of ['buyer', 'seller']) {
    const unsigned = { ...openings[side] };
    delete unsigned.signature;
    for (const value of [undefined, 'reference', unsigned, { unsigned }]) {
      assert.equal(canPruneEntrySecret({ ...sealed, openings: { ...openings, [side]: value } }), false, side);
    }
  }
  assert.equal(classifyDurablePoint({ ...talk, purchase: { jobId, operationId: jobId, agreementHash: h1 }, closedAt: now }, record), 'purchase-recovery');
  assert.equal(classifyDurablePoint({ ...talk, terminalCause: 'timeout' }, record), 'ended');
  assert.equal(classifyDurablePoint({ ...talk, closedAt: now }, record), 'closed-awaiting-pointer');
  assert.equal(classifyDurablePoint(talk, { ...record, agreement: { finalized: true } }), 'unmarked-final');
  assert.equal(classifyDurablePoint({ ...talk, heldAbort: s3 }, record), 'contradiction-or-crossing-stop');
  assert.equal(classifyDurablePoint(talk, { ...record, agreementProposal: {} }), 'proposal-or-agreement-slot');
  assert.equal(classifyDurablePoint(talk, { ...record, wrongMessage: {} }), 'wrong-turn-or-excess');
  assert.equal(classifyDurablePoint(talk, { ...record, outbox: [{ state: 'pending', packet: s3 }] }), 'packet-or-send-uncertain');
  assert.equal(classifyDurablePoint(talk, { ...record, draft: {} }), 'draft-or-signature');
  assert.equal(classifyDurablePoint({ ...talk, staged: [s3] }, record), 'staged-input');
  assert.equal(classifyDurablePoint({ ...talk, entry: {}, openings: {} }, record), 'entry-or-opening');
  assert.equal(classifyDurablePoint({ ...talk, openings: {} }, record), 'reservation-or-vet');
});

test('Cuts: unmarked final recovers in order, never trusts updatedAt, and handles crashes and backup rules', async () => {
  const baseLife = await lifecycleRecord();
  const proposal = { packet: { packetId: 'prop-1' }, arrivedAt: now };
  const live = memoryWorld({ arrivals: { 'prop-1': now }, signatureSlots: { agreement: { bytes: 'slot', target: 'draft' } },
    highestAuthentic: 5, highestProcessed: 4, highestReserved: 5,
    processedMessages: [{ sequence: 4, messageHash: '4'.repeat(64), disposition: 'ignored' }] },
  { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now, numberGiven: 5 }, baseLife);
  const badFinal = recoveryHost(live.store, { verifyFinal: () => false });
  assert.deepEqual(await recoverTalkJob(badFinal.host, jobId), { ok: false, code: 'agreement' });
  assert.equal((await live.store.talk.load('seller', jobId)).record.closedAt, undefined);

  // Crash before and after saving closedAt; restart twice from saved state.
  for (const after of [false, true]) {
    const w = memoryWorld({ arrivals: { 'prop-1': now }, signatureSlots: { agreement: { bytes: 'slot', target: 'draft' } },
      highestAuthentic: 5, highestProcessed: 4, highestReserved: 5,
      processedMessages: [{ sequence: 4, messageHash: '4'.repeat(64), disposition: 'ignored' }],
      submissions: { 'pkt-2': now + 10 }, proofs: { 'pkt-2': { disposition: 'acknowledged', verifiedAt: now + 20 } } },
    { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now, numberGiven: 5 }, baseLife);
    w.state.crashOn = { after, match: next => next.closedAt !== undefined };
    const h = recoveryHost(w.store);
    h.clock.wall = now + T_CUT; // equality passes
    const res = await recoverTalkJob(h.host, jobId);
    assert.deepEqual(res, { ok: false, code: 'store' });
    for (let i = 0; i < 2; i++) {
      const again = w.reopen();
      const loaded = (await again.talk.load('seller', jobId)).record;
      assert.equal(loaded.closedAt, after ? now + T_CUT : undefined);
      assert.equal(loaded.highestAuthentic, 5);
      assert.equal(loaded.highestProcessed, 4);
      assert.equal(loaded.highestReserved, 5);
      assert.deepEqual(loaded.processedMessages, [{ sequence: 4, messageHash: '4'.repeat(64), disposition: 'ignored' }]);
      assert.equal(loaded.arrivals['prop-1'], now);
      assert.equal(loaded.submissions['pkt-2'], now + 10);
      assert.equal(loaded.proofs['pkt-2'].verifiedAt, now + 20);
      assert.deepEqual(loaded.signatureSlots.agreement, { bytes: 'slot', target: 'draft' });
    }
    if (after) {
      const next = await recoverTalkJob(recoveryHost(w.reopen()).host, jobId);
      assert.equal(next.value.action, 'needs-retain-bind');
      assert.equal(next.value.closedAt, now + T_CUT);
      assert.equal(next.value.allowComplete, true);
    }
  }

  // Crash before/after saving terminalCause on unmarked final, durable Stop, and marker repair.
  for (const after of [false, true]) {
    const wEnd = memoryWorld({ arrivals: { 'prop-1': now }, evidence: [{ kind: 'abort-before-closure', sequence: 4 }] },
      { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
    wEnd.state.crashOn = { after, match: next => next.terminalCause !== undefined };
    assert.deepEqual(await recoverTalkJob(recoveryHost(wEnd.store, {
      verifyEndEvidence: (_r, _l, item) => ({ blocker: item?.kind === 'abort-before-closure', cause: 'aborted' }),
    }).host, jobId), { ok: false, code: 'store' });
    const rowEnd = (await wEnd.reopen().talk.load('seller', jobId)).record;
    assert.equal(rowEnd.terminalCause, after ? 'aborted' : undefined);
    assert.equal(rowEnd.closedAt, undefined);
    const replayEnd = await recoverTalkJob(recoveryHost(wEnd.reopen(), {
      verifyEndEvidence: (_r, _l, item) => ({ blocker: item?.kind === 'abort-before-closure', cause: 'aborted' }),
    }).host, jobId);
    assert.equal(replayEnd.value.terminalCause, 'aborted');
    assert.equal(replayEnd.value.allowComplete, false);

    const wStop = memoryWorld({}, {}, baseLife);
    wStop.state.crashOn = { after, match: next => next.stopped === true };
    assert.deepEqual(await recoverTalkJob(recoveryHost(wStop.store, { readStop: () => true }).host, jobId), { ok: false, code: 'store' });
    assert.equal((await wStop.reopen().talk.load('seller', jobId)).record.stopped, after);
    assert.equal((await recoverTalkJob(recoveryHost(wStop.reopen(), { readStop: () => true }).host, jobId)).value.resumeOutbox, false);

    const h1 = '1'.repeat(64);
    const wRep = memoryWorld({ processedMessages: [], highestProcessed: 0, highestAuthentic: 0, highestReserved: 0 },
      { numberGiven: 3, transcript: [{ sequence: 1, messageHash: h1, message: 'x' }] }, baseLife);
    wRep.state.crashOn = { after, match: next => next.highestProcessed === 1 };
    assert.deepEqual(await recoverTalkJob(recoveryHost(wRep.store).host, jobId), { ok: false, code: 'store' });
    assert.equal((await wRep.reopen().talk.load('seller', jobId)).record.highestProcessed, Number(after));
    const afterRep = await recoverTalkJob(recoveryHost(wRep.reopen()).host, jobId);
    assert.equal(afterRep.ok, true);
    assert.equal((await wRep.reopen().talk.load('seller', jobId)).record.highestProcessed, 1);
  }

  // Late fresh clock (past firstArrival + T) ends timeout; B strictly earlier ends late; tie ends timeout.
  for (const [B, wall, expected] of [
    [now + 2 * T_CUT, now + T_CUT + 1, 'timeout'],
    [now + T_CUT - 10, now + T_CUT - 9, 'late'],
    [now + T_CUT, now + T_CUT + 1, 'timeout'],
  ]) {
    const w = memoryWorld({ B, arrivals: { 'prop-1': now } },
      { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
    const h = recoveryHost(w.store);
    h.clock.wall = wall;
    const res = await recoverTalkJob(h.host, jobId);
    assert.equal(res.ok, true);
    assert.equal(res.value.terminalCause, expected);
    assert.equal(res.value.closedAt, null);
    assert.equal(res.value.allowComplete, false);
    const savedRow = (await w.reopen().talk.load('seller', jobId)).record;
    assert.equal(savedRow.closedAt, undefined);
    assert.equal(savedRow.terminalCause, expected);
    assert.equal(savedRow.terminalActor, undefined);
  }

  // Missing integrity.key or required secrets.json holds with store.
  const missingKey = memoryWorld({}, {}, baseLife);
  missingKey.state.keyPresent = false;
  assert.deepEqual(await recoverTalkJob(recoveryHost(missingKey.reopen()).host, jobId), { ok: false, code: 'store' });

  const missingSecret = memoryWorld({}, {}, baseLife);
  missingSecret.state.secretPresent = false;
  assert.deepEqual(await recoverTalkJob(recoveryHost(missingSecret.reopen()).host, jobId), { ok: false, code: 'store' });

  // Backup allowlist includes slots/pointer (talk.json) and lifecycle records, excluding key/secrets/stop/decision.
  const key = sha256Hex('seller\0' + jobId);
  assert.equal(classifyDataDirectoryEntry(`seller/negotiation/${key}/talk.json`).disposition, 'copy');
  assert.equal(classifyDataDirectoryEntry(`seller/negotiation/${key}/lifecycle/records/${key}.json`).disposition, 'copy');
  assert.equal(classifyDataDirectoryEntry(`seller/negotiation/${key}/lifecycle/records/${sha256Hex('other')}.json`).disposition, 'unclassified');
  for (const excluded of [
    'seller/negotiation/integrity.key',
    `seller/negotiation/${key}/secrets.json`,
    `seller/negotiation/${key}/stop.json`,
    `seller/negotiation/${key}/decision.json`,
    `seller/negotiation/${key}/decisions/${decisionId}.json`,
    `seller/negotiation/${key}/talk.json.tmp`,
    `seller/negotiation/${key}/talk.json.lock`,
  ]) {
    assert.equal(classifyDataDirectoryEntry(excluded).disposition, 'excluded', excluded);
  }
});

test('a stop arrives between our signature and closedAt, then a restart: no complete ever leaves', async () => {
  const baseLife = await lifecycleRecord();
  const proposal = { packet: { packetId: 'prop-stop' }, arrivedAt: now };
  const malformedAbort = cutTurn(4, 'abort', cutBuyer, { body: { reason: 'malformed' } });
  const w = memoryWorld({
    arrivals: { 'prop-stop': now },
    signatureSlots: { agreement: { bytes: 'slot', target: 'draft' } },
    staged: [malformedAbort.packet],
  }, {
    agreement: { finalized: true },
    agreementProposal: proposal,
    updatedAt: now,
  }, baseLife);

  // First restart sees the authenticated malformed abort staged before closedAt and ends unpaid in talk alone.
  const first = w.reopen();
  const h1 = recoveryHost(first, {
    verifyTurn: () => ({ authenticated: true, reflected: false, peerAbort: true, abortWellFormed: false }),
  });
  const r1 = await recoverTalkJob(h1.host, jobId);
  assert.equal(r1.ok, true);
  assert.equal(r1.value.action, 'ended-unpaid-before-closure');
  assert.equal(r1.value.terminalCause, 'aborted');
  assert.equal(r1.value.closedAt, null);
  assert.equal(r1.value.allowComplete, false);
  assert.equal(r1.value.sent, false);
  assert.equal(r1.value.finalKeptAsEvidence, true);

  // Second restart from saved state: still ended, no closedAt, no complete can ever leave.
  const second = w.reopen();
  const loadedTalk = (await second.talk.load('seller', jobId)).record;
  const loadedLife = (await second.lifecycle.load('seller', jobId)).record;
  assert.equal(loadedTalk.closedAt, undefined);
  assert.equal(loadedTalk.terminalCause, 'aborted');
  assert.equal(loadedTalk.stopped, true);
  assert.equal(loadedLife.agreement.finalized, true);
  const r2 = await recoverTalkJob(recoveryHost(second).host, jobId);
  assert.equal(r2.value.action, 'ended');
  assert.equal(r2.value.allowComplete, false);
  assert.equal(r2.value.sent, false);

  // Same guarantee when a durable personal Stop arrives before closedAt.
  const wPersonal = memoryWorld({ arrivals: { 'prop-stop': now }, signatureSlots: { agreement: { bytes: 'slot', target: 'draft' } } },
    { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
  const rp = await recoverTalkJob(recoveryHost(wPersonal.store, { readStop: () => true }).host, jobId);
  assert.equal(rp.value.terminalCause, 'stopped');
  assert.equal(rp.value.closedAt, null);
  assert.equal(rp.value.allowComplete, false);
});

test('a repeated propose after an ended talk: nothing is sent', async () => {
  const baseLife = await lifecycleRecord();
  const packetId = sha256Hex('raw');
  const proposal = { packet: { packetId }, arrivedAt: now };
  const w = memoryWorld({
    arrivals: { [packetId]: now },
    evidence: [{ kind: 'abort-before-closure', sequence: 4 }],
  }, {
    agreement: { finalized: true },
    agreementProposal: proposal,
    updatedAt: now,
  }, baseLife);
  const ended = await recoverTalkJob(recoveryHost(w.store, {
    verifyEndEvidence: (_r, _l, item) => ({ blocker: item?.kind === 'abort-before-closure', cause: 'aborted' }),
  }).host, jobId);
  assert.equal(ended.value.terminalCause, 'aborted');
  const savedTalk = (await w.store.talk.load('seller', jobId)).record;
  assert.deepEqual(classifyRepeatedProposal(savedTalk, w.record, packetId), { action: 'evidence-only', send: false });

  let sent = 0;
  const worker = createTalkWorker({
    talk: w.store.talk,
    lifecycle: w.store.lifecycle,
    relay: { join: () => { sent++; }, received: () => { sent++; } },
    directAgreement: () => { sent++; },
    createLifecycleClient: () => ({ receive: () => { sent++; }, sendAbort: () => { sent++; } }),
    talkAllowed: () => true, maySellerSign: () => { sent++; },
    verifyOpening: () => ({ ok: true }), verifyReceipt: () => ({}), verifyTurn: () => ({}),
    verifyAgreementContribution: () => true, mayCosign: () => false,
    deadlineOf: () => now + T_CUT, now: () => now, wall: () => now, elapsed: () => 0, startWall: now,
    setTimer: () => 1, clearTimer: () => {}, onError: () => {},
  });
  assert.equal(worker.ok, true);
  const res = await worker.value.ingest(jobId, { kind: 'propose', packetId, bytes: 'raw', observedAt: now + 50 });
  assert.deepEqual(res, { ok: true, value: { action: 'evidence-only' } });
  assert.equal(sent, 0);
  const after = (await w.reopen().talk.load('seller', jobId)).record;
  assert.equal(after.closedAt, undefined);
  assert.equal(after.terminalCause, 'aborted');
});

test('Cuts: timely proof beats rollback, lower expiry beats proven stop, and terminal duties hold', async () => {
  const baseLife = await lifecycleRecord();
  const pkt2 = cutTurn(2, 'counter', cutSeller, { packetId: 'own-2', body: { price: { amount: '9', currency: 'DEM' } } }).packet;
  const pkt102 = cutTurn(102, 'abort', cutSeller, { packetId: 'own-102', body: { reason: 'withdrawn' } }).packet;

  // Rollback on restart with timely receipt proof already saved applies proof instead of expiring.
  const wTimely = memoryWorld({
    lastClock: now + 500,
    submissions: { 'own-2': now + 10 },
    proofs: { 'own-2': { disposition: 'acknowledged', verifiedAt: now + 10 + T_CUT } },
  }, { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { ...baseLife.session, timeoutMs: T_CUT, awaitingSince: now } }, baseLife);
  const applied = [];
  const hTimely = recoveryHost(wTimely.store, { applySavedProof: (id, pid, proof) => applied.push({ id, pid, proof }) });
  hTimely.clock.wall = now + 100; // wall moved behind lastClock
  const rTimely = await recoverTalkJob(hTimely.host, jobId);
  assert.equal(rTimely.value.action, 'apply-timely-proof');
  assert.equal(rTimely.value.packetId, 'own-2');
  assert.equal(applied.length, 1);

  // Lower send expired while own stop has timely proof -> channel-failure, stopped, no actor.
  const wCross = memoryWorld({
    submissions: { 'own-2': now, 'own-102': now + 10 },
    proofs: { 'own-102': { disposition: 'acknowledged', verifiedAt: now + 20 } },
  }, { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }, { state: 'pending', packet: pkt102, queuedAt: now + 10 }],
    session: { ...baseLife.session, timeoutMs: T_CUT, awaitingSince: now } }, baseLife);
  const hCross = recoveryHost(wCross.store);
  hCross.clock.wall = now + T_CUT + 1;
  const rCross = await recoverTalkJob(hCross.host, jobId);
  assert.equal(rCross.value.terminalCause, 'channel-failure');
  const savedCross = (await wCross.store.talk.load('seller', jobId)).record;
  assert.equal(savedCross.stopped, true);
  assert.equal(savedCross.terminalActor, undefined);

  // findTimelyProof marks joint false when a lower staged message waits between our packet and reply.
  const reply4 = cutTurn(4, 'offer', cutBuyer, { packetId: 'r4', refs: { repliesTo: 2 } });
  const staged3 = cutTurn(3, 'offer', cutBuyer, { packetId: 's3' }).packet;
  const list = findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'own-2': now }, proofs: { 'own-2': reply4.packet },
      first: { [reply4.messageHash]: { verdict: 'pass', verifiedAt: now + 50 } }, staged: [staged3] },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { timeoutMs: T_CUT, awaitingSince: now } },
  );
  assert.equal(list[0].timelyProof, true);
  assert.equal(list[0].joint, false);

  // Unsent lower message + heldAbort applies stop over unsent; closedAt past B+21m reports expired cutoff.
  const wUnsent = memoryWorld({ heldAbort: cutTurn(3, 'abort').packet },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }] }, baseLife);
  assert.equal((await recoverTalkJob(recoveryHost(wUnsent.store).host, jobId)).value.action, 'apply-stop-over-unsent');

  const wCutoff = memoryWorld({ closedAt: now }, { agreement: { finalized: true } }, baseLife);
  const hCutoff = recoveryHost(wCutoff.store);
  hCutoff.clock.wall = wCutoff.talk.B + 21 * 60_000 + 1;
  assert.equal((await recoverTalkJob(hCutoff.host, jobId)).value.action, 'close-unpaid-expired-cutoff');
});

test('Cuts: outbox exhaustion and contradiction with reserved Agreement slot never resume or abort', async () => {
  const baseLife = await lifecycleRecord();
  const wEx = memoryWorld({ outboxExhausted: true }, {}, baseLife);
  const rEx = await recoverTalkJob(recoveryHost(wEx.store).host, jobId);
  assert.equal(rEx.value.terminalCause, 'channel-failure');
  assert.equal(rEx.value.resumeOutbox, false);

  const wSlot = memoryWorld({ contradictions: [{ code: 'number_conflict', proofs: [] }],
    signatureSlots: { agreement: { bytes: 'slot', target: 'draft' } } }, {}, baseLife);
  const rSlot = await recoverTalkJob(recoveryHost(wSlot.store).host, jobId);
  assert.equal(rSlot.value.terminalCause, 'channel-failure');
  assert.equal(rSlot.value.sendAbortDue, false);

  const wPurchase = memoryWorld({ closedAt: now, purchase: { jobId, operationId: jobId, agreementHash: 'a'.repeat(64) } },
    { agreement: { finalized: true } }, baseLife);
  const rP = await recoverTalkJob(recoveryHost(wPurchase.store, { readStop: () => true }).host, jobId);
  assert.equal(rP.value.action, 'purchase-recovery');
  assert.equal(rP.value.talkPlaceFree, true);
});

test('markClosed holds indeterminate arrival without writing an invalid terminalCause', async () => {
  const baseLife = await lifecycleRecord();
  const w = memoryWorld({}, { agreement: { finalized: true }, agreementProposal: { packet: { packetId: 'missing-arrival' } } }, baseLife);
  const worker = createTalkWorker({
    talk: w.store.talk, lifecycle: w.store.lifecycle,
    relay: { join: () => {}, received: () => {} }, directAgreement: () => {},
    createLifecycleClient: () => ({}), talkAllowed: () => true, maySellerSign: () => {},
    verifyOpening: () => ({}), verifyReceipt: () => ({}), verifyTurn: () => ({}),
    verifyAgreementContribution: () => true, mayCosign: () => false,
    deadlineOf: () => now + T_CUT, now: () => now, wall: () => now, elapsed: () => 0, startWall: now,
    setTimer: () => 1, clearTimer: () => {}, onError: () => {},
  });
  const res = await worker.value.markClosed(jobId);
  assert.deepEqual(res, { ok: false, code: 'indeterminate' });
  const savedRow = (await w.store.talk.load('seller', jobId)).record;
  assert.equal(savedRow.terminalCause, undefined);
  assert.equal(savedRow.closedAt, undefined);
});

test('recovery enforces malformed abort, outbox collision, post-verifyFinal Stop and clock failure', async () => {
  const baseLife = await lifecycleRecord();
  const proposal = { packet: { packetId: 'prop-rec' }, arrivedAt: now };

  // Malformed staged peer abort failing parseTurnPacket still ends unmarked final unpaid.
  const badAbort = { kind: 'turn', packetVersion: '1', packetId: 'bad-abort', jobId,
    message: Buffer.from(JSON.stringify({ sequence: 0, sender: cutBuyer, type: 'abort' })).toString('base64url') };
  const wMalformed = memoryWorld({ arrivals: { 'prop-rec': now }, staged: [badAbort] },
    { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
  const rMalformed = await recoverTalkJob(recoveryHost(wMalformed.store, {
    verifyTurn: (_r, _l, _p, parsed) => {
      assert.equal(parsed, null);
      return { authenticated: true, reflected: false, peerAbort: true };
    },
  }).host, jobId);
  assert.equal(rMalformed.ok, true);
  assert.equal(rMalformed.value.terminalCause, 'aborted');
  assert.equal(rMalformed.value.closedAt, null);
  assert.equal(rMalformed.value.allowComplete, false);

  // An undated collision keeps both packets as evidence.
  const ownSeq2 = cutTurn(2, 'counter', cutSeller, { packetId: 'own-2', body: { price: { amount: '9', currency: 'DEM' } } }).packet;
  const peerSeq2 = cutTurn(2, 'offer', cutBuyer, { packetId: 'peer-2', body: { price: { amount: '8', currency: 'DEM' } } }).packet;
  const wCollision = memoryWorld({ arrivals: { 'prop-rec': now }, staged: [peerSeq2] },
    { agreement: { finalized: true }, agreementProposal: proposal, outbox: [{ state: 'pending', packet: ownSeq2 }], updatedAt: now }, baseLife);
  const rCollision = await recoverTalkJob(recoveryHost(wCollision.store).host, jobId);
  assert.equal(rCollision.ok, true);
  assert.equal(rCollision.value.terminalCause, 'timeout');
  const savedCollision = (await wCollision.store.talk.load('seller', jobId)).record;
  assert.equal(savedCollision.closedAt, undefined);
  assert.deepEqual(savedCollision.contradictions, []);
  const [late] = savedCollision.evidence;
  assert.equal(late.kind, 'late-contradiction');
  assert.equal(late.code, 'number_conflict');
  assert.deepEqual(late.proofs.map(proof => proof.packet), [ownSeq2, peerSeq2]);

  // Durable Stop written during slow verifyFinal ends unpaid without saving closedAt.
  let stopWritten = false;
  const wLateStop = memoryWorld({ arrivals: { 'prop-rec': now } },
    { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
  const rLateStop = await recoverTalkJob(recoveryHost(wLateStop.store, {
    readStop: () => stopWritten,
    verifyFinal: async () => { stopWritten = true; return true; },
  }).host, jobId);
  assert.equal(rLateStop.ok, true);
  assert.equal(rLateStop.value.action, 'ended-unpaid-before-closure');
  assert.equal(rLateStop.value.terminalCause, 'stopped');
  assert.equal(rLateStop.value.closedAt, null);
  assert.equal((await wLateStop.store.talk.load('seller', jobId)).record.closedAt, undefined);

  // Invalid fresh clock reading after verifyFinal returns invalid instead of throwing.
  let wallCalls = 0;
  const wBadClock = memoryWorld({ arrivals: { 'prop-rec': now } },
    { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
  const rBadClock = await recoverTalkJob(recoveryHost(wBadClock.store, {
    wall: () => (wallCalls++ === 0 ? now : -1),
  }).host, jobId);
  assert.deepEqual(rBadClock, { ok: false, code: 'invalid' });

  // Unverified evidence does not block; unknown blocker cause maps to channel-failure.
  const wUnverified = memoryWorld({ arrivals: { 'prop-rec': now }, evidence: [{ kind: 'abort-before-closure', sequence: 4 }] },
    { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
  const rUnverified = await recoverTalkJob(recoveryHost(wUnverified.store, {
    verifyEndEvidence: () => ({ blocker: false }),
  }).host, jobId);
  assert.equal(rUnverified.value.action, 'marked-closed');

  const wUnknownCause = memoryWorld({ arrivals: { 'prop-rec': now }, evidence: [{ kind: 'other', sequence: 4 }] },
    { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
  const rUnknownCause = await recoverTalkJob(recoveryHost(wUnknownCause.store, {
    verifyEndEvidence: () => ({ blocker: true, cause: 'not-a-cause' }),
  }).host, jobId);
  assert.equal(rUnknownCause.value.terminalCause, 'channel-failure');
  assert.equal((await wUnknownCause.store.talk.load('seller', jobId)).record.terminalCause, 'channel-failure');

  // Post-closure ended talk preserves closedAt in recovery output.
  const wPostClosed = memoryWorld({ closedAt: now, terminalCause: 'late' },
    { agreement: { finalized: true } }, baseLife);
  const rPostClosed = await recoverTalkJob(recoveryHost(wPostClosed.store).host, jobId);
  assert.equal(rPostClosed.ok, true);
  assert.equal(rPostClosed.value.action, 'ended');
  assert.equal(rPostClosed.value.terminalCause, 'late');
  assert.equal(rPostClosed.value.closedAt, now);
  assert.equal(rPostClosed.value.allowComplete, false);
});

test('recovery validates timely-proof application, confirmed own stop crossing, and check helpers', async () => {
  const baseLife = await lifecycleRecord();
  const pkt2 = cutTurn(2, 'counter', cutSeller, { packetId: 'own-2', body: { price: { amount: '9', currency: 'DEM' } } }).packet;
  const pkt102 = cutTurn(102, 'abort', cutSeller, { packetId: 'own-102', body: { reason: 'withdrawn' } }).packet;
  const reply4 = cutTurn(4, 'offer', cutBuyer, { packetId: 'r4', refs: { repliesTo: 2 } });

  // Missing proof handlers refuse with runtime.
  const wNoHandler = memoryWorld({
    submissions: { 'own-2': now },
    proofs: { 'own-2': { disposition: 'acknowledged', verifiedAt: now + 10 } },
  }, { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { ...baseLife.session, timeoutMs: T_CUT, awaitingSince: now } }, baseLife);
  assert.deepEqual(await recoverTalkJob(recoveryHost(wNoHandler.store).host, jobId), { ok: false, code: 'runtime' });

  // Failing or throwing proof handlers refuse with store.
  for (const handler of [
    () => ({ ok: false, code: 'store' }),
    () => ({ status: 'unavailable' }),
    () => ({ status: 'indeterminate' }),
    () => ({ status: 'rejected' }),
    () => ({ status: 'missing' }),
    () => ({ status: 'unsupported' }),
    () => ({ reason: 'store' }),
    () => { throw new Error('disk'); },
  ]) {
    assert.deepEqual(await recoverTalkJob(recoveryHost(wNoHandler.store, { applySavedProof: handler }).host, jobId),
      { ok: false, code: 'store' });
  }

  // Joint proof with only applySavedProof reports joint: false; with receive reports joint: true.
  const wJoint = memoryWorld({
    submissions: { 'own-2': now },
    proofs: { 'own-2': reply4.packet },
    first: { [reply4.messageHash]: { verdict: 'pass', verifiedAt: now + 50 } },
  }, { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { ...baseLife.session, timeoutMs: T_CUT, awaitingSince: now } }, baseLife);
  const rNonJoint = await recoverTalkJob(recoveryHost(wJoint.store, { applySavedProof: () => ({ ok: true }) }).host, jobId);
  assert.equal(rNonJoint.ok, true);
  assert.equal(rNonJoint.value.joint, false);
  for (const status of ['indeterminate', 'rejected', 'missing', 'unsupported']) {
    assert.deepEqual(await recoverTalkJob(recoveryHost(wJoint.store, { receive: () => ({ status }) }).host, jobId),
      { ok: false, code: 'store' });
  }
  const received = [];
  const rJoint = await recoverTalkJob(recoveryHost(wJoint.store, { receive: proof => { received.push(proof); return { ok: true }; } }).host, jobId);
  assert.equal(rJoint.ok, true);
  assert.equal(rJoint.value.joint, true);
  assert.equal(received.length, 1);

  // Already-acknowledged own stop in outbox or transcript still makes lower expiry channel-failure + stopped.
  for (const lifeExtra of [
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }, { state: 'acknowledged', packet: pkt102, queuedAt: now + 10 }] },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }],
      transcript: [{ sequence: 102, messageHash: cutHash('s102'), message: pkt102.message }] },
  ]) {
    const wAck = memoryWorld({ submissions: { 'own-2': now } },
      { ...lifeExtra, session: { ...baseLife.session, timeoutMs: T_CUT, awaitingSince: now } }, baseLife);
    const hAck = recoveryHost(wAck.store);
    hAck.clock.wall = now + T_CUT + 1;
    const rAck = await recoverTalkJob(hAck.host, jobId);
    assert.equal(rAck.value.terminalCause, 'channel-failure');
    assert.equal((await wAck.store.talk.load('seller', jobId)).record.stopped, true);
  }

  // apply-stop-over-unsent saves stopped: true and respects heldAbort sequence.
  const wUnsentLower = memoryWorld({ heldAbort: cutTurn(3, 'abort').packet, stopped: false },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }] }, baseLife);
  const rUnsentLower = await recoverTalkJob(recoveryHost(wUnsentLower.store).host, jobId);
  assert.equal(rUnsentLower.value.action, 'apply-stop-over-unsent');
  assert.equal((await wUnsentLower.store.talk.load('seller', jobId)).record.stopped, true);

  const pkt4 = cutTurn(4, 'counter', cutSeller, { packetId: 'own-4', body: { price: { amount: '9', currency: 'DEM' } } }).packet;
  const wUnsentHigher = memoryWorld({ heldAbort: cutTurn(3, 'abort').packet, stopped: false },
    { outbox: [{ state: 'pending', packet: pkt4, queuedAt: now }] }, baseLife);
  assert.notEqual((await recoverTalkJob(recoveryHost(wUnsentHigher.store).host, jobId)).value.action, 'apply-stop-over-unsent');

  // classifyRepeatedProposal rejects missing/empty packetId; findTimelyProof checks window and reply fields.
  assert.deepEqual(classifyRepeatedProposal({ closedAt: now }, { agreementProposal: { packet: {} } }, undefined),
    { action: 'evidence-only', send: false });
  assert.deepEqual(classifyRepeatedProposal({ closedAt: now }, { agreementProposal: { packet: { packetId: '' } } }, ''),
    { action: 'evidence-only', send: false });

  const badChanReply = cutTurn(4, 'offer', cutBuyer, { packetId: 'rc', channelId: cutHash('other'), refs: { repliesTo: 2 } });
  assert.equal(findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'own-2': now }, proofs: { 'own-2': badChanReply.packet },
      first: { [badChanReply.messageHash]: { verdict: 'pass', verifiedAt: now + 50 } } },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { timeoutMs: T_CUT, awaitingSince: now } },
  )[0].timelyProof, false);

  const malformedStaged = { kind: 'turn', packetVersion: '1', packetId: 'bad', message: 'not-valid' };
  assert.equal(findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'own-2': now }, proofs: { 'own-2': reply4.packet },
      first: { [reply4.messageHash]: { verdict: 'pass', verifiedAt: now + 50 } }, staged: [malformedStaged] },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { timeoutMs: T_CUT, awaitingSince: now } },
  )[0].joint, false);

  assert.equal(findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'own-2': 'bad' }, proofs: { 'own-2': { disposition: 'acknowledged', verifiedAt: now + 50 } } },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { timeoutMs: T_CUT, awaitingSince: now } },
  )[0].timelyProof, false);

  assert.equal(findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'own-2': now }, proofs: { 'own-2': { disposition: 'acknowledged', verifiedAt: now + 50 } } },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { awaitingSince: now } },
  )[0].timelyProof, false);

  const invalidStop = cutTurn(102, 'abort', cutSeller, { packetId: 'stop-inv', body: { reason: 'invalid-message' } }).packet;
  assert.equal(findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'stop-inv': now }, proofs: { 'stop-inv': { disposition: 'acknowledged', verifiedAt: now + 50 } } },
    { outbox: [{ state: 'pending', packet: invalidStop, queuedAt: now }], session: { timeoutMs: T_CUT, awaitingSince: now } },
  )[0].timelyProof, false);

  // Reply from the same sender as our own turn is rejected as timely proof.
  const selfReply = cutTurn(4, 'counter', cutSeller, { packetId: 'rs', refs: { repliesTo: 2 } });
  assert.equal(findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'own-2': now }, proofs: { 'own-2': selfReply.packet },
      first: { [selfReply.messageHash]: { verdict: 'pass', verifiedAt: now + 50 } } },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { timeoutMs: T_CUT, awaitingSince: now } },
  )[0].timelyProof, false);

  // A lower pending own turn between pending[0] and its confirming reply clears joint.
  const pkt3 = cutTurn(3, 'counter', cutSeller, { packetId: 'own-3', body: { price: { amount: '9', currency: 'DEM' } } }).packet;
  const twoPending = findTimelyProof(
    { B: now + 2 * T_CUT, submissions: { 'own-2': now }, proofs: { 'own-2': reply4.packet },
      first: { [reply4.messageHash]: { verdict: 'pass', verifiedAt: now + 50 } } },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }, { state: 'pending', packet: pkt3, queuedAt: now + 1 }],
      session: { timeoutMs: T_CUT, awaitingSince: now } },
  );
  assert.equal(twoPending[0].timelyProof, true);
  assert.equal(twoPending[0].joint, false);
});

test('recovery refuses corrupt submission and deadline records, checks colliding peer aborts, and guards post-verifyFinal stop', async () => {
  const baseLife = await lifecycleRecord();
  const proposal = { packet: { packetId: 'prop-rec' }, arrivedAt: now };
  const pkt2 = cutTurn(2, 'counter', cutSeller, { packetId: 'own-2', body: { price: { amount: '9', currency: 'DEM' } } }).packet;
  const invalidStop = cutTurn(102, 'abort', cutSeller, { packetId: 'stop-inv', body: { reason: 'invalid-message' } }).packet;

  // Corrupt submissions refuse with store both with and without wall rollback (never writing late or resuming).
  for (const submissions of [{ 'own-2': 'bad' }, { 'own-2': -1 }, { 'own-2': 1.5 }, 'bad', ['bad']]) {
    for (const rollback of [false, true]) {
      const wBadSub = memoryWorld({ B: now + 2 * T_CUT, lastClock: now + 100, submissions },
        { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { ...baseLife.session, timeoutMs: T_CUT, awaitingSince: now } }, baseLife);
      const hBadSub = recoveryHost(wBadSub.store);
      if (rollback) hBadSub.clock.wall = now + 50;
      const rBadSub = await recoverTalkJob(hBadSub.host, jobId);
      assert.deepEqual(rBadSub, { ok: false, code: 'store' });
      const saved = (await wBadSub.store.talk.load('seller', jobId)).record;
      assert.equal(saved.terminalCause, undefined);
    }
  }

  // Corrupt preStopDeadline or timeoutMs refuses with store; missing deadline on pending turn refuses with store.
  for (const talkExtra of [{ preStopDeadline: -1 }, { preStopDeadline: 'bad' }]) {
    const wBadPre = memoryWorld(talkExtra, {}, baseLife);
    assert.deepEqual(await recoverTalkJob(recoveryHost(wBadPre.store).host, jobId), { ok: false, code: 'store' });
  }
  const wBadT = memoryWorld({}, { session: { ...baseLife.session, timeoutMs: 'bad' } }, baseLife);
  assert.deepEqual(await recoverTalkJob(recoveryHost(wBadT.store).host, jobId), { ok: false, code: 'store' });

  const wMissingT = memoryWorld({ B: now + 2 * T_CUT, lastClock: now + 100 },
    { outbox: [{ state: 'pending', packet: pkt2, queuedAt: now }], session: { ...baseLife.session, timeoutMs: undefined } }, baseLife);
  const hMissingT = recoveryHost(wMissingT.store);
  hMissingT.clock.wall = now + 50;
  assert.deepEqual(await recoverTalkJob(hMissingT.host, jobId), { ok: false, code: 'store' });
  assert.equal((await wMissingT.store.talk.load('seller', jobId)).record.terminalCause, undefined);

  const wMissingPre = memoryWorld({ B: now + 2 * T_CUT, lastClock: now + 100, submissions: { 'stop-inv': now } },
    { outbox: [{ state: 'pending', packet: invalidStop, queuedAt: now }], session: { ...baseLife.session, timeoutMs: T_CUT, awaitingSince: now } }, baseLife);
  assert.deepEqual(await recoverTalkJob(recoveryHost(wMissingPre.store).host, jobId), { ok: false, code: 'store' });

  // Parseable peer abort colliding with record.outbox or processedMessages records channel-failure with proofs.
  const abortTurn = cutTurn(2, 'abort', cutBuyer, { packetId: 'pa-2', body: { reason: 'withdrawn' } });
  const peerAbort2 = abortTurn.packet;
  const first = { [abortTurn.messageHash]: { verifiedAt: now } };
  const wAbortOutbox = memoryWorld({ arrivals: { 'prop-rec': now }, first, staged: [peerAbort2] },
    { agreement: { finalized: true }, agreementProposal: proposal, outbox: [{ state: 'pending', packet: pkt2 }], updatedAt: now }, baseLife);
  const rAbortOutbox = await recoverTalkJob(recoveryHost(wAbortOutbox.store, {
    verifyTurn: () => ({ authenticated: true, reflected: false, peerAbort: true }),
  }).host, jobId);
  assert.equal(rAbortOutbox.value.terminalCause, 'channel-failure');
  const savedAO = (await wAbortOutbox.store.talk.load('seller', jobId)).record;
  assert.equal(savedAO.contradictions.at(-1).code, 'number_conflict');
  assert.equal(savedAO.contradictions.at(-1).proofs.length, 2);

  const wAbortSeen = memoryWorld({
    arrivals: { 'prop-rec': now },
    first, staged: [peerAbort2],
    processedMessages: [{ sequence: 2, messageHash: cutHash('prior-2') }],
  }, { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
  const rAbortSeen = await recoverTalkJob(recoveryHost(wAbortSeen.store, {
    verifyTurn: () => ({ authenticated: true, reflected: false, peerAbort: true }),
  }).host, jobId);
  assert.equal(rAbortSeen.value.terminalCause, 'channel-failure');
  const savedAS = (await wAbortSeen.store.talk.load('seller', jobId)).record;
  assert.equal(savedAS.contradictions.at(-1).code, 'number_conflict');
  assert.equal(savedAS.contradictions.at(-1).proofs.length, 2);

  // readStop throwing or returning non-boolean after verifyFinal refuses with store without saving closedAt.
  for (const second of [() => { throw new Error('stop'); }, () => 'not-bool']) {
    let calls = 0;
    const wStopErr = memoryWorld({ arrivals: { 'prop-rec': now } },
      { agreement: { finalized: true }, agreementProposal: proposal, updatedAt: now }, baseLife);
    const rStopErr = await recoverTalkJob(recoveryHost(wStopErr.store, {
      readStop: () => (calls++ === 0 ? false : second()),
    }).host, jobId);
    assert.deepEqual(rStopErr, { ok: false, code: 'store' });
    assert.equal((await wStopErr.store.talk.load('seller', jobId)).record.closedAt, undefined);
  }
});

const jobPath = (root, id) => join(root, sha256Hex('seller\0' + id));
const otherJob = index => jobId.slice(0, -2) + String(index).padStart(2, '0');

async function savedReview(t, review) {
  t.mock.method(Date, 'now', () => now);
  const dataDirectory = await configured(t);
  const { talk, record } = review;
  const store = await createTalkStore({ dataDirectory });
  assert.equal((await store.talk.create(talk)).status, 'created');
  const root = join(dataDirectory, 'seller', 'negotiation');
  const job = jobPath(root, talk.jobId);
  reviews.set(job, record);
  t.after(() => reviews.delete(job));
  const command = (...args) => cli(dataDirectory, 'approvals', 'talk', ...args);
  const list = async () => {
    const result = await cli(dataDirectory, 'approvals', 'list');
    assert.equal(result.code, 0, result.error);
    return JSON.parse(result.out);
  };
  return { dataDirectory, root, job, store, command, list };
}

test('Healthy questions remain visible and answerable beside held jobs', async t => {
  const review = await offered();
  const { dataDirectory, root, job, store, command, list } = await savedReview(t, review);
  const create = async talk => {
    assert.equal((await store.talk.create(talk)).status, 'created');
    return jobPath(root, talk.jobId);
  };
  const missing = await create({ ...initial(otherJob(1)), secrets: { openingSecret: 'opening-part' } });
  await fs.unlink(join(missing, 'secrets.json'));
  await fs.mkdir(join(await create(initial(otherJob(2))), 'lifecycle'), { mode: 0o700 });
  await fs.mkdir(jobPath(root, otherJob(3)), { mode: 0o700 });
  await fs.writeFile(join(await create(initial(otherJob(4))), 'stop.json'), '{}', { mode: 0o644 });
  const before = snapshotTree(root);
  const { complete, talks } = await list();
  assert.equal(talks.questions, 1);
  assert.equal(complete, false);
  assert.equal(talks.held, 4);
  assert.equal(talks.open, 5);
  assert.equal(talks.entries.filter(entry => entry.state === 'held' && entry.sentence === 'Check the saved job.').length, 4);
  assert.equal(talks.entries.find(entry => entry.jobId === jobId).decisionId, decisionId);
  const status = await cli(dataDirectory, 'status');
  assert.match(status.out, /open=5 questions=1 held=4/);
  assert.ok(status.out.includes(decisionId));
  assert.deepEqual(snapshotTree(root), before);
  assert.deepEqual(JSON.parse((await command(randomUUID(), 'accept')).error), { code: 'store' });
  const result = await command(decisionId, 'accept');
  assert.equal(result.code, 0, result.error);
  const saved = JSON.parse(await fs.readFile(join(job, 'decisions', decisionId + '.json'), 'utf8'));
  assert.deepEqual(saved, { target: question(review.talk, review.record, now), action: accept });
  assert.equal((await list()).talks.questions, 0);
});

test('A damaged neighbouring talk leaves the exact Agreement decision available', async t => {
  const review = await proposed();
  const { root, job, store, command, list } = await savedReview(t, review);
  const other = initial(otherJob(1));
  assert.equal((await store.talk.create(other)).status, 'created');
  await fs.unlink(join(jobPath(root, other.jobId), 'talk.json'));
  const { talks } = await list();
  const entry = talks.entries.find(row => row.jobId === jobId);
  assert.equal(entry.decisionId, decisionId);
  assert.equal(entry.agreement.agreementHash, review.agreementHash);
  const result = await command(decisionId, 'approveAgreement', entry.agreement.agreementHash);
  assert.equal(result.code, 0, result.error);
  const saved = await pendingTalkAction(job, review.talk, review.record, now);
  assert.equal(saved.agreementHash, review.agreementHash);
});

test('The report bound leaves retained decisions available to the operator', async t => {
  const { dataDirectory, root, job, command, list } = await savedReview(t, await offered());
  const opendir = fs.opendir;
  const hook = t.mock.method(fs, 'opendir', async (path, ...args) => {
    if (path !== root) return opendir(path, ...args);
    return (async function* entries() {
      for (let index = 0; index < REPORT_DIRECTORY_MAX_ENTRIES; index++) {
        yield { name: '.integrity.key.' + String(index).padStart(48, '0') + '.tmp', isFile: () => true };
      }
      yield* await opendir(path, ...args);
    })();
  });
  syncBuiltinESMExports();
  try {
    const { complete, talks } = await list();
    assert.equal(complete, false);
    assert.deepEqual(talks, { state: 'incomplete', cause: 'report_limit_exceeded' });
    assert.match((await cli(dataDirectory, 'status')).out, /talks: incomplete\{report_limit_exceeded\}/);
    const result = await command(decisionId, 'counter', example.counter);
    assert.equal(result.code, 0, result.error);
    const saved = JSON.parse(await fs.readFile(join(job, 'decisions', decisionId + '.json'), 'utf8'));
    assert.deepEqual(saved.action, parseTalkAction([decisionId, 'counter', example.counter]));
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

test('Passive commands preserve the exact Agreement review through restart and approval', async t => {
  const review = await proposed();
  const locator = 'review\x7f\x85\x9b\u2028\u2029';
  review.plan.draft.parties[0].vetRecordRef.anchor.locator = locator;
  const { dataDirectory, job, command, list } = await savedReview(t, review);
  const before = snapshotTree(dataDirectory);
  const read = async () => {
    const spy = installStatusReadSpy();
    try {
      const status = await cli(dataDirectory, 'status');
      const report = await cli(dataDirectory, 'approvals', 'list');
      assert.equal(status.code, 0, status.error);
      assert.equal(report.code, 0, report.error);
      assert.doesNotMatch(status.out + report.out, /[\x7f-\x9f\u2028\u2029]|sample-proof|identityBundle/);
      const { talks } = JSON.parse(report.out);
      assert.equal(talks.questions, 1);
      const [entry] = talks.entries;
      assert.equal(entry.decisionId, decisionId);
      assert.deepEqual(entry.agreement.terms, review.terms);
      assert.equal(entry.agreement.parties[0].vetRecordRef.anchor.locator, locator);
      assert.ok(status.out.includes(decisionId) && status.out.includes(review.agreementHash));
      assert.deepEqual(spy.changes, []);
      assert.deepEqual(spy.opens.filter(entry => writesWith(entry.flags)), []);
      return entry;
    } finally { spy.restore(); }
  };
  const first = await read();
  const reopened = await createTalkStore({ dataDirectory });
  assert.deepEqual((await reopened.talk.load('seller', jobId)).record, review.talk);
  assert.deepEqual(await read(), first);
  assert.deepEqual(snapshotTree(dataDirectory), before);
  const result = await command(decisionId, 'approveAgreement', review.agreementHash);
  assert.equal(result.code, 0, result.error);
  const saved = JSON.parse(await fs.readFile(join(job, 'decisions', decisionId + '.json'), 'utf8'));
  assert.deepEqual(saved.target, question(review.talk, review.record, now));
  assert.deepEqual(saved.action, parseTalkAction([decisionId, 'approveAgreement', review.agreementHash]));
  assert.equal((await list()).talks.questions, 0);
});

test('The CLI publishes a decline for a unique decision only', async t => {
  const review = await offered();
  const { root, job, store, command } = await savedReview(t, review);
  const duplicate = { ...initial(otherJob(1)), reviewTarget: review.talk.reviewTarget };
  assert.equal((await store.talk.create(duplicate)).status, 'created');
  assert.deepEqual(JSON.parse((await command(decisionId, 'decline')).error), { code: 'changed', sentence: rules.SELLER_SENTENCES.changed });
  await assert.rejects(fs.stat(join(job, 'decisions')), { code: 'ENOENT' });
  assert.equal((await store.talk.compareAndSwap('seller', duplicate.jobId, 0,
    { ...duplicate, revision: 1, reviewTarget: null })).status, 'written');
  const result = await command(decisionId, 'decline');
  assert.equal(result.code, 0, result.error);
  const saved = JSON.parse(await fs.readFile(join(job, 'decisions', decisionId + '.json'), 'utf8'));
  assert.deepEqual(saved.action, decline);
  await assert.rejects(fs.stat(join(jobPath(root, duplicate.jobId), 'decisions')), { code: 'ENOENT' });
});

test('An empty private store is readable and the account integrity file is required with records', async t => {
  const dataDirectory = await configured(t);
  const root = join(dataDirectory, 'seller', 'negotiation');
  const list = async () => JSON.parse((await cli(dataDirectory, 'approvals', 'list')).out);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  assert.deepEqual((await list()).talks.entries, []);
  assert.match((await cli(dataDirectory, 'status')).out, /open=0 questions=0/);
  await fs.chmod(root, 0o755);
  const unavailable = { state: 'unreadable', cause: 'store' };
  assert.deepEqual((await list()).talks, unavailable);
  await fs.chmod(root, 0o700);
  const store = await createTalkStore({ dataDirectory });
  for (const id of [jobId, otherJob(1)]) assert.equal((await store.talk.create(initial(id))).status, 'created');
  const path = join(root, 'integrity.key');
  await fs.unlink(path);
  assert.deepEqual((await list()).talks, unavailable);
  assert.match((await cli(dataDirectory, 'status')).out, /talks: unreadable\{store\}/);
  const stopResult = await cli(dataDirectory, 'approvals', 'talk', jobId, 'stop');
  assert.deepEqual(JSON.parse(stopResult.error), { code: 'store' });
  await assert.rejects(fs.stat(path), { code: 'ENOENT' });
});

test('The status header counts occupied places separately from the visible job rows', async t => {
  const { dataDirectory, command, store, list } = await savedReview(t, await offered());
  assert.equal((await command(jobId, 'stop')).code, 0);
  assert.equal((await list()).talks.open, 1);
  for (let index = 1; index <= STATUS_ROW_LIMIT; index++) {
    const talk = initial(otherJob(index));
    if (index === 2) talk.terminalCause = 'timeout';
    assert.equal((await store.talk.create(talk)).status, 'created');
    if (index !== 1) continue;
    const { signatureSlots, agreementApproval, closedAt, purchase } = transferred;
    assert.equal((await store.talk.compareAndSwap('seller', talk.jobId, 0, { ...talk, revision: 1, signatureSlots, agreementApproval, closedAt,
      purchase: { ...purchase, jobId: talk.jobId, operationId: talk.jobId } })).status, 'written');
  }
  const { talks } = await list();
  // The purchase left the pool. A saved timeout without a reservation review still holds its place.
  assert.equal(talks.open, STATUS_ROW_LIMIT);
  assert.equal(talks.entries.length, STATUS_ROW_LIMIT + 1);
  const status = await cli(dataDirectory, 'status');
  assert.ok(status.out.includes('places=' + talks.open + ' of ' + negotiation.maxOpenTalks));
  assert.equal(status.out.split('\n').filter(line => line.includes('"jobId"')).length, STATUS_ROW_LIMIT);
  assert.match(status.out, /\.\.\. and 1 more/);
});

test('Payment wording requires a talk still before purchase and payment', async () => {
  const { talk, record } = await proposed();
  delete record.agreementProposal;
  assert.equal(talkView(talk, record, null, now).sentence, 'Price agreed. Nothing paid.');
  for (const mark of [{ payment: {} }, { paid: true }, { commitmentIntent: {} }, { purchase: {} }]) {
    assert.equal(talkView({ ...talk, ...mark }, record, null, now).sentence, 'Price agreed.');
  }
});

test('Recovery uses the saved check time at the proposal limit across an interrupted end write', async () => {
  const life = await lifecycleRecord();
  const own = cutTurn(2, 'counter', cutSeller, { packetId: 'own' });
  const peer = cutTurn(2, 'offer', cutBuyer, { packetId: 'peer' });
  const until = now + life.session.timeoutMs;
  for (const verifiedAt of [until, until + 1, 'unreadable']) {
    const timely = verifiedAt === until;
    const cause = timely ? 'channel-failure' : 'timeout';
    for (const after of [false, true]) {
      const w = memoryWorld({
        B: until + 100, staged: [peer.packet], first: { [peer.messageHash]: { verifiedAt } },
      }, {
        agreement: { finalized: true }, agreementProposal: { packet: { packetId: 'proposal' }, arrivedAt: now },
        outbox: [{ state: 'pending', packet: own.packet }], updatedAt: now,
      }, life);
      w.state.crashOn = { after, match: next => next.terminalCause !== undefined };
      const host = recoveryHost(w.store, { wall: () => until + 2 }).host;
      assert.deepEqual(await recoverTalkJob(host, jobId), { ok: false, code: 'store' });
      assert.equal(w.state.talk.terminalCause, after ? cause : undefined);
      assert.equal(w.state.talk.evidence.length + w.state.talk.contradictions.length, Number(after));
      const recovered = await recoverTalkJob(recoveryHost(w.reopen()).host, jobId);
      assert.equal(recovered.value.terminalCause, cause);
      assert.equal(recovered.value.allowComplete, false);
      const { contradictions, evidence, closedAt } = w.state.talk;
      assert.equal(closedAt, undefined);
      assert.equal(contradictions.length, Number(timely));
      assert.equal(evidence.length, Number(!timely));
      const [proof] = timely ? contradictions : evidence;
      if (!timely) assert.equal(proof.kind, 'late-contradiction');
      assert.equal(proof.code, 'number_conflict');
      assert.deepEqual(proof.proofs.map(p => p.packet), [own.packet, peer.packet]);
    }
  }
});
