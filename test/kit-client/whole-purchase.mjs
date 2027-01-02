import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { register, syncBuiltinESMExports } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import './test-loader.mjs';

const mode = process.argv[2];
const early = process.argv[3] === 'early';
// The fourth argument is a restart step (12, 19, 36) or the name of a scenario.
const sellerRestart = process.argv[4] === 'seller-restart';
// Step 36 with the buyer in a process of its own, which is killed.
const killed = process.argv[4] === 'killed';
const restartPoint = sellerRestart ? '19' : killed ? '36' : /^[0-9]+$/.test(process.argv[4] ?? '') ? process.argv[4] : undefined;
const restartPayment = restartPoint === '36' || (restartPoint === '12' && mode === 'ordinary');
const scenario = restartPoint ? undefined : process.argv[4];
const proof = ['link-proof', 'saved-proof', 'neighbour-proof'].includes(scenario);
const dated = mode === 'counterparty' && ['dated-domain', 'dated-commitment'].includes(scenario);
if (dated) register('./dated-domain-loader.mjs', import.meta.url);
if (proof) register('./whole-purchase-proof-loader.mjs', import.meta.url);
const expiry = scenario === 'expire-unpaid';
const search = /^search-/.test(scenario ?? '');
const compensation = expiry ||scenario === 'compensate' || scenario === 'compensate-only';
if (compensation) register('./whole-purchase-compensation-loader.mjs', import.meta.url);
const historyCase = !restartPoint && mode === 'counterparty' && (early || process.argv[3] === 'activated');
const signedVet = process.argv[3] === 'signed-vet';
const pendingResult = process.argv[3] === 'pending-payment-result';

if (mode === 'counterparty') register('./whole-purchase-mode.mjs', import.meta.url);
// A two-sided buyer pays only on the reviewed node build. Its deployment is loaded before the seller's modules.
const { windowDeployment } = mode === 'counterparty' ? await import('../../packages/dacs-seller/test/helpers/asked-line-deployment.mjs') : {};
// Use the private transport of testnet-buy-network-purchase with the TP-1 fixture node.
// With network supplied no directory is registered for the revocation stub.
// The factory observers forward to the real seller and record its start.
const { installFactoryStandIns } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
installFactoryStandIns();
register('./testnet-buy-https-loader.mjs', import.meta.url, {
  data: { url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href },
});
const { createPaidWorld } = await import('./paid-world.mjs');
const { paidNetwork } = await import('./whole-purchase-network.mjs');
const { KIT_TP1_VET_MODE } = await import('../../packages/dacs-seller/src/host.mjs');

