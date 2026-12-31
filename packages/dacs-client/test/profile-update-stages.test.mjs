import '../../../test/wire/privateProfile.mjs';
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serialize } from 'node:v8';
import { useTP2 } from './helpers/next-profile.mjs';

useTP2();
const { committedPurchase, recordPayment, protocolOf, effectsOf, ONE_OF_EACH, PAYMENTS, recheck } = await import('./helpers/paid-access-world.mjs');
const { workEnded } = await import('../../dacs-seller/test/helpers/payment-expiry-world.mjs');
const { sessionAdmissionProblem, SELLER_PROFILE } = await import('../../dacs-seller/src/dacs/session-admission.mjs');

const CHILD = new URL('./helpers/stage-update-child.mjs', import.meta.url);
const sync = (node, state) => node.restore({ ...state, applied: state.applied.slice(node.applied.length) });
const finishPending = async (b, p, dataDirectory = b.native.dataDirectory) => {
  const pending = protocolOf(b, p).deliveredPending;
  if (!pending) return;
  await workEnded({ native: { dataDirectory, listing: b.native.listing }, s: { jobId: p.jobId } });
  b.advanceBoth(Math.max(0, pending.retryAt - b.now()));
};

function makeDir(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-stages-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = (name) => join(directory, name);
  const directories = { data: file('data'), wallet: file('wallet') };
  const buyerDirectories = { data: file('buyer-data'), wallet: file('buyer-wallet') };
  for (const dir of [...Object.values(directories), ...Object.values(buyerDirectories), file('buyer')]) mkdirSync(dir, { mode: 0o700 });
  return { directory, file, directories, buyerDirectories };
}

const saveStart = (file, payload) => writeFileSync(file('start'), serialize(payload));

async function runChild(directory, { waitExit = true, expectKill = false, onRead, t } = {}) {
  const child = fork(CHILD, [directory], { serialization: 'advanced' });
  t?.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exit = once(child, 'exit');
  let message;
  for (;;) {
    const [incoming] = await Promise.race([once(child, 'message'), exit.then(([code, sig]) => { throw new Error(`child exited early: ${code} ${sig}`); })]);
    if (incoming?.read && onRead) { child.send(onRead()); continue; }
    message = incoming;
    break;
  }
  if (waitExit) assert.deepEqual(await exit, expectKill ? [null, 'SIGKILL'] : [0, null]);
  return { child, exit, message };
}

async function setupPreProposal(t) {
  const { directory, file, directories } = makeDir(t);
  saveStart(file, { mode: 'setup-pre-proposal', stage: 'setup', directories });
  const { message } = await runChild(directory, { expectKill: true, t });
  return { directory, file, directories, ...message };
}

test('both sides updated before proposal continue a kept TP-2 admission to paid and delivered with one signature', async (t) => {
  const s = await setupPreProposal(t);
  saveStart(s.file, { mode: 'both', stage: 'pre-proposal', keepEarlier: true, killAtEnd: true, earlier: s.earlier, railAuthority: s.railAuthority,
    sourceBinding: s.sourceBinding, now: s.now, order: s.order, directories: s.directories, presentationSignature: s.presentationSignature, answers: s.answers });
  const { message } = await runChild(s.directory, { expectKill: true, t });
  assert.equal(message.delivered, true);
});

test('both sides updated before proposal refuse an unkept TP-2 admission and leave purchase unchanged', async (t) => {
  const s = await setupPreProposal(t);
  saveStart(s.file, { mode: 'both', stage: 'pre-proposal', keepEarlier: false, earlier: s.earlier, railAuthority: s.railAuthority,
    sourceBinding: s.sourceBinding, now: s.now, order: s.order, directories: s.directories, presentationSignature: s.presentationSignature, answers: s.answers });
  const { message } = await runChild(s.directory, { t });
  assert.equal(message.refused, true);
});

test('sessionAdmissionProblem binds saved admissions only to active or kept purchase profiles', () => {
  const buyer = 'did:demos:agent:' + 'a'.repeat(64), seller = 'did:demos:agent:' + 'b'.repeat(64);
  const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) };
  const answer = { disposition: 'admitted', jobId: 'TEST-job-1', buyer, buyerBundleHash: 'd'.repeat(64), listingPin,
    participants: [{ role: 'buyer', claim: buyer, ...SELLER_PROFILE }, { role: 'seller', claim: seller, ...SELLER_PROFILE }] };
  const expected = { jobId: answer.jobId, buyer, buyerBundleHash: answer.buyerBundleHash, seller, listingPin };
  assert.equal(sessionAdmissionProblem(answer, expected), null);
  assert.match(sessionAdmissionProblem(answer, { ...expected, purchaseProfile: null }), /not active or kept/);
  assert.match(sessionAdmissionProblem(answer, { ...expected, purchaseProfile: { id: 'dacs-testnet-tp1', revision: 'TP-1', base: SELLER_PROFILE.standardRevision, chainIdentity: 'e'.repeat(64), pinVersion: 'TEST-pin', modules: SELLER_PROFILE.documentVersions } }), /not active or kept/);
});

