// An accepted price in the real talk store, beside its real purchase row. The job lock, permission check, adoption, command journal
// and commitment reader are the product's. The seller's connection, the buyer's node and the ports of other parts are simulated.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { useTP2 } from './next-profile.mjs';

useTP2();
// The entry route of a talk exists only on the private Phase 1 wire. Select it before the SDK loads.
await import('../../../../test/wire/privateProfile.mjs');
const { canonicalize, contentHash, finalityCommitmentAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { agreementChallengeScope } = await import('../../src/dacs/agreement-context-consumer.mjs');
const { agreementTerms } = await import('../../src/dacs/purchase-protocol.mjs');
const { preparedEnd, saveTalkEnd } = await import('../../src/dacs/rfq-window.mjs');
const { sessionRequestKey } = await import('../../src/dacs/seller-session-records.mjs');
const { bindFixture, LOCAL } = await import('../fixtures/tp1-authority-reader.mjs');
const { commitmentFixtureNode, signedCreate } = await import('./commitment-fixture-node.mjs');
const { isUniqueViolation, openDatabase, transaction } = await import('./purchase-integrity-database.mjs');

const TALK_SESSION_NONCE = '3'.repeat(64);
const limitsHook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/test/helpers/negotiation-limits.mjs')) return loaded;
    const text = Buffer.from(loaded.source).toString('utf8');
    const updated = text.replace(
      "  bundleVersion: '1', presentedBy: ref, presentedAt: now - 1000, claims: [{ ref }],",
      `  bundleVersion: '1', presentedBy: ref, presentedAt: now - 1000, ...(ref === buyer ? { sessionNonce: '${TALK_SESSION_NONCE}' } : {}), claims: [{ ref }],`,
    );
    if (updated === text) throw new Error('expected identity fixture in negotiation-limits.mjs');
    return { ...loaded, source: updated };
  },
});
const { accepted } = await import('./negotiation-agreement.mjs');
const { account, jobId } = await import('./negotiation-gate.mjs');
const { now, seller, signature: delegationSignature } = await import('./negotiation-limits.mjs');
limitsHook.deregister();

