import { channel } from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { withSeller } from './seller-stand-in.mjs';
import { connectorFromFetch } from './seller-https-rig.mjs';
import { observeCompletedPurchase } from './completed-purchase-observer.mjs';
import { walletPaymentContent } from './signed-transfer.mjs';
import { onWindowDeployment } from './practice-deployment.mjs';

const api = await import('../../src/index.mjs');
const { forwardDiscovery } = await import('./discovery-connector-loader.mjs');
const { createCompletedSellerPorts, readSource } = await import('./completed-purchase-seller.mjs');
const { scriptedNode, WORLD_TIME } = await import('./completed-purchase-node.mjs');
const { startSellerHost } = await import('../../../dacs-seller/src/host.mjs');
const { fetchAsHost } = await import('../../../dacs-seller/test/helpers/listener-host.mjs');
const { buyer, seller: writer } = await import('../../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { FIXTURE_ENDPOINT: sellerOrigin } = await import('../../../dacs-seller/test/helpers/wire-buyer.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { signSdkCreate } = await import('../../../dacs-seller/test/helpers/anchor-isolated-fixture.mjs');
const { BARE_HASH_DOMAIN } = await import('../../src/dacs/transaction-signature-domain.mjs');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { walletLane, walletLaneKey } = await import('../../src/wallet/wallet-lane.mjs');
const { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, nativeWalletLaneKey } = await import('../../src/wallet/devnet-native-transport.mjs');
const { intentFor, issuedTransfer, laneFor } = await import('./unpaid-world.mjs');
const { createEffectHistory } = await import('../../src/wallet/effect-history.mjs');
const { createDevnetDemoDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
const { purchaseSupport } = await import('../../src/dacs/listing.mjs');
const { readOnlyBoundary } = await import('./read-only-boundary.mjs');

// Approvals and approval links end on the later of the purchase clock and the computer's own. Here the computer's clock runs on from
// a day before the world's, so the world's clock decides whenever the test runs.
const computerNow = Date.now, loadedAt = computerNow();
Date.now = () => WORLD_TIME - 86400000 + computerNow() - loadedAt;

const authority = 'TEST-completed-purchase';
const feeCeilingOs = api.PAID_WRITE_FEE_CEILING_OS;
const stopped = () => false;
const refuse = () => { throw Error('unexpected wallet or endpoint call'); };
const failure = code => Object.assign(Error(code), { code });
const signature = text => buyer.signBytes(Buffer.from(text)).toString('hex');

function closers() {
  const stack = [];
  let closing;
  const after = fn => {
    if (typeof fn !== 'function') throw TypeError('a closer is required');
    stack.push(fn);
  };
  async function dispose() {
    const errors = [];
    while (stack.length) {
      try { await stack.pop()(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'closing purchase world');
  }
  return { after, close: () => closing ??= dispose() };
}

// Copies the seller's files, private as they are. Left out are its process locks, which end with a process, and the buyer's
// databases and earlier copies beside them.
function copySellerFiles(from, to) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (/^(?:(?:buyer|wallet)\.sqlite|stopped-|holders$|seller-state\.lock)/.test(entry.name)) continue;
    const source = join(from, entry.name), target = join(to, entry.name);
    if (!entry.isDirectory()) copyFileSync(source, target);
    else { mkdirSync(target, { mode: 0o700 }); copySellerFiles(source, target); }
  }
}

function buyerWallet({ events, node, source, journal, now, after }) {
  const issued = new Map(), spent = new Set();
  after(() => { issued.clear(); spent.clear(); });
  const authorizePaidSend = async request => {
    const permit = Object.freeze({});
    issued.set(permit, request);
    events.permits.push({ request, permit });
    return permit;
  };
  const account = { address: buyer.address };
  const lane = walletLane({ network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: node.chainIdentity, ...account });
  async function sendCreate(approved) {
    const tx = structuredClone(approved.transaction);
    tx.content.from_ed25519_address = buyer.address;
    const signed = await signSdkCreate(tx, { writer: buyer, postFork: true });
    const binding = await source.observeBinding();
    const row = issuedTransfer('broadcast-started', signed, binding);
    // Like the real wallet, keep the signature domain with the request.
    await journal.put(walletLaneKey(lane), { ...row, lane, approved, signatureDomain: BARE_HASH_DOMAIN });
    node.receive(JSON.stringify(signed));
    const accepted = issuedTransfer('broadcast-accepted', signed, binding);
    await journal.put(intentFor(accepted), accepted);
    await journal.put(laneFor(accepted), accepted);
    return signed;
  }
  async function pay(request, payload) {
    events.payment = request;
    events.attempts++;
    if (events.losePayment) throw failure('unknown');
    const read = async message => {
      const result = await node.fetch(source.pins.endpoint, { method: 'POST',
        body: JSON.stringify({ method: 'nodeCall', params: [{ message, data: {} }] }) });
      const answer = await result.json();
      assert.equal(answer.result, 200);
      return answer.response;
    };
    const fees = await read('getNetworkParameters');
    const content = { ...walletPaymentContent(payload.content, fees), reference_block: await read('getLastBlockNumber') };
    const hash = sha256Hex(JSON.stringify(content));
    const signed = { content, hash, signature: { type: 'ed25519', data: '0x' + signature(hash) } };
    if (events.withholdPayment) {
      const { passes = [['p1', 'signed'], ['p1', 'signed-held']], claimMs = 0, code = 'writes_stopped' } = events.withholdPayment;
      delete events.withholdPayment;
      events.withheldHash = hash;
      const history = createEffectHistory({ journal }), text = JSON.stringify(signed);
      const laneKey = nativeWalletLaneKey(source.pins, buyer.address), artifactHash = sha256Hex(text);
      for (const [passId, state] of passes) {
        await history.append({ lane: laneKey, artifactHash, passId, state, operationId: 'withheld-payment',
          pinVersion: source.pins.pinVersion, ...(state === 'signed' ? { bytes: Buffer.from(text).toString('base64') } : {}) });
      }
      if (claimMs > 0) {
        const { network, chainIdentity } = source.pins;
        await journal.put(`devnet/transfer-claims/${JSON.stringify([network, chainIdentity, buyer.address])}`, {
          transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1',
          claims: [{ leaseId: 'withheld-lease', nonce: content.nonce, to: content.to, amountOs: content.amount,
            payloadDigest: 'd'.repeat(64), expiresAt: new Date(now() + claimMs).toISOString() }],
        });
      }
      throw failure(code);
    }
    const row = issuedTransfer('broadcast-accepted', signed, await source.observeBinding());
    node.receive(JSON.stringify(signed));
    await journal.put(laneFor(row), row);
    await journal.put(intentFor(row), row);
    return signed;
  }
  const wallet = { getPublicAccount: () => account,
    getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: TP1_APPROVED_IDENTITY_RECORD.network, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
    preparePaidWrite: refuse, authorizePaidWrite: refuse,
    async request(request, { paidApproval } = {}) {
      const [value] = request.params;
      if (request.method === 'sign') {
        events.signatures.push(sha256Hex(value));
        return { success: true, data: { signature: signature(value), type: 'ed25519', ...account } };
      }
      assert.equal(request.method, 'sendTransaction');
      if (!paidApproval) throw failure('paid_approval_required');
      if (spent.has(paidApproval)) throw failure('paid_approval_used');
      if (issued.get(paidApproval) !== request) throw failure('paid_approval_mismatch');
      spent.add(paidApproval);
      const signed = await (value.transaction ? sendCreate(value) : pay(request, value));
      return { success: true, data: { hash: signed.hash } };
    } };
  return { wallet, authorizePaidSend };
}

function recordService(service, events, ops, now, advanceTime) {
  // Map the scripted clock's retry instant to the driver's clock. Only elapsed time advances the fixture.
  let retry;
  function onDriverClock(answer) {
    const protocol = (answer?.operation ?? answer)?.state?.protocol;
    if (protocol?.stage !== 'delivered-evidence-pending') return answer;
    const pending = protocol.deliveredPending;
    retry = { at: Date.now() + pending.retryAt - now(), target: pending.retryAt };
    const view = structuredClone(answer);
    (view.operation ?? view).state.protocol.deliveredPending.retryAt = retry.at;
    return view;
  }
  return Object.freeze(Object.fromEntries(Object.entries(service).map(([name, method]) => [name,
    typeof method !== 'function' ? method : async (...args) => {
      events.calls.push(name);
      events.step = name;
      try {
        if (events.fault === 'binding' && name === 'agreementBeginAccept') events.changed = true;
        if (name === 'verifyDeal') {
          const [{ operationId, accountId }] = args;
          assert.deepEqual(args, [{ operationId, accountId, token: ops.handoffTokenFor(operationId) }]);
        }
        if (name === 'protocolRecheck' && retry && Date.now() >= retry.at) advanceTime(Math.max(0, retry.target - now()));
        const answer = await method(...args);
        if (name === 'prepare') events.prepared = {
          id: answer.operation.id, created: answer.created,
          approvalUrl: answer.approvalUrl === null ? null : Boolean(answer.approvalUrl), verification: answer.verification,
        };
        if (events.pause === name) { delete events.pause; throw failure('interrupted'); }
        return onDriverClock(answer);
      } catch (error) { events.refusal = error; throw error; }
    }])));
}

function openBuyer({ node, seller, directory, binding, now, advanceTime, reachHost, register, mode }) {
  const { events, resources } = seller;
  const { listing: document, receiptFeeCeilings } = resources;
  const db = openDatabase(join(directory, 'buyer.sqlite'));
  register('database', () => db.close());
  const store = api.createSqlitePurchaseStore(), coordinates = api.createCoordinateStore({ db, now });
  const ops = api.createPurchaseOperations({ db, store, now, handoffSecret: 'test purchase handoff for a local world only', handoffTtlMs: 86400000 });
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode });
  register('wallet journal', () => journal.close());
  const source = readSource({ node, now, journal, register });
  const { wallet, authorizePaidSend } = buyerWallet({ events, node, source, journal, now, after: fn => register('permits', fn) });
  const chain = { ...source.chainReader(), network: TP1_APPROVED_IDENTITY_RECORD.network, pinnedIdentity: node.chainIdentity,
    networkIdentity: async () => ({ identity: (await source.observeBinding()).chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => events.fee ?? 1000000000n,
    getAddressNonce: async address => node.accountNonce(address) };
  const listing = { listingId: document.listingId, version: document.listingVersion, seller: writer.claim, contentHash: contentHash(document),
    endpoint: sellerOrigin, provenance: { source: 'fixture' } };
  const support = purchaseSupport(document);
  const verifier = { verify: async query => ({ listing: document, price: support.price, payee: support.payee, contentHash: contentHash(document),
    transactable: ['listingId', 'seller', 'version'].every(key => query[key] === listing[key]), checks: [], evidence: {},
    anchor: { kind: 'storage-program', locator: listing.listingId } }) };
  const admission = { binding, currentLocal: () => events.changed ? { ...TEST_CONNECTION, connectionId: 'new' } : { ...TEST_CONNECTION } };
  const rpcUrl = source.pins.endpoint;
  const sellerTransport = api.createSourceDemoSellerTransport({ authority, binding, effectBoundary: readOnlyBoundary,
    sessionPolicyFor: () => ({ expiresAt: now() + 1800000 }), endpointProofFor: refuse,
    delegatedCommandsFor: ({ terms, accountId, id }) => {
      if (terms.seller.claim !== listing.seller || terms.protocol.sellerAgent !== sellerOrigin) throw failure('seller_agent_changed');
      const approval = api.createDelegatedPurchaseApprovalReader({ db, binding, accountId, purchaseId: id });
      return Object.freeze({ endpoint: sellerOrigin, approval });
    } });
  seller.commitmentOptions = { authority: 'TEST-RUN-completed-purchase', binding };
  events.commitmentArgumentKeys = Object.keys(seller.commitmentOptions);
  const options = { walletAgreement: { sourceCapability: source, network: TP1_APPROVED_IDENTITY_RECORD.network, rpcUrl, journal, walletFactory: () => wallet,
      ...(events.noAgreementPermit ? {} : { obtainPaidWritePermit: authorizePaidSend }) },
    nativeAgreementPayment: source, nativePaymentEvidence: api.createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability: source, now }),
    nativeSellerCommitment: api.createDevnetNativeCommitmentCapability(seller.commitmentOptions), sellerTransport };
  const common = { db, store, ops, coordinates, admission, chain, now, stopped, feeCeilingOs };
  const connector = events.replyTimers ? connectorFromFetch(reachHost, events.replyTimers) : reachHost;
  const protocol = (kind = 'demDeliveryContext', passiveOnly = false) => withSeller(connector, () => {
    const dacsProtocol = { ...options };
    if (kind === 'agreementContext') dacsProtocol.agreementContext = { authority: 'test', resolve: refuse };
    if (kind === 'demDeliveryContext') {
      dacsProtocol.demDeliveryContext = api.createDemDeliveryContextRouteCaller({ authority, binding });
      dacsProtocol.nativeDemDelivery = createDevnetDemoDeliveryCapability({ authority, anchor: { ...resources.anchor, publish: refuse }, deliveryEvidenceEnabled: true });
    }
    return api.createProtocolPurchases({ ...common, ...(passiveOnly ? { passiveOnly } : {}), dacsProtocol, listingVerifier: verifier, service: { kind: 'fixed-text' },
      receiptFeeCeilings, buyerMandateCapOs: '200000000000', buyerAccess: { assertWallet(address) {
        if (address !== buyer.address) throw failure('buyer_access_closed');
      } } });
  });
  const protocolPurchases = protocol();
  if (events.fault === 'readback') chain.observePurchaseTransfer = async () => ({ status: 'unavailable' });
  const accounts = api.createLocalPurchaseAccount({ db, store, wallet: buyer.address, now });
  const origin = 'https://portal.example.invalid', purpose = 'approve-purchase';
  const challenges = api.createPurchaseChallenges({ db, store, origin, purpose, ttlMs: 300000, now });
  const service = api.createPurchaseService({ paymentInclusionMarginMs: 180_000, ...common, protocol: protocolPurchases, verifier, accounts, challenges,
    config: { demAmountEncoding: 'os-string', publicOrigin: origin }, purposes: { APPROVE_PURCHASE: purpose } });
  const inputs = { sellerOrigin, purchaseService: recordService(service, events, ops, now, advanceTime), protocolPurchases, wallet, chain, listing,
    accountId: accounts.accountId, handoffTokenFor: ops.handoffTokenFor, authorizePaidSend };
  return { inputs, db, protocol, operation: () => events.prepared ? ops.get(accounts.accountId, events.prepared.id) : null };
}

