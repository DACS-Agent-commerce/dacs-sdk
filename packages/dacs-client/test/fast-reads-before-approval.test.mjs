import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// The buyer's payment page opens when the purchase service issues its approval challenge. The service, the purchase step,
// the pair decision and the record reader's caller are the real ones. Only the node's answers are fixtures.
const fixture = globalThis.fastReadsFixture = { release: { height: 10, hash: '1'.repeat(64) }, block:{ hash: '8'.repeat(64), height: 12, timestampMs: 1000 } };
const moduleOf = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
registerHooks({
  resolve(name, context, next) {
    const from = context.parentURL ?? '';
    if (from.endsWith('/evidence/start.js') && name === './releaseBlocks.js')
      return moduleOf('export const RELEASE_BLOCKS = [globalThis.fastReadsFixture.release]');
    if (from.endsWith('/evidence/recordReceipt.js') && name === './stored.js')
      return moduleOf('export const readStoredWrite = () => ({ state: "stored", block: globalThis.fastReadsFixture.block }); export const writeGone = async () => false;');
    if (from.endsWith('/host/two-sided-composition.mjs') && name.endsWith('/sr2-receipts.mjs'))
      return moduleOf('export const createAuthenticatedReceiptReader = () => globalThis.fastReadsFixture.reader');
    return next(name, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/dacs/two-sided-vet.mjs')) return { ...result, source: result.source + '\nexport const portsOf = cap => made.get(cap);' };
    return result;
  },
});
const core = await import('@kynesyslabs/dacs');
const { canonicalize, contentHash, identityBundleHash, partyVetCompositeAddress, requirementHash, sha256Hex, vetKey } = core;
const { nodeCanonicalJson } = await import('@kynesyslabs/dacs/evidence');
const { TP1_APPROVED_IDENTITY_RECORD, TP1_PROFILE_ID } = await import('@kynesyslabs/dacs/wire');
const { admitParticipant, expectParticipant, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const genesisHash = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
fixture.release.genesisHash = genesisHash; // The release list already holds this object.
const { api, at, world: serviceWorld } = await import('./helpers/two-sided-service.mjs');
const { composeBuyerTwoSided } = await import('../src/host/two-sided-composition.mjs');
const { joinTwoSidedVet, portsOf } = await import('../src/dacs/two-sided-vet.mjs');
const { directedVetRows } = await import('../src/dacs/buyer-directed-vet.mjs');
const { attachIdentityPresentation, buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');
const { createOwnListStore } = await import('../src/host/own-list-store.mjs');

function party() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Uint8Array.from(core.rawPublicKey(publicKey)), hex = Buffer.from(raw).toString('hex');
  return { raw, address: '0x' + hex, claim: 'did:demos:agent:' + hex,
    sign: bytes => Buffer.from(core.ed25519Sign(bytes, privateKey)).toString('base64url'), signRaw: bytes => core.ed25519Sign(bytes, privateKey) };
}
const buyer = party(), seller = party(), accountId = 'local:' + buyer.address;
const network = 'testnet', rpcUrl = 'https://node.invalid/', transportBinding = { network };
const requirement = core.BASE_REQUIREMENT; // As a real order: an empty requirement is not met by a DID.
const artifactKind = 'CompositeVerificationRecord';
const fail = () => assert.fail('unexpected write, signature or external call');
const profile = { id: TP1_PROFILE_ID, revision: PHASE1_PROFILE_REVISION, base: core.DACS_STANDARD_PIN, chainIdentity: genesisHash,
  pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
const entry = await core.signComponentArtifact({
  recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
  parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
  governance: { proposedBy: buyer.claim, acceptedAt: 1, anchoring: 'in-code' },
}, 'dacs-recipe:v1:', { algorithm: 'ed25519', signer: buyer.claim, sign: buyer.signRaw });
const recipes = { signerKey: { signer: buyer.claim, publicKey: buyer.raw }, list: { entries: [entry], signature: { algorithm: 'ed25519',
  signer: buyer.claim, value: buyer.sign(core.signedBytes('dacs-x-recipe-list:v1:', contentHash({ entries: [entry] }))) } } };
// Wait until the event was seen, then a little longer, so that a page that does not wait would have opened by then.
async function seen(events, event, page) {
  const stop = AbortSignal.timeout(5000);
  while (!events.includes(event)) {
    stop.throwIfAborted();
    await Promise.race([page, new Promise(resolve => setTimeout(resolve, 5))]);
  }
  await new Promise(resolve => setTimeout(resolve, 100));
}

function presentation(who, nonce) {
  const unsigned = buildUnsignedIdentityBundle({ address: who.address, presentedAt: at - 1000, sessionNonce: nonce });
  return attachIdentityPresentation(unsigned, who.sign(Buffer.from(unsigned.message, 'utf8')));
}

// One signed Vet record with the finalized storage write that carries it.
function recordOf(jobId, writer, subject, bundle) {
  const body = { recordVersion: '1', jobId, evaluatedParty: subject.claim, bundleHash: identityBundleHash(bundle), requirementHash: requirementHash(requirement),
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: at - 500 };
  const text = 'dacs-composite:v1:' + contentHash(body);
  const artifact = { ...body, signature: { algorithm: 'ed25519', signer: writer.claim, value: writer.sign(Buffer.from(text)) } };
  const logicalAddress = partyVetCompositeAddress(jobId, subject.claim), nativeAddress = 'stor-' + '4'.repeat(40);
  const programName = core.logicalToStorageProgramName(logicalAddress);
  const content = { from: writer.address, to: nativeAddress, network, chainIdentity: genesisHash, nonce: 3, type: 'storageProgram',
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: nativeAddress, programName,
      metadata: { logicalAddress, artifactKind, contentHash: contentHash(artifact) }, data: artifact }],
    amount: '0', timestamp: 10, transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0' }, gcr_edits: [] };
  const signedTransaction = { hash: sha256Hex(JSON.stringify(content)), content, signature: { type: 'ed25519' } };
  const { block } = fixture;
  const proof = { proofVersion: '1', chainIdentity: genesisHash, writer: writer.address, operation: 'create',
    signedTransactionHash: core.demosSignedTransactionProofHash(signedTransaction), finalityProofHash: block.hash,
    nativeRead: { programName, valueHash: sha256Hex(nodeCanonicalJson(artifact)), observedAt: 1 } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', writer: writer.claim,
    state: 'finalized', observationDisposition: 'established', logicalAddress, nativeAddress, observedAt: 1,
    transactionRef: { kind: 'demos-storage-program', value: signedTransaction.hash }, contentHash: contentHash(artifact), nonce: '3',
    blockRef: { height: String(block.height), id: block.hash, timestamp: block.timestampMs },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  return { artifact, body, receipt, signedTransaction, operationId: 'vet-signature-' + sha256Hex(text) };
}

async function awaitingApproval(t) {
  const w = serviceWorld(t), { db, store, ops } = w;
  const directory = mkdtempSync(join(tmpdir(), 'fast-reads-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  db.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, new Date(at).toISOString());
  const list = createOwnListStore({ db, accountId });
  list.add(seller.claim, at);

  // Node fixture. A gate holds one side's read open until the test releases it.
  const events = [], records = {}, gates = {}, broken = {};
  fixture.reader = {
    async read(address, { signedCreateOf }) {
      const side = address === records.own.receipt.logicalAddress ? 'own' : 'peer', row = records[side];
      events.push('start ' + side);
      await gates[side];
      if (broken[side]) { events.push('failed ' + side); throw new Error(side + ' read failed'); }
      await signedCreateOf(row.receipt.transactionRef.value, new AbortController().signal);
      events.push('end ' + side);
      return { status: 'present', artifact: row.artifact, receipt: row.receipt };
    },
    verifyReceipt({ receipt }) { events.push('proved ' + (receipt.writer === buyer.claim ? 'own' : 'peer')); return 'valid'; },
  };
  const readRpc = (_path, { params: [{ message, data }] }) => {
    assert.equal(message, 'getTxByHash');
    const tx = [records.own, records.peer].map(row => row.signedTransaction).find(row => row.hash === data.hash);
    return { result: 200, response: { ...tx, status: 'confirmed', blockNumber: fixture.block.height } };
  };
  const journal = { get: () => null, entriesSync: () => [], put: fail, entries: fail, withWalletLock: fail };
  const claimsKey = () => 'TEST', now = () => w.time;
  const host = await composeBuyerTwoSided({ db, store, ops, accountId, directory, leaseMs: 60000, now, recipes, evidenceChain: { genesisHash },
    signing: { shardSize: 1, commitLock: true, widePoolFrom: null }, currentProfile: profile, chain: { getIdentities: fail }, networkName: network,
    clockUncertaintyMs: 1, maxFutureSkewMs: 1, finalResultFrom: 'not-active', claimsKey, credentialAges: () => undefined,
    protocolFor: fail, delegatedCommandsFor: fail, journal, walletFactoryForVet: fail, vetFeeCeilingOs: '1',
    walletAgreement: { rpcUrl, network, journal, obtainPaidWritePermit: fail,
      sourceCapability: { pins: { chainIdentity: genesisHash, network, endpoint: rpcUrl }, transportBinding, readRpc } } });
  const joined = joinTwoSidedVet(host.twoSidedVet, { db, store, ops, transaction: store.transaction, binding: { profile }, journal, claimsKey,
    freeEndedPlans: () => [], now });
  w.admission = 'ok';
  const service = api.createPurchaseService({ ...w.options, accounts: { listWallets: () => [{ address: buyer.address }] },
    protocol: { ...w.protocol, twoSidedStep: joined.step, refreshCredentials: joined.refreshCredentials, usePaymentClock: joined.usePaymentClock } });
  await joined.open();

  // Save the purchase as it stands after both signatures and the commitment: only the approval is left.
  const pattern = w.seed('awaiting_approval'), jobId = core.generateCanonicalJobId();
  const pin = { base: profile.base, revision: profile.revision, modules: profile.modules }, asked = { jobId, party: seller.claim, role: 'seller' };
  const versionAdmission = admitParticipant(expectParticipant(list.read(accountId), pin, asked).value, asked, at).value;
  const terms = { ...pattern.terms, buyer: { accountId, wallet: buyer.address }, seller: { ...pattern.terms.seller, claim: seller.claim },
    protocol: { ...pattern.terms.protocol, jobId, wireProfile: profile, transportBinding, requirement,
      requirementHash: requirementHash(requirement), credentialLimits: { domain: 1, lei: 1 } } };
  const nonce = { buyer: 'c1'.repeat(32), seller: 'c2'.repeat(32) }, until = Date.parse(pattern.expiresAt);
  const bundles = { buyer: presentation(buyer, nonce.buyer), seller: presentation(seller, nonce.seller) };
  const state = { protocol: { ...pattern.state.protocol, versionAdmission, recipeSnapshotHash: null,
    commitment: { ...pattern.state.protocol.commitment, signer: seller.claim }, buyerBundle: bundles.buyer,
    challenge: { sessionNonce: nonce.buyer, expiresAt: until }, listing: { buyerRequirement: requirement, seller: { identity: bundles.seller } } } };
  const saved = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId, request: {}, status: 'awaiting_approval', terms,
    termsHash: contentHash(terms), jobId, state, expiresAt: pattern.expiresAt }).operation;

  const lease = await portsOf(host.twoSidedVet).registry({ jobId, snapshotHash: null });
  const { snapshotHash } = await core.pinSessionRecipeRegistrySnapshot({ ...lease, jobId, sessionStartHash: sha256Hex(jobId), now: now() });
  ops.transition(saved.id, saved.status, saved.status, { state: { protocol: { ...state.protocol, recipeSnapshotHash: snapshotHash } } });

  records.own = recordOf(jobId, buyer, seller, bundles.seller);
  records.peer = recordOf(jobId, seller, buyer, bundles.buyer);
  const { evaluations } = core.expectedEvaluations({ job: jobId, parties: { buyer: buyer.claim, seller: seller.claim } },
    { buyerAboutSeller: requirement, sellerAboutBuyer: requirement });
  const challenge = canonicalize({ for: evaluations.buyerAboutSeller, nonce: nonce.seller, until }), answer = JSON.stringify(bundles.seller);
  db.prepare(`INSERT INTO identity_challenges (nonce, operation_id, position, request, digest, challenge, state, answer, answer_hash, issued_at)
    VALUES (?, ?, 1, 'one', ?, ?, 'accepted', ?, ?, ?)`).run(nonce.seller, saved.id, sha256Hex(challenge), challenge, answer, sha256Hex(answer), new Date(at).toISOString());
  const read = { jobId, bundleHash: identityBundleHash(bundles.seller), judgedAt: at, credentials: [] };
  db.prepare('INSERT INTO credential_reads VALUES (?, ?, ?, ?, ?)').run(jobId, read.bundleHash, requirementHash(requirement), at, JSON.stringify(read));
  db.prepare('UPDATE operations SET vet_operation_id = ? WHERE id = ?').run(records.own.operationId, saved.id);
  directedVetRows(db, store).update(vetKey(buyer.claim, jobId), () => ({ evaluator: buyer.claim, evaluation: fixture.block.hash, registryHash: snapshotHash,
    presence: { sessionRecipeRegistrySnapshotHash: snapshotHash }, freshness: [], dealSpecific: [], body: records.own.body,
    operationId: records.own.operationId, signature: records.own.artifact.signature, writing: true, receipt: records.own.receipt }));

  const openPage = () => service.issueApprovalChallenge({ operationId: saved.id, token: ops.handoffTokenFor(saved.id), address: buyer.address, accountId });
  return { w, events, gates, broken, openPage, opened: () => w.challenges.length };
}

for (const slow of ['own', 'peer']) test('both record reads run side by side and the payment page waits for the slow ' + slow + ' read', async t => {
  const { events, gates, openPage, opened } = await awaitingApproval(t);
  const quick = slow === 'own' ? 'peer' : 'own', held = Promise.withResolvers();
  gates[slow] = held.promise;
  let settled = false;
  const page = openPage().finally(() => { settled = true; });
  page.catch(() => {});
  await seen(events, 'end ' + quick, page);
  // Both reads have started and the quick one has ended, while the slow one is still open.
  assert.deepEqual(events.slice(0, 2).sort(), ['start own', 'start peer']);
  assert.deepEqual(events.slice(2), ['end ' + quick]);
  assert.equal(settled, false);
  assert.equal(opened(), 0);
  held.resolve();
  assert.equal(await page, 'challenge-1');
  assert.equal(opened(), 1);
  assert.equal(events[3], 'end ' + slow);
  // The seller's record is proved from its own chain read before the page opens.
  assert.ok(events.includes('proved peer'));
  assert.equal(events.filter(event => event.startsWith('start ')).length, 2);
});

for (const side of ['own', 'peer']) test('a failed ' + side + ' read keeps the payment page closed until both reads pass', async t => {
  const { w, events, gates, broken, openPage, opened } = await awaitingApproval(t);
  const other = side === 'own' ? 'peer' : 'own', held = Promise.withResolvers();
  broken[side] = true;
  gates[other] = held.promise;
  let settled = false;
  const page = openPage().finally(() => { settled = true; });
  page.catch(() => {});
  await seen(events, 'failed ' + side, page);
  // The failure of one read does not end the step while the other read is open.
  assert.equal(settled, false);
  held.resolve();
  await assert.rejects(page, { code: 'vet_not_passed' });
  assert.ok(events.includes('end ' + other));
  assert.equal(opened(), 0);
  broken[side] = false;
  assert.equal(await openPage(), 'challenge-1');
  assert.equal(opened(), 1);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM operations WHERE status = 'approved'").get().n, 0);
});

test('without the setting in the signed profile there is no fast read, and an ordinary purchase keeps its steps', async t => {
  const { recordWrites, ...without } = profile;
  assert.equal(recordWrites, 'before-agreement/v1');
  const directory = mkdtempSync(join(tmpdir(), 'fast-reads-off-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const w = serviceWorld(t, ':memory:', { single: true }), reads = [];
  fixture.reader = { read: address => { reads.push(address); fail(); }, verifyReceipt: fail };
  const journal = { get: fail, entriesSync: () => [], put: fail, entries: fail, withWalletLock: fail };
  for (const currentProfile of [without, { ...without, recordWrites: 'other/v1' }]) {
    await assert.rejects(composeBuyerTwoSided({ db: w.db, store: w.store, ops: w.ops, accountId, directory, leaseMs: 60000, now: () => w.time, recipes,
      evidenceChain: { genesisHash }, signing: { shardSize: 1, commitLock: true, widePoolFrom: null }, currentProfile, chain: { getIdentities: fail },
      networkName: network, clockUncertaintyMs: 1, maxFutureSkewMs: 1, finalResultFrom: 'not-active', claimsKey: () => 'TEST',
      credentialAges: () => undefined, protocolFor: fail, delegatedCommandsFor: fail, journal, walletFactoryForVet: fail, vetFeeCeilingOs: '1',
      walletAgreement: { rpcUrl, network, journal, obtainPaidWritePermit: fail,
        sourceCapability: { pins: { chainIdentity: genesisHash, network, endpoint: rpcUrl }, transportBinding, readRpc: fail } } }),
    { code: 'two_sided_profile_required' });
  }
  const steps = [], { verifier, protocol } = w.options;
  for (const [host, name] of [[verifier, 'verify'], [protocol, 'recheckCommitment'], [protocol, 'twoSidedStep'], [protocol, 'refreshCredentials'], [w.options.challenges, 'issue']]) {
    const real = host[name];
    host[name] = (...args) => { steps.push(name); return real(...args); };
  }
  w.seed('awaiting_approval');
  await w.issue();
  assert.deepEqual(steps, ['verify', 'recheckCommitment', 'issue']);
  assert.deepEqual(reads, []);
});
