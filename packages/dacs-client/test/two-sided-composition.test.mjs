import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Use a fixture release, the node's storage verdict and the SR-2 reader as the external boundaries.
// Inspect the actual private capability without publishing a test accessor in the client.
const genesisHash = 'f'.repeat(64), block = { hash: '8'.repeat(64), height: 12, timestampMs: 1000 };
const fixture = globalThis.compositionFixture = { release: { genesisHash, height: 10, hash: '1'.repeat(64) }, block, approved: [] };
const moduleOf = source => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) });
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/host/two-sided-composition.mjs') && name === '@kynesyslabs/dacs/evidence') {
      const url = next(name, context).url;
      return moduleOf('export * from ' + JSON.stringify(url) +
        '; export const createDemosSource = () => ({ fetch: (...args) => globalThis.compositionFixture.fetch(...args) })');
    }
    if (name === './state.js' && /\/evidence\/(payment|start)\.js$/.test(context.parentURL)) {
      const url = JSON.stringify(next(name, context).url);
      return moduleOf('import { checkedBlocks as real } from ' + url +
        ';export const checkedBlocks = (...args) => (globalThis.compositionFixture.checked ?? real)(...args)');
    }
    if (context.parentURL?.endsWith('/evidence/start.js') && name === './releaseBlocks.js')
      return moduleOf('export const RELEASE_BLOCKS = [globalThis.compositionFixture.release]');
    if (context.parentURL?.endsWith('/evidence/recordReceipt.js') && name === './stored.js')
      return moduleOf('export const readStoredWrite = input => globalThis.compositionFixture.stored(input)');
    if (context.parentURL?.endsWith('/host/two-sided-composition.mjs') && name.endsWith('/sr2-receipts.mjs'))
      return moduleOf('export const createAuthenticatedReceiptReader = () => globalThis.compositionFixture.reader');
    if (context.parentURL?.endsWith('/host/two-sided-composition.mjs') && name.endsWith('/demos-sr2-wallet-bridge.mjs')) {
      const url = JSON.stringify(next(name, context).url);
      return moduleOf('export * from ' + url + '; import { recoverBuyerRecord as real } from ' + url +
        '; export const recoverBuyerRecord = (...args) => (globalThis.compositionFixture.recover ?? real)(...args);');
    }
    return next(name, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/ingress/v1/contract/compatibility.js')) {
      const empty = 'APPROVED_POLICY_DIGESTS = Object.freeze([])', source = String(result.source);
      assert.equal(source.split(empty).length, 2, 'the product approves no policy record');
      return { ...result, source: source.replace(empty, 'APPROVED_POLICY_DIGESTS = globalThis.compositionFixture.approved') };
    }
    if (url.endsWith('/dacs/two-sided-vet.mjs'))
      return { ...result, source: result.source + '\nexport const portsOf = cap => made.get(cap);' };
    return result;
  },
});
const core = await import('@kynesyslabs/dacs');
const { canonicalize, contentHash, sha256Hex, partyVetCompositeAddress, vetKey, requirementHash } = core;
const { nodeCanonicalJson } = await import('@kynesyslabs/dacs/evidence');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { buyerRegistry, composeBuyerTwoSided } = await import('../src/host/two-sided-composition.mjs');
const { portsOf, isTwoSidedVet, requireApprovedPolicy } = await import('../src/dacs/two-sided-vet.mjs');
const { createVetDecision } = await import('../src/dacs/two-sided-vet-decision.mjs');
const { buyerPresented } = await import('../src/dacs/buyer-presentation.mjs');
const { attachIdentityPresentation, buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');
const { directedVetRows, DIRECTED_VET_TABLE } = await import('../src/dacs/buyer-directed-vet.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { OWN_LIST_TABLE } = await import('../src/host/own-list-store.mjs');

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const raw = core.rawPublicKey(publicKey), hex = Buffer.from(raw).toString('hex');
const address = '0x' + hex, accountId = 'local:' + address;
const peerKey = generateKeyPairSync('ed25519');
const sellerHex = Buffer.from(core.rawPublicKey(peerKey.publicKey)).toString('hex');
const buyer = 'did:demos:agent:' + hex, seller = 'did:demos:agent:' + sellerHex;
const job = '01K0000000000000000000000A', nextJob = '01K0000000000000000000000B';
const sign = bytes => core.ed25519Sign(bytes, privateKey);
const entry = await core.signComponentArtifact({
  recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
  parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
  governance: { proposedBy: buyer, acceptedAt: 1, anchoring: 'in-code' },
}, 'dacs-recipe:v1:', { algorithm: 'ed25519', signer: buyer, sign });
const entries = [entry], bytes = core.signedBytes('dacs-x-recipe-list:v1:', contentHash({ entries }));
const signature = { algorithm: 'ed25519', signer: buyer, value: Buffer.from(sign(bytes)).toString('base64url') };
const recipes = { list: { entries, signature }, signerKey: { signer: buyer, publicKey: Uint8Array.from(raw) } };
const requirement = core.BASE_REQUIREMENT; // What both sides of a two-sided order ask for.
const network = 'testnet', rpcUrl = 'https://node.invalid/', transportBinding = { network };
const fail = () => assert.fail('unexpected write, signature or external call');

// Each side signs its presentation over the challenge the other side issued.
const nonces = { [buyer]: 'c1'.repeat(32), [seller]: 'c2'.repeat(32) };
function signedBundle(ref) {
  const own = ref === buyer;
  const unsigned = buildUnsignedIdentityBundle({ address: own ? address : '0x' + sellerHex, presentedAt: 1, sessionNonce: nonces[ref] });
  return attachIdentityPresentation(unsigned, Buffer.from(core.ed25519Sign(Buffer.from(unsigned.message), own ? privateKey : peerKey.privateKey)).toString('base64url'));
}

// The seller's presentation as the buyer keeps it once accepted.
function acceptedSeller(jobId) {
  const { evaluations } = core.expectedEvaluations({ job: jobId, parties: { buyer, seller } }, { buyerAboutSeller: requirement, sellerAboutBuyer: requirement });
  const bundle = signedBundle(seller), asked = { nonce: nonces[seller], for: evaluations.buyerAboutSeller }, control = core.checkPresentation(bundle, asked);
  assert.equal(control.ok, true);
  return { presented: { for: asked.for, challenge: asked.nonce, bundle }, claims: control.claims };
}

function recordAt(jobId, evaluatedParty) {
  const own = evaluatedParty === seller, writer = own ? buyer : seller;
  const logicalAddress = partyVetCompositeAddress(jobId, evaluatedParty);
  const body = { recordVersion: '1', jobId, evaluatedParty, bundleHash: core.identityBundleHash(signedBundle(evaluatedParty)), requirementHash: requirementHash(requirement),
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: 10 };
  const text = 'dacs-composite:v1:' + contentHash(body);
  const artifact = { ...body, signature: { ...signature, signer: writer, value: Buffer.from(core.ed25519Sign(Buffer.from(text), own ? privateKey : peerKey.privateKey)).toString('base64url') } };
  const nativeAddress = 'stor-' + '4'.repeat(40), programName = core.logicalToStorageProgramName(logicalAddress);
  const metadata = { logicalAddress, artifactKind: 'CompositeVerificationRecord', contentHash: contentHash(artifact) };
  const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: nativeAddress, programName, metadata, data: artifact };
  const content = { from: own ? address : '0x' + sellerHex, to: nativeAddress, network, chainIdentity: genesisHash,
    nonce: 3, type: 'storageProgram', data: ['storageProgram', op], amount: '0', timestamp: 10,
    transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0' }, gcr_edits: [] };
  const hash = sha256Hex(JSON.stringify(content)), signedTransaction = { hash, content, signature: { type: 'ed25519' } };
  const proof = { proofVersion: '1', chainIdentity: genesisHash, writer: content.from, operation: 'create',
    signedTransactionHash: core.demosSignedTransactionProofHash(signedTransaction), finalityProofHash: block.hash,
    nativeRead: { programName, valueHash: sha256Hex(nodeCanonicalJson(artifact)), observedAt: 1 } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    writer, state: 'finalized', observationDisposition: 'established', logicalAddress, nativeAddress, observedAt: 1,
    transactionRef: { kind: 'demos-storage-program', value: hash }, contentHash: contentHash(artifact), nonce: '3',
    blockRef: { height: String(block.height), id: block.hash, timestamp: block.timestampMs },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  return { status: 'present', artifact, receipt, body, operationId: 'vet-signature-' + sha256Hex(text),
    journal: { hash, nonce: 3, signedTransaction, approved: { logicalAddress } } };
}

function world(t, memory = false) {
  const directory = mkdtempSync(join(tmpdir(), 'buyer-composition-'));
  const path = memory ? ':memory:' : join(directory, 'db'), store = createSqlitePurchaseStore();
  let db, time = 600000;
  t.after(() => { db?.close(); rmSync(directory, { recursive: true, force: true }); });
  const slots = new Map(), orders = new Map(), verified = [];
  function readRpc(path, { params: [{ message, data }] }) {
    const history = [...slots.values()].flatMap(slot => {
      const tx = slot.journal?.signedTransaction;
      return tx ? [{ ...tx, status: 'confirmed', blockNumber: block.height }] : [];
    });
    if (message === 'getTransactionHistory') {
      assert.equal(data.address, '0x' + sellerHex);
      assert.equal(data.type, 'storageProgram');
      return { result: 200, response: history.filter(tx => tx.content.from === data.address).slice(data.start, data.start + data.limit) };
    }
    assert.equal(message, 'getTxByHash');
    return { result: 200, response: history.find(tx => tx.hash === data.hash) };
  }
  const journal = { get: () => fixture.lane, put: fail, entries: fail, withWalletLock: fail };
  const ops = { get: (_, id) => orders.get(id), transition(id, from, to, { state }) { orders.get(id).state = state; } };
  fixture.stored = () => ({ state: 'stored', block });
  fixture.reader = {
    async read(key, { signedCreateOf } = {}) {
      const row = slots.get(key);
      if (row instanceof Error) throw row;
      // As the real reader does, ask for the signed CREATE of the program that was found.
      if (row?.receipt) await signedCreateOf?.(row.receipt.transactionRef.value, new AbortController().signal);
      return row ?? { status: 'absent' };
    },
    verifyReceipt(input) { verified.push(input); return 'valid'; },
  };
  async function restart(options = {}) {
    db?.close();
    time += 200;
    db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    db.exec(OWN_LIST_TABLE + ';' + DIRECTED_VET_TABLE + '; CREATE TABLE IF NOT EXISTS operations ' +
      '(id TEXT PRIMARY KEY, account_id TEXT, job_id TEXT UNIQUE, kind TEXT, vet_operation_id TEXT, withdrawn_at INTEGER)');
    const host = await composeBuyerTwoSided({ db, store, ops, accountId, directory, leaseMs: 100, now: () => time, recipes,
      evidenceChain: { genesisHash }, signing: { shardSize: 1, commitLock: true, widePoolFrom: null },
      currentProfile: { chainIdentity: genesisHash, base: core.DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' },
      chain: { getIdentities: fail }, networkName: network, clockUncertaintyMs: 1, maxFutureSkewMs: 1, finalResultFrom: 'not-active',
      claimsKey: () => 'claims', credentialAges: () => undefined, protocolFor: fail, delegatedCommandsFor: fail,
      journal, walletFactoryForVet: fail, vetFeeCeilingOs: '1',
      walletAgreement: { rpcUrl, network, journal, obtainPaidWritePermit: fail,
        sourceCapability: { pins: { chainIdentity: genesisHash, network, endpoint: rpcUrl }, transportBinding, readRpc } },
      ...options });
    assert.ok(isTwoSidedVet(host.twoSidedVet));
    const ports = portsOf(host.twoSidedVet);
    const rows = directedVetRows(db, store);
    const decision = createVetDecision({ ...ports, db, ops, store, rows, transaction: store.transaction, payClock: () => time,
      fetchRecords: op => ports.records.fetch(op.terms.protocol.jobId),
      byJob: id => ({ operation: orders.get(id) }), purchaseOpen() {}, admitted() {}, boundedOrdinaryAsk: ask => ask(),
      presentation: { accepted: acceptedSeller }, buyerPresented, time: () => ({ now: time, uncertainty: 1 }),
      provenUnpaid: () => false });
    async function seed(jobId, recordsOnly = false) {
      const own = recordAt(jobId, seller), peer = recordAt(jobId, buyer);
      const op = { id: jobId, accountId, expiresAt: new Date(time + 50000).toISOString(),
        terms: { buyer: { wallet: address }, seller: { claim: seller }, protocol: { jobId, partyCheck: 'two-sided', transportBinding,
          requirement, requirementHash: requirementHash(requirement), credentialLimits: { domain: 1, lei: 1 } } },
        state: { protocol: { listing: { buyerRequirement: requirement }, recipeSnapshotHash: null,
          buyerBundle: signedBundle(buyer), challenge: { sessionNonce: nonces[buyer] },
          versionAdmission: { jobId, role: 'seller', party: seller, admittedAt: 1 } } } };
      orders.set(jobId, op);
      db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, NULL)').run(jobId, accountId, jobId, 'purchase', own.operationId);
      if (recordsOnly) { fixture.lane = own.journal; return { own, peer, op }; }
      const { snapshotHash: registryHash } = await decision.snapshot(jobId, null);
      rows.update(vetKey(buyer, jobId), () => ({ evaluator: buyer, evaluation: block.hash, registryHash,
        presence: { sessionRecipeRegistrySnapshotHash: registryHash }, freshness: [], dealSpecific: [], body: own.body,
        operationId: own.operationId, signature: own.artifact.signature, writing: true, receipt: null }));
      fixture.lane = own.journal;
      slots.set(own.receipt.logicalAddress, own);
      return { own, peer, op };
    }
    return { seed, decision, ports, host, db };
  }
  return { restart, slots, verified };
}

for (const [why, damage] of [
  ['job', r => ({ ...r, jobId: nextJob })],
  ['party', r => ({ ...r, evaluatedParty: seller })],
  ['signer', r => ({ ...r, signature: { ...r.signature, signer: buyer } })],
  ['unreadable', null],
]) test('restart recovers the own receipt before refusing peer ' + why + ', then accepts a repair and the next job', async t => {
  const { restart, slots, verified } = world(t);
  const { own, peer, op } = await (await restart()).seed(job);
  const key = peer.receipt.logicalAddress;
  slots.set(key, damage ? { ...peer, artifact: damage(peer.artifact) } : new Error('unreadable'));
  const { decision, ports, seed } = await restart();
  const refused = await decision.readBack(op).catch(error => error);
  assert.deepEqual((await decision.saved(op)).receipt, own.receipt);
  assert.equal(refused?.code, 'two_sided_peer_' + why);
  assert.deepEqual(verified.map(v => v.signedProjection), [own.journal.signedTransaction]);
  slots.set(key, peer);
  const repaired = await ports.records.fetch(job);
  assert.deepEqual(repaired.copies, [{ from: 'chain', record: peer.artifact }]);
  assert.deepEqual(await repaired.receiptOf(peer.artifact), { from: 'chain', receipt: peer.receipt });
  assert.deepEqual(verified.at(-1).signedProjection, peer.journal.signedTransaction);
  await decision.readBack(op);
  const next = await seed(nextJob);
  await decision.readBack(next.op);
  assert.deepEqual((await decision.saved(next.op)).receipt, next.own.receipt);
  assert.deepEqual((await decision.saved(op)).receipt, own.receipt);
});

// The buyer has no saved CREATE of the seller. The read itself authenticates it, and only the receipt of that read carries it.
test('the seller receipt carries the very same projection across interleaved fetches and restart', async t => {
  const { restart, slots, verified } = world(t);
  const { seed, ports } = await restart();
  const first = await seed(job), next = await seed(nextJob);
  for (const { peer } of [first, next]) slots.set(peer.receipt.logicalAddress, peer);
  const projections = new Map(), read = fixture.reader.read;
  fixture.reader.read = (key, options) => {
    if (options.expectedWriter !== seller) return read(key, options);
    assert.equal(options.signedProjection, undefined);
    return read(key, { ...options, async signedCreateOf(...args) {
      const projection = await options.signedCreateOf(...args);
      projections.set(key, projection);
      return projection;
    } });
  };
  const one = await ports.records.fetch(job), two = await ports.records.fetch(nextJob);
  for (const [{ peer }, result] of [[next, two], [first, one]]) {
    const projection = projections.get(peer.receipt.logicalAddress);
    assert.deepEqual(projection, peer.journal.signedTransaction);
    assert.deepEqual(await result.receiptOf(peer.artifact), { from: 'chain', receipt: peer.receipt });
    assert.equal(verified.at(-1).signedProjection, projection);
  }
  const reopened = await restart();
  const again = await reopened.ports.records.fetch(job);
  assert.deepEqual(await again.receiptOf(first.peer.artifact), { from: 'chain', receipt: first.peer.receipt });
  assert.deepEqual(verified.at(-1).signedProjection, first.peer.journal.signedTransaction);
});

test('receiptOf returns null for unhashable input and keeps the valid receipt available', async t => {
  const { restart, verified } = world(t);
  const { seed, ports } = await restart();
  const { own } = await seed(job);
  const { receiptOf } = await ports.records.fetch(job);
  for (const bad of [undefined, { amount: 1n }, { get jobId() { throw new Error('unreadable'); } }]) {
    assert.equal(await receiptOf(bad), null);
  }
  assert.equal(verified.length, 0);
  assert.deepEqual(await receiptOf(own.artifact), { from: 'chain', receipt: own.receipt });
});

test('only the exact record of the values the buyer runs with opens a start, and only while a release approves it', async t => {
  const { restart } = world(t);
  t.after(() => { fixture.approved.length = 0; });
  const versions = { id: 'dacs-testnet-tp1', base: core.DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
  const signing = { shardSize: 1, commitLock: true, widePoolFrom: null };
  const given = { currentProfile: { ...versions, chainIdentity: genesisHash }, maxEncodedWriteBytes: 65536 };
  const policy = { versions, jobIds: 'JID-1', sellerRequirement: core.BASE_REQUIREMENT, maxClockError: 1, maxFutureSkewMs: 1, signing,
    maxEncodedWriteBytes: 65536, finalResultFrom: 'not-active' };
  const digestOf = record => sha256Hex(canonicalize(record));
  const ask = async change => { const { host } = await restart({ ...given, ...change }); return () => requireApprovedPolicy(host.twoSidedVet); };
  const exact = await ask({}), refused = { code: 'POLICY-NOT-APPROVED' };
  assert.throws(exact, refused, 'the empty list of the product');
  fixture.approved.push(digestOf(policy), digestOf({ ...policy, maxEncodedWriteBytes: null }));
  exact();
  for (const change of [{ clockUncertaintyMs: 2 }, { maxFutureSkewMs: 2 }, { finalResultFrom: 5 }, { signing: { ...signing, shardSize: 2 } },
    { signing: { ...signing, commitLock: false } }, { maxEncodedWriteBytes: 65537 }, { maxEncodedWriteBytes: undefined },
    { baseRequirement: { ...core.BASE_REQUIREMENT, required: [] } }]) assert.throws(await ask(change), refused, JSON.stringify(change));
  // A buyer of another version does not even get this far.
  await assert.rejects(ask({ currentProfile: { ...given.currentProfile, revision: 'TP-1' } }), { code: 'two_sided_profile_required' });
});

test('startup names a missing chain.getIdentities before any credential can be requested', async t => {
  const { restart } = world(t);
  for (const chain of [undefined, {}, { getIdentities: true }]) {
    await assert.rejects(restart({ chain }), { code: 'two_sided_get_identities_required', message: /chain\.getIdentities/ });
  }
  await restart();
});

test('storage and receipt verification must both pass, and losing the original lane cannot cause another write', async t => {
  const { restart, slots, verified } = world(t);
  const { ports, seed, decision } = await restart();
  const { op, own, peer } = await seed(job);
  slots.set(peer.receipt.logicalAddress, new Error('unreadable'));
  const { receiptOf } = await ports.records.fetch(job);
  fixture.stored = () => ({ state: 'unknown' });
  assert.equal(await receiptOf(own.artifact), null);
  assert.equal(verified.length, 0);
  fixture.stored = () => ({ state: 'stored', block });
  const verify = fixture.reader.verifyReceipt;
  fixture.reader.verifyReceipt = input => { verify(input); return 'indeterminate'; };
  assert.equal(await receiptOf(own.artifact), null);
  assert.equal(verified.length, 1);
  assert.deepEqual(verified[0], { receipt: own.receipt, logicalAddress: own.receipt.logicalAddress, expectedWriter: buyer,
    artifact: own.artifact, artifactKind: 'CompositeVerificationRecord', signedProjection: own.journal.signedTransaction });
  fixture.reader.verifyReceipt = verify;
  // A damaged row of this very record is refused. A row that a later write replaced lets the read authenticate the CREATE instead.
  const later = recordAt(nextJob, seller).journal;
  fixture.lane = { ...own.journal, hash: later.hash };
  await assert.rejects(decision.readBack(op), { code: 'two_sided_journal_entry_required' });
  assert.equal((await decision.saved(op)).receipt, null);
  fixture.lane = later;
  await assert.rejects(decision.readBack(op), { code: 'two_sided_peer_unreadable' });
  assert.deepEqual((await decision.saved(op)).receipt, own.receipt);
  fixture.lane = own.journal;
  slots.delete(peer.receipt.logicalAddress);
  await decision.readBack(op);
  assert.deepEqual((await decision.saved(op)).receipt, own.receipt);
});

test('the composed reply reader checks the saved command and current approval before asking the delegated client', async t => {
  const { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
  const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
  const endpoint = 'https://seller.invalid', controller = new AbortController();
  const calls = [];
  let current = false, client;
  const { restart } = world(t);
  const { seed, db, ports } = await restart({
    delegatedCommandsFor: () => ({ endpoint, approval: { read: purchaseId => ({ current, purchaseId, buyer }) } }),
    protocolFor: () => ({ vetClientFor: () => client }),
  });
  const { op } = await seed(job), expiresAt = 2000000;
  op.status = 'agreement_pending';
  db.exec('CREATE TABLE identity_challenges (operation_id TEXT, position INTEGER, state TEXT, challenge TEXT, digest TEXT)');
  Object.assign(op.state.protocol, {
    listing: { seller: { publicEndpoint: endpoint } }, session: 'vet-pending',
    sessionBegin: { scope: { buyer, seller, jobId: job, expiresAt }, requestId: 'begin', approvalSnapshot: {
      approved: null, signedRev: null, purchaseId: job, buyer, bindingDigest: block.hash, expiresAt,
      originalDeadline: expiresAt, currentDeadline: expiresAt } },
    contextAcceptance: { requestId: 'cmd' },
    delegatedCommandHandoffs: { cmd: { stage: 'pending', route: DACS_SELLER_HTTP_PATHS.context } },
    sellerRequests: { [sessionRequestKey('cmd')]: { path: DACS_SELLER_SESSION_PATHS.commands } },
    sessionCommandCapability: { token: 'fixture', expiresAt }, sessionDelegation: { payload: { expiresAt }, signature },
  });
  const ask = () => ports.replies({ operation: op, signal: controller.signal, signedRecord: fail });
  await assert.rejects(ask(), { code: 'two_sided_approval_required' });
  current = true;
  await assert.rejects(ask(), { code: 'two_sided_replies_required' });
  client = { replies({ body }) { calls.push(body.requestId); controller.abort(); } };
  assert.equal(await ask(), null);
  assert.deepEqual(calls, ['begin-reply-1']);
});

test('two processes race to pin the same new job, then the expired lease can be acquired again', { timeout: 60000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'registry-race-'));
  const url = new URL('../src/host/two-sided-composition.mjs', import.meta.url);
  const script = `
    import { buyerRegistry } from '${url}';
    process.once('message', async input => {
      const open = await buyerRegistry({ ...input, now: () => 600000 });
      process.once('message', async request => {
        try { const { leaseToken } = await open(request); process.send({ owner: leaseToken.owner }); }
        catch (error) { process.send({ refused: error.code ?? error.name }); }
        process.disconnect();
      });
      process.send('ready');
    });`;
  const options = { recipes, directory, leaseMs: 100 }, request = { jobId: job, snapshotHash: null };
  const children = [1, 2].map(() => spawn(process.execPath, ['--input-type=module', '-e', script],
    { serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  const exits = children.map(child => once(child, 'exit'));
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(exits);
    rmSync(directory, { recursive: true, force: true });
  });
  async function exchange(child, i, data) {
    const reply = once(child, 'message');
    child.send(data);
    return Promise.race([reply.then(([answer]) => answer), exits[i].then(() => assert.fail('early registry exit'))]);
  }
  const both = input => Promise.all(children.map((child, i) => exchange(child, i, input)));
  assert.deepEqual(await both(options), ['ready', 'ready']);
  const results = await both(request);
  assert.equal(results.filter(r => r.owner).length, 1);
  assert.equal(results.filter(r => r.refused).length, 1);
  await Promise.all(exits);
  let now = 600001;
  const open = await buyerRegistry({ ...options, now: () => now });
  await assert.rejects(open(request), { code: 'registry_unknown' });
  now = 600101;
  const { leaseToken } = await open(request);
  assert.notEqual(leaseToken.owner, results.find(r => r.owner).owner);
  assert.equal((await open(request)).leaseToken.owner, leaseToken.owner);
});

test('a closed buyer gives its recipe lease back at once, and never the lease of another buyer', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'registry-close-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = 600000;
  const buyerOf = () => buyerRegistry({ recipes, directory, leaseMs: 100, now: () => now });
  const request = { jobId: job, snapshotHash: null }, unknown = { code: 'registry_unknown' };
  const [first, second, third] = [await buyerOf(), await buyerOf(), await buyerOf()];
  const { store, leaseToken } = await first(request);
  await first({ ...request, jobId: nextJob });
  await assert.rejects(second(request), unknown);
  await first.close();
  for (const jobId of [job, nextJob]) assert.equal((await store.load(jobId)).record.lease, undefined);
  await assert.rejects(first(request), unknown, 'a closed buyer takes no new lease');
  const next = await second(request);
  assert.notEqual(next.leaseToken.owner, leaseToken.owner);
  // The closed buyer's own token is worth nothing any more.
  const { record } = await store.load(job);
  assert.equal((await store.transition({ jobId: job, leaseToken, expectedRevision: record.revision, lease: null, now })).ok, false);
  // The second lease ends unused and the third buyer takes it over. Closing the second leaves it alone.
  now += 100;
  const taken = await third(request);
  await second.close();
  assert.deepEqual((await store.load(job)).record.lease, taken.leaseToken);
  await assert.rejects((await buyerOf())(request), unknown);
});

test('a buyer that closes while it takes a recipe lease keeps none', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'registry-closing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const buyerOf = () => buyerRegistry({ recipes, directory, leaseMs: 100, now: () => 600000 });
  const first = await buyerOf(), request = { jobId: job, snapshotHash: null };
  const [taking] = await Promise.allSettled([first(request), first.close()]);
  assert.equal(taking.reason?.code, 'registry_unknown');
  assert.ok((await (await buyerOf())(request)).leaseToken);
});

test('the composed catch-up starts at the release after a damaged row and stop releases the reader', async t => {
  const { host, db } = await world(t).restart();
  db.exec('CREATE TABLE checked_blocks(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER);' +
    'CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  db.prepare('INSERT INTO checked_blocks VALUES (?, 12, ?, 0)').run(genesisHash, block.hash);
  db.prepare('INSERT INTO checked_block_refresh VALUES (?, 12, ?, ?)').run(genesisHash, block.hash, '{');
  const asks = [];
  fixture.fetch = async (q, { signal }) => {
    asks.push(q);
    await once(signal, 'abort');
    throw signal.reason;
  };
  assert.equal(asks.length, 0);
  const owners = () => db.prepare('SELECT count(*) AS n FROM block_catch_up').get().n;
  for (const n of [1, 2]) {
    const reader = host.startCatchUp();
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(asks.length, n);
      assert.equal(asks.at(-1).from, fixture.release.height);
      assert.equal(owners(), 1);
    } finally { reader.stop(); }
    assert.equal(owners(), 0);
  }
});

test('absent own record waits, invalid own evidence is refused, and a valid reread completes the saved write', async t => {
  const { restart, slots } = world(t);
  const { seed, decision } = await restart();
  const { op, own, peer } = await seed(job);
  const address = own.receipt.logicalAddress;
  slots.delete(address);
  await decision.readBack(op);
  assert.equal((await decision.saved(op)).receipt, null);
  slots.set(address, peer);
  await assert.rejects(decision.readBack(op), { code: 'two_sided_record_required' });
  assert.equal((await decision.saved(op)).receipt, null);
  slots.set(address, own);
  slots.set(peer.receipt.logicalAddress, { status: 'indeterminate' });
  await assert.rejects(decision.readBack(op), { code: 'two_sided_peer_unreadable' });
  assert.deepEqual((await decision.saved(op)).receipt, own.receipt);
  slots.delete(peer.receipt.logicalAddress);
  await decision.readBack(op);
});

test('missing release or host facts keep startup closed until supplied locally', async t => {
  const { restart } = world(t);
  for (const [reason, change] of [
    ['registry', { recipes: null }], ['registry_lease', { leaseMs: 0 }],
    ['clock_bound', { clockUncertaintyMs: -1 }], ['future_skew', { maxFutureSkewMs: null }],
    ['final_result', { finalResultFrom: undefined }], ['chain', { evidenceChain: {} }],
    ['checkpoint', { evidenceChain: { genesisHash: '0'.repeat(64) } }], ['signing', { signing: {} }],
    ['wide_pool', { signing: { shardSize: 1, commitLock: true } }], ['source', { walletAgreement: null }],
    ['journal', { journal: null }], ['write', { walletFactoryForVet: undefined }], ['fee_limit', { vetFeeCeilingOs: '0' }],
    ['replies', { protocolFor: undefined }], ['get_identities', { chain: null }],
  ]) await assert.rejects(restart(change), { code: 'two_sided_' + reason + '_required' });
  await restart();
});

// Exercise the real 40-walk limit and SDK refresh/digest handling without signing 10,201 headers.
// The small signed fixture in stored.test.ts checks the actual verifier and stored-write reader.
const { provePayment } = await import('@kynesyslabs/dacs/evidence');
const { advanceStart } = await import('../../../dist/substrate/evidence/start.js');
const release = fixture.release.height, far = release + 10_201;
const atHash = n => n === release ? fixture.release.hash : n.toString(16).padStart(64, '0');
const header = number => ({ number, hash: atHash(number), contentBytes: JSON.stringify({ validator_set_hash: block.hash }) });

async function recordWorld(t, memory) {
  const { restart, slots } = world(t, memory);
  let current;
  async function open(options) {
    current = await restart(options);
    current.db.exec('CREATE TABLE IF NOT EXISTS checked_blocks(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER)');
    return current;
  }
  await open();
  const froms = [], starts = [], node = { heights: new Map(), before() {} };
  fixture.checked = ({ blocks }, trust) => {
    if (blocks[0].hash !== trust.checkpoint.hash) throw new Error('broken link');
    return blocks;
  };
  t.after(() => { delete fixture.checked; });
  fixture.stored = async input => {
    const real = node.heights.get(input.expected.logicalAddress);
    const target = node.lie ?? real;
    const start = input.startAt?.(target) ?? input.start;
    starts.push(start);
    const txHash = input.expected.transactionHash;
    const result = await provePayment({ start, blockNumber: target, txHash, signal: input.signal,
      onReached: input.onReached, async read(from, count) {
        froms.push(from);
        await node.before(from, target);
        const blocks = Array.from({ length: count }, (_, i) => header(from + i));
        if (real >= from && real < from + count) {
          if (real !== target) throw new Error('transaction at another height');
          blocks[real - from].transactions = [txHash];
        }
        return { blocks };
      } });
    return result.state === 'listed' ? { state: 'stored', block: { ...block, height: target } } : { state: 'unknown' };
  };
  async function order(id, height, side = 'peer') {
    const pair = await current.seed(id, true), row = pair[side];
    async function opposite() {
      const other = pair[side === 'own' ? 'peer' : 'own'];
      fixture.lane = pair.own.journal;
      other.receipt.blockRef.height = String(height);
      slots.set(other.receipt.logicalAddress, other);
      node.heights.set(other.receipt.logicalAddress, height);
      const found = await current.ports.records.fetch(id);
      assert.deepEqual((await found.receiptOf(other.artifact))?.receipt, other.receipt);
    }
    row.receipt.blockRef.height = String(height);
    const key = row.receipt.logicalAddress;
    slots.set(key, row);
    node.heights.set(key, height);
    return { async prove() {
      const found = await current.ports.records.fetch(id);
      return (await found.receiptOf(row.artifact))?.receipt ?? null;
    }, receipt: row.receipt, op: pair.op, opposite };
  }
  return { order, open, starts, froms, node, get current() { return current; } };
}

test('buyer records resume at 10,200 for block 10,201, repeat and prove the next job', async t => {
  const w = await recordWorld(t, true), first = await w.order(job, far, 'own');
  assert.equal(await first.prove(), null);
  assert.equal(w.froms.length, 40);
  assert.deepEqual(await first.prove(), first.receipt);
  assert.deepEqual(await first.prove(), first.receipt);
  const next = await w.order(nextJob, far + 10);
  assert.deepEqual(await next.prove(), next.receipt);
  assert.deepEqual(w.starts.map(s => s.checkpoint.height), [release, far - 1, far - 1, far - 1]);
  assert.deepEqual(w.starts[1].refreshBlocks.map(b => b.height), [10080, 9360, 8640]);
});

test('a stopped buyer resumes only completed segments on disk', async t => {
  const w = await recordWorld(t), stop = new AbortController();
  await w.open({ signal: stop.signal });
  const first = await w.order(job, release + 600);
  w.node.before = from => { if (from > release) stop.abort(); };
  assert.equal(await first.prove(), null);
  await w.open();
  w.node.before = () => {};
  assert.deepEqual(await first.prove(), first.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, release + 255);
});

test('a height claim cannot supply a start or jump past a missing record', async t => {
  const w = await recordWorld(t), first = await w.order(job, release + 600);
  w.node.lie = release + 700;
  assert.equal(await first.prove(), null);
  w.node.lie = release + 20;
  assert.equal(await first.prove(), null);
  w.node.lie = null;
  assert.deepEqual(await first.prove(), first.receipt);
  assert.deepEqual(w.starts.map(s => s.checkpoint.height), [release, release, release + 510]);
  const next = await w.order(nextJob, release + 700);
  assert.deepEqual(await next.prove(), next.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, release + 510);
});

test('a later job can pass an interrupted earlier one without displacing its start', async t => {
  const w = await recordWorld(t), early = await w.order(job, release + 300), late = await w.order(nextJob, release + 800);
  const pause = Promise.withResolvers(), resume = Promise.withResolvers();
  w.node.before = async (from, target) => {
    if (from > release && target === release + 300) { pause.resolve(); await resume.promise; }
  };
  const pending = early.prove();
  await pause.promise;
  assert.deepEqual(await late.prove(), late.receipt);
  resume.resolve();
  assert.deepEqual(await pending, early.receipt);
  await w.open();
  assert.deepEqual(await early.prove(), early.receipt);
  assert.deepEqual(await late.prove(), late.receipt);
  assert.deepEqual(w.starts.map(s => s.checkpoint.height), [release, release + 255, release + 255, release + 765]);
});

async function catchUpTo(host, height, payment, failed = false) {
  fixture.fetch = async ({ ask, from, count }) => {
    const headers = ask === 'blocks' && Array.from({ length: Math.min(count, height - from + 1) }, (_, i) =>
      ({ ...header(from + i), transactions: payment === from + i ? [block.hash] : [] }));
    const response = headers ? { headers } : { validators: [] };
    return { complete: true, reachedTip: from + count > height, replies: [{ bytes: Buffer.from(JSON.stringify({ response })) }] };
  };
  const walk = host.startCatchUp();
  try {
    await new Promise(resolve => setImmediate(resolve));
    if (failed) assert.deepEqual(walk.state().stopped, { verdict: 'unknown', reason: 'evidence-unavailable' });
    else assert.deepEqual(walk.state(), { height, reachedTip: true, stopped: null });
  } finally { walk.stop(); }
}

test('hourly progress can pass a record, and record progress cannot skip an outstanding payment', async t => {
  const w = await recordWorld(t), { host } = w.current;
  await catchUpTo(host, 50);
  const proofStart = host.purchaseChecks.proofStart();
  const early = await w.order(job, 80);
  await catchUpTo(host, 100, 65);
  await w.open();
  assert.deepEqual(await early.prove(), early.receipt);
  assert.equal(w.starts[0].checkpoint.height, 50);
  const next = await w.order(nextJob, 700);
  assert.deepEqual(await next.prove(), next.receipt);
  const checks = w.current.host.purchaseChecks;
  assert.equal(checks.proofStart().height, 100);
  assert.equal((await checks.provePayment({ txHash: block.hash, proofStart, blockNumber: 65 })).state, 'listed');
});

test('far beyond one pass a short suffix uses only an intact, local, matching saved block', async t => {
  const w = await recordWorld(t), { db } = w.current, high = 500_000;
  const first = await w.order(job, high + 10);
  db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  const saved = advanceStart({ chain: { genesisHash }, checkpoint: fixture.release }, [header(release), header(high)]);
  db.prepare('INSERT INTO checked_blocks VALUES (?, ?, ?, 0)').run(genesisHash, high, saved.hash);
  for (const pairs of ['{', JSON.stringify({ ...saved, digest: 'bad' }),
    JSON.stringify(advanceStart({ chain: { genesisHash: block.hash }, checkpoint: fixture.release }, [header(release), header(high)])),
    JSON.stringify(saved)]) {
    db.prepare('INSERT OR REPLACE INTO checked_block_refresh VALUES (?, ?, ?, ?)').run(genesisHash, high, saved.hash, pairs);
    w.node.before = from => { if (from !== high) throw new Error('stop at release'); };
    const receipt = await first.prove();
    assert.deepEqual(receipt, pairs === JSON.stringify(saved) ? first.receipt : null);
  }
  assert.deepEqual(w.starts.map(s => s.checkpoint.height), [release, release, release, high]);
});

function seedStart(db, height, damage = null, bare = false) {
  const saved = advanceStart({ chain: { genesisHash }, checkpoint: fixture.release }, [header(release), header(height)]);
  const key = bare ? genesisHash : genesisHash + '/' + height;
  db.prepare('INSERT OR REPLACE INTO checked_blocks VALUES (?, ?, ?, 0)').run(key, height, saved.hash);
  if (damage !== 'missing') db.prepare('INSERT OR REPLACE INTO checked_block_refresh VALUES (?, ?, ?, ?)')
    .run(key, height, saved.hash, damage ?? JSON.stringify(saved));
}

test('bad newer record and payment rows cannot hide a checked start across retries and restart', async t => {
  const w = await recordWorld(t), { db } = w.current;
  const first = await w.order(job, 500_000);
  db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  seedStart(db, 499_900);
  seedStart(db, 499_950, '{');
  seedStart(db, 499_990, 'missing');
  seedStart(db, 500_000, '{}', true);
  w.node.before = from => assert.equal(from, 499_900);
  assert.deepEqual(await first.prove(), first.receipt);
  await w.open();
  assert.deepEqual(await first.prove(), first.receipt);
  const next = await w.order(nextJob, 500_010);
  assert.deepEqual(await next.prove(), next.receipt);
  assert.deepEqual(w.froms, [499_900, 499_900, 499_900]);
  assert.equal(w.current.host.purchaseChecks.proofStart()?.height ?? release, release);
});

const heights = (db, table = 'checked_blocks') => db.prepare(
  'SELECT height FROM ' + table + " WHERE genesis_hash = ? || '/' || height ORDER BY height"
).all(genesisHash).map(row => row.height);

test('long record walks prune both tables, including after a retry, restart and another purchase', async t => {
  const w = await recordWorld(t), first = await w.order(job, far + 10_200);
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(await first.prove(), null);
    const db = w.current.db;
    covered(w, release + (pass + 1) * 10_200);
    assert.deepEqual(heights(db, 'checked_block_refresh'), heights(db));
    await w.open();
  }
  assert.deepEqual(await first.prove(), first.receipt);
  assert.deepEqual(await first.prove(), first.receipt);
  assert.deepEqual(recordRows(w.current.db), [release]);
  await first.opposite();
  assert.deepEqual(recordRows(w.current.db), []);
  const next = await w.order(nextJob, far + 10_500);
  w.current.ports.records.begin(nextJob);
  assert.deepEqual(await next.prove(), next.receipt);
  assert.equal(heights(w.current.db).length, 2);
});

test('two unproven orders keep their own starts through hourly advances until each is proven', async t => {
  const w = await recordWorld(t), a = await w.order(job, 300), b = await w.order(nextJob, 810);
  w.node.before = (from, target) => { if (target - from < 255) throw new Error('stop before proof'); };
  assert.deepEqual(await Promise.all([a.prove(), b.prove()]), [null, null]);
  await w.open();
  await catchUpTo(w.current.host, 4000);
  await w.open();
  const kept = () => heights(w.current.db);
  assert.ok(kept().includes(265) && kept().includes(775));
  covered(w, 4000);
  w.node.before = () => {};
  assert.deepEqual(await b.prove(), b.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 775);
  await catchUpTo(w.current.host, 5000);
  assert.ok(kept().includes(265) && kept().includes(775));
  covered(w, 5000);
  assert.deepEqual(recordRows(w.current.db), [release, release]);
  await b.opposite();
  await w.open();
  assert.deepEqual(await a.prove(), a.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 265);
  assert.deepEqual(await a.prove(), a.receipt);
  assert.deepEqual(recordRows(w.current.db), [release]);
  await a.opposite();
  await catchUpTo(w.current.host, 6000);
  assert.ok(!kept().includes(265) && kept().length <= 3);
  assert.deepEqual(heights(w.current.db, 'checked_block_refresh'), kept());
});

test('pruning skips a damaged boundary, and stopping between deletes rolls back both halves and the advance', async t => {
  const w = await recordWorld(t), { db } = w.current;
  db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  for (const height of [50, 100, 150]) seedStart(db, height);
  seedStart(db, 200, '{');
  seedStart(db, 300, null, true);
  db.exec(`CREATE TRIGGER stop_prune BEFORE DELETE ON checked_blocks
    WHEN OLD.height = 100 BEGIN SELECT RAISE(ABORT, 'stopped'); END`);
  await catchUpTo(w.current.host, 455, undefined, true);
  await w.open();
  assert.equal(w.current.host.purchaseChecks.proofStart().height, 300);
  for (const table of ['checked_blocks', 'checked_block_refresh']) {
    assert.deepEqual(heights(w.current.db, table), [50, 100, 150, 200]);
  }
  w.current.db.exec('DROP TRIGGER stop_prune');
  await catchUpTo(w.current.host, 455);
  await w.open();
  assert.deepEqual(heights(w.current.db), [150, 200, 300]);
  assert.deepEqual(heights(w.current.db, 'checked_block_refresh'), [150, 200, 300]);
  const first = await w.order(job, 190);
  assert.deepEqual(await first.prove(), first.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 150);
  const next = await w.order(nextJob, 470);
  assert.deepEqual(await next.prove(), next.receipt);
});

const recordRows = db => db.prepare('SELECT through_height FROM checked_record_starts ORDER BY through_height').all().map(row => row.through_height);

test('no receipt height including a malformed one determines the order floor', async t => {
  const w = await recordWorld(t, true);
  const a = await w.order(job, 0), b = await w.order(nextJob, Number.MAX_SAFE_INTEGER);
  await w.current.ports.records.fetch(nextJob);
  for (const height of [null, '', ' ', false, [], true, [3], '00', '01', '0103', '-0', '+5', ' 5', '5 ', '5.0', '1e2', '0x10', '0x67',
    -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '9007199254740992']) {
    a.receipt.blockRef.height = height;
    await w.current.ports.records.fetch(job);
    assert.deepEqual(recordRows(w.current.db), [release, release], JSON.stringify({ height }));
  }
  a.receipt.blockRef.height = '0';
  await w.current.ports.records.fetch(job);
  b.receipt.blockRef.height = 0;
  await w.current.ports.records.fetch(nextJob);
  assert.deepEqual(recordRows(w.current.db), [release, release]);
});

for (const [why, initial, busy] of [
  ['an empty first height', '', false],
  ['a higher first height on disk', '999999', false],
  ['a higher first height queued while busy', '999999', true],
]) test('the corrected record start survives pruning and restart after ' + why, async t => {
  const w = await recordWorld(t), a = await w.order(job, 300);
  await catchUpTo(w.current.host, 265);
  await catchUpTo(w.current.host, 520);
  const writer = busy ? new DatabaseSync(w.current.db.prepare('PRAGMA database_list').get().file) : null;
  writer?.exec('BEGIN IMMEDIATE');
  try {
    for (const height of [initial, 300, '300', '999999']) {
      a.receipt.blockRef.height = height;
      await w.current.ports.records.fetch(job);
    }
  } finally {
    writer?.exec('ROLLBACK');
    writer?.close();
  }
  const next = await w.order(nextJob, 1100);
  assert.deepEqual(await next.prove(), next.receipt);
  await w.open();
  const held = () => ['checked_blocks', 'checked_block_refresh'].map(table => heights(w.current.db, table).includes(265));
  assert.deepEqual({ rows: recordRows(w.current.db), held: held() }, { rows: [release, release], held: [true, true] });
  a.receipt.blockRef.height = '300';
  assert.deepEqual(await a.prove(), a.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 265);
  assert.deepEqual(await a.prove(), a.receipt);
  assert.deepEqual(recordRows(w.current.db), [release, release]);
  await a.opposite();
  await next.opposite();
  assert.deepEqual(recordRows(w.current.db), []);
  await catchUpTo(w.current.host, 2000);
  assert.deepEqual(held(), [false, false]);
});

for (const [why, withStartAt, firstHigh] of [
  ['after fetch only', false, false],
  ['after startAt', true, false],
  ['after high then startAt', true, true],
]) test('an unproven lower or malformed height deletes no needed start across prune, restart and two orders ' + why, async t => {
  const w = await recordWorld(t);
  w.current.db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  seedStart(w.current.db, 265);
  seedStart(w.current.db, 775);
  const a = await w.order(job, 300), b = await w.order(nextJob, 810);
  if (firstHigh) {
    a.receipt.blockRef.height = '999999';
    await w.current.ports.records.fetch(job);
  }
  a.receipt.blockRef.height = '300';
  b.receipt.blockRef.height = '810';
  if (withStartAt) {
    w.node.before = () => { throw new Error('stop before proof'); };
    assert.equal(await a.prove(), null);
    assert.equal(await b.prove(), null);
    w.node.before = () => {};
  } else {
    await w.current.ports.records.fetch(job);
    await w.current.ports.records.fetch(nextJob);
  }
  for (const bad of ['', null, false, [], '00', '0103', '1e2', '0x67', Number.MAX_SAFE_INTEGER + 1, '9007199254740992',
    '0', 0, '150', 150, '999999']) {
    a.receipt.blockRef.height = bad;
    await w.current.ports.records.fetch(job);
  }
  await catchUpTo(w.current.host, 2000);
  const held = () => ['checked_blocks', 'checked_block_refresh'].map(table =>
    [265, 775].map(h => heights(w.current.db, table).includes(h)));
  assert.deepEqual(held(), [[true, true], [true, true]]);
  await w.open();
  await catchUpTo(w.current.host, 2500);
  assert.deepEqual(held(), [[true, true], [true, true]]);
  a.receipt.blockRef.height = '300';
  assert.deepEqual(await a.prove(), a.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 265);
  assert.deepEqual(await b.prove(), b.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 775);
});

test('a busy database and an upgraded 3-column table keep the start against a later low claim', async t => {
  const w = await recordWorld(t);
  w.current.db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  w.current.db.exec('CREATE TABLE checked_record_starts (genesis_hash TEXT NOT NULL, address TEXT NOT NULL, through_height INTEGER NOT NULL, PRIMARY KEY (genesis_hash, address))');
  seedStart(w.current.db, 265);
  const a = await w.order(job, 300);
  w.current.db.prepare('INSERT INTO checked_record_starts VALUES (?, ?, ?)').run(genesisHash, a.receipt.logicalAddress, 300);
  await w.open();
  a.receipt.blockRef.height = '0';
  await w.current.ports.records.fetch(job);
  await catchUpTo(w.current.host, 2000);
  assert.ok(heights(w.current.db).includes(265));
  await w.open();
  a.receipt.blockRef.height = '300';
  assert.deepEqual(await a.prove(), a.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 265);

  const w2 = await recordWorld(t);
  w2.current.db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  seedStart(w2.current.db, 265);
  const c = await w2.order(job, 300);
  const writer = new DatabaseSync(w2.current.db.prepare('PRAGMA database_list').get().file);
  writer.exec('BEGIN IMMEDIATE');
  try {
    for (const height of ['300', '0', '150']) {
      c.receipt.blockRef.height = height;
      await w2.current.ports.records.fetch(job);
    }
  } finally {
    writer.exec('ROLLBACK');
    writer.close();
  }
  await catchUpTo(w2.current.host, 2000);
  assert.ok(heights(w2.current.db).includes(265));
  await w2.open();
  c.receipt.blockRef.height = '300';
  assert.deepEqual(await c.prove(), c.receipt);
  assert.equal(w2.starts.at(-1).checkpoint.height, 265);
});

async function busyRecords(t, targets) {
  const w = await recordWorld(t);
  w.current.db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  const orders = [];
  for (const [id, start, height] of targets) {
    seedStart(w.current.db, start);
    orders.push(await w.order(id, height));
  }
  const writer = new DatabaseSync(w.current.db.prepare('PRAGMA database_list').get().file);
  w.node.before = () => { throw new Error('stop before proof'); };
  writer.exec('BEGIN IMMEDIATE');
  try { for (const order of orders) assert.equal(await order.prove(), null); }
  finally { writer.exec('ROLLBACK'); writer.close(); }
  w.node.before = () => {};
  return { w, orders };
}

test('a busy database during the first read cannot let the hourly walk delete the starts of two unproven records', async t => {
  const { w, orders: [a, b] } = await busyRecords(t, [[job, 265, 300], [nextJob, 775, 810]]);
  await catchUpTo(w.current.host, 4000);
  covered(w, 4000);
  assert.deepEqual(recordRows(w.current.db), [release, release]);
  await w.open();
  await catchUpTo(w.current.host, 5000);
  assert.deepEqual(await b.prove(), b.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 775);
  await catchUpTo(w.current.host, 6000);
  covered(w, 6000);
  assert.deepEqual(recordRows(w.current.db), [release, release]);
  assert.deepEqual(await a.prove(), a.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 265);
  assert.deepEqual(await a.prove(), a.receipt);
  assert.deepEqual(recordRows(w.current.db), [release, release]);
  await a.opposite();
  await b.opposite();
  await catchUpTo(w.current.host, 7000);
  assert.deepEqual(heights(w.current.db).filter(height => height < 1000), []);
  assert.deepEqual(recordRows(w.current.db), []);
});

test('a busy database during the first read cannot let the walk of the next purchase delete that start', async t => {
  const { w, orders: [a] } = await busyRecords(t, [[job, 265, 300]]);
  seedStart(w.current.db, 520);
  const next = await w.order(nextJob, 1100);
  assert.deepEqual(await next.prove(), next.receipt);
  assert.ok(heights(w.current.db).includes(265));
  await w.open();
  assert.deepEqual(await a.prove(), a.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, 265);
});

test('a record proven while the database is busy frees its start at the next save', async t => {
  const w = await recordWorld(t), first = await w.order(job, 300);
  w.current.db.exec('CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  seedStart(w.current.db, 265);
  w.node.before = () => { throw new Error('stop before proof'); };
  assert.equal(await first.prove(), null);
  assert.deepEqual(recordRows(w.current.db), [release]);
  w.node.before = () => {};
  const writer = new DatabaseSync(w.current.db.prepare('PRAGMA database_list').get().file);
  writer.exec('BEGIN IMMEDIATE');
  try {
    assert.deepEqual(await first.prove(), first.receipt);
    assert.deepEqual(recordRows(w.current.db), [release]);
    await first.opposite();
  }
  finally { writer.exec('ROLLBACK'); writer.close(); }
  await catchUpTo(w.current.host, 4000);
  assert.deepEqual(recordRows(w.current.db), []);
  assert.ok(!heights(w.current.db).includes(265));
});

test('a busy checkpoint writer cannot turn a verified buyer walk into an unknown receipt', async t => {
  const w = await recordWorld(t), first = await w.order(job, release + 300);
  const writer = new DatabaseSync(w.current.db.prepare('PRAGMA database_list').get().file);
  try {
    w.node.before = from => writer.exec(from === release ? 'BEGIN IMMEDIATE' : 'ROLLBACK');
    assert.deepEqual(await first.prove(), first.receipt);
    assert.deepEqual(w.froms, [release, release + 255]);
  } finally { writer.close(); }
  w.node.before = () => {};
  await w.open();
  assert.deepEqual(await first.prove(), first.receipt);
  const next = await w.order(nextJob, release + 400);
  assert.deepEqual(await next.prove(), next.receipt);
  assert.equal(w.starts.at(-1).checkpoint.height, release + 255);
});

function covered(w, tip, floor = release) {
  const { db } = w.current;
  const rows = heights(db);
  assert.deepEqual(heights(db, 'checked_block_refresh'), rows);
  assert.ok(rows.length <= 256, 'bounded checkpoint count');
  const end = w.current.host.purchaseChecks.proofStart()?.height;
  const chain = [floor, ...rows.filter(n => n > floor)];
  if (end > chain.at(-1)) chain.push(end);
  assert.equal(chain.at(-1), tip);
  for (let i = 1; i < chain.length; i++) assert.ok(chain[i] - chain[i - 1] <= 255, chain.join(','));
}

const claims = [999999, 300, 0];
const permutations = claims.flatMap(first => claims.filter(n => n !== first)
  .map(second => [first, second, claims.find(n => n !== first && n !== second)]));

test('order floor survives each permutation of receipt and transaction heights under contention', async t => {
  for (const sequence of permutations) for (const transaction of [false, true]) {
    const w = await recordWorld(t), a = await w.order(job, 300);
    await catchUpTo(w.current.host, 265);
    const writer = new DatabaseSync(w.current.db.prepare('PRAGMA database_list').get().file);
    writer.exec('BEGIN IMMEDIATE');
    try {
      for (const height of sequence) {
        if (transaction) {
          w.node.lie = height;
          w.node.before = () => { throw new Error('proof unavailable'); };
          assert.equal(await a.prove(), null);
        } else {
          a.receipt.blockRef.height = String(height);
          await w.current.ports.records.fetch(job);
        }
      }
    } finally { writer.exec('ROLLBACK'); writer.close(); }
    await catchUpTo(w.current.host, 5010);
    covered(w, 5010);
    assert.deepEqual(recordRows(w.current.db), [release]);
    await w.open();
    a.receipt.blockRef.height = '300';
    w.node.before = () => { throw new Error('one wrong block number'); };
    w.node.lie = 999999;
    assert.equal(await a.prove(), null);
    delete w.node.lie;
    w.node.before = () => {};
    await catchUpTo(w.current.host, 5300);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await a.prove(), a.receipt);
      assert.equal(w.starts.at(-1).checkpoint.height, 265);
    }
    const b = await w.order(nextJob, 5301);
    w.current.ports.records.begin(nextJob);
    assert.deepEqual(await b.prove(), b.receipt);
    assert.deepEqual(recordRows(w.current.db), [release, 5300]);
    a.op.status = 'cancelled';
    await catchUpTo(w.current.host, 5600);
    assert.deepEqual(recordRows(w.current.db), [5300]);
    assert.ok(!heights(w.current.db).includes(265));
    await b.opposite();
    await catchUpTo(w.current.host, 6000);
    assert.deepEqual(recordRows(w.current.db), []);
    assert.ok(heights(w.current.db).length <= 3);
  }
});

