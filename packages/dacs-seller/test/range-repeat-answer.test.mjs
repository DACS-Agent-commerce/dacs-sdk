// A buyer that repeats its commitment request after the seller has stored the answer. The command and its rows are the real ones; the
// answer's sources are read by a real seller agent over its real stores. The session, its keys and the dispatch are stand-ins. Nothing
// reaches a network.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { readySeller } from './helpers/delivery-ready-seller.mjs';
import { JOB, RECEIPT_FEE_CEILINGS, buyer, seller } from './helpers/protocol-fixture.mjs';
import { rangeSeller } from './helpers/range-paid-seller.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const { createDelegatedCommand } = await import('../src/dacs/seller-delegated-command.mjs');
const { COUNTERPARTY_WAIT_MS } = await import('../src/devnet-demo/agreement-context.mjs');
const { createOperatorBuyerAccess } = await import('../src/devnet-demo/buyer-access.mjs');
const { buildRfqCommitmentResponse, rfqSellerReceiptOf } = await import('../src/dacs/negotiation/commitment-checks.mjs');

const other = value => sha256Hex('TEST-other ' + value);

/** The real command in front of the seller `w`, over its own database. `seen` counts what it signs and dispatches. */
function command(t, w, text) {
  const db = new DatabaseSync(':memory:'), now = w.f.config.now, { agreement, agreementHash } = w.state.loadSession(JOB);
  t.after(() => db.close());
  const expiresAt = now() + 3_600_000, parties = { jobId: JOB, buyer: buyer.claim, seller: seller.claim, listingPin: agreement.listingRef };
  const held = { ...parties, contextScopeHash: other('context'), agreementHash }, session = { status: 'live', generation: 1, expiresAt };
  const tx = { db, assertLease() {}, readSession: () => session }, seen = { runs: 0, envelopes: 0, answers: 0 };
  const handle = { range: true, registerSchema: (_, sql) => db.exec(sql), withRequestCheck: (_request, recheck, sign) => { recheck(); return sign(); },
    transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = work(tx); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
    } };
  const endpoint = 'https://seller.example.invalid', gate = () => ({ jobId: JOB, generation: 1, scope: { ...held, endpoint } });
  const made = createDelegatedCommand({ handle, hostLease: { assertCurrent() {} }, sessions: { state: () => session }, sessionStore: { delegatedDigest: sha256Hex },
    capabilities: { requireDelegatedCapability: gate, requirePaymentReadback: gate }, listing: { seller: { publicEndpoint: endpoint } }, now,
    endpointProof: { current() {}, async signEnvelope({ request }) { seen.envelopes++; return { envelope: { payload: request } }; } },
    rows: { commitment: { path: paths.commitments, rebuild: ({ payload }) => ({ wireBody: payload, agreementHash }) } } });
  const delegation = { payload: { version: '1', kind: 'seller-session-delegation', ...parties, sessionPublicKey: '56'.repeat(32), notBefore: now(), expiresAt, profile: PUBLIC_PROFILE }, signature: 'TEST' };
  // The same ID and the same bytes each time, unless `change` names another scope.
  const ask = (change = {}) => {
    const sent = { capability: 'TEST-capability', requestId: 'first', scope: { ...held, route: paths.commitments, expiresAt, ...change }, delegation,
      body: { jobId: JOB, route: paths.commitments, payload: { jobId: JOB } } };
    const body = { ...sent, bodyHash: sha256Hex(canonicalize(sent)) };
    return made.command({ body, rawBody: Buffer.from(canonicalize(body)), agent: w.agent, wire: { binding: { profile: PUBLIC_PROFILE } },
      signCommandAnswer: () => { seen.answers++; return 'TEST-answer'; },
      // The seller's answer comes after the buyer has stopped waiting for it.
      async dispatchSellerCommand({ request }) { seen.runs++; w.f.advance(COUNTERPARTY_WAIT_MS + 1); return { status: 200, text, openedRequest: request.payload }; } });
  };
  return { ask, rows: () => db.prepare('SELECT * FROM delegated_command_requests').all(), seen };
}

/** The seller `w` whose first commitment request ended with `text` as its stored answer. */
async function answered(t, w, text) {
  const { ask, rows, seen } = command(t, w, text), first = await ask();
  assert.equal(first.status, 200);
  assert.equal(canonicalize(JSON.parse(first.text).result.answer), canonicalize(JSON.parse(text)));
  assert.deepEqual(rows().map(row => row.state), ['completed']);
  assert.deepEqual(seen, { runs: 1, envelopes: 1, answers: 1 });
  // Everything a repeat could sign, send or save: the command rows, the saved order, the anchored records and the wallet's transactions.
  const kept = () => JSON.stringify({ rows: rows(), seen, session: w.state.loadSession(JOB), anchors: [...w.f.local.rows], signed: w.f.signed.length, applied: w.node.applied.length });
  return Object.assign(w, { ask, first, kept });
}

