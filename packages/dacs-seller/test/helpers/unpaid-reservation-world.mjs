import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, generateCanonicalJobId, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { wireOperationId } from '@kynesyslabs/dacs/wire';
import { createSellerDurableState } from '../../src/dacs/seller-durable-state.mjs';
import { hasCommitmentWork } from '../../src/dacs/seller-start.mjs';
import { buyer as customer, seller as identity, NOW } from './protocol-fixture.mjs';
import { listingPin as pinOf } from '../../src/dacs/purchase-protocol.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { assertKitOperationAdmitted } from '../../src/kit-operation-guard.mjs';
import { createSellerContextAdmission } from '../../src/devnet-demo/operator-approval.mjs';
import { createContextAdmissionTransaction } from '../../src/dacs/seller-admission-transaction.mjs';
import { createContextWorkRegistry } from '../../src/dacs/context-work-registry.mjs';
import { provenUnsignedAbsence } from '../../src/dacs/native-dem-delivery-consumer.mjs';
import { createPurchaseCapacity, SLOT_UNITS } from '../../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { SELLER_PROFILE } from '../../src/dacs/session-admission.mjs';
import { createSellerVetRowState, createUnpaidReservation, createVetAddressEvidence, recoverSellerVetAtStartup } from '../../src/dacs/unpaid-reservation.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

const time = NOW, scope = { agreement: 'context' };
const buyer = customer.claim;
export const seller = identity.claim;
export const job = (index = 1) => generateCanonicalJobId({ timestamp: time, entropy: Buffer.alloc(10, index) });
const listingPin = pinOf(fixtureListing(identity, { now: time }));
const kill = () => process.kill(process.pid, 'SIGKILL');

function request(store, jobId, delegated) {
  const challengeScopeHash = sha256Hex('challenge scope');
  const { sessionNonce: nonce } = store.challenges.issue({ jobId, buyer }, challengeScopeHash);
  const bundle = { presentedBy: buyer, sessionNonce: nonce, presentation: { proof: 'TEST-fixture' } };
  const presentationHash = sha256Hex(canonicalize(bundle)), buyerBundleHash = identityBundleHash(bundle);
  const { owner } = store.challenges.attempt({ nonce, jobId, buyer, challengeScopeHash, presentationHash, path: 'context' });
  return { jobId, buyer, seller, listingPin, nonce, presentationHash, owner, contextScopeHash: sha256Hex(canonicalize(scope)),
    sellerBundlePresentedBy: seller, delegationExpiresAt: delegated ? time + 1000 : null, purchaseProfile: FIXTURE_PROFILE,
    accepted: { buyerBundleText: canonicalize(bundle), buyerBundleHash,
      admission: { disposition: 'admitted', jobId, buyer, buyerBundleHash, listingPin,
        participants: [{ role: 'buyer', claim: buyer, ...SELLER_PROFILE }, { role: 'seller', claim: seller, ...SELLER_PROFILE }] },
      firstAdmission: { challengeExpiresAt: time + 600000, generatedAt: time, checkedAt: time } } };
}

function success(row) {
  const ref = { vetRecordRef: { anchor: { kind: 'storage-program', locator: 'vet' }, contentHash: sha256Hex('vet') } };
  const value = { scope, input: { jobId: row.jobId, buyer: ref, seller: ref } };
  return { state: 'completed', binding: row.contextBinding, outcome: { status: 200, text: JSON.stringify({ disposition: 'present', value }) } };
}

// Stand in for the directed record store and its guarded finish. Keep the original text through every restart.
function records(directory, cut) {
  const path = id => join(directory, id + '.vet');
  const get = id => existsSync(path(id)) ? JSON.parse(readFileSync(path(id), 'utf8')) : null;
  const put = (id, value) => writeFileSync(path(id), JSON.stringify(value));
  return {
    keep(id) { put(id, { operation: sha256Hex(id) }); },
    save(id, overallDecision) { put(id, { ...get(id), body: { jobId: id, overallDecision }, signature: null, receipt: null }); },
    beginWrite(id) { put(id, { ...get(id), signature: 'fixture', writing: true }); },
    vetOperation: id => get(id)?.operation ?? null,
    saved: async (_, id) => get(id)?.body ? get(id) : null,
    unsigned: async () => readdirSync(directory).filter(name => name.endsWith('.vet')).map(name => get(name.slice(0, -4)))
      .filter(row => row.body && !row.receipt).map(row => ({ evaluator: seller, jobId: row.body.jobId })),
    async finish(evaluator, id) {
      assertKitOperationAdmitted('sellerDirectedVet');
      const row = get(id);
      if (!row.signature) {
        row.signature = JSON.stringify(row.body);
        writeFileSync(join(directory, id + '.signed'), row.signature, { flag: 'wx' });
        put(id, row);
        if (cut === 'signature') kill();
      }
      writeFileSync(join(directory, id + '.written'), evaluator, { flag: 'wx' });
      put(id, { ...row, receipt: 'written' });
      if (cut === 'receipt') kill();
    },
  };
}