// Purchase expiry also reads Date.now(). Overlapping worlds share the same starting
// time and advance independently, so restore the wall clock when the last one closes.
let openWorlds = 0, wallNow;

async function build(options = {}) {
  const t = closers();
  const closed = [];
  const track = (name, close) => async () => {
    await close();
    closed.push(name);
  };
  try {
    if (openWorlds++ === 0) {
      wallNow = Date.now;
      Date.now = () => WORLD_TIME;
    }
    t.after(() => { if (--openWorlds === 0) Date.now = wallNow; });
    options.registerCloser?.(t);
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-')));
    t.after(track('directory', () => rmSync(directory, { recursive: true, force: true })));
    let advance = 0;
    const now = () => WORLD_TIME + advance;
    const node = scriptedNode({ now });
    t.after(track('node', node.close));
    node.expected = { network: TP1_APPROVED_IDENTITY_RECORD.network, endpoint: TEST_CONNECTION.endpoint, transportAuthority: TEST_CONNECTION.transportAuthority,
      pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion, chainIdentity: node.chainIdentity };
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: { ...TEST_CONNECTION }, readAuthority: authorityReader() });
    const observeIdentity = async ({ signal }) => {
      const response = await node.fetch(node.expected.endpoint, { signal, body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber: 0 } }] }) });
      return (await response.json()).response.hash;
    };
    let seller = await createCompletedSellerPorts({ t, node, binding, observeIdentity, now });
    const { events } = seller;
    Object.assign(events, options, { closed, leaseOpened: seller.resources.opened, leaseClosed: seller.resources.closed });
    t.after(() => assert.deepEqual(events.leaseClosed, [...events.leaseOpened].reverse()));
    let host = await onWindowDeployment(startSellerHost, { dataDirectory: directory, delegatedSessions: { encryptionKey: seller.resources.encryptionKey },
      buildCapabilities: async lease => ({ ...await seller.buildCapabilities(lease), ...options.hostChanges }) });
    t.after(track('host', async () => {
      await host.close();
      assert.deepEqual(events.leaseClosed, [...events.leaseOpened].reverse());
    }));
    seller.host = host;
    seller.dataDirectory = directory;
    seller.reconcile = async () => {
      const tx = node.applied.get(events.broadcast);
      const { metadata, data: artifact } = tx.content.data[1];
      assert.deepEqual(await seller.resources.payment.readSignedProjection({ logicalAddress: metadata.logicalAddress }), tx);
      const result = await seller.resources.payment.reconcilePaymentEvidence({ logicalAddress: metadata.logicalAddress,
        receiptContentHash: metadata.contentHash, artifactKind: metadata.artifactKind, artifact, writer: writer.claim });
      assert.equal(result.status, 'applied');
    };
    await options.afterHost?.({ host });
    const incoming = channel('http.server.request.start');
    const received = ({ request }) => {
      if (request.socket.localPort === Number(new URL(host.url).port)) events.received.push(request.url);
    };
    incoming.subscribe(received);
    t.after(() => incoming.unsubscribe(received));
    const forward = fetchAsHost();
    const sent = [];
    events.sent = sent;
    // The seller's files and wallet journals as they were when it stopped; null while it runs. What the old host still does after
    // that reaches neither this copy nor, because the call that stopped it throws, the node.
    let stopped = null;
    events.reach = point => {
      if (stopped || events.stopAt !== point) return;
      const copy = mkdtempSync(join(directory, 'stopped-'));
      copySellerFiles(seller.dataDirectory, copy);
      // A starting seller releases the job locks of a process that ended. Here the next host is in the same process, which
      // reads as still running, so the copy is made without those rows.
      const state = new DatabaseSync(join(copy, 'seller', 'seller-state.sqlite'));
      try { state.exec('DELETE FROM seller_locks'); } finally { state.close(); }
      stopped = { directory: copy, rows: seller.kept.copyRows() };
      throw failure('seller stopped');
    };
    const cuts = { agreementBeginAccept: 'proof', agreementDelegation: 'delegation', agreementIdentityAccept: 'bundle',
      agreementContextAccept: 'context', agreementSubmit: 'proposal' };
    const reachHost = async (url, init) => {
      const path = new URL(url).pathname;
      const route = path.split('/').pop();
      if (stopped) throw failure('ECONNREFUSED');
      if (init.method === 'POST') {
        if (events.holdDelivery && ['reportWalletResult', 'protocolRecheck'].includes(events.step)) throw failure('seller offline');
        const body = JSON.parse(init.body);
        const point = route === 'commands' && events.step === 'agreementIdentityAccept' ? 'capability' : cuts[events.step];
        if (point && events.pause === point) {
          delete events.pause;
          throw failure('interrupted');
        }
        if (events.reject === route && route === 'identity') {
          const rival = { ...body, requestId: body.requestId + '-rival' };
          const used = await forward(host.url + path, { ...init, body: canonicalize(rival) });
          assert.equal(used.status, 200);
        } else if (events.reject === route) advance += 600001;
        sent.push({ id: body.requestId, route, digest: sha256Hex(init.body), replayOnly: init.headers?.['x-dacs-replay-only'] });
      }
      events.paths.push(path);
      const command = route === 'commands' && JSON.parse(init.body).body.route;
      const reply = forward(url.replace(sellerOrigin, host.url), init);
      if (command && command === events.lose) {
        delete events.lose;
        events.lostAnswer = reply.then(answer => answer.status, () => null);
        throw failure('lost answer');
      }
      const response = await reply;
      if (command && options.onCommandReply) await options.onCommandReply(command, response.status);
      if (command === DACS_SELLER_HTTP_PATHS.commitments && response.ok) {
        try { events.reach('after'); } catch { /* the answer is lost below */ }
      }
      if (stopped) throw failure('ECONNRESET');
      if (route === 'bootstrap') events.challenge = (await response.clone().json()).sessionNonce;
      if (events.lose === events.step && init.method === 'POST') {
        delete events.lose;
        throw failure('lost answer');
      }
      if (events.fault === 'signature' && route === 'begin') response.headers.set('x-dacs-session-answer', 'invalid');
      return response;
    };
    forwardDiscovery(t, (url, init) => {
      assert.equal(url, sellerOrigin + DACS_SELLER_DISCOVERY_PATH);
      assert.equal(init.method, 'GET');
      return reachHost(url, init);
    });
    let buyerScope;
    const world = { seller, node, events, close: t.close, fee: amount => { events.fee = amount; },
      counts: () => ({ payments: [...node.applied.values()].filter(tx => tx.content.type === 'native').length,
        writes: node.applied.size, attempts: events.attempts, signatures: events.signatures.length, permits: events.permits.length }),
      replace: (key, method) => ({ ...world.inputs, purchaseService: { ...world.inputs.purchaseService, [key]: method } }),
      change: (key, mutate) => world.replace(key, async (...args) => {
        const result = structuredClone(await world.inputs.purchaseService[key](...args));
        mutate(result.operation.state.protocol, result.operation, result);
        return result;
      }),
      refuse: route => { events.reject = route; },
      loseAnswer: name => { events.lose = name; },
      holdDelivery(on) { events.holdDelivery = on; },
      expireToken() { advance += 86400001; },
      advanceTime(ms) { advance += ms; },
      withholdPayment(setting = {}) { events.withholdPayment = setting; },
      // Stops the seller as a killed process stops: `before` it writes its commitment, `during` the write (the node has it, the
      // seller does not know that yet) or `after` it, with the answer lost.
      stopSeller(point) { events.stopAt = point; },
      get sellerStopped() { return stopped !== null; },
      // A new host over the files the stopped one left. It serves the same Listing and starts with the same wallet journals.
      async restartSeller() {
        assert.ok(stopped, 'the seller has not stopped');
        await host.close();
        assert.deepEqual(events.leaseClosed, [...events.leaseOpened].reverse());
        Object.assign(seller.resources, { opened: [], closed: [] });
        Object.assign(events, { leaseOpened: seller.resources.opened, leaseClosed: seller.resources.closed });
        const { directory: dataDirectory, rows } = stopped;
        seller.kept.rows = rows;
        host = await onWindowDeployment(startSellerHost, { dataDirectory,delegatedSessions: { encryptionKey: seller.resources.encryptionKey },
          buildCapabilities: async lease => ({ ...await seller.buildCapabilities(lease), ...options.hostChanges }) });
        Object.assign(seller, { host, dataDirectory });
        delete events.stopAt;
        stopped = null;
      },
      async nextListing(version = 2) {
        await host.close();
        assert.deepEqual(events.leaseClosed, [...events.leaseOpened].reverse());
        const nextDir = realpathSync(mkdtempSync(join(directory, 'seller-')));
        seller = await createCompletedSellerPorts({ t, node, binding, observeIdentity, now, version, events });
        Object.assign(events, { leaseOpened: seller.resources.opened, leaseClosed: seller.resources.closed });
        host = await onWindowDeployment(startSellerHost, { dataDirectory: nextDir,delegatedSessions: { encryptionKey: seller.resources.encryptionKey },
          buildCapabilities: async lease => ({ ...await seller.buildCapabilities(lease), ...options.hostChanges }) });
        seller.host = host;
        seller.dataDirectory = nextDir;
        world.seller = seller;
        await world.reopen();
      },
      invalidate(fault) {
        const op = world.operation(), p = op.state.protocol;
        if (fault === 'retire') {
          advance += 1800001;
          host.sessions.sweep();
          return;
        }
        if (fault === 'nonce') p.challenge.sessionNonce = 'a'.repeat(64);
        if (fault === 'expiry') p.sessionBegin.scope.expiresAt++;
        if (fault === 'listing') p.sessionBegin.scope.listingPin.version++;
        if (fault === 'presentation') p.buyerBundle.presentation.signatures[0].signature = 'invalid';
        world.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(op.state), op.id);
      },
      snapshot() {
        const op = world.operation(), p = op.state.protocol;
        const current = host.sessions.state(op.terms.protocol.jobId);
        return { id: op.id, protocol: p, current, sent: sent.slice(), writes: [...node.applied.keys()] };
      },
      checkResume(saved, expectedWrites = 8) {
        const next = world.snapshot();
        assert.equal(next.id, saved.id);
        for (const key of ['challenge', 'buyerBundle', 'challengeScope', 'sessionDelegation']) {
          if (saved.protocol[key]) assert.deepEqual(next.protocol[key], saved.protocol[key]);
        }
        const begin = saved.protocol.sessionBegin;
        if (begin) for (const key of ['requestId', 'body', 'scope', 'claim']) {
          if (begin[key]) assert.deepEqual(next.protocol.sessionBegin[key], begin[key]);
        }
        for (const [id, entry] of Object.entries(saved.protocol.delegatedCommandHandoffs ?? {})) {
          assert.equal(next.protocol.delegatedCommandHandoffs[id].bodyHash, entry.bodyHash);
        }
        if (saved.current?.claim) for (const key of ['claim', 'scope']) assert.deepEqual(next.current[key], saved.current[key]);
        // Issuing the first capability moves the seller generation from zero to one.
        if (saved.current?.claim) assert.equal(next.current.generation, saved.current.generation || 1);
        assert.deepEqual(next.writes.slice(0, saved.writes.length), saved.writes);
        assert.equal(next.writes.length, expectedWrites);
        for (const prior of saved.sent) {
          const repeats = next.sent.slice(saved.sent.length).filter(row => row.id === prior.id);
          for (const repeat of repeats) assert.equal(repeat.digest, prior.digest);
          if (prior.route !== 'commands') assert.equal(repeats.length, 0);
        }
      },
      pause: point => { events.pause = point; },
      async reopen(buyerBinding = binding) {
        await buyerScope?.close();
        const mode = buyerScope ? 'open' : 'create';
        buyerScope = closers();
        const register = (name, close) => buyerScope.after(track(name, close));
        Object.assign(world, openBuyer({ node, seller, directory, binding: buyerBinding, now, advanceTime: world.advanceTime, reachHost, register, mode }));
      } };
    t.after(() => buyerScope?.close());
    await world.reopen();
    return world;
  } catch (error) {
    try { await t.close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'world failed', { cause: error }); }
    throw error;
  }
}

/** Opens a mounted purchase for a test and closes it when the test ends. */
export async function openWorld(t, options) {
  const world = await build(options);
  t.after(world.close);
  return world;
}

/** Completes a purchase, keeping its seller and node open for independent observation. */
export function runCompletedPurchase() {
  return runCompletedPurchaseForTest({});
}

/** Exercises construction and disposal with caller-supplied failures. */
export async function runCompletedPurchaseForTest(options) {
  const w = await build(options);
  try {
    const { seller: { host, dataDirectory, events }, node, close } = w;
    const { jobId, transcript } = await api.driveCompletedPublicPurchase(w.inputs);
    const world = { seller: { host, dataDirectory, events }, node, jobId, close };
    assert.deepEqual(transcript, observeCompletedPurchase(world));
    return world;
  } catch (error) { await w.close(); throw error; }
}
