import './directed-vet-fixture.mjs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
const { authenticateInCodeRecipeSnapshot, createInMemoryFencedSessionStore,
  DACS_STANDARD_PIN, identityBundleHash, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { createPurchaseOperations } = await import('../../packages/dacs-client/src/host/purchase-ops.mjs');
const { createSqlitePurchaseStore } = await import('../../packages/dacs-client/src/seams/purchase-store-not-wired.mjs');
const { TWO_SIDED_PURCHASE_SCHEMA: PURCHASE_STATE_SCHEMA } = await import('../../packages/dacs-client/src/purchase-state-schema.mjs');

async function sessionRegistry(state, jobId) {
  const signature = { algorithm: 'ed25519', signer: party, value: 'A'.repeat(86) };
  const recipe = {
    recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
    parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
    governance: { proposedBy: party, acceptedAt: state.revision ?? 1, anchoring: 'in-code' }, signature,
  };
  const inCode = await authenticateInCodeRecipeSnapshot({
    list: { entries: [recipe], signature: { ...signature } }, signerKey: { signer: party, publicKey: new Uint8Array(32).fill(187) },
    verify: () => true,
  });
  const store = createInMemoryFencedSessionStore();
  await store.create({ jobId, now: now() });
  const granted = await store.acquireLease({ jobId, owner: 'buyer', ttlMs: 1000000, now: now() });
  if (!granted.ok) throw new Error(granted.reason);
  const db = state.buyerStart?.registry ?? state.db;
  const saved = db.prepare('SELECT claim FROM test_registry WHERE job = ?').get(jobId);
  if (saved) await store.claimCheckpoint(JSON.parse(saved.claim));
  const claim = store.claimCheckpoint;
  store.claimCheckpoint = async input => {
    const result = await claim(input);
    if (result.ok) {
      db.prepare('INSERT INTO test_registry VALUES (?, ?)').run(jobId, JSON.stringify(input));
      if (state.stop === 'checkpoint') stop();
    }
    return result;
  };
  return { store, leaseToken: granted.lease, inCode };
}

function bundle(presentedBy, sessionNonce) {
  return { bundleVersion: '1', presentedBy, presentedAt: now(), sessionNonce, claims: [{ ref: presentedBy }],
    presentation: { kind: 'per-claim', signatures: [{ ref: presentedBy, signature: Buffer.alloc(64, 1).toString('base64url') }] } };
}

async function exchange(state, presentation, operation) {
  const job = state.buyerStart?.jobId ?? defaultJob;
  const request = message => ({ connection: 'test', sender: () => party, bytes: Buffer.from(JSON.stringify({ jobId: job, ...message })) });
  const buyer = 'did:demos:agent:' + operation.terms.buyer.wallet.slice(2);
  const challenge = await presentation.issue(request({ buyer, seller: party, idempotencyKey: operation.state.protocol.contextAcceptance.requestId }));
  if (challenge.refusal) throw Error(challenge.refusal);
  if (state.stop === 'issued') stop();
  state.beforeAnswer?.();
  const answer = request({ identityBundle: bundle(party, challenge.challenge.sessionNonce) });
  state.repeat = () => presentation.receive(answer);
  state.answer = await state.repeat();
  if (state.answer.refusal) throw Error(state.answer.refusal);
}

const pin = { base: DACS_STANDARD_PIN, modules: PHASE1_MODULE_VERSIONS, revision: PHASE1_PROFILE_REVISION };
const { TP1_APPROVED_IDENTITY_RECORD, TP1_PROFILE_ID } = await import('@kynesyslabs/dacs/wire');
const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const release = { ...pin, id: TP1_PROFILE_ID, chainIdentity, pinVersion };
const party = 'did:demos:agent:' + 'b'.repeat(64);
const requirement = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }], primaryClaimSelector: 'did' };
const defaultJob = '1'.repeat(64), accountId = 'buyer';
const now = () => 2000000000000;
const stop = () => process.kill(process.pid, 'SIGKILL');

export function ports(state) {
  return {
    registry: ({ jobId }) => sessionRegistry(state, jobId),
    ownList: { read: () => state.list }, clock: () => ({ now: now(), uncertainty: state.uncertainty ?? 0 }), currentProfile: state.buyerStart?.wireProfile ?? release,
    requirementFor: () => ({ ok: true, value: requirement }),
    signatures: { resolvePublicKey: () => 'test', verify: state.verify ?? (() => true) },
    async write(request) {
      request.lastCheck();
      state.writes++;
      state.sent?.(request);
      if (state.stop === 'write') stop();
      return null;
    },
    ...(state.resume && { resume(request) { request.lastCheck(); return state.resume(request); } }),
    records: { async fetch() { state.lookups++; return { copies: [], receiptOf: state.receiptOf ?? (async () => null) }; } },
    credentials: { async read({ jobId, bundle, checkedBy, evaluatedAt }, { savedPass }) {
      const previous = savedPass({ checkedBy, claim: 'domain:example.org', method: 'demos-gcr-domain' });
      if (previous && previous.validUntil >= evaluatedAt) {
        return { read: { jobId, bundleHash: identityBundleHash(bundle), judgedAt: evaluatedAt,
          credentials: [{ ...previous, standing: 'checked', decision: 'pass' }] }, keep: [], drop: [], reused: [previous] };
      }
      state.reads++;
      const pass = { checkedBy, claim: 'domain:example.org', method: 'demos-gcr-domain', validUntil: evaluatedAt + 10000, readFor: jobId, ...state.pass };
      const other = { ...pass, method: 'dns-txt' };
      function* passes() {
        if (state.result === 'pass' || state.invalidKeep) yield pass;
        if (state.keepBoth) yield other;
        if (state.stop === 'before') stop();
      }
      const control = state.control ?? { controlled: true };
      const credentials = [{ ...pass, standing: 'checked', decision: state.result, ...control }];
      if (state.twoMethods) credentials.push({ ...other, standing: 'checked', decision: 'fail', controlled: false });
      return { read: { jobId, bundleHash: identityBundleHash(bundle), judgedAt: evaluatedAt, credentials }, keep: passes(), drop: [], reused: [] };
    } },
    async replies({ presentation, signedRecord, operation }) {
      state.presentation = presentation;
      if (state.refusal) throw state.refusal;
      if (!operation.state.protocol.contextAcceptance) throw Error('command missing');
      if (!presentation.accepted(state.buyerStart?.jobId ?? defaultJob)) await exchange(state, presentation, operation);
      if (state.stop === 'accepted') stop();
      return signedRecord();
    },
  };
}