test('both proofs survive a second process holding the writer and another read before flush', async t => {
  const w = await recordWorld(t), a = await w.order(job, 300);
  await catchUpTo(w.current.host, 265);
  assert.deepEqual(await a.prove(), a.receipt);
  assert.equal(recordRows(w.current.db).length, 1);
  const writer = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.send('locked');
    process.once('message', () => { db.exec('COMMIT'); db.close(); process.disconnect(); });
  `, w.current.db.prepare('PRAGMA database_list').get().file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const done = once(writer, 'exit');
  try {
    assert.deepEqual(await once(writer, 'message').then(args => args[0]), 'locked');
    await a.opposite();
    await w.current.ports.records.fetch(job);
  } finally { writer.send('release'); await done; }
  await catchUpTo(w.current.host, 5010);
  assert.deepEqual(recordRows(w.current.db), []);
  await w.open();
  assert.deepEqual(await a.prove(), a.receipt);
  assert.deepEqual(recordRows(w.current.db), []);
});

test('a fresh order keeps its checked tip through dense catch-up and an older table', async t => {
  const w = await recordWorld(t), a = await w.order(job, 300);
  const { db, ports } = w.current;
  db.exec('CREATE TABLE checked_record_starts (genesis_hash TEXT NOT NULL, address TEXT NOT NULL, through_height INTEGER NOT NULL, latest_height INTEGER, PRIMARY KEY(genesis_hash,address))');
  await catchUpTo(w.current.host, 265);
  ports.records.begin(job);
  assert.deepEqual(recordRows(db), [265]);
  for (let h = 266; h <= 480; h++) seedStart(db, h);
  await catchUpTo(w.current.host, 5265);
  covered(w, 5265, 265);
  assert.ok(heights(db).length < 30);
  ports.records.begin(job);
  assert.deepEqual(recordRows(db), [265]);
  await w.open();
  assert.deepEqual(await a.prove(), a.receipt);
  await a.opposite();
  await catchUpTo(w.current.host, 6000);
  assert.deepEqual(recordRows(w.current.db), []);
  assert.ok(heights(w.current.db).length <= 3);
});

test('one read failing throws for own and turns into refusedPeer for peer while keeping own receipt', async t => {
  const { restart, slots } = world(t);
  const { seed, ports } = await restart();
  const { own, peer } = await seed(job);
  const ownErr = new Error('own read boom');

  slots.set(own.receipt.logicalAddress, ownErr);
  slots.set(peer.receipt.logicalAddress, peer);
  await assert.rejects(ports.records.fetch(job), err => err === ownErr);

  slots.set(own.receipt.logicalAddress, own);
  slots.set(peer.receipt.logicalAddress, new Error('peer read boom'));
  const result = await ports.records.fetch(job);
  assert.deepEqual(await result.receiptOf(own.artifact), { from: 'chain', receipt: own.receipt });
  assert.throws(() => [...result.copies], { code: 'two_sided_peer_unreadable' });
});

test('one late answer about the seller record is asked once more, and a second one still refuses', async t => {
  const { restart, slots } = world(t);
  const { seed, ports } = await restart();
  const { own, peer } = await seed(job), key = peer.receipt.logicalAddress;
  slots.set(key, peer);
  const read = fixture.reader.read;
  t.after(() => { fixture.reader.read = read; });
  const failed = code => Object.assign(new Error(code), { code });
  async function fetched(...failures) {
    let asked = 0;
    fixture.reader.read = async (address, options) => {
      if (address !== key) return read(address, options);
      const failure = failures[asked++];
      if (failure) throw failed(failure);
      return read(address, options);
    };
    const found = await ports.records.fetch(job);
    assert.deepEqual(await found.receiptOf(own.artifact), { from: 'chain', receipt: own.receipt });
    return { found, asked };
  }
  const once = await fetched('source-read-timeout');
  assert.equal(once.asked, 2);
  assert.deepEqual([...once.found.copies], [{ from: 'chain', record: peer.artifact }]);
  assert.deepEqual(await once.found.receiptOf(peer.artifact), { from: 'chain', receipt: peer.receipt });
  for (const [failures, asked] of [[['source-read-timeout', 'source-read-timeout'], 2], [['indeterminate'], 1]]) {
    const refused = await fetched(...failures);
    assert.equal(refused.asked, asked);
    assert.throws(() => [...refused.found.copies], { code: 'two_sided_peer_unreadable' });
    assert.equal(await refused.found.receiptOf(peer.artifact), null);
  }
});

test('both reads failing rejects with the own error even when peer fails first, leaving no unhandled rejection', async t => {
  const { restart } = world(t);
  const { seed, ports } = await restart();
  const { own, peer } = await seed(job);
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const ownErr = new Error('own boom');
  const peerErr = new Error('peer boom');
  const read = fixture.reader.read;
  t.after(() => { fixture.reader.read = read; });
  const releaseOwn = Promise.withResolvers();
  const peerRejected = Promise.withResolvers();
  fixture.reader.read = async (key, options) => {
    if (key === own.receipt.logicalAddress) {
      await peerRejected.promise;
      await releaseOwn.promise;
      throw ownErr;
    }
    if (key === peer.receipt.logicalAddress) {
      peerRejected.resolve();
      throw peerErr;
    }
    return read(key, options);
  };
  const run = ports.records.fetch(job);
  await peerRejected.promise;
  await new Promise(resolve => setImmediate(resolve));
  releaseOwn.resolve();
  await assert.rejects(run, err => err === ownErr);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);

  // Own mismatch also wins over peer read failure. This reader answers without asking for the signed CREATE.
  fixture.reader.read = async key => {
    if (key === peer.receipt.logicalAddress) throw peerErr;
    return peer;
  };
  await assert.rejects(ports.records.fetch(job), { code: 'two_sided_record_required' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test('one slow read does not delay starting the other side', async t => {
  const { restart, slots } = world(t);
  const { seed, ports } = await restart();
  const { own, peer } = await seed(job);
  slots.set(peer.receipt.logicalAddress, peer);
  const read = fixture.reader.read;
  t.after(() => { fixture.reader.read = read; });

  for (const slowKey of [own.receipt.logicalAddress, peer.receipt.logicalAddress]) {
    const started = [];
    const bothStarted = Promise.withResolvers();
    const release = Promise.withResolvers();
    fixture.reader.read = async (key, options) => {
      started.push(key);
      if (started.length === 2) bothStarted.resolve();
      if (key === slowKey) await release.promise;
      const row = key === own.receipt.logicalAddress ? own : peer;
      await options?.signedCreateOf?.(row.receipt.transactionRef.value, new AbortController().signal);
      return row;
    };
    const run = ports.records.fetch(job);
    await bothStarted.promise;
    assert.deepEqual(new Set(started), new Set([own.receipt.logicalAddress, peer.receipt.logicalAddress]));
    release.resolve();
    const result = await run;
    assert.deepEqual(await result.receiptOf(own.artifact), { from: 'chain', receipt: own.receipt });
    assert.deepEqual(await result.receiptOf(peer.artifact), { from: 'chain', receipt: peer.receipt });
    assert.deepEqual(result.copies, [{ from: 'chain', record: peer.artifact }]);
  }
});

test('a pending own record without a receipt returns early without reading the peer', async t => {
  const { restart } = world(t);
  const { seed, ports } = await restart();
  const { own, peer } = await seed(job);
  const read = fixture.reader.read;
  const calls = [];
  fixture.reader.read = async (key, options) => { calls.push(key); return read(key, options); };
  fixture.recover = async () => ({ status: 'pending', receipt: null });
  t.after(() => {
    fixture.reader.read = read;
    delete fixture.recover;
  });
  const early = await ports.records.fetch(job, own.artifact);
  assert.equal(early.status, 'pending');
  assert.equal(await early.receiptOf(own.artifact), null);
  assert.deepEqual(calls, []);
  assert.deepEqual(early.copies, []);
  assert.ok(peer.receipt.logicalAddress);
});