async function runReportedStage(t, party) {
  const { directory, file, directories, buyerDirectories } = makeDir(t);
  let railAuthority;
  const paidHost = { nativeOptions: { directories }, capabilities(built) { railAuthority = built.railAuthority; return built; } };
  const world = await committedPurchase(t, { world: { paidHost } });
  const { b, p, txHash } = await recordPayment(world, 3);
  const { terms } = b.stored(p.id), earlier = terms.protocol.wireProfile;
  const sourceBinding = { network: terms.network, chainIdentity: terms.domain.chainIdentity, transportBinding: terms.protocol.transportBinding };
  const order = { id: p.id, jobId: p.jobId, token: p.token };
  if (party === 'seller' || party === 'both') await b.native.host().close();
  if (party === 'buyer' || party === 'both') b.db.prepare('VACUUM INTO ?').run(file('buyer.sqlite'));
  writeFileSync(file('chain'), serialize(b.native.retain()));
  if (party === 'both') {
    saveStart(file, { mode: 'both', stage: 'reported', killAtEnd: true, earlier, railAuthority, sourceBinding, now: b.now(), order, directories, txHash });
    assert.equal((await runChild(directory, { expectKill: true })).message.delivered, true);
  } else if (party === 'seller') {
    saveStart(file, { mode: 'seller', stage: 'reported', earlier, railAuthority, sourceBinding, now: b.now(), order, directories, txHash });
    const { child, exit, message: url } = await runChild(directory, { waitExit: false, t });
    b.native.host = () => ({ url });
    b.native.node.script.programRead = null;
    const syncAfter = (answer) => {
      b.changeNext(PAYMENTS, syncAfter);
      child.send('read');
      return Promise.race([once(child, 'message'), exit.then(() => { throw new Error('seller exited'); })])
        .then(([state]) => { sync(b.native.node, state); return answer; });
    };
    b.changeNext(PAYMENTS, syncAfter);
    for (let turn = 0; turn < 10 && protocolOf(b, p).stage !== 'delivered'; turn++) { await finishPending(b, p, directories.data); await recheck(b, p); }
    assert.equal(protocolOf(b, p).stage, 'delivered');
    assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
    child.send('kill');
    assert.deepEqual(await exit, [null, 'SIGKILL']);
  } else {
    b.native.node.script.programRead = null;
    saveStart(file, { mode: 'buyer', stage: 'reported', killAtEnd: true, earlier, railAuthority, sourceBinding, now: b.now(), order, directories: buyerDirectories, sellerDataDirectory: directories.data, txHash, sellerUrl: b.native.host().url });
    const { message } = await runChild(directory, { expectKill: true, onRead: () => b.native.node.retain(), t });
    assert.equal(message.delivered, true);
  }
}

for (const party of ['seller', 'buyer', 'both']) {
  test(`reported purchase waiting for delivery completes across ${party} update with restart`, (t) => runReportedStage(t, party));
}

async function runDeliveredStage(t, party) {
  const { directory, file, directories, buyerDirectories } = makeDir(t);
  let railAuthority;
  const paidHost = { nativeOptions: { directories }, capabilities(built) { railAuthority = built.railAuthority; return built; } };
  const world = await committedPurchase(t, { world: { paidHost } });
  const { b, p, minute } = world;
  minute(3);
  await b.handOff(p);
  const txHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  for (let turn = 0; turn < 10 && protocolOf(b, p).stage !== 'delivered'; turn++) { await finishPending(b, p, directories.data); await recheck(b, p); }
  assert.equal(protocolOf(b, p).stage, 'delivered');
  const { terms } = b.stored(p.id), earlier = terms.protocol.wireProfile;
  const sourceBinding = { network: terms.network, chainIdentity: terms.domain.chainIdentity, transportBinding: terms.protocol.transportBinding };
  const order = { id: p.id, jobId: p.jobId, token: p.token };
  if (party === 'seller' || party === 'both') await b.native.host().close();
  if (party === 'buyer' || party === 'both') b.db.prepare('VACUUM INTO ?').run(file('buyer.sqlite'));
  writeFileSync(file('chain'), serialize(b.native.retain()));
  if (party === 'both') {
    saveStart(file, { mode: 'both', stage: 'delivered', killAtEnd: true, revision: 'TEST-next', earlier, railAuthority, sourceBinding, now: b.now(), order, directories, txHash, expectedReadbacks: 1 });
    assert.deepEqual((await runChild(directory, { expectKill: true, t })).message, { readbacks: 1, deliveryEvents: 1 });
    saveStart(file, { mode: 'both', stage: 'delivered', killAtEnd: true, revision: 'TEST-next-2', earlier, railAuthority, sourceBinding, now: b.now(), order, directories, txHash, expectedReadbacks: 2 });
    assert.deepEqual((await runChild(directory, { expectKill: true, t })).message, { readbacks: 2, deliveryEvents: 1 });
  } else if (party === 'seller') {
    saveStart(file, { mode: 'seller', stage: 'delivered', earlier, railAuthority, sourceBinding, now: b.now(), order, directories, txHash });
    const { child, exit, message: url } = await runChild(directory, { waitExit: false, t });
    b.native.host = () => ({ url });
    await recheck(b, p);
    assert.equal(protocolOf(b, p).delivery.status, 'delivered');
    assert.equal(b.events(p.id).filter(({ type }) => type === 'protocol_delivery').length, 1);
    child.send('kill');
    assert.deepEqual(await exit, [null, 'SIGKILL']);
  } else {
    saveStart(file, { mode: 'buyer', stage: 'delivered', killAtEnd: true, earlier, railAuthority, sourceBinding, now: b.now(), order, directories: buyerDirectories, sellerDataDirectory: directories.data, txHash, sellerUrl: b.native.host().url, expectedReadbacks: 1 });
    assert.deepEqual((await runChild(directory, { expectKill: true, onRead: () => b.native.node.retain(), t })).message, { readbacks: 1, deliveryEvents: 1 });
  }
}

for (const party of ['seller', 'buyer', 'both']) {
  test(`delivered purchase stays readable across ${party} update with restart and deduplicates readback`, (t) => runDeliveredStage(t, party));
}
