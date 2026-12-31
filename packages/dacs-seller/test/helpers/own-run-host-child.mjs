// Child of seller-own-delivery.test.mjs: one real seller host whose paid order is stopped right after one saved step, or which finishes the
// order after a restart with nobody asking, or once its buyer asks again (`spec.buyerAsks`). The steps are the saves themselves: each commit of the seller's state and of the wallet journal,
// each row the artifact anchor's journals keep, and each save of the core's delivery record and receipts. `spec.kill` names the step (`name number`) at which the process ends itself with SIGKILL.
import { appendFileSync, promises, readFileSync, readdirSync, utimesSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_DOMAINS } from '@kynesyslabs/dacs/wire';
import { OTHER } from './reservation-accounting-fixture.mjs';
import { canonicalize, sha256Hex, paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { nativePaymentWorld } from './native-payment-wire-fixture.mjs';

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8')), cleanups = [];
const record = (entry) => appendFileSync(spec.tape, `${JSON.stringify(entry)}\n`);
const SWEEP_MS = 60_000, sweeps = [], { setInterval: every } = globalThis;
globalThis.setInterval = (run, ms, ...rest) => { if (ms === SWEEP_MS) sweeps.push(run); return every(run, ms, ...rest); };

let world = null, order = null;
const seen = new Map();
const signedDeliverables = () => new Set([...world.anchors.sourceJournal.rows].filter(([, row]) => row.signedTransaction?.content?.data?.[1]?.metadata?.artifactKind === 'Deliverable').map(([key]) => key)).size;
function counts() {
  const { jobId, payout } = order;
  return { deliverable: world.createsAt(`dacs4:deliverable:${jobId}`), evidence: world.createsAt(paymentEvidenceAddress(jobId, payout.railId, payout.phaseIndex)),
    deliveryEvidence: world.createsAt(`dacs4:evidence:${jobId}`), signedDeliverables: signedDeliverables() };
}
const process_ = () => ({ evidenceSignatures: world.counts.evidenceSignatures, walletSignatures: world.counts.walletSignatures, walletBroadcasts: world.counts.walletBroadcasts, resends: world.counts.resends });
// One saved step of the paid order: from its first claim on, never before.
function step(name) {
  if (order === null) return;
  const number = (seen.get(name) ?? 0) + 1;
  seen.set(name, number);
  record({ step: `${name} ${number}` });
  if (spec.kill !== `${name} ${number}`) return;
  if (name === 'own answer' || name === 'retirement') record({ stored: order.storedPaymentAnswer() });
  record({ killed: spec.kill, twoSided: twoSided(), place: place(), counts: counts(), own: process_(), retained: serialize(world.retain()).toString('base64') });
  process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
// What the saved session holds, by the last mark of the order it reached.
function sessionStep(db) {
  const row = db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(order.jobId), session = row && JSON.parse(row.value).payload.body.session, work = session?.nativeEvidenceWork;
  if (!work) return 'before the payment work';
  return session.stage === 'delivered' ? 'delivered' : session.deliveryEvidenceWork ? 'delivery evidence work' : work.nativeReceipt ? 'payment evidence receipt' : session.deliveryReady ? 'delivery ready'
    : session.deliveryEvidenceSigning ? 'delivery evidence signing' : session.deliverySubmitted ? 'submission' : work.auditSource ? 'audit source' : 'payment work';
}
function inState(read) {
  const db = new Database(join(spec.directories.data, 'seller', 'seller-state.sqlite'), { readonly: true });
  try { return read(db); } finally { db.close(); }
}
// The order's place in the store and the name its job is closed under.
const placeOf = (db) => ['SELECT state FROM kit_allocations WHERE jobId = ?', 'SELECT state FROM kit_terminal_closures WHERE jobId = ?'].map((sql) => db.prepare(sql).get(order.jobId)?.state ?? null);
function place() {
  const db = new Database(join(spec.directories.data, 'transport', 'transport.sqlite'), { readonly: true });
  try { return placeOf(db); } finally { db.close(); }
}
// Whether the profile saved with the order is the two-sided one.
function twoSided() {
  const db = new Database(join(spec.directories.data, 'transport', 'transport.sqlite'), { readonly: true });
  try { return Object.hasOwn(JSON.parse(db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(order.jobId)?.profile ?? '{}'), 'modules'); } finally { db.close(); }
}
const stage = () => inState((db) => JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(order.jobId).value).payload.body.session.stage);
// Resolves when the seller has left the order alone for a moment: the clock must not run on, and end the leases, while it works.
async function rest() {
  for (let quiet = 0, turn = 0; quiet < 14 && turn < 600; turn++) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    quiet = inState((db) => db.prepare('SELECT 1 FROM seller_locks WHERE job = ?').get(order.jobId)) ? 0 : quiet + 1;
  }
}
// The core lets go of a stopped process's lock by the age of its file, so these files grow older with the host's clock. A running owner keeps its lock.
function ageLocks(ms) {
  const at = (Date.now() - ms) / 1000;
  for (const root of ['sdk-fulfilment', 'sdk-receipts'].map((name) => join(spec.directories.data, 'seller', name))) {
    for (const name of readdirSync(root, { recursive: true })) if (/\.(?:lock|reclaim)(?:$|\.)/.test(name)) utimesSync(join(root, name), at, at);
  }
}
const { exec } = Database.prototype;
Database.prototype.exec = function (sql) {
  const answer = exec.call(this, sql);
  if (sql === 'COMMIT' && order !== null) {
    if (this.name.endsWith('seller-state.sqlite')) step(sessionStep(this));
    else if (this.name.endsWith('wallet-journal.sqlite')) step('wallet journal');
    else if (this.name.endsWith('transport.sqlite') && placeOf(this)[0] !== 'live') step('place');
  }
  return answer;
};
// The core's two file stores publish a save by a rename: its delivery record and its receipts.
const { rename } = promises;
promises.rename = async (from, to) => {
  await rename(from, to);
  if (/sdk-fulfilment\/sessions\/[^/]+\.json$/.test(to)) step('delivery record');
  else if (to.endsWith('seller-receipts.json')) step('receipts');
};
syncBuiltinESMExports();