const { PARTY_VET_STORE_FILE } = await import('../../packages/dacs-seller/src/cli/testnet-capabilities.mjs');
const { contentHash, canonicalize, verifyArtifact } = await import('@kynesyslabs/dacs');
const { ACTIONABLE, BLOCKS_PURCHASE } = await import('../../packages/dacs-client/src/purchases.mjs');
const { composeBuyer } = await import('../../scripts/qualification-client-driver.mjs');
const { TEST_ENROLLMENT_KEY } = await import('../../packages/dacs-seller/test/helpers/cli-start-world.mjs');
const { TP1_APPROVED_IDENTITY_RECORD, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { delegatedCommandBody } = await import('../../packages/dacs-client/src/dacs/delegated-commands.mjs');
const { requestPayment } = await import('../../packages/dacs-client/src/drive-completed-public-purchase.mjs');
const restartCase = (restartPoint || expiry || search) &&await import('./whole-restart.mjs');
const { acceptContext } = await import('./whole-purchase-context.mjs');
const { sharePurchaseClock } = await import('./whole-purchase-clock.mjs');
const { COMMIT_WAIT_INTERVAL_MS, COMMIT_WAIT_MAX_ATTEMPTS } = await import('../../scripts/testnet-buy/steps.mjs');

const STOPS = Object.freeze([
  ['01', 'ordinary host'], ['02', 'counterparty host'], ['03', 'align wallet'], ['04', 'network release'],
  ['05', 'starting block'], ['06', 'approved digest'], ['07', 'seller source'], ['08', 'finalized storage'],
  ['09', 'bind checks'], ['10', 'peer receipt'], ['11', 'own links'], ['12', 'restart'],
  ['13', 'compensation'], ['14', 'buyer start'], ['15', 'buyer prepare'], ['16', 'order terms'],
  ['17', 'session'], ['18', 'replies'], ['19', 'replies restart'], ['20', 'seller decides'],
  ['21', 'link proof'], ['22', 'buyer decides'], ['23', 'agreement'], ['24', 'seller profile'],
  ['25', 'seller list'], ['26', 'pair'], ['27', 'credential date'], ['28', 'commitment'],
  ['29', 'approval'], ['30', 'native payment'], ['31', 'settlement evidence'], ['32', 'delivery'],
  ['33', 'chain readback'], ['34', 'free slots'], ['35', 'completion'],
  ...(restartPayment ? [['36', 'saved payment, step not recorded']] : []),
]);
const stopStatus = new Map(STOPS.map(([id]) => [id, 'not reached']));
const formatStops = () => STOPS.map(([id, label]) => `${id} ${label}: ${stopStatus.get(id)}`);

const BUNDLE_DOMAINS = Object.freeze([
  'dacs-bundle:v1:', 'dacs-bundle-binding:v1:', 'dacs-fault-bundle:v1:',
  'dacs-evidence-bound-fault-bundle:v1:', 'dacs-fault-bundle-pointer:v1:',
  'dacs-evidence-bound-fault-bundle-pointer:v1:',
]);
const ARTIFACT_DOMAINS = Object.freeze([
  ...BUNDLE_DOMAINS,
  'dacs-agreement:v1:', 'dacs-payee-bound-agreement:v1:',
  'dacs-identity-bound-agreement:v1:', 'dacs-identity-bound-payee-agreement:v1:',
  'dacs-commitment:v1:', 'dacs-finality-commitment:v1:',
  'dacs-evidence:v1:', 'dacs-payload-attestation:v1:',
  'dacs-composite:v1:', 'dacs-verifyresult:v1:',
]);
const signingBytesToBuffer = data => Buffer.isBuffer(data) ? data
  : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  : typeof data === 'string' ? Buffer.from(data, 'utf8')
  : Buffer.from(data);

const kind = tx => tx.content.type === 'native' ? 'native' : tx.content.data?.[1]?.metadata?.artifactKind;
function writtenCount(world, type, expected) {
  const match = tx => kind(tx) === type;
  const sent = world.node.broadcasts.filter(match);
  const applied = [...world.node.applied.values()].filter(match);
  const signed = world.signedTransactions.filter(match);
  assert.equal(sent.length, expected, `${type} broadcasts`);
  assert.deepEqual(applied.map(tx => tx.hash).sort(), sent.map(tx => tx.hash).sort(), `${type} applied`);
  assert.deepEqual(signed.map(tx => tx.hash).sort(), sent.map(tx => tx.hash).sort(), `${type} signed`);
  return sent;
}
function writtenOnce(world, type) {
  return writtenCount(world, type, 1)[0];
}
function assertNotWritten(world, types) {
  for (const type of types) writtenCount(world, type, 0);
}
function assertBroadcastOrder(world, order) {
  const indices = order.map(type => {
    const index = world.node.broadcasts.findIndex(tx => kind(tx) === type);
    assert.notEqual(index, -1, `${type} missing from broadcasts`);
    return index;
  });
  for (let i = 1; i < indices.length; i++) {
    assert.ok(indices[i - 1] < indices[i], `expected ${order[i - 1]} before ${order[i]}`);
  }
}
function claimPublicKey(claim) {
  assert.match(claim, /^did:demos:agent:[0-9a-f]{64}$/);
  return Buffer.from(claim.slice('did:demos:agent:'.length), 'hex');
}
function verifyCompositeSignature(record) {
  const { signature, ...unsigned } = record;
  assert.equal(signature?.algorithm, 'ed25519');
  assert.ok(signature?.value);
  const ok = verifyArtifact('dacs-composite:v1:', unsigned, Buffer.from(signature.value, 'base64url'), claimPublicKey(signature.signer));
  assert.equal(ok, true, 'invalid CompositeVerificationRecord signature');
}

function checkRecords(world, operation, twoSided) {
  const { jobId } = operation.terms.protocol;
  const { contextAcceptance, vet } = operation.state.protocol;
  const { buyer, seller } = contextAcceptance.resolved.input;
  const db = new DatabaseSync(join(world.dataDirectory, PARTY_VET_STORE_FILE), { readOnly: true });
  let row;
  try {
    row = JSON.parse(db.prepare("SELECT value FROM jobs WHERE key LIKE 'party-vet/%' AND json_extract(value, '$.jobId') = ?").get(jobId).value);
  } finally { db.close(); }
  const writes = writtenCount(world, 'CompositeVerificationRecord', 2);
  for (const [role, subject, direction] of [['buyer', buyer, 'sellerAboutBuyer'], ['seller', seller, 'buyerAboutSeller']]) {
    const record = twoSided
      ? (role === 'buyer' ? row.directedRecord : row.counterpartyRecord)
      : Object.values(row.ops[role].checkpoints).find(c => c.stage === 'complete' && c.record).record;
    assert.equal(record.jobId, jobId);
    assert.equal(record.overallDecision, 'pass');
    assert.equal(record.evaluatedParty, subject.identityBundle.presentedBy);
    assert.equal(record.signature.signer, twoSided && role === 'seller' ? buyer.identityBundle.presentedBy : seller.identityBundle.presentedBy);
    verifyCompositeSignature(record);
    if (twoSided) assert.equal(vet[direction].result, 'pass');
    const { anchor, contentHash: hash } = subject.vetRecordRef;
    assert.equal(contentHash(record), hash);
    const tx = writes.find(tx => tx.content.data[1].metadata.logicalAddress === anchor.locator);
    assert.ok(tx && world.node.applied.has(tx.hash));
    assert.equal(contentHash(tx.content.data[1].data), hash);
  }
}

// HTTP and returned values have no JS stack. Locate the corresponding
// product branch from its text so moving a line cannot leave a stale number.
function refusedAt(code, file, branch) {
  const lines = readFileSync(new URL('../../' + file, import.meta.url), 'utf8').split('\n');
  const index = lines.findIndex(line => line.includes(branch));
  assert.notEqual(index, -1, file);
  throw Object.assign(new Error(code), { code, site: `${file}:${index + 1}` });
}

async function step(name, perform, { stopId = null, recordPass = true } = {}) {
  try {
    const result = await perform();
    if (stopId && recordPass) stopStatus.set(stopId, 'passed');
    process.send({ passed: name });
    return result;
  } catch (error) {
    // Keep the public code, but point at the originating refusal inside any wrapper.
    let location = error.site;
    for (let e = error; e; e = e.cause) {
      location = e.stack?.match(/\/((?:packages\/[^/]+\/src|scripts|dist)\/[^:]+:\d+):\d+/)?.[1] ?? location;
    }
    const assertion = error.stack?.match(/\/(test\/kit-client\/[^:]+:\d+):\d+/)?.[1];
    const where = location ?? assertion;
    const code = error.code ?? error.name;
    if (stopId) stopStatus.set(stopId, `stopped here ${code} ${where}`);
    const detail = scenario && assertion && assertion !== where ? ' at ' + assertion : '';
    throw new Error(`${name} ${code} ${where}${detail}`);
  }
}

const { simulatedBuyerRelease, simulatedClockBounds } = await import('./whole-purchase-release.mjs');

async function purchase(t) {
  // Count signatures by domain without retaining key arguments or messages.
  const domainCounts = new Map(ARTIFACT_DOMAINS.map(domain => [domain, 0]));
  const signBytes = crypto.sign;
  crypto.sign = (algorithm, bytes, ...args) => {
    const text = signingBytesToBuffer(bytes).toString('utf8', 0, 48);
    for (const domain of ARTIFACT_DOMAINS) {
      if (text.startsWith(domain)) {
        domainCounts.set(domain, domainCounts.get(domain) + 1);
        break;
      }
    }
    return signBytes(algorithm, bytes, ...args);
  };
  t.after(() => { crypto.sign = signBytes; syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const bundleSignatures = () => BUNDLE_DOMAINS.reduce((sum, domain) => sum + domainCounts.get(domain), 0);
  const twoSided = mode === 'counterparty';
  const links = proof || scenario === 'compensate' || scenario === 'own-links' || scenario === 'restart-links'
    ? (await import('./whole-purchase-links.mjs')).sellerLinks(twoSided) : null;
  const world = await step('seller start', async () => {
    assert.equal(KIT_TP1_VET_MODE, mode === 'counterparty' ? mode : 'tp1-g3-orchestrator');
    // The complete two-sided purchase needs final records, so its simulated blocks commit their results.
    const network = await paidNetwork(t, { early, commitResults: signedVet || pendingResult || (twoSided && process.argv[3] === undefined), sellerDomains: links?.domains,
      deployment: windowDeployment?.(t) });
    if (links && twoSided) network.config.ownCredentials = links.chosen;
    if (twoSided) Object.assign(network.config, simulatedClockBounds);
    if (dated) network.domainProof = (await import('./dated-domain.mjs')).domainProof;
    const world = await createPaidWorld(t, { seams: {}, network });
    if (twoSided) sharePurchaseClock(t, world);
    assert.ok(world.started.host.sessions);
    return world;
  }, { stopId: mode === 'counterparty' ? '02' : '01' });
  if (links) {
    await step('seller own links', () => links.check(world), { stopId: '11' });
    if (scenario === 'restart-links') return step('refresh after restart', () => links.restart(world), { stopId: '12' });
  }
  let openBuyer, buyerInput;
  if (restartCase) restartCase.keepFixtureFd(t);
  let opened = await step('buyer start', async () => {
    const { stateDir, rpcUrl, keystorePath, buyerAddress, directoryOrigin, paymentInclusionMarginMs } = world.options;
    const { listingId, version, seller, contentHash, anchor } = world.verification;
    const sellerOrigin = world.config.publicOrigin, buyerPublicOrigin = 'https://buyer.test';
    const input = { sellerOrigin, buyerPublicOrigin,
      ...(twoSided && { terms: { protocol: { partyCheck: 'two-sided' } } }),
      pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      listing: { listingId, version, seller, contentHash, endpoint: sellerOrigin, provenance: { anchor } } };
    mkdirSync(stateDir, { mode: 0o700 });
    const configPath = join(world.root, 'buyer.json');
    buyerInput = { input, configPath };
    writeFileSync(configPath, JSON.stringify({ buyerKeystorePath: keystorePath, buyerAddress, buyerPassphraseFd: '3',
      durableStoreDir: stateDir, chainRpcOrigin: new URL(rpcUrl).origin, directoryOrigin, publicOrigin: buyerPublicOrigin,
      listingId, trustedNode: TEST_ENROLLMENT_KEY.trustedNode, buyerMandateCapOs: '100000000000',
      ...(twoSided && { paymentInclusionMarginMs }) }), { mode: 0o600 });
    t.mock.method(globalThis, 'fetch', world.options.fetchImpl);
    openBuyer = async () => composeBuyer({ configPath, input,
      ...(twoSided && { twoSided: await simulatedBuyerRelease({ early, historyCase }) }),
      stopped: world.options.latch.stopped, approval: async request => {
      world.prompts.push(request);
      return true;
    } });
    const opened = await openBuyer();
    assert.equal((await opened.purchase.wallet.getPublicAccount()).address, buyerAddress);
    return opened;
  }, { stopId: '14' });
  t.after(() => opened.close());
  const { accountId } = opened.purchase;
  let buyer = opened.purchase, service = buyer.purchaseService;
  const address = world.options.buyerAddress;
  async function restartBuyer() {
    await opened.close();
    opened = await openBuyer();
    assert.notEqual(opened.purchase.purchaseService, service);
    buyer = opened.purchase;
    service = buyer.purchaseService;
    assert.equal(buyer.accountId, accountId);
    assert.equal((await buyer.wallet.getPublicAccount()).address, address);
    return buyer;
  }
  const sign = async message => {
    const reply = await buyer.wallet.request({ method: 'sign', params: [message] });
    if (!reply.success) throw Object.assign(new Error(), { code: reply.error?.code ?? 'wallet_sign_refused' });
    return reply.data.signature ?? reply.data;
  };

  if (scenario === 'link-proof') {
    const { unavailable } = await import('./whole-purchase-proof.mjs');
    return step('demand a proven domain', () => unavailable({ world, buyer, service, accountId }), { stopId: '21' });
  }
  const prepared = await step('prepare', async () => {
    const { listingId, version, seller, protocol, idempotencyKey } = world.selection(buyer);
    const selection = { accountId, listingId, version, seller, protocol, idempotencyKey, walletAddress: address };
    if (restartPayment) selection.idempotencyKey = restartCase.firstOrderKey(selection);
    if (twoSided) {
      // The simulated buyer operator knows the fixture signer independently of the listing.
      await assert.rejects(service.prepare(selection), { code: 'ADMISSION-NOT-LISTED' });
      const { createOwnListStore } = await import('../../packages/dacs-client/src/host/own-list-store.mjs');
      const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'));
      try {
        assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'").get().n, 0);
        createOwnListStore({ db, accountId }).add(world.signer.claim, Date.now());
      } finally { db.close(); }
    }
    const { operation } = await service.prepare(selection);
    world.prepared.push(operation);
    return operation;
  }, { stopId: '15' });
  let { operationId, token, jobId } = await step('order terms', async () => {
    const operation = prepared;
    const operationId = operation.id, token = buyer.handoffTokenFor(operationId);
    assert.equal((await service.portalOperation(operationId, token)).id, operationId);
    assert.equal(operation.status, 'agreement_pending');
    const { jobId, partyCheck } = operation.terms.protocol;
    assert.ok(jobId);
    if (twoSided && partyCheck !== 'two-sided') {
      refusedAt('two_sided_check_off', 'packages/dacs-client/src/dacs/protocol-purchases.mjs', 'if (!twoSided) return prepared;');
    }
    assert.equal(partyCheck === 'two-sided', twoSided);
    return { operationId, token, jobId };
  }, { stopId: '16' });
  if (scenario === 'neighbour-proof') {
    const { separateReads } = await import('./whole-purchase-proof.mjs');
    return step('isolate saved answers', () => separateReads(world, buyer, prepared), { stopId: '21' });
  }
  if (scenario === 'saved-proof') {
    const { savedProof } = await import('./whole-purchase-proof.mjs');
    return step('read a demanded domain', () => savedProof(world, prepared), { stopId: '21' });
  }
  const auth = { operationId, token };
  const access = process.argv[3];
  if (twoSided && access !== 'unlisted') {
    // The operator knows the buyer from the independent fixture wallet, before any session request.
    const { claimForAddress } = await import('../../packages/dacs-client/src/signatures.mjs');
    const { createOwnListStore } = await import('../../packages/dacs-seller/src/dacs/own-list-store.mjs');
    const db = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'));
    try { createOwnListStore({ db }).add(claimForAddress(address), Date.now()); }
    finally { db.close(); }
  }
  const ownList = scenario?.startsWith('list-') && await import('./whole-purchase-own-list.mjs');
  const list = ownList && ownList.sellerList(world, (await import('../../packages/dacs-client/src/signatures.mjs')).claimForAddress(address));
  const openSession = async () => {
    const begin = await service.agreementBeginRequest({ ...auth, address });
    await service.agreementBeginAccept({ ...auth, buyerProofSignature: await sign(begin.message) });
    const identity = await service.agreementIdentity({ ...auth, address });
    const presentation = await service.agreementDelegation({ ...auth, delegationSignature: await sign(identity.delegation.message) });
    const signature = await sign(presentation.message);
    const { operation } = await service.agreementIdentityAccept({ ...auth, presentationSignature: signature });
    assert.ok(operation.state.protocol.sessionDelegation.signature);
    assert.ok(operation.state.protocol.sessionCommandCapability.token);
    return signature;
  };
  if (access === 'unlisted') {
    await assert.rejects(openSession(), { code: 'seller_session_answer_invalid' });
    assert.equal(world.sellerCalls.at(-1).status, 403);
    return;
  }
  const beforeOpening = ownList && ownList.BEFORE_OPENING[scenario];
  if (beforeOpening) return step('the list refuses the opening', async () => {
    list[beforeOpening]();
    await assert.rejects(openSession());
    // An unreadable list is no decision about this buyer: the order is held, not closed.
    if (scenario === 'list-unreadable') assert.equal(world.sellerCalls.at(-1).status, 503);
    ownList.assertNothingPaid(world, assertNotWritten);
  }, { stopId: '12' });
  let presentationSignature = await step('session', openSession, { stopId: '17' });
  if (dated) {
    const { checkDomain } = await import('./dated-domain.mjs');
    const proof = await step('prove the buyer domain', () => checkDomain({ world, service, auth, jobId }), { stopId: '21' });
    if (scenario === 'dated-commitment') {
      const { checkDate } = await import('./dated-commitment.mjs');
      await step('commitment guard on the isolated admission', () => checkDate(proof, world.node.provenChain.head), { stopId: '27' });
      assert.deepEqual(world.node.broadcasts.map(tx => tx.content.data[1].metadata.artifactKind), ['Listing']);
    }
    const following = { ...world.selection(buyer), walletAddress: address, idempotencyKey: 'TEST-after-dated-domain' };
    // The refused order still holds the only unpaid place until the buyer cancels it.
    await assert.rejects(service.prepare(following), { code: 'unpaid_purchase_account_limit' });
    assert.equal((await service.cancel({ accountId, operationId: auth.operationId })).cancelled, true);
    const { operation: next } = await service.prepare(following);
    assert.notEqual(next.terms.protocol.jobId, jobId);
    assert.equal(next.status, 'agreement_pending');
    assert.ok(next.state.protocol.buyerBundle == null && next.state.protocol.contextAcceptance == null);
    assert.deepEqual(world.nativeSignatures, []);
    return;
  }
  if (compensation) {
    const { compensate, expireReservation } = await import('./whole-purchase-compensation.mjs');
    await step('unpaid reservation', () => expiry
      ? expireReservation({ world, buyer, auth, prepared, restartBuyer })
      : compensate({ world, service, accountId, auth, jobId, twoSided, links }), { stopId: '13' });
    // A freed place does not take back the issued start. With the default limits a two-sided seller spaces starts by
    // 75 minutes / 4 (seller-start-share.mjs), so the next session is asked for after that pause.
    if (twoSided && !expiry) world.clock.advance(1_125_000);
    presentationSignature = await step('next session after compensation', async () => {
      const { listingId, version, seller, protocol } = world.selection(buyer);
      const { operation } = await service.prepare({ accountId, listingId, version, seller, protocol,
        idempotencyKey: 'TEST-after-compensation', walletAddress: address });
      assert.notEqual(operation.id, operationId);
      assert.notEqual(operation.terms.protocol.jobId, jobId);
      assert.equal(operation.terms.protocol.partyCheck === 'two-sided', twoSided);
      world.prepared.unshift(operation);
      jobId = operation.terms.protocol.jobId;
      operationId = auth.operationId = operation.id;
      token = auth.token = buyer.handoffTokenFor(operationId);
      return openSession();
    }, { stopId: '17' });
    if (scenario === 'compensate-only') return;
  }
  if (access === 'listed') return step('replies transport', async () => {
    const url = world.config.publicOrigin + DACS_SELLER_SESSION_PATHS.replies;
    const { fetchImpl } = world.options;
    const before = world.sellerCalls.length;
    for (const [method, suffix] of [['GET', ''], ['PUT', ''], ['POST', '/'], ['POST', '?x=1'], ['POST', '-other']]) {
      await assert.rejects(fetchImpl(url + suffix, { method }), { code: 'ERR_ASSERTION' });
    }
    assert.equal(world.sellerCalls.length, before);
    // A malformed poll must reach the real seller and fail there.
    const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 400);
    assert.equal(world.sellerCalls.length, before + 1);
  }, { stopId: '18' });
  if (historyCase && !early && !scenario) {
    // A separate stop case. The early purchase goes on below through both
    // records, agreement, payment and delivery.
    const before = world.prompts.length;
    const signatures = [];
    await assert.rejects(acceptContext(service, auth, async message => {
      signatures.push(message);
      return sign(message);
    }), { code: 'seller_command_answer_invalid' });
    // The seller's check is finished with "pass", also while its written record is not final. The buyer then signs and
    // writes its own check record once. Nothing of the agreement or the payment is signed.
    assert.equal(signatures.length, 1);
    assert.match(signatures[0], /^dacs-composite:v1:[0-9a-f]{64}$/);
    assert.deepEqual(world.prompts.slice(before).map(({ method, content }) => content?.artifactKind ?? method), ['sign', 'CompositeVerificationRecord']);
    const { claimForAddress } = await import('../../packages/dacs-client/src/signatures.mjs');
    const chain = world.node.provenChain;
    const height = 120350;
    const writes = writtenCount(world, 'CompositeVerificationRecord', 2);
    for (const [i, signer, evaluated] of [[0, world.signer.claim, claimForAddress(address)], [1, claimForAddress(address), world.signer.claim]]) {
      const tx = writes[i], record = tx.content.data[1].data;
      assert.equal(record.jobId, jobId);
      assert.equal(record.overallDecision, 'pass');
      assert.equal(record.signature.signer, signer);
      assert.equal(record.evaluatedParty, evaluated);
      verifyCompositeSignature(record);
      assert.equal(chain.blockOf(tx.hash), height + i * 2);
      assert.equal(chain.getTxByHash(tx.hash).status, 'confirmed');
    }
    assert.equal(chain.head, height + 3);
    assertNotWritten(world, ['Agreement', 'FinalityCommitmentRecord', 'native', 'SettlementEvidence', 'Deliverable']);
    assert.deepEqual(world.nativeSignatures, []);
    const current = await service.portalOperation(operationId, token);
    assert.equal(current.status, 'agreement_pending');
    assert.ok(!current.state.protocol.contextAcceptance?.resolved);
    stopStatus.set('20', 'stopped here receipt-not-final');
    return;
  }
  let checkReplay, checkWritten;
  if (sellerRestart) {
    const { restartWritten } = await import('./whole-restart-written.mjs');
    checkWritten = await step('seller restart after Vet write', () => restartWritten({
      world, service, auth, jobId, restartBuyer, writtenOnce,
    }), { stopId: '12' });
  }
  if (restartPoint === '12' || restartPoint === '19') {
    const { restartContext } = await import('./whole-restart-context.mjs');
    const restartSeller = restartPoint === '19' && (await import('./whole-restart-seller.mjs')).restartSeller;
    checkReplay = await step('restart during context', () => restartContext({
      world, service, auth, jobId, twoSided, restartBuyer, restartSeller,
    }), { stopId: restartPoint, recordPass: false });
    checkWritten?.();
  }
  await step('checks on both sides', async () => {
    await acceptContext(service, auth, sign, checkReplay && (current => {
      checkReplay(current);
      stopStatus.set(restartPoint, 'passed');
      process.send({ passed: 'exact context replay' });
    }));
    checkRecords(world, await service.portalOperation(operationId, token), twoSided);
    if (twoSided) stopStatus.set('20', 'passed');
    checkWritten?.();
  }, { stopId: twoSided ? '22' : null });
  if (signedVet) return;
  if (scenario === 'list-removed') return step('a buyer removed before the payment', async () => {
    list.remove();
    await assert.rejects(async () => {
      const { request } = await service.agreementPlan({ ...auth, signature: presentationSignature });
      const { operation } = await service.agreementSubmit({ ...auth, agreementSignature: await sign(request.agreementMessage),
        anchorSignature: request.anchorMessage == null ? null : await sign(request.anchorMessage) });
      if (operation.status === 'agreement_pending') throw new Error('the seller holds the order');
    });
    ownList.assertNothingPaid(world, assertNotWritten);
  }, { stopId: '12' });
  const plan = await step('plan', async () => {
    const { request, operation } = await service.agreementPlan({ ...auth, signature: presentationSignature });
    assert.equal(operation.state.protocol.stage, 'agreement-signing');
    assert.ok(request.agreementMessage);
    return request;
  }, { stopId: '23', recordPass: false });
  const committedAgreement = await step('signed Agreement', async () => {
    const agreementSignature = await sign(plan.agreementMessage);
    const anchorSignature = plan.anchorMessage == null ? null : await sign(plan.anchorMessage);
    let { operation } = await service.agreementSubmit({ ...auth, agreementSignature, anchorSignature });
    for (let i = 0; operation.status === 'agreement_pending' && i < COMMIT_WAIT_MAX_ATTEMPTS; i++) {
      if (operation.state.protocol.stage !== 'agreement-anchored' || operation.state.protocol.sellerSuspension) break;
      world.clock.advance(COMMIT_WAIT_INTERVAL_MS);
      ({ operation } = await service.protocolRecheck(auth));
    }
    const { stage, agreement } = operation.state.protocol;
    if (stage !== 'seller-committed') {
      const { outcome, causeCode } = operation.state.protocol.attempts?.at(-1) ?? {};
      throw Object.assign(new Error(), { code: ['not committed', stage, operation.state.protocol.sellerSuspension?.cause, outcome, causeCode].filter(Boolean).join(' ') });
    }
    assert.equal(operation.status, 'awaiting_approval');
    const { artifact } = agreement;
    assert.equal(artifact.jobId, jobId);
    assert.equal(artifact.signatures.length, 2, 'expected exactly one signature per party');
    for (const role of ['buyer', 'seller']) {
      const party = artifact.parties.find(p => p.role === role);
      const sigs = artifact.signatures.filter(s => s.party === party.primaryClaim && s.value);
      assert.equal(sigs.length, 1, `${role} signature count`);
    }
    const agreementTx = writtenOnce(world, 'Agreement');
    assert.equal(agreement.anchorReceipt.transactionRef.value, agreementTx.hash);
    assert.equal(contentHash(agreementTx.content.data[1].data), contentHash(artifact));
    writtenOnce(world, 'FinalityCommitmentRecord');
    return artifact;
  }, { stopId: '23' });
  // With a killed buyer the approval, the payment and the recovery belong to its own processes.
  const killedHash = killed && await step('go on after the paying process was killed', async () => {
    const { killedPayment } = await import('./whole-killed-buyer.mjs');
    await opened.close();
    const hash = await killedPayment({ world, ...buyerInput, twoSided, operationId, jobId, writtenOnce, assertNotWritten });
    const { content } = writtenOnce(world, 'native');
    assert.equal(content.from, address);
    assert.equal(content.to, committedAgreement.terms.payoutBindings[0].payeeAddress);
    assert.equal(String(content.amount), String(world.verification.price.amountOs));
    stopStatus.set('29', 'passed');
    stopStatus.set('30', 'passed');
    await restartBuyer();
    return hash;
  }, { stopId: '36' });
  const handoff = killed ? null : await step('approval', async () => {
    const challenge = await service.issueApprovalChallenge({ ...auth, address });
    const result = await service.approve({ ...auth, challengeId: challenge.challengeId, signature: await sign(challenge.message) });
    assert.equal(result.operation.status, 'payment_handoff');
    assert.equal(result.payload.content.type, 'native');
    assert.equal(world.nativeSignatures.length, 0);
    assertNotWritten(world, ['native', 'SettlementEvidence', 'Deliverable']);
    return result;
  }, { stopId: twoSided ? '29' : null });
  const signatures = () => [...domainCounts.values()].reduce((sum, count) => sum + count, 0);
  const searchCase = async txHash => {
    const { searchAfterLinkEnd } = await import('./whole-purchase-after-handout.mjs');
    return step('account search after the link ended', () => searchAfterLinkEnd(scenario, {
      world, restartBuyer, accountId, auth, txHash, signatures, writtenOnce }), { stopId: '12' });
  };
  if (scenario === 'search-unpaid') return searchCase();
  const txHash = killed ? killedHash : await step('one payment', async () => {
    const sent = await requestPayment({ input: buyer, service, auth, current: handoff.operation }, handoff);
    if (!sent.success) throw Object.assign(new Error(), { code: sent.error?.code ?? 'wallet_send_refused' });
    const txHash = sent.data.hash;
    const tx = writtenOnce(world, 'native');
    assert.equal(tx.hash, txHash);
    assert.equal(tx.content.from, address);
    const [payout] = committedAgreement.terms.payoutBindings;
    assert.equal(tx.content.to, payout.payeeAddress);
    assert.equal(String(tx.content.amount), String(world.verification.price.amountOs));
    assert.deepEqual(world.nativeSignatures, [txHash]);
    assertNotWritten(world, ['SettlementEvidence', 'Deliverable']);
    return txHash;
  }, { stopId: '30' });
  if (search) return searchCase(txHash);
  if (scenario === 'lost-seller-state') {
    const { lostSellerState } = await import('./whole-purchase-after-handout.mjs');
    return step('seller start without its state file', () => lostSellerState({ world, jobId, signatures, assertNotWritten }), { stopId: '12' });
  }
  if (pendingResult) {
    await step('wait for the payment result', async () => {
      const prior = world.node.intercept;
      let count = 0;
      world.node.intercept = async row => {
        const call = row.body?.params?.[0];
        if (call?.message !== 'getTransactionProof' || call.data.hash !== txHash) return prior(row);
        count++;
        return Response.json({ result: 409, response: { error: 'not_yet_committed' } }, { status: 409 });
      };
      const held = await service.reportWalletResult({ ...auth, txHash });
      assert.equal(count, 1);
      assert.equal(held.verification.reason, 'payment_result_unproven');
      assert.notEqual(held.operation.status, 'settled_verified');
      assertNotWritten(world, ['SettlementEvidence', 'Deliverable']);
      world.node.intercept = prior;
    });
  }
  if (scenario === 'list-removed-paid' || scenario === 'list-removed-unreported') {
    await step('a buyer removed after the payment', () => ownList.removeAfterPayment({ world, service, auth, txHash, list,
      reported: scenario === 'list-removed-paid', assertNotWritten }), { stopId: '12' });
    // Without a recorded payment the order waits for the operator, and the same payment is then delivered once.
    if (scenario === 'list-removed-unreported') list.add();
  }
  if (restartPayment && !killed) {
    await step('resume verified payment twice', () => restartCase.recoverPayment({
      world, buyer, restart: restartBuyer, auth, jobId, txHash, writtenOnce,
    }), { stopId: '36' });
  }
  const operation = await step('seller payment evidence', async () => {
    if (!restartPayment) await service.reportWalletResult({ ...auth, txHash });
    let result = await service.protocolRecheck(auth);
    // A two-sided order is delivered first. The seller names the time of the next read for its payment record.
    for (let waits = 0; twoSided && result.operation.state.protocol.stage === 'delivered-evidence-pending'; waits++) {
      assert.ok(waits < 10, 'the payment record did not follow the delivery');
      const { retryAt } = result.operation.state.protocol.deliveredPending;
      assert.ok(Number.isSafeInteger(retryAt));
      // The seller is still at work. A jump of the shared clock would end its own time limits, so let the clock run.
      while (Date.now() < retryAt) await delay(10);
      result = await service.protocolRecheck(auth);
    }
    const evidence = writtenOnce(world, 'SettlementEvidence');
    assert.equal(evidence.content.data[1].data.jobId, jobId);
    const { paymentEvidence } = result.operation.state.protocol;
    assert.equal(paymentEvidence.txHash, txHash);
    assert.equal(paymentEvidence.anchorReceipt.transactionRef.value, evidence.hash);
    return result.operation;
  }, { stopId: '31' });
  const delivered = await step('one delivery', async () => {
    const tx = writtenOnce(world, 'Deliverable');
    assertBroadcastOrder(world, ['Agreement', 'FinalityCommitmentRecord', 'native',
      ...(twoSided ? ['Deliverable', 'SettlementEvidence'] : ['SettlementEvidence', 'Deliverable'])]);
    const { delivery } = operation.state.protocol;
    assert.equal(delivery.anchorReceipt.transactionRef.value, tx.hash);
    assert.ok(delivery.payloadHash);
    return delivery;
  }, { stopId: '32' });
  if (pendingResult) {
    const proofs = world.node.calls.filter(row => row.body?.params?.[0]?.message === 'getTransactionProof'
      && row.body.params[0].data.hash === txHash);
    assert.ok(proofs.length >= 4, 'buyer wait and retry, seller intake and delivery must each request proof');
    return;
  }
  await step('buyer chain readback', async () => {
    const start = world.calls.length;
    const { operation: current } = await service.protocolRecheck(auth);
    const { paymentEvidence, delivery } = current.state.protocol;
    const calls = world.calls.slice(start);
    for (const [type, ref, receipt] of [['SettlementEvidence', paymentEvidence.ref, paymentEvidence.anchorReceipt],
      ['Deliverable', delivery.deliverableRef, delivery.anchorReceipt]]) {
      const tx = writtenOnce(world, type);
      assert.equal(receipt.transactionRef.value, tx.hash);
      assert.equal(receipt.state, 'finalized');
      assert.equal(receipt.observationDisposition, 'established');
      assert.equal(receipt.writer, world.signer.claim);
      assert.equal(ref.contentHash, contentHash(tx.content.data[1].data));
      assert.ok(calls.some(call => call.method === 'GET' && call.path === '/storage-program/' + tx.content.to));
    }
  }, { stopId: '33' });
  await step('wallet and purchase limit free', async () => {
    const { verification, operation } = await service.verifyDeal({ accountId, ...auth });
    assert.equal(verification.outcome, 'verified');
    assert.equal(verification.nativeNonceResolved, true);
    assert.equal(operation.status, 'settled_verified');
    const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, status FROM operations').all();
      assert.ok(rows.some(row => row.id === operationId));
      assert.equal(rows.filter(row => ACTIONABLE.has(row.status)).length, 0);
      assert.equal(rows.filter(row => BLOCKS_PURCHASE.includes(row.status)).length, 0);
    } finally { db.close(); }
  }, { stopId: '34' });
  await step('completed joint record refused', async () => {
    const counts = () => [world.prompts.length, world.signedTransactions.length, world.node.broadcasts.length, world.node.applied.size];
    const before = counts();
    const domainsBefore = [...domainCounts.entries()];
    const { state } = await service.portalOperation(operationId, token);
    await assert.rejects(service.completionRequest(auth), { code: 'native_completion_held' });
    // No buyer action requests a completed bundle in this profile. Ask the
    // seller separately over HTTP, using this order's real delegated session.
    const command = delegatedCommandBody(state.protocol, crypto.randomUUID(), DACS_SELLER_HTTP_PATHS.bundleRequest, { jobId });
    const response = await world.options.fetchImpl(world.config.publicOrigin + DACS_SELLER_SESSION_PATHS.commands, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize(command),
    });
    const answer = await response.json();
    assert.equal(bundleSignatures(), 0);
    assert.deepEqual([...domainCounts.entries()], domainsBefore, 'no extra artifact signature during completion refusal');
    assert.deepEqual(counts(), before);
    const current = await service.portalOperation(operationId, token);
    assert.equal(current.status, 'settled_verified');
    assert.equal(current.state.protocol.paymentEvidence.txHash, txHash);
    assert.equal(current.state.protocol.delivery.payloadHash, delivered.payloadHash);
    assert.ok(!current.state.protocol.bundle);
    for (const type of ['Agreement', 'FinalityCommitmentRecord', 'native', 'SettlementEvidence', 'Deliverable']) writtenOnce(world, type);
    writtenCount(world, 'CompositeVerificationRecord', 2);
    assert.deepEqual(world.nativeSignatures, [txHash]);
    // Delegated command mount returns unsigned 503 operation_uncertain for non-final bundle refusals
    // (seller-http.mjs:379-381, seller-delegated-commands.mjs:200-203,234-236, seller-key.mjs:250,
    // answer-body-check.mjs:61-62, delegated-answer.mjs:7-26). At the agent layer, bundleRequest
    // hits 422 not_delivered at seller-agent.mjs:3250 because native payments store session.nativeEvidenceWork.
    assert.equal(response.status, 503);
    assert.equal(answer.error, 'operation_uncertain');
    assert.equal(response.headers.get(DACS_SELLER_HTTP_HEADER), null);
    assert.equal(response.headers.get('x-dacs-derived-request'), null);
  }, { stopId: '35' });
  if (expiry) {
    const { checkPaid } = await import('./whole-purchase-compensation.mjs');
    await step('paid order after expiry', () => checkPaid({ world, operation, jobId, txHash, restartBuyer }), { stopId: '12' });
  }
  if (restartPoint) await step('independent next purchase', async () => {
    const before = [world.prompts.length, world.signedTransactions.length, world.node.broadcasts.length];
    const { operation: next } = await service.prepare({
      ...world.selection(buyer), walletAddress: address, idempotencyKey: 'TEST-after-restart',
    });
    assert.notEqual(next.id, operationId);
    assert.notEqual(next.terms.protocol.jobId, jobId);
    assert.equal(next.terms.protocol.partyCheck === 'two-sided', twoSided);
    assert.equal(next.status, 'agreement_pending');
    assert.equal(next.state.protocol.transfer, undefined);
    assert.ok(next.state.protocol.contextAcceptance == null);
    assert.deepEqual([world.prompts.length, world.signedTransactions.length, world.node.broadcasts.length], before);
  });
  if (ownList) await step('the node was not asked who the buyer is', async () => {
    assert.equal(ownList.enrollmentQuestions(world), 0);
    if (scenario !== 'list-added-again') return;
    const following = { ...world.selection(buyer), walletAddress: address, idempotencyKey: 'TEST-after-list' };
    const { operation: next } = await service.prepare(following);
    Object.assign(auth, { operationId: next.id, token: buyer.handoffTokenFor(next.id) });
    list.remove();
    await assert.rejects(openSession());
    list.add();
    // A two-sided seller spaces its starts (seller-start-share.mjs).
    world.clock.advance(1_125_000);
    await openSession();
    assert.equal(ownList.enrollmentQuestions(world), 0);
  }, { stopId: '12' });
  if (!twoSided) {
    const chain = world.node.provenChain;
    process.send({ history: { executions: [...world.node.applied.keys()].map(chain.blockOf), head: chain.head } });
  }
}

const cleanup = [];
const t = { mock, after: fn => cleanup.push(fn) };
try {
  await purchase(t);
} catch (error) {
  process.send({ failed: error.message });
  process.exitCode = 1;
} finally {
  process.send({ stops: formatStops() });
  for (const close of cleanup.reverse()) await close();
  mock.restoreAll();
}
