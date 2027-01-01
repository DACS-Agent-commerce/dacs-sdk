import { twoSidedHostSource as hostSource } from '../../dacs-seller/test/helpers/two-sided-own-run.mjs';
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { useTP2 } from './helpers/next-profile.mjs';

useTP2();
const { approved, digestOf, policy } = await import('./helpers/approved-policy.mjs');
const policyDigest = digestOf(policy);
approved.push(policyDigest);
const { committedPurchase, loseReport, protocolOf, savedReport, PAYMENTS, effectsOf, ONE_OF_EACH, REFUSED, IN_PROGRESS, viewOf } = await import('./helpers/paid-access-world.mjs');
const { acceptedReceipt } = await import('./helpers/purchase-receipt.mjs');
const { REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { PAID_WRITE_FEE_CEILING_OS } = await import('../src/index.mjs');
const { FIXTURE_RECEIPT_LIMITS } = await import('./helpers/wire-client-fixture.mjs');
const { RECEIPT_FEE_CEILINGS } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');

// The approved values as the program digests them: the saved terms and this buyer's fee limits.
const approvedValues = ({ terms, termsHash }) => sha256Hex(canonicalize({ terms, termsHash, feeLimits: { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
  receiptFeeCeilings: RECEIPT_FEE_CEILINGS, buyerMandateCapOs: FIXTURE_RECEIPT_LIMITS.buyerMandateCapOs } }));

async function purchase(t, { buyerUpdated = false, restart = false, restoreBuyer = false } = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-versions-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = (name) => join(directory, name);
  const directories = { data: file('data'), wallet: file('wallet') };
  for (const dir of Object.values(directories)) mkdirSync(dir, { mode: 0o700 });
  let railAuthority;
  const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
  const paidHost = { hostSource, nativeOptions: { directories, vetMode: 'counterparty', policyDigest }, capabilities(built) {
    railAuthority = built.railAuthority;
    return built;
  } };
  const world = await committedPurchase(t, { agreementContext: AGREEMENT_CONTEXT_SOURCE, world: { checked: policy, paidHost } });
  const { b, p, minute } = world;
  // The program saves its digest of the approved values at the session's begin, over terms that are two-sided from the start.
  // This world marks its order only after the commitment, so the same digest is taken again over the marked terms.
  const { valuesDigest } = b.stored(p.id).state.protocol.sessionBegin.approvalSnapshot;
  assert.equal(valuesDigest, approvedValues(b.stored(p.id)), 'the digest the program saved at the begin');
  await b.savedAsChecked(p);
  const { sessionBegin } = b.stored(p.id).state.protocol;
  b.seedProtocol(p.id, { sessionBegin: { ...sessionBegin, approvalSnapshot: { ...sessionBegin.approvalSnapshot, valuesDigest: approvedValues(b.stored(p.id)) } } });
  assert.equal(b.stored(p.id).terms.protocol.partyCheck, 'two-sided');
  await loseReport(world, p, { approved: 20, paid: 21 });
  assert.ok(railAuthority);
  const request = savedReport(b), { terms } = b.stored(p.id), earlier = terms.protocol.wireProfile;
  assert.deepEqual(JSON.parse(request).delegation.payload.profile, earlier);
  assert.equal(earlier.revision, 'TP-2');
  assert.equal(earlier.modules.CORE, '0.3');
  minute(31);
  assert.ok(b.now() > protocolOf(b, p).sessionDelegation.payload.expiresAt);
  await b.native.host().close();
  if (buyerUpdated) b.db.prepare('VACUUM INTO ?').run(file('buyer.sqlite'));
  const sourceBinding = { network: terms.network, chainIdentity: terms.domain.chainIdentity, transportBinding: terms.protocol.transportBinding };
  const order = { id: p.id, jobId: p.jobId, token: p.token };
  const restoreNode = () => {
    const { node } = deserialize(readFileSync(file('chain')));
    b.native.node.restore({ ...node, applied: node.applied.slice(b.native.node.applied.length) });
  };
  writeFileSync(file('chain'), serialize(b.native.retain()));
  writeFileSync(file('events'), '');
  const events = () => readFileSync(file('events'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const stops = restart ? [] : null;
  let accepted, buyerMissing = restoreBuyer;
  for (;;) {
    writeFileSync(file('start'), serialize({ earlier, policyDigest, railAuthority, sourceBinding, now: b.now(), buyerUpdated, buyerMissing, stops, purchase: order, request }));
    const offset = events().length;
    const child = fork(new URL('./helpers/updated-purchase.mjs', import.meta.url), [directory], { execArgv: [] });
    const exit = once(child, 'exit');
    const first = await Promise.race([once(child, 'message').then(([value]) => value), exit]);
    assert.equal(typeof first, 'string', 'the updated program started');
    if (buyerUpdated) {
      assert.equal(first, 'accepted');
      assert.deepEqual(await exit, [0, null]);
      restoreNode();
      accepted = events().at(-1).accepted;
      break;
    }
    b.native.host = () => ({ url: first });
    const stopped = () => events().slice(offset).some((event) => event.stop);
    // A report can be answered in progress. Share the latest blocks on every signed answer.
    const shareBlocks = async (answer) => {
      b.changeNext(PAYMENTS, shareBlocks);
      if (answer.headers['x-dacs-session-answer']) restoreNode();
      // An unsigned 408 can trigger another report in the same recheck. End this seller
      // after its first refusal, once the submission behind that refusal has delivered.
      if (buyerMissing && answer.status === REFUSED.status && events().slice(offset).some((event) => event.missing)) {
        child.send('close');
        await exit;
      }
      return answer;
    };
    const advanceTo = async (at) => {
      b.advanceBoth(at - b.now());
      const reply = once(child, 'message');
      child.send({ now: b.now() });
      const [sellerNow] = await Promise.race([reply, exit]);
      if (stopped()) return;
      assert.ok(Number.isSafeInteger(sellerNow) && sellerNow >= at, 'the seller reached the buyer retry time');
    };
    try {
      const receiptLock = join(directories.data, 'seller', 'sdk-receipts', 'seller-receipts.lock');
      let waitedLock = false;
      for (let turn = 0; turn < 20 && !stopped(); turn++) {
        b.changeNext(PAYMENTS, shareBlocks);
        await p.call('protocolRecheck');
        if (stopped()) break;
        const protocol = protocolOf(b, p), reason = protocol.attempts.at(-1).reason;
        if (protocol.paymentProgress?.lateAfterLookup) {
          await advanceTo(b.now() + REASK_GAP_MS);
          continue;
        }
        if (reason === IN_PROGRESS.reason) { await new Promise((resolve) => setTimeout(resolve, 1000)); continue; }
        if (protocol.stage === 'payment-observed' && !waitedLock && existsSync(receiptLock)) {
          waitedLock = true;
          const waitMs = Math.max(0, 31_000 - (Date.now() - statSync(receiptLock).mtimeMs));
          if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }
        if (['delivered-evidence-pending', 'native-payment-evidence-held'].includes(protocol.stage) || reason === 'payment_evidence_pending') {
          // Late reports hold the seller's job lock without opening a wire journal attempt.
          const until = performance.now() + 120_000;
          while (!stopped() && b.native.lockedJobs().includes(p.jobId)) {
            assert.ok(performance.now() < until, 'the seller finished the late report');
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          if (stopped()) break;
          const retryAt = protocol.deliveredPending?.retryAt;
          if (retryAt && retryAt > b.now()) await advanceTo(retryAt);
          else await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        break;
      }
    } finally {
      if (child.connected && !stopped()) child.send('close');
      await exit;
    }
    const [code, signal] = await exit;
    if (signal !== 'SIGKILL') {
      assert.equal(code, 0);
      accepted = acceptedReceipt(b, p, request);
      break;
    }
    // The stop at the ready write precedes its reply to the buyer.
    const stage = stops?.includes('delivery ready') ? 'delivered-evidence-pending' : 'payment-observed';
    if (buyerMissing) {
      assert.equal(events().at(-1).stop, 'delivered without an answer');
      restoreNode();
      const { host } = b.relayed(PAYMENTS).at(-1);
      assert.deepEqual({ status: host.status, text: host.body.toString(), proof: host.headers['x-dacs-session-answer'] ?? null,
        peer: host.headers['x-dacs-seller-peer'] ?? null }, REFUSED);
      assert.ok(events().some((event) => event.missing === JSON.parse(request).delegation.payload.buyer));
      assert.equal(effectsOf(b, p).deliverable, 1);
      assert.match(viewOf(b, p).next, /^paid, delivery not confirmed yet; do not pay again/);
      buyerMissing = false;
    } else {
      const point = events().at(-1).stop;
      assert.ok(point && !stops.includes(point), point);
      stops.push(point);
    }
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', stage], stops?.at(-1));
    assert.equal(events().filter((event) => event.signed).length, 0);
    b.advanceBoth(61_000);
    b.restart();
  }
  const tape = events();
  const pending = tape.filter((event) => event.pending).map((event) => event.pending);
  assert.equal(pending.length, restart ? 2 : 1);
  assert.equal(new Set(pending).size, 1, 'the prepared answer is unchanged on restart');
  if (restoreBuyer) {
    const unsigned = tape.filter((event) => event.unsigned);
    assert.equal(unsigned.length, 1);
    const unsignedAnswer = JSON.parse(unsigned[0].unsigned).result.answer;
    if (unsigned[0].unsigned !== pending[0]) {
      assert.ok(unsignedAnswer.reason === IN_PROGRESS.reason || (unsignedAnswer.status === 'held' && unsignedAnswer.reason === 'payment_evidence_pending'),
        unsigned[0].unsigned);
    }
  }
  assert.deepEqual(tape.filter((event) => event.signed), [{ signed: accepted, receipts: 1 }]);
  const writes = tape.filter((event) => event.name === 'write');
  const signatures = tape.filter((event) => event.name === 'walletSigned');
  const payments = writes.filter((event) => event.address.startsWith('dacs4:payment:'));
  assert.equal(writes.length, 3);
  assert.deepEqual({ ...effectsOf(b, p), evidenceSigned: signatures.length, evidenceSent: payments.length }, ONE_OF_EACH);
  assert.equal(payments[0].bytesHash, signatures[0].bytesHash);
  if (restart) {
    for (const point of ['settlement bound', 'receipt granted', 'payment taken', 'payment publication intent', 'wallet signed',
      'payment written', 'payment publication', 'payment receipt', 'fulfilment created', 'permit consumed', 'deliverable written',
      'delivery signature intent', 'delivery ready', 'delivery evidence', 'evidence written', 'delivered', 'answer prepared']) {
      if (point === 'payment publication' && stops.includes('payment written')) continue;
      assert.ok(stops.includes(point), point);
    }
    assert.ok(stops.some((point) => point.startsWith('claimCheckpoint ')));
    assert.ok(stops.some((point) => point.startsWith('transition ')));
  }
}

test('the updated seller completes a late payment under the signed purchase profile', (t) => purchase(t));
test('the updated seller resumes the same payment after each saved step', (t) => purchase(t, { restart: true }));
test('an updated buyer accepts the late answer under the saved approval', (t) => purchase(t, { buyerUpdated: true }));
test('the seller delivers once and signs the same late answer after restart when buyer enrolment returns', (t) => purchase(t, { restoreBuyer: true }));
