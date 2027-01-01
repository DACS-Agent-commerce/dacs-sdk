// Child helper for seller-first-purchase-restart.test.mjs: runs a real startSellerHost
// via nativePaymentWorld over HTTP and kills itself with SIGKILL at the requested cut,
// or completes the purchase after a restart over the same directories and retained state.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import Database from 'better-sqlite3';
import { paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { nativePaymentWorld } from './native-payment-wire-fixture.mjs';
import { hostBuyer } from './host-context-client.mjs';

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const cleanups = [];
const t = { after: (fn) => cleanups.push(fn) };
const record = (entry) => appendFileSync(spec.tape, `${JSON.stringify(entry)}\n`);

function countsOf(w, p) {
  const db = new Database(join(w.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  let admissions, challenges, allocations;
  try {
    admissions = db.prepare('SELECT count(*) AS n FROM kit_context_admissions WHERE jobId = ?').get(p.jobId).n;
    challenges = db.prepare('SELECT count(*) AS n FROM kit_challenges WHERE jobId = ?').get(p.jobId).n;
    allocations = db.prepare('SELECT count(*) AS n FROM kit_allocations WHERE jobId = ?').get(p.jobId).n;
  } finally { db.close(); }
  const transfers = w.node.retain().transactions.filter(([, { content }]) => content.type === 'native' && content.from === w.buyerKey.address).length;
  return {
    admissions,
    challenges,
    allocations,
    transfers,
    deliverable: w.createsAt(`dacs4:deliverable:${p.jobId}`),
    evidence: w.createsAt(paymentEvidenceAddress(p.jobId, p.payout.railId, p.payout.phaseIndex)),
    deliveryEvidence: w.createsAt(`dacs4:evidence:${p.jobId}`),
    evidenceSignatures: w.counts.evidenceSignatures,
    walletSignatures: w.counts.walletSignatures,
    walletBroadcasts: w.counts.walletBroadcasts,
  };
}

let killed = false;
let retain = null;
let currentWorld = null;
const killNow = (at, extra = {}) => {
  if (killed || retain === null) return;
  killed = true;
  const beforeCounts = currentWorld ? {
    evidenceSignatures: currentWorld.counts.evidenceSignatures,
    walletSignatures: currentWorld.counts.walletSignatures,
    walletBroadcasts: currentWorld.counts.walletBroadcasts,
    resends: currentWorld.counts.resends,
  } : null;
  record({ name: 'retained', dump: serialize(retain()).toString('base64') });
  record({ name: 'killed', at, beforeCounts, ...extra });
  process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

// Install the admission COMMIT hook before opening the store if we kill after admission.
const dbPath = join(spec.directories.data, 'transport', 'transport.sqlite');
if (spec.killAt === 'after-admission') {
  const exec = Database.prototype.exec;
  Database.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (!killed && typeof sql === 'string' && sql.toUpperCase().includes('COMMIT') && this.name === dbPath) {
      const hasTables = this.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('kit_challenges', 'kit_context_admissions')").get().n === 2;
      if (hasTables) {
        const ch = this.prepare('SELECT jobId, state FROM kit_challenges WHERE state = ? LIMIT 1').get('accepted');
        const adm = ch && this.prepare('SELECT state FROM kit_context_admissions WHERE jobId = ?').get(ch.jobId);
        if (ch && adm?.state === 'admitted') killNow('after-admission', { jobId: ch.jobId });
      }
    }
    return result;
  };
}

const onEvent = (name) => {
  if (spec.killAt === 'after-payment-reported' && name === 'workSaved') {
    killNow('after-payment-reported');
  }
};

async function claimToEnd(p, txHash) {
  let answer = await p.claim(txHash);
  if (answer?.reason === 'payment_evidence_pending' || answer?.status === 'held') {
    // Allow delivery-first owed payment evidence to finish on a subsequent HTTP call.
    for (let i = 0; i < 6 && answer?.delivery?.status !== 'delivered' && answer?.status !== 'delivered'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      answer = await p.claim(txHash);
    }
  }
  return answer;
}

try {
  const retained = spec.retained ? deserialize(Buffer.from(spec.retained, 'base64')) : null;
  const w = await nativePaymentWorld(t, { directories: spec.directories, retained, onEvent });
  currentWorld = w;
  retain = w.retain;

  if (spec.killAt === 'after-delivery-signed') {
    const origPut = w.anchors.sourceJournal.put.bind(w.anchors.sourceJournal);
    w.anchors.sourceJournal.put = async (key, value) => {
      await origPut(key, value);
      if (value?.signedTransaction?.content?.data?.[1]?.metadata?.artifactKind === 'Deliverable') {
        killNow('after-delivery-signed');
      }
    };
  }

  let p;
  let txHash;
  if (spec.job === null) {
    const jobId = '01J8N4YV7YVYQ4DB7M8T000001';
    const buyer = await hostBuyer(w.host(), w.listing, { jobId, buyer: w.buyerKey, seller: w.sellerKey, clock: w.clock });
    const issued = await buyer.challenge(jobId);
    if (issued.status !== 200) throw new Error(`challenge failed: ${issued.status} ${issued.text}`);
    const nonce = issued.body.sessionNonce;
    record({ name: 'admission', jobId, nonce });
    const ctx = await buyer.context(jobId, nonce);
    if (ctx.status !== 200 || ctx.body.disposition !== 'present') {
      throw new Error(`context failed: ${ctx.status} ${ctx.text}`);
    }
    w.takeBuyerBundle(jobId, ctx.bundle);
    p = await w.purchase();
  } else if (spec.job.phase === 'admission') {
    const { jobId, nonce } = spec.job;
    const buyer = await hostBuyer(w.host(), w.listing, { jobId, buyer: w.buyerKey, seller: w.sellerKey, clock: w.clock });
    const ctx = await buyer.context(jobId, nonce);
    if (ctx.status !== 200 || ctx.body.disposition !== 'present') {
      throw new Error(`resumed context failed: ${ctx.status} ${ctx.text}`);
    }
    w.takeBuyerBundle(jobId, ctx.bundle);
    p = await w.purchase();
  } else {
    p = await w.purchase({ resume: spec.job.jobId });
    txHash = spec.job.txHash;
  }

  if (txHash === undefined) {
    txHash = p.pay();
    record({ name: 'job', jobId: p.jobId, txHash });
  }
  const answer = await claimToEnd(p, txHash);
  const counts = countsOf(w, p);
  process.stdout.write(`${JSON.stringify({ delivered: answer?.delivery?.status ?? answer?.status ?? null, answer, counts })}\n`);
} finally {
  for (const fn of cleanups.reverse()) await fn();
}
process.exit(0);
