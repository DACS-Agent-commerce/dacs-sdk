import { DatabaseSync } from 'node:sqlite';
import { contentHash } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { privateModule } from '../../../dacs-seller/test/helpers/private-module.mjs';
import { PURCHASE_STATE_SCHEMA } from '../../src/purchase-state-schema.mjs';
import { createCoordinateStore } from '../../src/dacs/wallet-transactions.mjs';

const { finished, checkBuyerStart } = await privateModule(new URL('../../src/dacs/buyer-start.mjs', import.meta.url), ['finished']);
const { PURCHASE_STATUSES, PROTOCOL_STAGES, knownPurchaseWords } = await privateModule(
  new URL('../../src/dacs/purchase-display.mjs', import.meta.url), ['PURCHASE_STATUSES', 'PROTOCOL_STAGES']);
const stages = new Set(PROTOCOL_STAGES);
// knownPurchaseWords admits this additional stage outside PROTOCOL_STAGES.
if (knownPurchaseWords('settled_verified', 'delivered-evidence-pending')) stages.add('delivered-evidence-pending');

const id = 'pur_0123456789abcdef', jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const now = () => 1800000000000, time = new Date(now()).toISOString();
const { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const wireProfile = { id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION, chainIdentity, pinVersion };
const wallet = 'a'.repeat(64), payee = 'b'.repeat(64), amountOs = '1000000000';
// Every release saved an ordinary order with this kind.
export const ORDINARY = 'source-pinned-native-fixed-price-demo; finality-held';
const terms = { network, domain: { network, chainIdentity }, protocol: { jobId, wireProfile, substrate: ORDINARY },
  buyer: { accountId: 'account', wallet }, seller: { payee, claim: 'test-seller' }, price: { amountOs } };
const txHash = 'c'.repeat(64), blockNumber = 100, transfer = { txHash, blockNumber };
const report = { jobId, producer: terms.seller.claim }, payloadHash = contentHash(report), evidenceHash = 'd'.repeat(64);
const listing = { pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } } };
const journal = { entriesSync: () => [] };
export const paidOrder = { id, terms, transfer, now: now(), database: () => database(true), finished };

function database(paid) {
  const db = new DatabaseSync(':memory:');
  db.exec(PURCHASE_STATE_SCHEMA);
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('account','issuer','subject',?)").run(time);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash,
    handoff_token_hash, expires_at, created_at, updated_at, job_id)
    VALUES (?, 'account', 'purchase', 'request', 'hash', 'agreement_pending', ?, ?, 'handoff', ?, ?, ?, ?)`)
    .run(id, JSON.stringify(terms), contentHash(terms), time, time, time, jobId);
  const event = db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)');
  event.run(id, 1, time, 'created', '{}');
  if (paid) {
    const coords = createCoordinateStore({ db, now });
    coords.save({ operationId: id, kind: 'payment', network, from: wallet, target: payee, amountOs,
      nonceFence: 1, expectedNonce: 2, payload: { amount: amountOs } });
    coords.reportHash(id, txHash);
    coords.recordObservation(id, { txHash, chainMode: 'public-chain-read', txStatus: 'confirmed', txNonce: 2,
      slotConsumed: true, mismatches: [], observation: { status: 'included', txHash, blockNumber, payer: wallet, payee, amountOs } }, true);
    event.run(id, 2, time, 'broadcast_reported', JSON.stringify({ txHash, source: 'retained-native-journal' }));
  }
  return db;
}

function mayStart(db, kept) {
  try { checkBuyerStart(db, { journal }, now, kept); return 'yes'; }
  catch (error) {
    if (error.code !== 'previous_purchase_open') throw error;
    return 'no';
  }
}

function decisions(db, status, protocol) {
  const state = { protocol };
  db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run(status, JSON.stringify(state), id);
  let done;
  try { done = finished(db, { id, status, state, terms }, now()) ? 'yes' : 'no'; }
  catch (error) {
    // The prior fixed-price code dereferences the receipt on a delivered row; the public check turns that error into a refusal.
    if (!(error instanceof TypeError) || protocol.stage !== 'delivered' || protocol.delivery?.evidenceReceipt) throw error;
    done = 'TypeError';
  }
  return [done, mayStart(db, []), mayStart(db)].join('/');
}

// The four bits in each paid column mean payment evidence, delivery receipt, evidence hold and chain readback held.
// Each cell gives finished / may start if this revision must end / may start with the shipping defaults.
export function* startMatrix() {
  const flags = Array.from({ length: 16 }, (_, i) => i.toString(2).padStart(4, '0'));
  yield ['status', 'stage', 'unpaid', ...flags];
  const unpaid = database(false), paid = database(true);
  try {
    for (const status of PURCHASE_STATUSES) for (const stage of stages) {
      const row = [status, stage, decisions(unpaid, status, { stage, listing })];
      for (const bits of flags) {
        const [payment, receipt, hold, held] = [...bits].map(Number);
        const delivery = { status: stage === 'delivery-ready' ? stage : 'delivered', report, payloadHash,
          deliverableRef: { contentHash: payloadHash }, anchorReceipt: { contentHash: payloadHash, writer: terms.seller.claim },
          evidenceHash, ...(receipt && { evidenceReceipt: { contentHash: evidenceHash } }),
          ...(hold && { evidenceHold: { status: 'pending', sellerWritesNone: true } }) };
        row.push(decisions(paid, status, { stage, listing, transfer, delivery,
          ...(payment && { paymentEvidence: transfer }), ...(held && { chainReadbackHeld: true }) }));
      }
      yield row;
    }
  } finally { unpaid.close(); paid.close(); }
}