try {
  world = await nativePaymentWorld({ after: (fn) => cleanups.push(fn) }, {
    directories: spec.directories, retained: spec.retained ? deserialize(Buffer.from(spec.retained, 'base64')) : null,
    // In a two-sided order the buyer signs the Vet record about the seller, and the seller keeps the opening request.
    ...(spec.twoSided ? { vetMode: 'counterparty', policyDigest: sha256Hex('TEST policy') } : {}),
    onPaymentRequest: spec.captureRequest ? (payload, wireBody) => record({ original: { payload, wireBody } }) : undefined,
  });
  for (const [name, journal] of Object.entries({ anchor: world.anchors.journal, source: world.anchors.sourceJournal })) {
    const put = journal.put.bind(journal);
    journal.put = async (key, value) => { await put(key, value); step(`${name} ${value?.input?.artifactKind ?? value?.signedTransaction?.content?.data?.[1]?.metadata?.artifactKind ?? 'row'} ${value?.stage}`); };
  }
  let answer = null, beforeRead;
  if (spec.job === null) {
    const p = await world.purchase(), txHash = p.pay();
    record({ job: { jobId: p.jobId, txHash } });
    order = p;
    answer = await p.claim(txHash);
    step('final answer');
    sweeps.at(-1)();
    await rest();
  } else {
    order = await world.purchase({ resume: spec.job.jobId });
    // The host looked at its open payments when it started. Each later look comes with a sweep, after the leases of the stopped process.
    await rest();
    for (let look = 0; look < spec.looks && place()[0] === 'live'; look++) {
      world.advance(16 * SWEEP_MS);
      ageLocks(16 * SWEEP_MS);
      sweeps.at(-1)();
      await rest();
    }
    // The buyer of an ordinary directly paid order asks again, as in Phase 0: the seller's own looks finish only a two-sided one.
    if (spec.buyerAsks) {
      record({ beforeAsk: { stored: order.storedPaymentAnswer(), place: place(), counts: counts(), own: process_() } });
      await order.claim(spec.job.txHash);
    }
    if (order.storedPaymentAnswer() !== null) step('own answer');
    if (spec.retire) {
      world.advance(120 * SWEEP_MS);
      sweeps.at(-1)();
      await rest();
      step('retirement');
    }
    if (spec.replay) {
      const signed = await order.sign(spec.job.txHash, { lapse: false });
      const first = await order.post(signed), repeat = await order.post(signed);
      const changed = await order.send(sha256Hex('another payment'), { lapse: false });
      const text = JSON.stringify({ ...JSON.parse(signed.text), payerPayingKey: OTHER.claim });
      const payload = { ...signed.payload, buyer: OTHER.claim, bodyHash: sha256Hex(text) };
      const signature = OTHER.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.request + canonicalize(payload))).toString('base64url');
      const foreign = await order.post({ header: Buffer.from(canonicalize({ payload, signature })).toString('base64url'), text });
      answer = { stored: order.storedPaymentAnswer(), first, repeat, changed, foreign };
    }
    if (spec.checkAnswer) {
      beforeRead = place();
      const stored = order.storedPaymentAnswer();
      const request = await order.sign(spec.job.txHash, { lapse: false });
      const first = await order.post(request), again = await order.post(request);
      // The stored answer leaves the seller's public delivery records out, and each reply adds them.
      answer = [first, again].every(({ status, text }) => {
        const { publicSignedCreates, ...kept } = JSON.parse(text);
        return status === 200 && JSON.stringify(kept) === stored && Object.hasOwn(publicSignedCreates ?? {}, JSON.parse(stored).delivery.logicalAddress);
      });
    }
    if (spec.ask) for (let ask = 0; ask < 4 && stage() !== 'delivered'; ask++) answer = await order.claim(spec.job.txHash);
  }
  process.stdout.write(`${JSON.stringify({ stage: stage(), place: beforeRead ?? place(), answer, counts: counts(), own: process_() })}\n`);
} finally { order = null; for (const fn of cleanups.reverse()) await fn(); }
process.exit(0);