const talkAnswer = ({ commitment, agreement }) => {
  const sellerReceipt = rfqSellerReceiptOf(agreement, RECEIPT_FEE_CEILINGS);
  const made = buildRfqCommitmentResponse({ commitment, receipt: commitment.anchorReceipt, sellerReceipt: sellerReceipt.value });
  assert.equal(made.ok, true, made.code);
  return made.value;
};

async function talk(t, edit = () => {}) {
  const w = await rangeSeller(t), { agreement, agreementHash } = await w.order();
  // The record of the deal, which the talk leaves in the saved order. The agent reads the order as its own from its next start on.
  await w.change(JOB, session => { session.rangeDeal = { agreement, agreementHash, boundGeneration: 1, adopted: { agreementHash } }; });
  await w.restart();
  const answer = talkAnswer(w.session());
  edit(answer);
  return answered(t, w, JSON.stringify(answer));
}

/** The repeat is refused with `expected`, and nothing was signed, sent or saved. */
async function refused(w, expected) {
  const before = w.kept();
  await assert.rejects(w.ask(), expected);
  assert.equal(w.kept(), before);
}
const source = cause => ({ code: 'seller_source_unavailable', status: 503, cause });

test('a talk buyer that asks again after the answer was stored late gets the stored answer, byte for byte, with nothing signed or written', async t => {
  const w = await talk(t), before = w.kept();
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    assert.deepEqual(await w.ask(), w.first);
    assert.equal(w.kept(), before);
  }
  w.checkCreates();
});

for (const [name, edit] of [
  ['commitment', answer => { answer.commitment.committedAt += 1; }],
  ['receipt', answer => { answer.receipt.blockRef.timestamp += 1; }],
  ['Agreement hash', answer => { answer.sellerReceipt.agreementHash = other('agreement'); }],
  ...['commitment', 'receipt', 'sellerReceipt'].map(field => ['answer without its ' + field, answer => { delete answer[field]; }]),
]) test('a talk repeat is refused for a different stored ' + name, async t => {
  await refused(await talk(t, edit), source('changed'));
});

for (const [cause, answer] of [
  ['absent', async () => ({ status: 'absent' })],
  ['changed', async (read, input) => { const row = await read(input); return { ...row, artifact: { ...row.artifact, agreementHash: other('agreement') } }; }],
  ['unavailable', async () => { throw new Error('TEST source unavailable'); }],
]) test('a talk repeat is refused while the chain read says ' + cause + ' and answered once it is back', async t => {
  const w = await talk(t), anchor = w.f.config.nativeArtifactAnchor, read = anchor.readRetained;
  anchor.readRetained = input => answer(read, input);
  try { await refused(w, source(cause)); } finally { anchor.readRetained = read; }
  assert.deepEqual(await w.ask(), w.first);
});

test('a talk repeat is refused while another buyer is the admitted one of the job', async t => {
  const w = await talk(t), admit = wallet => w.restart({ buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: () => wallet.address }) });
  await admit(seller);
  await refused(w, { code: 'buyer_access_closed', status: 409 });
  await admit(buyer);
  assert.deepEqual(await w.ask(), w.first);
  const before = w.kept();
  await assert.rejects(w.ask({ buyer: seller.claim }), { code: 'session_scope_refused' });
  assert.equal(w.kept(), before);
});

test('a talk repeat is refused when the session is closed', async t => {
  const w = await talk(t);
  await w.change(JOB, session => { session.signatureCommitmentClosed = { test: true }; });
  await w.restart();
  await refused(w, source('absent'));
});

test('a fixed-price repeat answers the same bytes, and the answer of a talk is none for a fixed-price order', async t => {
  const seen = await readySeller(t);
  await seen.purchase();
  const text = JSON.stringify(await seen.agent.commit({ jobId: JOB })), w = await answered(t, seen, text), before = w.kept();
  assert.equal(JSON.parse(text).status, 'committed');
  assert.deepEqual(await w.ask(), w.first);
  assert.equal(w.kept(), before);
  const outcome = { status: 200, text: canonicalize(talkAnswer(w.state.loadSession(JOB))) };
  await assert.rejects(w.agent.revalidateCompletedAnswer({ path: paths.commitments, jobId: JOB, outcome }), source('changed'));
});