export async function openWorld(directory, options = {}) {
  const { cut, anchor = { readRetained: async () => provenUnsignedAbsence() } } = options;
  const now = () => time + (options.age ?? 0);
  // The switch-off restart can read seller state but cannot start a signing agent.
  const state = await createSellerDurableState({ dir: join(directory, 'seller'), listingPin,
    integritySigner: { claim: seller, sign: identity.signBytes } });
  // This world never sends wire requests. Any retained route charge is exposure.
  const wireOperationView = target => {
    const row = db.prepare('SELECT state FROM kit_reservations WHERE operationId = ? LIMIT 1').get(wireOperationId(target));
    return { state: row ? 'pending' : 'none' };
  };
  const retainsCommitmentWork = id => hasCommitmentWork(state.loadSession(id));
  const retainsPaymentWork = id => {
    const session = state.loadSession(id);
    return Boolean(session?.paymentWork || session?.nativeEvidenceWork || session?.payment);
  };
  const holdsRecordedPayment = id => retainsPaymentWork(id) || state.settlementBoundTo(id);
  const transport = join(directory, 'transport');
  mkdirSync(transport, { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: join(transport, 'transport.sqlite'), now,
    wireOperationView, retainsCommitmentWork, holdsPayment: holdsRecordedPayment, retainsOrder: id => state.loadSession(id) !== null,
    readPaymentState: id => ({ started: retainsCommitmentWork(id), paid: holdsRecordedPayment(id) }), ...options.orderReaders });
  const close = () => { store.close(); state.close(); };
  const { db, sessionState, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  const keepProfile = id => transaction(() => keepPurchaseProfileWithin(id, FIXTURE_PROFILE, now()));
  const capacity = createPurchaseCapacity({ store, now, sessionState, maxRecords: options.single ? 4 * SLOT_UNITS : undefined });
  const row = id => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(id)?.record ?? 'null');
  const allocation = id => transaction(() => capacity.allocationWithin(id));
  const evidencePath = join(directory, 'holds.jsonl');
  const ledger = createSellerContextAdmission({ evidencePath, sellerApproval: { mode: 'policy' }, now });
  const releases = id => readFileSync(evidencePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(line => line.jobId === id && line.event === 'release').length;
  const policy = { reserve: ledger.reserve, async release(input) {
    if (cut === 'release unavailable') throw new Error('unavailable');
    await ledger.release(input);
    if (cut === 'released') kill();
  } };
  const directedVet = records(directory, cut);
  const vetRowState = createSellerVetRowState({ directedVet, seller, admission: directedVet });
  const { track } = createContextWorkRegistry();
  const paymentExposed = id => {
    const { commitment, payment, attempt } = reservation().facts(id);
    return commitment !== 'none' || payment !== 'none' || attempt !== 'none';
  };
  const admission = createContextAdmissionTransaction({ store, capacity, policy, now, ready: () => true, stopped: () => false,
    deadlines: { policyMs: 10000 }, completeWire: () => {}, effectEvidence: createVetAddressEvidence({ anchor }),
    inspectContextOutcome: id => options.success === id ? success(row(id)) : { state: 'none' },
    ...options.legacy ? {} : { vetRowState, paymentExposed, ...options.readers } });
  const reservation = (ports = {}) => createUnpaidReservation({ admission, seller, retainsCommitmentWork,
    retainsPaymentWork, holdsRecordedPayment, inspectWireOperation: wireOperationView, ...ports });
  async function start(id = job(), running = true, delegated = false) {
    await admission.begin(request(store, id, delegated));
    if (running) await admission.reserveContext(id, () => ({ state: 'new', attempt: 0, operationId: sha256Hex(id) }));
    return id;
  }
  async function acceptProfile(id, savedRequest, buyerAdmission) {
    admission.addAcceptanceHook(({ jobId, purchaseProfile, accepted, savedRequest }) => {
      keepPurchaseProfileWithin(jobId, purchaseProfile, accepted.admittedAt, savedRequest, buyerAdmission);
    });
    await admission.begin({ ...request(store, id, false), savedRequest });
  }
  const recover = (ports = {}) => recoverSellerVetAtStartup({ admission, directedVet, track, ...ports });
  return { close, state, keepProfile, db, row, allocation, releases, admission, directedVet, reservation, start, acceptProfile, recover };
}

async function stopAt(directory, cut, decision) {
  const w = await openWorld(directory, { cut, single: true });
  const id = job();
  const exec = w.db.exec.bind(w.db);
  w.db.exec = sql => {
    const result = exec(sql);
    if (sql === 'COMMIT') {
      const row = w.row(id);
      if (row?.state === cut || (cut === 'proof' && row?.compensation?.proof) ||
          (cut === 'cleared' && row?.state === 'aborted' && !row.cleanup.releasePending)) kill();
    }
    return result;
  };
  await w.start(id);
  w.directedVet.keep(id);
  if (cut === 'operation') kill();
  w.directedVet.save(id, decision);
  if (cut === 'decision') kill();
  if (cut === 'release unavailable') {
    await w.reservation().end(id);
    kill();
  }
  await (await w.recover()).finished;
  throw new Error('did not reach ' + cut);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await stopAt(...process.argv.slice(2));