export async function world(path, stopAt, journal = { clear: true }, controls = {}) {
  const vet = await import('../../packages/dacs-client/src/dacs/two-sided-vet.mjs');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(PURCHASE_STATE_SCHEMA);
  db.exec(`INSERT OR IGNORE INTO accounts(id, auth_issuer, auth_subject, created_at) VALUES ('buyer', 'test', 'test', 'today');`);
  const store = createSqlitePurchaseStore(), ops = createPurchaseOperations({ db, store, now, handoffSecret: 'test'.repeat(10), handoffTtlMs: 86400000 });
  const { buyerStart } = controls;
  const job = buyerStart?.jobId ?? defaultJob;
  const wireProfile = buyerStart?.wireProfile ?? release;
  const { base, revision, modules } = wireProfile;
  // The mock registry survives restarts independently of the checked purchase schema.
  const registry = buyerStart?.registry ?? db;
  registry.exec('CREATE TABLE IF NOT EXISTS test_registry(job TEXT PRIMARY KEY, claim TEXT)');
  const state = { db, reads: 0, writes: 0, lookups: 0, stop: stopAt, result: 'pass', list: [{ party, pin: buyerStart ? { base, revision, modules } : pin, addedAt: 1 }], ...controls };
  journal.entriesSync = () => journal.clear === true ? [] : null;
  const capability = vet.createTwoSidedVet(ports(state));
  const joined = vet.joinTwoSidedVet(capability, { binding: { profile: wireProfile }, db, now, store, transaction: store.transaction, journal,
    ops, freeEndedPlans: async () => [], claimsKey: () => 'claims' });
  const payClock = journal.payClock ? () => (journal.readAt = journal.payClock()) : now;
  await joined.usePaymentClock(payClock);
  const challenge = { sessionNonce: randomUUID().replaceAll('-', '').repeat(2), expiresAt: now() + 600000 };
  const get = () => ops.findByKey(accountId, 'purchase', job);
  const prepare = async () => {
    const result = await joined.prepareTerms(accountId, party);
    const terms = { protocol: { ...result.terms, jobId: job, wireProfile }, buyer: { wallet: '0x' + 'a'.repeat(64) }, seller: { claim: party } };
    if (buyerStart) {
      terms.network = buyerStart.network;
      terms.domain = { network: terms.network, chainIdentity: wireProfile.chainIdentity };
      // The start check asks for the account and the payee that every prepared purchase saves.
      terms.buyer.accountId = accountId;
      terms.seller.payee = '0x' + 'b'.repeat(64);
    }
    return store.transaction(db, () => ops.createIdempotent({
      accountId, kind: 'purchase', idempotencyKey: job, request: {}, status: 'agreement_pending', jobId: job,
      terms,
      state: { protocol: { ...result.forJob(job), ...(buyerStart && { stage: 'identity' }), session: 'vet-pending', listing: { buyerRequirement: requirement },
        challenge, buyerBundle: bundle('did:demos:agent:' + 'a'.repeat(64), challenge.sessionNonce),
        paymentRequest: 'no payment request yet', contextAcceptance: { requestId: randomUUID(), body: {} } } },
      termsHash: buyerStart ? contentHash(terms) : 'test', expiresAt: new Date(now() + 1800000).toISOString(),
    }).operation);
  };
  if (!get()) await prepare();
  const context = () => joined.context(get(), () => new Promise(() => {}));
  return { db, get, state, joined, journal, context, now, prepare, ops, store, payClock, capability };
}

// Supply the record and matching operation id of a non-passing evaluation.
function saveResult(db, decision) {
  const row = JSON.parse(db.prepare('SELECT value FROM directed_vet_rows').get().value);
  row.body.overallDecision = decision;
  row.operationId = `vet-signature-${sha256Hex(`dacs-composite:v1:${contentHash(row.body)}`)}`;
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE directed_vet_rows SET value = ?').run(JSON.stringify(row));
  db.prepare('UPDATE operations SET vet_operation_id = ?').run(row.operationId);
  db.exec('COMMIT');
}

if (process.argv[1] === new URL(import.meta.url).pathname) setImmediate(async () => {
  const [path, at, decision] = process.argv.slice(2);
  const { db, get, joined, context, state } = await world(path, at);
  if (at === 'prepare' || at === 'review') stop();
  if (decision) state.result = decision;
  await context().catch(error => { if (error.code !== 'vet_signature_required') throw error; });
  if (decision) saveResult(db, decision);
  if (at === 'decision') stop();
  const { message } = await joined.signature(get());
  process.stdout.write(message, () => { if (at === 'question') stop(); });
  if (at === 'write') await joined.signature(get(), new Uint8Array(64).fill(1));
});