// The seller's side of the command client. It records each attempt in the real journal, as the product's client does.
const link = Symbol.for('TEST-talk-purchase');
const ports = {
  '../wallet/journal-identity.mjs': 'export const boundJournalId = () => "local", journalHolders = { get: journal => journal };',
  // The checks of the seller are played here, so this check of both sides has no policy of its own.
  './two-sided-vet.mjs': 'export const isTwoSidedVet = () => true, joinTwoSidedVet = vet => vet, requireApprovedPolicy = () => {};',
  './source-demo-seller-transport.mjs': 'export const sourceDemoSellerTransportConfig = value => value;',
  '@kynesyslabs/dacs/wire': 'export const verifySellerSessionDelegation = async () => {};',
  './seller-session-command-client.mjs': 'export const createSellerSessionCommandClient = options => globalThis[Symbol.for("TEST-talk-purchase")](options);',
};
const hook = registerHooks({ resolve(specifier, context, next) {
  if (!context.parentURL?.endsWith('/protocol-purchases.mjs') || !Object.hasOwn(ports, specifier)) return next(specifier, context);
  const source = 'export * from ' + JSON.stringify(next(specifier, context).url) + '; ' + ports[specifier];
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });
const { createProtocolPurchases, buyerAdoptionOf, buyerCommandsOf } = await import('../../src/dacs/protocol-purchases.mjs');
hook.deregister();
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { openBuyerTalkStore } = await import('../../src/host/buyer-talk-store.mjs');
const { connectTalkPurchase } = await import('../../src/host/buyer-talk-purchase.mjs');
const { NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
const { negotiatedPurchase } = await import('../../src/dacs/rfq-purchase.mjs');
const { mintRangeCapability } = await import('./minted-range-capability.mjs');
export { jobId };

const { accountId, buyer } = account;
const digest = value => sha256Hex(canonicalize(value));
const addressOf = claim => '0x' + claim.split(':').at(-1);
const iso = time => new Date(time).toISOString();
const feeLimits = { feeCeilingOs: null, receiptFeeCeilings: null, buyerMandateCapOs: null };
const stamp = Buffer.alloc(64, 1), endpoint = 'https://seller.example';
const rail = 'demos-native:DEM';

function prepare({ db, ops, binding, listing, pin, end, life }) {
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, iso(now));
  const chainIdentity = binding.profile.chainIdentity, limit = preparedEnd(listing, now);
  const terms = { buyer: { accountId, wallet: addressOf(buyer) }, seller: { claim: seller, payee: addressOf(seller) }, preparedAt: iso(now),
    approvalExpiresAt: iso(limit), network: 'testnet', rail, domain: { network: 'testnet', rail, chainIdentity }, listing: pin,
    protocol: { jobId, partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq', wireProfile: binding.profile, sellerAgent: endpoint, sellerTransport: { delegation: true } } };
  const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending', jobId, idempotencyKey: 'request', request: {},
    terms, termsHash: contentHash(terms), expiresAt: iso(limit), state: { protocol: { listing, stage: 'identity', paymentRequest: NO_PAYMENT_REQUEST } } });
  const { id, termsHash } = operation;
  saveTalkEnd({ db, ops, transaction, now: () => now }, id, jobId, end);
  const challengeScope = agreementChallengeScope({ operation, listing, buyer }), contextScopeHash = digest(challengeScope);
  // As the real session saves them: the begun scope names its route, the seller's right lists the routes it opens.
  const granted = { jobId, buyer, seller, listingPin: pin, contextScopeHash, agreementHash: null, expiresAt: end };
  const scope = { ...granted, route: '/dacs/v1/sessions/begin' };
  const sessionDelegation = { payload: { expiresAt: end }, signature: delegationSignature };
  const minted = mintRangeCapability({
    listing, listingPin: pin, buyer, seller, jobId, scope: granted, challengeScope,
    delegation: sessionDelegation, makeBuyerBundle: () => life.authority.buyer.identityBundle,
    endpoint, now, requestIdPrefix: 'talk-world', fixedNonce: TALK_SESSION_NONCE,
  });
  const approvalSnapshot = { purchaseId: id, buyer, bindingDigest: digest(binding), holder: 'first', termsHash,
    recoveryDigest: digest({ journalId: 'local', buyer, profile: binding.profile, recordDigest: binding.recordDigest,
      endpoint: binding.local.endpoint, transportAuthority: binding.local.transportAuthority }),
    valuesDigest: digest({ terms, termsHash, feeLimits }), originalDeadline: limit, currentDeadline: end, expiresAt: end,
    signedRev: digest(sessionDelegation), approved: null };
  const bodyB64 = Buffer.from(JSON.stringify({ requestId: 'begin', scope })).toString('base64url');
  const protocol = { ...operation.state.protocol, challengeScope, contextScopeHash, sessionBegin: { requestId: 'begin', scope, challengeScope, approvalSnapshot },
    sellerRequests: { [sessionRequestKey('begin')]: { bodyB64, sentAt: now } }, sessionDelegation, buyerBundle: minted.buyerBundle,
    sessionCommandCapability: { token: minted.token, expiresAt: minted.expiresAt, generation: minted.generation, scope: minted.scope }, revision: 3, progressGeneration: 2 };
  ops.transition(id, 'agreement_pending', 'agreement_pending', { state: { protocol }, event: 'session' });
  return id;
}

export async function purchaseWorld(t) {
  // The adoption also reads the process clock. Start it at the talk's own time.
  Object.defineProperty(performance, 'timeOrigin', { configurable: true, value: now - Math.floor(performance.now()) });
  const s = await accepted();
  await s.worker.run();
  assert.equal(await s.complete(), 'saved');
  await s.worker.status();
  const { talk, lifecycle: life } = structuredClone(s.facts), live = structuredClone(s.live);
  const { listing, pin } = life.authority.verifiedListing, final = life.agreement.finalized, agreementHash = contentHash(final);
  assert.equal(talk.closedAt, now);
  // The store requires every fact of both checks. The talk helper leaves these two out.
  for (const { binding } of [talk, live]) Object.assign(binding, { buyerRecord: { test: 'buyer' }, sellerRecord: { test: 'seller' } });
  const { binding } = await bindFixture(), { chainIdentity, pinVersion } = binding.profile;

  // The seller's commitment and the node that holds it.
  const createdAt = now + 2000, terms = agreementTerms(final);
  const record = { finalityCommitmentVersion: '1', jobId, agreementHash, pattern: 'rfq', listingRef: pin, parties: [buyer, seller], createdAt,
    signature: { algorithm: 'ed25519', signer: seller, value: stamp.toString('base64url') } };
  const pins = { network: 'testnet', chainIdentity, pinVersion: pinVersion ?? 'TEST', endpoint: LOCAL.endpoint, transportAuthority: LOCAL.transportAuthority };
  const create = signedCreate(record, { writer: { owner: addressOf(seller), sign: () => stamp }, logicalAddress: finalityCommitmentAddress(jobId), pins });
  const node = await commitmentFixtureNode({ record, projection: create, pins });
  node.facts.block.content.timestamp = createdAt / 1000;
  const commitment = await node.offer();

  const dir = mkdtempSync(join(tmpdir(), 'talk-purchase-')), file = join(dir, 'purchase.db'), opened = [];
  const w = { agreementHash, create, node, terms, time: now + 3000, stopped: false, sent: [], answers: 0, resolves: 0, live, talkEnd: talk.end };
  const answer = { commitment, receipt: commitment.anchorReceipt, sellerReceipt: { agreementHash, reservedMaximumOs: terms.price.amountOs } };
  let id;
  t.after(() => { for (const db of opened) db.close(); rmSync(dir, { recursive: true, force: true }); });

  // The seller answers a command once and repeats the saved answer for the same request.
  globalThis[link] = ({ requestRecords }) => ({ async command({ body, expected }) {
    const attempt = requestRecords.start(DACS_SELLER_SESSION_PATHS.commands, body);
    w.sent.push(structuredClone(body));
    await w.onSend?.(body);
    if (w.lost) throw new Error('The answer was lost');
    w.answers++;
    const refusal = w.refusal, request = { ...expected.request, wireBodyHash: digest('body'), nonce: 'nonce', expiresAt: w.time + 30_000 };
    const text = canonicalize({ request, result: { answer: refusal ? { error: refusal[1], message: 'wait' } : answer } });
    return { status: refusal ? refusal[0] : 200, bodyBytes: Buffer.from(text), request,
      finish: () => attempt.finish('result', { status: refusal ? refusal[0] : 200, headers: {}, body: Buffer.from(text) }) };
  } });

  // A wallet that was opened again: everything of the first connection but its id.
  w.connection = async (connectionId, local = {}) => (await bindFixture({ local: { ...LOCAL, connectionId, ...local } })).binding;
  // A program that starts again also has a new connection to the node.
  w.restart = async (local = {}) => w.open({ binding: await w.connection('after-restart', local) });
  const firstBinding = binding;
  // One process: its own database connection and hosts over the same file. `more` is what this program has other than the first one.
  w.open = ({ binding = firstBinding, coordinates = { get: () => null }, ...more } = {}) => {
    const db = openDatabase(file, { twoSided: true }), store = { transaction, isUniqueViolation }, clock = () => w.time;
    opened.push(db);
    const operations = createPurchaseOperations({ db, store, now: clock, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 180 * 60_000 });
    // `cut` stops the process inside the save of that event. Nothing of the save is kept.
    const ops = { ...operations, appendEvent(owner, event, data) {
      if (w.cut === event) throw new Error('interrupted');
      operations.appendEvent(owner, event, data);
    }, transition(owner, from, to, change) {
      if (w.cut === change.event) throw new Error('interrupted');
      return operations.transition(owner, from, to, change);
    } };
    const create = !id;
    id ??= prepare({ db, ops, binding, listing, pin, end: talk.sessionEnd, life });
    const read = () => ops.get(accountId, id);
    const approval = { readBeginState: () => ({ current: true }), read() {
      const signedDelegation = read().state.protocol.sessionDelegation, saved = read().state.protocol.sessionBegin.approvalSnapshot;
      return w.approval ?? { current: true, purchaseId: id, buyer, binding, signedDelegation, rev: digest(signedDelegation), originalDeadline: saved.originalDeadline,
        currentDeadline: saved.currentDeadline, approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false };
    } };
    const locks = new Map();
    const journal = { holder: 'first', holderState: () => 'current', get: async () => undefined, entries: async () => [], async withWalletLock(key, work) {
      const prior = locks.get(key), next = (async () => { await prior; return work(); })();
      locks.set(key, next.catch(() => {}));
      return next;
    } };
    const protocol = createProtocolPurchases({ db, ops, store, coordinates, now: clock, buyerAccess: { assertWallet() {} }, ...more,
      admission: { binding, currentLocal: () => ({ ...binding.local }) }, dacsProtocol: {
        twoSidedVet: { usePaymentClock() {} },
        sellerTransport: { declaration: { delegation: true }, delegatedCommandsFor: () => ({ endpoint, approval }) },
        walletAgreement: { bridgeFor() { throw new Error('unexpected wallet request'); }, journal, sourceCapability: node.sourceCapability } } });
    const talks = openBuyerTalkStore({ db, store, accountId, buyer, stopped: () => w.stopped, checkStart: () => true });
    if (create) {
      talk.operationId = talk.binding.operationId = live.binding.operationId = id;
      db.prepare('INSERT INTO buyer_talks(job_id, operation_id, account_id, buyer, talk, lifecycle) VALUES (?, ?, ?, ?, ?, ?)')
        .run(jobId, id, accountId, buyer, canonicalize(talk), canonicalize(life));
    }
    const host = { accountId, buyer, store: { talk: { ...talks.talk }, lifecycle: talks.lifecycle }, withJobLock: talks.withJobLock,
      stopped: () => w.stopped, clock: { read: last => Math.max(last, w.time) },
      // Ports of other parts: the admission that also accepts the adopted row, the Agreement's own check, and the seller's CREATE.
      readAdmission: async () => w.denied ? { ok: false, code: 'denied' } : { ok: true, value: structuredClone(live) },
      async directAgreement(view, job, operation, input) {
        w.resolves++;
        assert.deepEqual([job, operation, input], [jobId, 'resolve', { agreementHash }]);
        const { talk: saved, lifecycle } = await view.withJobLock(jobId, facts => facts);
        const output = { agreementHash, turnCount: lifecycle.session.turnCount };
        return { ok: true, value: { agreement: lifecycle.agreement.finalized, agreementHash, rfqSession: lifecycle.session, output,
          contextDelta: { 'negotiate-rfq': output }, phaseSummary: [{ index: 0, kind: 'negotiate-rfq', outcome: 'ok' }],
          live: saved.purchase === undefined && view.talkAllowed(jobId) === true } };
      },
      readCommitmentCreate: async (job, { transactionHash }) => transactionHash === w.create.hash ? structuredClone(w.create) : null };
    const swap = talks.talk.compareAndSwap;
    host.store.talk.compareAndSwap = (...args) => {
      if (w.cut === 'before pointer') throw new Error('interrupted');
      const saved = swap(...args);
      if (w.cut === 'after pointer') throw new Error('interrupted');
      return saved;
    };
    host.purchase = connectTalkPurchase(host, buyerCommandsOf(protocol));
    const purchase = negotiatedPurchase({ ...host.purchase, adoption: buyerAdoptionOf(protocol) });
    const events = type => ops.history(id).filter(event => event.type === type);
    const saved = () => JSON.parse(db.prepare('SELECT talk FROM buyer_talks WHERE job_id = ?').get(jobId).talk);
    const pause = paused => db.prepare('UPDATE buyer_talks SET talk = ? WHERE job_id = ?')
      .run(canonicalize({ ...saved(), paused, revision: saved().revision + 1 }), jobId);
    return Object.assign(w, { id, db, ops, host, purchase, read, events, talk: saved, pause,
      pointer: { operationId: id, jobId, agreementHash },
      adopt: () => purchase.adopt(read(), agreementHash), commit: () => purchase.commit(read()), recheck: () => purchase.recheck(read()),
      // The read that comes before each step of the payment.
      toPay: () => host.purchase.payment.withJob(jobId, () => host.purchase.payment.readRfqCommitment(jobId, agreementHash, 'pay')) });
  };
  return w.open();
}
