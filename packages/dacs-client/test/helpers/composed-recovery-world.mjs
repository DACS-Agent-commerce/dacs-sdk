import { nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { walletPaymentContent } from './signed-transfer.mjs';
import { fixtureApproval } from './approval-reader.mjs';
// The client's public protocol factory and purchase service buying from the kit's composed seller host, through delivery, on one
// loopback chain both parties write to and read back from. Nothing is fabricated for either party: the Agreement, the seller's
// commitment, the native transfer and the delivery records are the parties' own signed writes. The stand-ins are the chain itself
// (a loopback SR-2 wire fixture with a block projection and native transfers), the buyer's wallet (a test signer over the test key),
// the seller's Vet records and rail authority (the kit fixture's), the Listing verifier, and one readback: the buyer's route-caller
// DEM delivery context reads back as present inside the continuation module only (composed-recovery-hooks.mjs).
// The world's clock starts at the kit's NOW and moves only with `advance`; the wall clock (Date) is mocked to it, because the
// purchase service also reads the wall clock. Restarts are in process: close and reopen over the same files.
import { register } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as core from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';

register('./composed-recovery-hooks.mjs', import.meta.url);
const { withCommitmentOnSignature } = await import('../../../dacs-seller/test/helpers/signature-commitment-host.mjs');
// The admission double and the stored-request-flow loader (through seller-stand-in.mjs) load before any client source.
const { setPurchaseAdmission } = await import('./wire-client-fixture.mjs');
await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { withSeller } = await import('./seller-stand-in.mjs');
const { forwardDiscovery } = await import('./discovery-connector-loader.mjs');
const { LOST_ANSWER, payloadOf } = await import('./retained-continuation-world.mjs');
const { createLoopbackTestTlsMaterial } = await import('./loopback-test-tls.mjs');
const { startAnchorFixture } = await import('./dacs-storage-anchor-wallet-fixture.mjs');
const { BOUND_PIN_VERSION, writingBoundary } = await import('./transport-boundary.mjs');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const { requestBoundary } = await import('./request-boundary.mjs');
const { kitEndpointProof } = await import('./kit-endpoint-proof.mjs');
const { COMPOSED_CONTEXT_AUTHORITY } = await import('./composed-recovery-hooks.mjs');
const client = await import('../../src/index.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../../src/dacs/protocol-purchases.mjs');
const { keepPolicyRecord } = await import('../../src/dacs/two-sided-vet.mjs');
/** The SettlementEvidence address of a job's delivery phase. */
export const { deliveryEvidenceAddress } = await import('../../src/dacs/purchase-protocol.mjs');
const { createDemosSr2Adapter: clientSr2Adapter, createInMemoryDemosSr2Journal: clientSr2Journal } = await import('../../src/dacs/demos-sr2-adapter.mjs');
const { createDevnetNativeCommitmentCapability } = await import('../../src/devnet-demo/commitment-consumer.mjs');
const { createDevnetDemoDeliveryCapability: clientDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { BARE_HASH_DOMAIN } = await import('../../src/dacs/transaction-signature-domain.mjs');
const { walletLane } = await import('../../src/wallet/wallet-lane.mjs');
const { signedGasAndFeesOs } = await import('../../src/wallet/signed-write-fees.mjs');
const transport = await import('../../src/wallet/devnet-native-transport.mjs');
const { contextHostFixture } = await import('../../../dacs-seller/test/helpers/host-context-client.mjs');
const { NOW, buyer, seller, testWallet } = await import('../../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { FIXTURE_ENDPOINT } = await import('../../../dacs-seller/test/helpers/wire-buyer.mjs');
const { fetchAsHost } = await import('../../../dacs-seller/test/helpers/listener-host.mjs');
const { anchorFixture, signSdkCreate } = await import('../../../dacs-seller/test/helpers/anchor-isolated-fixture.mjs');
const { hostAuthority, testWalletSession } = await import('../../../dacs-seller/test/helpers/kit-wallet-session.mjs');
const { integrityRoleOf, readOnlyRoleOf } = await import('../../../dacs-seller/test/helpers/agent-signing.mjs');
const kit = {
  ...await import('../../../dacs-seller/src/dacs/listing.mjs'),
  ...await import('../../../dacs-seller/src/dacs/purchase-protocol.mjs'),
  ...await import('../../../dacs-seller/src/dacs/wallet-transactions.mjs'),
  ...await import('../../../dacs-seller/src/dacs/dem-delivery-context-consumer.mjs'),
  ...await import('../../../dacs-seller/src/dacs/seller-transport-auth.mjs'),
  ...await import('../../../dacs-seller/src/dacs/seller-purchase-capacity.mjs'),
  ...await import('../../../dacs-seller/src/dacs/payment-evidence-wallet-journal.mjs'),
  ...await import('../../../dacs-seller/src/devnet-demo/buyer-access.mjs'),
  ...await import('../../../dacs-seller/src/devnet-demo/deliverable.mjs'),
  ...await import('../../../dacs-seller/src/devnet-demo/agreement-context.mjs'),
  sr2: await import('../../../dacs-seller/src/dacs/demos-sr2-adapter.mjs'),
  evidence: await import('../../../dacs-seller/src/dacs/native-payment-evidence-consumer.mjs'),
  delivery: await import('../../../dacs-seller/src/devnet-demo/native-delivery.mjs'),
  host: await import('../../../dacs-seller/src/host.mjs'),
};

const { KIT_TP1_VET_MODE } = await import('../../../dacs-seller/test/helpers/seller-vet-mode.mjs');
const { JOB2 } = await import('../../../dacs-seller/test/helpers/context-wire-world.mjs');

export { JOB2, TEST_CONNECTION, FIXTURE_ENDPOINT, kitEndpointProof };
export const PATHS = wire.DACS_SELLER_HTTP_PATHS;
/** The units one purchase allots: 17 per route, four routes, or five with commitment on signature. */
export const allotmentUnits = (commitOnSignature) => 17 * (commitOnSignature ? 5 : 4);
// The world's one chain identity, on the wire binding and on the chain the parties write to.
const WORLD_CHAIN_IDENTITY = wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const ACCOUNT_ID = 'TEST-buyer';
// The host's reservation units when none are set: its default record limit.
const HOST_DEFAULT_UNITS = 10_000;
const CHAIN_NETWORK = 'demos-devnet';
const OS_PER_DEM = 1_000_000_000n;
// The chain's fees in DEM, which every world signer stamps; the client's fee read is (1 + network + rpc) DEM.
const CHAIN_FEES = Object.freeze({ networkFee: 1, rpcFee: 0 });
// The fee members the chain requires in every signed transaction, and what they cost with gas.
const SIGNED_FEES = Object.freeze({ network_fee: String(BigInt(CHAIN_FEES.networkFee) * OS_PER_DEM), rpc_fee: String(BigInt(CHAIN_FEES.rpcFee) * OS_PER_DEM), additional_fee: '0', rpc_address: null });
const WRITE_COST_OS = signedGasAndFeesOs(SIGNED_FEES);
const TRANSPORT_AUTHORITY = 'TEST-owned-devnet-demo';
const PUBLICATION_AUTHORITY = 'TEST-RUN-composed-demo-001';
const CLIENT_AUTHORITY = 'TEST-RUN-composed';
const SELLER_DELIVERY_AUTHORITY = 'TEST-composed-delivery';
// The seller client sends once per call under this deadline; it only bounds the host's own work, which a loaded machine slows.
const SELLER_DEADLINE_MS = 60_000;
const DELEGATION_LIFETIME_MS = 1_800_000;
const SESSION_KEY_TAG = 99, OTHER_BUYER_TAG = 13;
const HANDOFF_SECRET = 'TEST-composed-recovery-'.repeat(2);
const APPROVAL_ORIGIN = 'https://portal.example.invalid';
const APPROVAL_PURPOSE = 'approve-purchase';
const CHALLENGE_TTL_MS = 300_000;
/** The seller's receipt fee ceilings, given to both parties, so the seller reserves price + 2 DEM and the client admits it. */
const WORLD_RECEIPT_FEE_CEILINGS = Object.freeze({ payFeeCeilingOs: '1000000000', anchorFeeCeilingOs: '1000000000' });
const BUYER_MANDATE_CAP_OS = '100000000000';
// Two unpaid purchases at once (A and B), and the default starts per hour.
const WORLD_PURCHASE_LIMITS = Object.freeze({ maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2, maxStartsPerHour: 5 });
const REPORT_TEXT = 'A report bought through the composed client and seller kit.';
const SELLER_ARTIFACT_KINDS = ['FinalityCommitmentRecord', 'CompositeVerificationRecord', 'Deliverable', 'SettlementEvidence'];
const CONTRIBUTION_SEPARATORS = [core.ARTIFACT_SEPARATORS.AgreementDocument, core.ARTIFACT_SEPARATORS.PayeeBoundAgreementDocument];
const HOOK_STATE = Symbol.for('TEST-composed-recovery');

const sha = (text) => createHash('sha256').update(text).digest('hex');
const envelope = (response) => ({ result: 200, response, require_reply: false, extra: null });
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const closeServer = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
const privateDirectory = (name) => realpathSync(mkdtempSync(join(tmpdir(), name)));
function ed25519Valid(address, message, signature) {
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(address.slice(2), 'hex').toString('base64url') }, format: 'jwk' });
    return verify(null, Buffer.from(message), key, Buffer.from(String(signature).replace(/^0x/, ''), 'hex'));
  } catch { return false; }
}
/** The SDK request headers `{ identity, timestamp, signature }` of `wallet` for one RPC at `timestamp`. */
const rpcAuth = (wallet, timestamp) => {
  const identity = `ed25519:${wallet.address}`;
  return { identity, timestamp: String(timestamp), signature: wallet.signBytes(Buffer.from(sha(`${identity}:${timestamp}`), 'utf8')).toString('hex') };
};

// ------------------------------------------------------------------------------------------------------------------ the chain

/**
 * A client of the running world chain with the plain root `url` and the https root `httpsUrl`, whose certificate is `cert`: requests to
 * both roots, and the client source over a fence owner that queues. The source's journal in `directory` is made, or opened when it is there.
 * `answered(body)` sees each request body the https root has answered, before the answer is used.
 */
function chainClient({ url, httpsUrl, cert }, { clock, directory, answered = () => {} }) {
  const plainFetch = (path, init) => fetch(`${url}${path}`, init);
  const tlsFetch = (target, options = {}) => new Promise((resolve, reject) => {
    const request = https.request(target, { method: options.method, headers: options.headers, ca: cert, signal: options.signal, agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => { answered(options.body); resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers })); });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(options.body);
  });
  const context = { network: CHAIN_NETWORK, endpoint: httpsUrl, transportAuthority: TRANSPORT_AUTHORITY, connectionId: 'TEST-demo-connection' };
  const owner = queuingFenceOwner(context), journalPath = join(directory, 'source-journal.sqlite');
  const journal = openDurableWalletJournal({ path: journalPath, mode: existsSync(journalPath) ? 'open' : 'create' });
  const capability = transport.createDevnetDemoTransport({
    expected: { network: CHAIN_NETWORK, chainIdentity: WORLD_CHAIN_IDENTITY, pinVersion: BOUND_PIN_VERSION, endpoint: httpsUrl, transportAuthority: TRANSPORT_AUTHORITY },
    transportOwner: owner, journal, boundary: writingBoundary({ owner, journal }), fetchImpl: tlsFetch, now: clock,
    settlementPublication: { policy: transport.DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: PUBLICATION_AUTHORITY },
    deliveryPublication: { policy: transport.DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3, authority: PUBLICATION_AUTHORITY },
    demoArtifactPublication: { policy: transport.DEVNET_DEMO_ARTIFACT_POLICY, artifactKinds: [...transport.DEVNET_DEMO_ARTIFACT_TYPES, 'SettlementEvidence'], authority: PUBLICATION_AUTHORITY } });
  const post = async (body, headers) => (await plainFetch('/', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json();
  /**
   * Sends one signed transaction to the chain as a wallet does: confirm, then broadcast the confirmation, each with the request
   * headers `headers()` gives. Returns the broadcast answer.
   */
  const submit = async (signed, headers = () => ({})) => {
    const confirmed = await post({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, headers());
    return post({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, headers());
  };
  return {
    url, httpsUrl, cert, fetchImpl: plainFetch, tlsFetch, capability, submit,
    included: async (hash) => (await post({ method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash } }] })).response.state === 'included',
    async close() { await capability.close(); journal.close(); },
  };
}

/**
 * The world's chain: the SR-2 wire fixture behind a plain root that also accepts native transfers, answers inclusion, transaction and
 * block reads under the one world identity, and reports the inactive signature domain; an https root in front of it with the
 * simulation markers removed, which is the client source's one endpoint; and a client of both.
 */
async function startWorldChain({ clock, directory }) {
  let executions = 0;
  const fixture = await startAnchorFixture({ postFork: true, ...CHAIN_FEES });
  fixture.faults.chainIdentity = WORLD_CHAIN_IDENTITY;
  const transfers = [], confirmedTransfers = new Map(), inclusions = new Map(), blocks = new Map();
  const accepted = () => [...fixture.record.accepted, ...transfers];
  // Inclusion numbers follow acceptance order across CREATEs and native transfers.
  const include = (tx) => {
    if (!inclusions.has(tx.hash)) {
      const number = blocks.size + 1;
      blocks.set(number, { number, status: 'confirmed', hash: sha(`TEST-composed-block:${number}`),
        content: { timestamp: Math.ceil(Number(tx.content.timestamp) / 1000), ordered_transactions: [tx.hash] },
        validation_data: { simulated: true, chainIdentity: WORLD_CHAIN_IDENTITY, fixtureValidator: 'no-real-consensus' } });
      inclusions.set(tx.hash, number);
    }
    return inclusions.get(tx.hash);
  };
  const sync = () => { for (const tx of fixture.record.accepted) include(tx); };
  const numberFor = (hash) => { sync(); return inclusions.get(hash); };
  const fixtureCall = async (body) => (await fetch(fixture.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  const nonceOf = async (address) => (await fixtureCall({ method: 'nodeCall', params: [{ message: 'getAddressNonce', data: { address } }] })).response;
  const feeOs = (dem) => String(BigInt(dem) * OS_PER_DEM);
  async function transferProblem(tx) {
    const c = tx?.content;
    if (!c || sha(JSON.stringify(c)) !== tx.hash || tx.signature?.type !== 'ed25519' || !ed25519Valid(c.from, tx.hash, tx.signature.data) || c.from !== c.from_ed25519_address) return 'signed-hash-or-writer';
    if (c.nonce !== await nonceOf(c.from) + 1) return 'next-shared-nonce';
    const amount = c.data?.[1]?.args?.[1], edits = c.gcr_edits;
    if (c.type !== 'native' || c.data?.[0] !== 'native' || c.data[1].nativeOperation !== 'send' || c.data[1].args.length !== 2 || c.data[1].args[0] !== c.to
      || typeof amount !== 'string' || !/^[1-9][0-9]*$/.test(amount) || c.amount !== amount) return 'native-send-tuple';
    const expected = [['balance', 'remove', c.from, amount], ['balance', 'add', c.to, amount], ['balance', 'remove', c.from, feeOs(1)], ['nonce', 'add', c.from, 1]];
    if (!Array.isArray(edits) || edits.length !== 4 || edits.some((e, i) => e.type !== expected[i][0] || e.operation !== expected[i][1] || e.account !== expected[i][2] || e.amount !== expected[i][3] || e.isRollback !== false)
      || c.transaction_fee.network_fee !== feeOs(CHAIN_FEES.networkFee) || c.transaction_fee.rpc_fee !== feeOs(CHAIN_FEES.rpcFee) || c.transaction_fee.additional_fee !== '0' || c.transaction_fee.rpc_address !== null) return 'exact-debit-and-fees';
    return null;
  }
  async function nativeExecute(call, headers) {
    const tx = call.extra === 'confirmTx' ? call.data : call.data?.response?.data?.transaction;
    const key = /^ed25519:(0x[0-9a-f]{64})$/.exec(headers.identity ?? '')?.[1];
    const authenticated = Boolean(key && ed25519Valid(key, sha(`${headers.identity}:${headers.timestamp}`), headers.signature ?? ''));
    let problem = authenticated ? await transferProblem(tx) : 'SDK-request-auth';
    if (call.extra === 'confirmTx') {
      if (!problem) confirmedTransfers.set(tx.hash, structuredClone(tx));
      return envelope({ data: { valid: !problem, message: problem ?? 'SIMULATED native validation', gas_operation: null, transaction: tx }, signature: { type: 'ed25519', data: '' }, rpc_public_key: '' });
    }
    if (JSON.stringify(confirmedTransfers.get(tx.hash)) !== JSON.stringify(tx)) problem ??= 'not-the-confirmed-signed-transaction';
    if (problem) return { result: 400, response: problem };
    fixture.setNonce(tx.content.from, tx.content.nonce);
    sync();
    transfers.push(structuredClone(tx));
    include(tx);
    return envelope({ txHash: tx.hash, message: 'SIMULATED native accepted' });
  }
  const storageProgram = (tx) => ({ success: true, storageAddress: tx.content.to, owner: tx.content.from, programName: tx.content.data[1].programName,
    data: structuredClone(tx.content.data[1].data), metadata: structuredClone(tx.content.data[1].metadata), createdByTx: tx.hash, interactionTxs: [tx.hash] });
  function transactionRead(hash) {
    const found = accepted().find((tx) => tx.hash === hash);
    if (!found) return { result: 400, response: 'error', require_reply: false, extra: null };
    if (found.content.type === 'native') return envelope(nodeTransactionAnswer(found, { blockNumber: numberFor(hash) }));
    const tx = structuredClone(found);
    tx.status = 'confirmed'; tx.blockNumber = numberFor(hash);
    for (const k of ['amount', 'nonce', 'timestamp']) tx.content[k] = String(tx.content[k]);
    for (const k of ['network_fee', 'rpc_fee', 'additional_fee']) tx.content.transaction_fee[k] = String(tx.content.transaction_fee[k]);
    for (const e of tx.content.gcr_edits ?? []) { if (e.type !== 'nonce' && Object.hasOwn(e, 'amount')) e.amount = String(e.amount); if (e.txhash === '') e.txhash = tx.hash; }
    return envelope(tx);
  }
  async function nodeCall(call, body) {
    switch (call.message) {
      case 'getTransactionStatus': {
        const number = accepted().some((tx) => tx.hash === call.data.hash) ? numberFor(call.data.hash) : undefined;
        return envelope(number === undefined ? { state: 'not-found' } : { state: 'included', blockNumber: number });
      }
      case 'getTxByHash': return transactionRead(call.data.hash);
      case 'getBlockByNumber': {
        const number = Number(call.data.blockNumber);
        if (number === 0) return envelope({ number: 0, status: 'confirmed', hash: WORLD_CHAIN_IDENTITY });
        sync();
        return envelope(structuredClone(blocks.get(number) ?? { number, status: 'confirmed', hash: sha(`TEST-composed-block:${number}`),
          content: { timestamp: Math.ceil(clock() / 1000), ordered_transactions: [] }, validation_data: { simulated: true, chainIdentity: WORLD_CHAIN_IDENTITY, fixtureValidator: 'no-real-consensus' } }));
      }
      case 'searchStoragePrograms': {
        const rows = fixture.record.accepted.map(storageProgram).filter((p) => p.programName === call.data.query).map((p) => ({ storageAddress: p.storageAddress, programName: p.programName }));
        return envelope(rows.slice(call.data.options.offset, call.data.options.offset + call.data.options.limit));
      }
      case 'getNetworkInfo': {
        const answer = await fixtureCall(body);
        answer.response.forks.signatureDomain = { activated: false, activationHeight: null };
        answer.response.chainId = 1;
        return answer;
      }
      default: return fixtureCall(body);
    }
  }
  const plain = http.createServer(async (req, res) => {
    const send = (body) => { res.writeHead(200, { 'content-type': 'application/json', connection: 'close', 'x-dacs-simulation': 'fixture' }); res.end(JSON.stringify(body)); };
    try {
      let text = '';
      for await (const chunk of req) text += chunk;
      if (req.method === 'GET') {
        const tx = fixture.record.accepted.find((x) => `/storage-program/${x.content.to}` === req.url);
        return send(tx ? storageProgram(tx) : { success: false });
      }
      const body = JSON.parse(text), call = body.params?.[0];
      if (body.method === 'execute') executions++;
      if (body.method === 'execute' && (call.extra === 'confirmTx' ? call.data : call.data?.response?.data?.transaction)?.content?.type === 'native') return send(await nativeExecute(call, req.headers));
      if (body.method === 'nodeCall') return send(await nodeCall(call, body));
      return send(await fixtureCall(body));
    } catch (error) { res.writeHead(500, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify({ error: String(error.message).slice(0, 200) })); }
  });
  const url = `http://127.0.0.1:${await listen(plain)}`;
  const { key, cert } = createLoopbackTestTlsMaterial();
  // The https root forwards to the plain root and drops the simulation markers, as a source endpoint must never see them.
  const tls = https.createServer({ key, cert }, async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const forwarded = ['identity', 'timestamp', 'signature'].filter((name) => req.headers[name] !== undefined).map((name) => [name, req.headers[name]]);
    const upstream = await fetch(`${url}${req.url}`, { method: req.method, headers: { 'content-type': 'application/json', ...Object.fromEntries(forwarded) }, ...(text ? { body: text } : {}) });
    const data = await upstream.json();
    if (JSON.parse(text || '{}')?.params?.[0]?.message === 'getNetworkInfo') { delete data.response.simulated; delete data.response.chainIdentity; }
    res.writeHead(upstream.status, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify(data));
  });
  const chain = chainClient({ url, httpsUrl: `https://127.0.0.1:${await listen(tls)}/`, cert }, { clock, directory });
  const networkInfo = async () => (await nodeCall({ message: 'getNetworkInfo' }, { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] })).response;
  return {
    ...chain, nonceOf, networkInfo,
    executions: () => executions,
    included: (hash) => accepted().some((tx) => tx.hash === hash),
    /** The native transfers accepted from `from` to `to`. */
    transfers: (from, to) => transfers.filter((tx) => tx.content.from === from && tx.content.to === to).map((tx) => structuredClone(tx)),
    /** The CREATEs accepted from `writer` (a wallet), of `artifactKind` and at `logicalAddress` when given. */
    creates: ({ writer, artifactKind, logicalAddress } = {}) => fixture.record.accepted.filter((tx) => (!writer || tx.content.from === writer.address)
      && (!artifactKind || tx.content.data[1].metadata.artifactKind === artifactKind) && (!logicalAddress || tx.content.data[1].metadata.logicalAddress === logicalAddress)).map((tx) => structuredClone(tx)),
    async close() { await chain.close(); await closeServer(tls); await closeServer(plain); await fixture.close(); },
  };
}

/** A connection owner whose fence is handed to callers in arrival order; it never refuses one as busy. */
function queuingFenceOwner(context) {
  let tail = Promise.resolve();
  return {
    getContext: () => ({ ...context }),
    async acquireConnectionFence() {
      const previous = tail;
      let release;
      tail = new Promise((resolve) => { release = resolve; });
      await previous;
      let live = true;
      return { context: { ...context }, release() { if (live) { live = false; release(); } } };
    },
  };
}

// ------------------------------------------------------------------------------------------------------------- the buyer's wallet

/**
 * The buyer's test wallet over `world.buyer`: the wallet factory the client's Agreement bridge takes (it signs the Agreement CREATE and
 * sends it through the client source, and refuses one without a fee limit or above it before signing), the commitment-on-signature hook, and `payTransfer`, which signs and sends the handoff's transfer.
 */
function buyerWallet(world) {
  const { chain } = world;
  let stamp = 0;
  const signedFor = new Map(), waiters = new Map();
  const auth = () => rpcAuth(world.buyer, world.clock() + (stamp += 1));
  const lane = walletLane({ network: CHAIN_NETWORK, chainIdentity: WORLD_CHAIN_IDENTITY, address: world.buyer.address });
  const refused = (code) => ({ success: false, error: { code } });
  // Sends the signed CREATE through the source's lease, so the source journals its intent and lane, as a packaged wallet does.
  async function sendThroughSource(signed) {
    const address = world.buyer.address, source = chain.capability;
    const { binding } = await source.binding({ phase: 'bind', address });
    const lease = await source.binding({ phase: 'signature', address, binding });
    try {
      const confirmation = await source.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, auth());
      await source.binding({ phase: 'broadcast', address, leaseId: lease.leaseId, hash: signed.hash });
      await source.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, auth());
    } finally { await source.binding({ phase: 'release', address, leaseId: lease.leaseId }); }
  }
  // In signature mode the one commitments/signature request the client started for this CREATE settles before the wallet answers.
  async function settleSignatureCommitment(hash) {
    if (!world.commitOnSignature) return;
    const started = world.signatureCommitments.get(hash);
    if (!started) throw new Error('TEST commitments/signature was not started');
    world.signatureCommitments.delete(hash);
    await started.catch(() => {});
  }
  const factory = ({ anchorJournal }) => ({
    enforcesFeeCeiling: true,
    getPublicAccount: () => ({ address: world.buyer.address }),
    getWriteProfile: () => ({ profile: transport.DEVNET_AGREEMENT_PROFILE, network: CHAIN_NETWORK, transactionKinds: [transport.DEVNET_AGREEMENT_KIND] }),
    async request({ method, params: [approved] = [] }, { feeCeilingOs } = {}) {
      if (method !== 'sendTransaction' || approved?.kind !== transport.DEVNET_AGREEMENT_KIND || approved.owner !== world.buyer.claim) return refused('TEST-request-refused');
      if (typeof feeCeilingOs !== 'string' || WRITE_COST_OS > BigInt(feeCeilingOs)) return refused('write-fee-cap');
      const signed = await signSdkCreate(approved.transaction, { postFork: true, writer: world.buyer });
      world.counts.buyerAgreementSignatures++;
      const record = { lane, stage: 'broadcast-started', approved, signatureDomain: BARE_HASH_DOMAIN, hash: signed.hash, nonce: signed.content.nonce, signedTransaction: signed };
      await anchorJournal.put(lane, record);
      if (world.commitOnSignature) {
        signedFor.set(approved.jobId, signed);
        const notify = waiters.get(approved.jobId);
        waiters.delete(approved.jobId);
        notify?.(structuredClone(signed));
      }
      let answer;
      try {
        await sendThroughSource(signed);
        answer = await chain.included(signed.hash) ? { success: true, data: { hash: signed.hash } } : refused('TEST-chain-refused');
      } catch { answer = refused('outcome_unknown'); }
      if (answer.success) await anchorJournal.put(lane, { ...record, stage: 'broadcast-accepted' });
      await settleSignatureCommitment(signed.hash);
      return answer;
    },
  });
  // Calls `notify` once with an ordinary purchase's signed Agreement CREATE, as soon as the wallet signed and kept it. A two-sided one
  // gets it from the source.
  const onCreateAuthorized = (operationId, notify) => {
    const jobId = world.ops().get(ACCOUNT_ID, operationId).terms.protocol.jobId;
    const signed = signedFor.get(jobId);
    if (signed) return notify(structuredClone(signed));
    waiters.set(jobId, (created) => { waiters.delete(jobId); notify(structuredClone(created)); });
  };
  /** Signs the saved handoff transfer of `operationId` with the chain's post-fork fields and sends it; returns its hash. */
  async function payTransfer(operationId) {
    const { payload } = world.coordinates().get(operationId);
    const content = walletPaymentContent(payload.content, CHAIN_FEES);
    const hash = sha(JSON.stringify(content));
    world.counts.buyerTransferSignatures++;
    const signed = { content, hash, signature: { type: 'ed25519', data: `0x${world.buyer.signBytes(Buffer.from(hash)).toString('hex')}` } };
    const answer = await chain.submit(signed, auth);
    if (answer.result !== 200) throw new Error(`TEST the transfer was refused: ${JSON.stringify(answer)}`);
    return hash;
  }
  return { factory, onCreateAuthorized, payTransfer, lane };
}

// ------------------------------------------------------------------------------------------------------------------ the seller

/** The seller signer, counting its SettlementEvidence signatures and its Agreement contributions by Agreement hash. */
function countingSigner(world, base) {
  const signer = { claim: base.claim, sign(bytes) {
    world.counts.sellerSignatures++;
    const text = Buffer.from(bytes).toString('utf8');
    if (text.startsWith(core.ARTIFACT_SEPARATORS.SettlementEvidence)) world.counts.sellerEvidenceSignatures++;
    const separator = CONTRIBUTION_SEPARATORS.find((prefix) => text.startsWith(prefix));
    if (separator) {
      const hash = text.slice(separator.length);
      world.counts.sellerContributionSignatures.set(hash, (world.counts.sellerContributionSignatures.get(hash) ?? 0) + 1);
    }
    return base.sign(bytes);
  } };
  signer.integritySigner = integrityRoleOf(signer);
  const ordinaryAnswer = readOnlyRoleOf(signer);
  signer.readOnlyAnswerSigner = (request) => request.purpose === 'session-answer'
    ? Object.freeze({ claim: signer.claim, sign: (bytes) => signer.sign(bytes) }) : ordinaryAnswer(request);
  return signer;
}

/** The seller's native artifact anchor, writing its CREATEs to the world's chain and reading them back through the client source. */
async function sellerArtifactAnchor(world) {
  const { chain } = world;
  const anchors = await anchorFixture({ writer: { claim: seller.claim, sign: seller.signBytes }, now: world.clock, artifactKinds: SELLER_ARTIFACT_KINDS,
    signRpc: async () => 'TEST rpc authentication', pins: { network: CHAIN_NETWORK, chainIdentity: WORLD_CHAIN_IDENTITY } });
  anchors.source.transportBinding = chain.capability.transportBinding;
  anchors.source.readRpc = async (_path, body) => envelope(body.params[0].message === 'getNetworkInfo' ? await chain.networkInfo() : await chain.nonceOf(seller.address));
  anchors.source.binding = async ({ hash }) => ({ disposition: chain.included(hash) ? 'included' : 'absent' });
  anchors.source.observeBinding = async () => anchors.source.transportBinding;
  anchors.source.recoverStorageWrite = async ({ signedTransaction, signRpc }) => { await signRpc(); await chain.submit(signedTransaction); };
  anchors.controls.reader = clientSr2Adapter({ rpcUrl: chain.httpsUrl, sourceCapability: chain.capability, fetchImpl: chain.tlsFetch, now: world.clock, journal: clientSr2Journal() });
  anchors.controls.request = async ({ transaction: unsigned }) => {
    const signed = await signSdkCreate(unsigned, { postFork: true, writer: seller });
    await anchors.sourceJournal.put(`source/${signed.hash}`, { stage: 'observed', hash: signed.hash, signedTransaction: signed });
    const answer = await chain.submit(signed);
    if (answer.result !== 200) return { success: false, error: { code: 'TEST-chain-refused', message: JSON.stringify(answer.response).slice(0, 200) } };
    return { success: true, data: { hash: signed.hash, writeProof: { disposition: 'included' } } };
  };
  return anchors.open();
}

/** The seller's payment-evidence wallet journal: it builds, signs and sends its evidence and Deliverable CREATEs on the world's chain. */
function sellerWalletJournal(world, directory) {
  const { chain } = world;
  return kit.createPaymentEvidenceWalletJournal({ path: join(directory, 'seller-wallet.sqlite'),
    async signCreate({ logicalAddress, artifact, artifactKind, receiptContentHash, deliveryBinding }) {
      const from = seller.address, programName = core.logicalToStorageProgramName(logicalAddress), nonce = await chain.nonceOf(from) + 1;
      const storageAddress = kit.deriveStorageAddress(from, programName, nonce, '');
      const transaction = kit.buildStorageProgramCreatePayload({ from, storageAddress, programName, logicalAddress, signedListing: artifact, nonce, timestamp: world.clock() });
      transaction.content.from_ed25519_address = from;
      transaction.content.network = CHAIN_NETWORK;
      transaction.content.chainIdentity = WORLD_CHAIN_IDENTITY;
      transaction.content.data[1].metadata = { logicalAddress, artifactKind, contentHash: receiptContentHash, envelopeHash: core.sha256Hex(core.canonicalize(artifact)),
        networkBinding: structuredClone(chain.capability.transportBinding), ...(deliveryBinding === undefined ? {} : { deliveryBinding }) };
      const { hash, content, signature } = await signSdkCreate(transaction, { postFork: true, writer: seller });
      return { signedTransaction: JSON.stringify({ hash, content, signature }), txHash: hash, nonce };
    },
    readAccountNonce: async () => ({ nonce: await chain.nonceOf(seller.address), blockHeight: 0 }),
    readTransactionState: async ({ txHash }) => ({ state: chain.included(txHash) ? 'applied' : 'absent', checkedThroughBlock: 0 }),
    broadcast: async ({ signedTransaction }) => { await chain.submit(JSON.parse(signedTransaction)); },
    readNetworkInfo: chain.networkInfo });
}

/**
 * The seller's DEM delivery context: one Agreement input per job, made from the buyer's context request with both Vet records the
 * fixture admission signs, kept in `world.contextInputs`. `overrides` replace only the callbacks they name.
 */
function sellerContext(world, f, overrides = {}) {
  const listing = f.config.listing, answers = world.contextAnswers;
  const inputFor = async (body) => {
    const { jobId, generatedAt } = body.scope;
    if (!world.contextInputs.has(jobId)) {
      const base = kit.agreementInput({ jobId, listing, buyerBundle: body.buyerIdentityBundle, generatedAt });
      const buyerRef = await f.admission.vetRecord(jobId, buyer.claim, body.buyerIdentityBundle, { requirement: listing.buyerRequirement });
      const sellerRef = await f.admission.vetRecord(jobId, seller.claim, listing.seller.identity, { requirement: kit.SELLER_REQUIREMENT, verifier: { claim: seller.claim, sign: seller.signBytes } });
      world.contextInputs.set(jobId, { ...base, buyer: { ...base.buyer, vetRecordRef: buyerRef }, seller: { identityBundle: listing.seller.identity, vetRecordRef: sellerRef } });
    }
    return structuredClone(world.contextInputs.get(jobId));
  };
  return kit.createDemDeliveryContext({ authority: COMPOSED_CONTEXT_AUTHORITY, vetMode: KIT_TP1_VET_MODE,
    async resolveBuyer(body) {
      const answer = { disposition: 'present', value: { scope: structuredClone(body.scope), input: await inputFor(body) } };
      answers.set(body.scope.jobId, answer);
      return structuredClone(answer);
    },
    recoverBuyer: async (body) => structuredClone(answers.get(body.scope.jobId) ?? null),
    async resolveSeller({ jobId }) {
      const input = world.contextInputs.get(jobId);
      if (!input) return { disposition: 'indeterminate', reason: 'TEST no context for this job' };
      const invocation = (party, claim) => ({ vetRecordRef: input[party].vetRecordRef, evaluatedParty: claim, requirement: structuredClone(party === 'buyer' ? listing.buyerRequirement : kit.SELLER_REQUIREMENT),
        verifier: seller.claim, freshness: [], dealSpecific: [] });
      return { disposition: 'present', value: { input: structuredClone(input), vetRequirements: [invocation('buyer', buyer.claim), invocation('seller', seller.claim)] } };
    },
    resumableBuyer: async () => null, bindRetainedScope: () => ({ sellerBundlePresentedBy: seller.claim }), ...overrides });
}

/** The seller's report producer, its text padded so the report is exactly the Listing's expected size. */
function sizedReportProducer(listing) {
  const producerOf = (text) => kit.createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => text });
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: core.contentHash(listing) };
  const sample = producerOf(REPORT_TEXT)({ agreement: { jobId: '0'.repeat(26), listingRef: pin }, listing, settlementId: `demos:${'0'.repeat(64)}` });
  const short = listing.offering.deliverable.expectedSizeBytes - Buffer.byteLength(core.canonicalize(sample));
  return producerOf(REPORT_TEXT.padEnd(REPORT_TEXT.length + short, '.'));
}

/** Every host member the purchase reaches, over the world's chain; the fixture's stand-ins are all replaced. */
function sellerMembers(world, f, { artifactAnchor, wallet, signer }) {
  const { chain } = world;
  const listing = f.config.listing;
  const liveReader = { rpcUrl: chain.httpsUrl, sourceCapability: chain.capability, binding: world.admission.binding, observeIdentity: async () => WORLD_CHAIN_IDENTITY, fetchImpl: chain.tlsFetch, now: world.clock };
  const agreementReader = kit.sr2.createDemosSr2Adapter({ ...liveReader, journal: kit.sr2.createInMemoryDemosSr2Journal() });
  const agreementSource = 'TEST-composed/agreement';
  const readAgreement = async ({ logicalAddress, writer, signedProjection }) => {
    const read = await agreementReader.read(logicalAddress, { expectedWriter: writer, expectedArtifactKind: 'Agreement', ...(signedProjection ? { signedProjection } : {}) });
    if (read.status !== 'present') return { disposition: read.status === 'absent' ? 'absent' : 'indeterminate', reason: read.reason ?? read.code ?? 'TEST not read back' };
    return { disposition: 'present', artifact: read.artifact, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: read.receipt.contentHash },
      native: { source: agreementSource, evidenceMode: read.evidenceMode ?? 'explicit-pinned-transport-single-node', nativeAddress: read.receipt.nativeAddress, txRef: { kind: 'demos', txHash: read.receipt.transactionRef.value, blockNumber: Number(read.receipt.blockRef.height) } } };
  };
  const produce = sizedReportProducer(listing);
  const schemaUrl = listing.offering.deliverable.schemaUrl;
  return {
    signer, now: world.clock, ...hostAuthority([buyer.claim, world.otherBuyer.claim]), artifactAnchor,
    ...(world.testBalance ? { walletSession: testWalletSession({ testBalance: world.testBalance }).walletSession } : {}),
    ...(world.journalRoom ? { walletSession: testWalletSession({ finalize: async (input) => ({ input, journalRoom: world.journalRoom(), readBalance: async (address) => ({ address, balanceOs: '1000000000000' }), close: async () => {} }) }).walletSession } : {}),
    agreementAnchor: { source: agreementSource, readAgreement },
    readCommitmentReceipt: Object.assign(async (commitment) => artifactAnchor.verifyReceipt({ logicalAddress: commitment.anchorReceipt.logicalAddress, artifact: commitment.record,
      artifactKind: 'FinalityCommitmentRecord', receipt: commitment.anchorReceipt,
      signedProjection: await artifactAnchor.retainedSignedCreate({ logicalAddress: commitment.anchorReceipt.logicalAddress, artifactKind: 'FinalityCommitmentRecord' }) }),
    { chainIdentity: WORLD_CHAIN_IDENTITY }),
    reconcilePaymentEvidence: wallet.reconcilePaymentEvidence,
    nativePaymentEvidence: kit.evidence.createNativePaymentEvidenceConsumer({ ...liveReader, anchorEvidence: wallet.anchorEvidence }),
    nativeDemDelivery: kit.delivery.createDevnetDemoDeliveryCapability({ authority: SELLER_DELIVERY_AUTHORITY, anchor: { ...artifactAnchor, authority: SELLER_DELIVERY_AUTHORITY }, deliveryEvidenceEnabled: true }),
    deliverableProducer: produce,
    deliverySchemaVerifier: { schemaUrl, verify: async ({ schemaUrl: url, cleartextPayload }) => ({ disposition: url === schemaUrl && kit.isDevnetPurchasedReport(cleartextPayload, { producer: seller.claim }) ? 'valid' : 'invalid' }) },
    buyerAccess: kit.createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: (jobId) => (world.jobs.has(jobId) ? buyer.address : null) }),
    publishSignedCreates: true, deliveryEvidenceEnabled: true, receiptFeeCeilings: WORLD_RECEIPT_FEE_CEILINGS,
  };
}

// ------------------------------------------------------------------------------------------------------------------ the world

/** What the parties of a world share, without a chain or a party yet: the clock, the wire binding, the counts and the module hooks. */
async function bareWorld(t, { commitOnSignature, journalRoom = null, testBalance }) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  if (commitOnSignature) withCommitmentOnSignature(t);
  // The purchase service also reads the wall clock for approval expiry, so the wall clock is the world's clock too.
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  let time = NOW;
  const hooks = { proofReads: [], kinds: [], stateHandlerCalls: [], cut: null, cutOperations: [],
    // The refusal a purchase shows has no reason in it, so a red run would not say why the read failed.
    agreementReadFailed: ({ name, ms, result }) => t.diagnostic(`${name} did not verify after ${ms} ms: ${JSON.stringify(result).slice(0, 600)}`) };
  const world = {
    commitOnSignature, journalRoom, testBalance, buyer, otherBuyer: testWallet(OTHER_BUYER_TAG), jobs: new Set(), finished: new Set(), contextInputs: new Map(), contextAnswers: new Map(),
    proofReads: hooks.proofReads, signatureCommitments: new Map(), kinds: hooks.kinds, stateHandlerCalls: hooks.stateHandlerCalls,
    counts: { sellerSignatures: 0, buyerAgreementSignatures: 0, buyerTransferSignatures: 0, sellerEvidenceSignatures: 0, challengesIssued: 0, sellerContributionSignatures: new Map() },
    clock: () => time, advance: (ms) => { time += ms; t.mock.timers.tick(ms); },
  };
  globalThis[HOOK_STATE] = Object.assign(hooks, { wrapCoordinator: (factory) => (options) => cutCoordinator(hooks, factory(options)) });
  t.after(() => { delete globalThis[HOOK_STATE]; });
  const binding = await wire.bindTp1Profile({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local: { ...TEST_CONNECTION }, readAuthority: authorityReader() });
  world.admission = { binding, currentLocal: () => ({ ...TEST_CONNECTION }) };
  return { world, hooks };
}

/**
 * Builds the composed world for test `t`, with commitment on signature on both sides or neither. See the members below; every
 * process restart is in process, over the same files, and every file and server is closed and removed when `t` ends.
 * `journalRoom()`, when given, answers the wallet journals' room the seller's session has from its next start.
 */
// `policy` (two-sided worlds): the policy record of the buyer's check. The product approves none, so the test approves it for its own process.
export async function composedWorld(t, { twoSided = false, policy, commitOnSignature, journalRoom, testBalance, statusConnector }) {
  const { world, hooks } = await bareWorld(t, { commitOnSignature, journalRoom, testBalance });
  const directory = privateDirectory('TEST-composed-recovery-'), { advance } = world;
  const f = await contextHostFixture(t, { startHost: (options) => kit.host.startSellerHost({ ...options, delegatedSessions: { encryptionKey: new Uint8Array(32).fill(0x5a) } }) });
  world.advance = (ms) => { f.advance(ms); advance(ms); };
  world.chain = await startWorldChain({ clock: world.clock, directory });
  const closers = [() => world.chain.close()];
  t.after(async () => { for (const close of closers.reverse()) await close(); rmSync(directory, { recursive: true, force: true }); });

  // The seller: the kit host over the fixture's data directory, restarted in process.
  const signer = countingSigner(world, f.config.signer);
  const artifactAnchor = await sellerArtifactAnchor(world);
  const wallet = sellerWalletJournal(world, directory);
  closers.push(() => wallet.close());
  let units = null, contextChanges = {}, host = null;
  const startHost = async () => {
    // Only the delivered-order test supplies a finalised session. Otherwise the host reads its own admission and retained work.
    const contextSessionState = world.finished.size === 0 ? null : ({ jobId }) => (world.finished.has(jobId) ? 'finalised' : null);
    host = await f.start({ ...sellerMembers(world, f, { artifactAnchor, wallet, signer }), demDeliveryContext: sellerContext(world, f, contextChanges),
      contextSessionState, ...(units === null ? {} : { maxReservationUnits: units }) });
    return host;
  };
  await startHost();
  /**
   * Closes the seller host and starts it again over the same directory; `context` replaces the DEM context callbacks it names. A cut
   * that reserved its journal attempt loses that attempt with the process: its file is removed while the host is down.
   */
  world.restartSeller = async ({ context } = {}) => {
    await host.close();
    for (const operationId of hooks.cutOperations.splice(0)) rmSync(join(f.dataDirectory, 'wire-journal', `o-${operationId}-0`), { force: true });
    if (context !== undefined) contextChanges = context;
    return startHost();
  };
  /** Sets the host's reservation limit and restarts it. */
  world.setUnits = async (n) => { units = n; return world.restartSeller(); };
  /** The host's purchase capacity, `{ report, admissions, reservations, results, retirements, releasedJobs, contextRecords }`, read with the host closed; it is started again after. */
  world.sellerCapacity = async () => {
    await host.close();
    try { return readCapacity({ dataDirectory: f.dataDirectory, now: world.clock, maxRecords: units ?? HOST_DEFAULT_UNITS, commitOnSignature }); }
    finally { await startHost(); }
  };
  world.journalFiles = () => readdirSync(join(f.dataDirectory, 'wire-journal'));
  /** Arms a reservation cut (`'accounting'` or `'nonce'`) for the next proposals request the host reserves. */
  world.cut = (kind) => { hooks.cut = kind; };
  /** What a buyer in a process of its own needs to reach this world's chain and seller, as plain data for `buyerWorld`. */
  world.remote = () => ({ chain: { url: world.chain.url, httpsUrl: world.chain.httpsUrl, cert: world.chain.cert }, sellerUrl: host.url, listing: f.config.listing, listingPin: host.listingPin });
  await addBuyer(t, world, { hooks, closers, directory, listing: f.config.listing, listingPin: host.listingPin, sellerUrl: () => host.url, statusConnector, twoSided, policy });
  return world;
}

/**
 * The buyer alone, buying from the chain and seller of a composed world in another process, whose `remote()` is `remote`. Its files are
 * made in `directory`, or opened when they are there, so a second process goes on where a first one stopped; they stay when `t` ends.
 * `answered` is `chainClient`'s.
 */
export async function buyerWorld(t, { remote, directory, commitOnSignature, answered }) {
  const { world, hooks } = await bareWorld(t, { commitOnSignature }), { listing, listingPin } = remote;
  world.chain = chainClient(remote.chain, { clock: world.clock, directory, answered });
  const closers = [() => world.chain.close()];
  t.after(async () => { for (const close of closers.reverse()) await close(); });
  await addBuyer(t, world, { hooks, closers, directory, listing, listingPin, sellerUrl: () => remote.sellerUrl, requestJournal: directory });
  return world;
}

/** Adds the buyer to `world`, over its files in `directory`, buying `listing` from the host at `sellerUrl()`. */
async function addBuyer(t, world, { hooks, closers, directory, listing, listingPin, sellerUrl, statusConnector, requestJournal, twoSided = false, policy }) {
  const { commitOnSignature, admission: { binding } } = world;
  // Every seller request the client sends reaches the host; `lose(path, { times })` discards the host's answer, unsigned 503 instead.
  const requests = [], losses = new Map();
  const hostFetch = fetchAsHost({ authority: new URL(listing.seller.publicEndpoint).host });
  const toHost = (url, init) => hostFetch(url.replace(FIXTURE_ENDPOINT, sellerUrl()), init);
  const fetchImpl = async (url, init = {}) => {
    const wirePath = new URL(url).pathname, command = wirePath === wire.DACS_SELLER_SESSION_PATHS.commands ? JSON.parse(init.body) : null;
    const path = command?.body.route ?? wirePath, entry = { path, init, payload: init.headers?.[wire.DACS_SELLER_HTTP_HEADER] ? payloadOf(init) : null, body: init.body, status: null, lost: false };
    requests.push(entry);
    const response = await toHost(url, init);
    entry.status = response.status;
    const derived = response.headers.get('x-dacs-derived-request');
    if (derived) entry.envelope = JSON.parse(Buffer.from(derived, 'base64url').toString('utf8')).envelope;
    const left = losses.get(path) ?? 0;
    if (left > 0) { losses.set(path, left - 1); entry.lost = true; entry.text = await response.text(); return LOST_ANSWER(); }
    entry.text = await response.clone().text();
    return response;
  };
  const sellerAccess = statusConnector ? {
    async send(request) {
      if (request.path === '/status') return statusConnector(request);
      const { connectorFromFetch } = await import('./seller-https-rig.mjs');
      return connectorFromFetch(fetchImpl).send(request);
    },
  } : fetchImpl;
  world.lose = (path, { times }) => { losses.set(path, times); };
  /** The host's unsigned readiness: `{ ready, causes }`. */
  world.ready = async () => (await toHost(`${FIXTURE_ENDPOINT}/ready`, { method: 'GET' })).json();
  world.discoveryDocument = async () => (await toHost(FIXTURE_ENDPOINT + wire.DACS_SELLER_DISCOVERY_PATH, { method: 'GET' })).json();
  world.sent = (path) => requests.filter((request) => request.path === path);
  world.requests = requests;
  world.discovery = forwardDiscovery(t, (url, init) => toHost(url, init));
  /** Posts a signed request to the host as it is, bypassing the client: `{ status, body }`. */
  world.post = async (path, signed) => {
    const response = await toHost(`${FIXTURE_ENDPOINT}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signed.header ? { [wire.DACS_SELLER_HTTP_HEADER]: signed.header } : {}) }, body: signed.text });
    return { status: response.status, body: JSON.parse(await response.text()) };
  };

  // The buyer: the client factory and purchase service over one SQLite file, rebuilt on every client restart.
  world.buyerWallet = buyerWallet(world);
  hooks.commandStarted = (body, started) => {
    if (body.body.route === wire.DACS_SELLER_HTTP_PATHS.commitmentSignature) {
      const projection = JSON.parse(body.body.payload.signedProjectionText);
      world.signatureCommitments.set(projection.hash, started);
    }
  };
  world.sessionKey = testWallet(SESSION_KEY_TAG);
  const proof = await kitEndpointProof({ binding, local: TEST_CONNECTION, listingPin, ready: true, now: NOW });
  const sellerTransport = client.createSourceDemoSellerTransport({ authority: 'TEST-wire', delegatedCommandsFor: () => ({ endpoint: FIXTURE_ENDPOINT, approval: current.reader }),
    endpointProofFor: () => proof, sessionPolicyFor: () => ({ expiresAt: world.clock() + DELEGATION_LIFETIME_MS }), effectBoundary: requestBoundary(t, { ...world.admission, kept: requestJournal }).boundary });
  const support = kit.purchaseSupport(listing);
  world.seller = seller;
  world.payee = support.payee;
  const listingVerifier = { verify: async () => ({ transactable: true, payee: support.payee, price: { ...support.price }, contentHash: core.contentHash(listing),
    anchor: { kind: 'storage-program', locator: 'TEST-composed-listing' }, listing, checks: [], evidence: {} }) };
  const clientFile = join(directory, 'client.sqlite'), buyerJournalPath = join(directory, 'buyer-wallet.sqlite');
  const check = twoSided && (await import('./two-sided-buyer.mjs')).twoSidedBuyer({
    accountId: ACCOUNT_ID, seller: seller.claim, profile: binding.profile, now: world.clock });
  let buyerJournalId = null, current = null;
  const open = (mode) => {
    const journal = openDurableWalletJournal({ path: buyerJournalPath, mode, ...(buyerJournalId === null ? {} : { expectedJournalId: buyerJournalId }) });
    buyerJournalId = journal.journalId;
    const db = openDatabase(clientFile, { twoSided }), store = client.createSqlitePurchaseStore(), now = world.clock;
    const ops = check ? check.orders({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs: 1_800_000 })
      : createOperationStore({ db, handoffSecret: HANDOFF_SECRET, now });
    const coordinates = client.createCoordinateStore({ db, now });
    const chain = world.chain.capability.chainReader();
    const shipped = client.createPurchaseChallenges({ db, store, origin: APPROVAL_ORIGIN, purpose: APPROVAL_PURPOSE, ttlMs: CHALLENGE_TTL_MS, now });
    const challenges = { issue: (...args) => { world.counts.challengesIssued++; return shipped.issue(...args); }, verifyAndConsume: (...args) => shipped.verifyAndConsume(...args) };
    const walletAgreement = { sourceCapability: world.chain.capability, network: CHAIN_NETWORK, rpcUrl: world.chain.capability.pins.endpoint, journal,
      ...(commitOnSignature && !twoSided && { onCreateAuthorized: world.buyerWallet.onCreateAuthorized }),
      ...(world.buyerWallet.bridgeFor ? { bridgeFor: world.buyerWallet.bridgeFor } : { walletFactory: world.buyerWallet.factory }) };
    const deliveryReader = clientSr2Adapter({ rpcUrl: world.chain.httpsUrl, sourceCapability: world.chain.capability, fetchImpl: world.chain.tlsFetch, now, journal: clientSr2Journal() });
    const deliveryAnchor = { authority: CLIENT_AUTHORITY, writer: seller.claim,
      publish: async () => { throw new Error('TEST the buyer never publishes a Deliverable'); },
      read: ({ logicalAddress, artifactKind, deliveryBinding }) => deliveryReader.read(logicalAddress, { expectedWriter: seller.claim, expectedArtifactKind: artifactKind, expectedDeliveryBinding: deliveryBinding }),
      verifyReceipt: (input) => deliveryReader.verifyReceipt({ ...input, expectedWriter: seller.claim }) };
    const checked = check && check.join({ db, store, ops, journal, chain,
      claimsKey: address => transport.transferClaimsKey(world.chain.capability.pins, address) });
    if (policy) keepPolicyRecord(checked.twoSidedVet, policy);
    const protocol = withSeller(sellerAccess, () => client.createProtocolPurchases({ db, ops, admission: world.admission, now, fetchImpl: world.chain.tlsFetch, store, coordinates,
      buyerAccess: { assertWallet() {} }, listingVerifier, service: { kind: 'fixed-text' }, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, chain,
      receiptFeeCeilings: WORLD_RECEIPT_FEE_CEILINGS, buyerMandateCapOs: BUYER_MANDATE_CAP_OS,
      dacsProtocol: { ...(checked && { twoSidedVet: checked.twoSidedVet }), sellerTransport, sellerRequestTimeoutMs: SELLER_DEADLINE_MS, commitOnSignature, walletAgreement,
        demDeliveryContext: client.createDemDeliveryContextRouteCaller({ authority: COMPOSED_CONTEXT_AUTHORITY }),
        nativeAgreementPayment: world.chain.capability,
        nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: CLIENT_AUTHORITY }),
        nativePaymentEvidence: client.createNativePaymentEvidenceConsumer({ rpcUrl: world.chain.capability.pins.endpoint, sourceCapability: world.chain.capability, fetchImpl: world.chain.tlsFetch, now }),
        nativeDemDelivery: clientDeliveryCapability({ authority: CLIENT_AUTHORITY, anchor: deliveryAnchor, deliveryEvidenceEnabled: true }) } }));
    const service = client.createPurchaseService({ ...(checked && { purchaseChecks: checked.purchaseChecks, networkName: 'testnet' }), paymentInclusionMarginMs: 180_000, admission: world.admission, db, ops, coordinates, store, protocol, chain, challenges, now, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS,
      accounts: { listWallets: () => [{ address: buyer.address }] }, verifier: listingVerifier, purposes: { APPROVE_PURCHASE: APPROVAL_PURPOSE },
      config: { demAmountEncoding: 'os-string', publicOrigin: APPROVAL_ORIGIN, purchaseLimits: WORLD_PURCHASE_LIMITS } });
    return { db, journal, ops, coordinates, protocol, service, reader: fixtureApproval({ db, binding: world.admission.binding }) };
  };
  const resumed = existsSync(clientFile);
  current = open(resumed ? 'open' : 'create');
  if (!resumed) current.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT_ID, 'TEST', ACCOUNT_ID, new Date(NOW).toISOString());
  if (check && !resumed) {
    const { createOwnListStore } = await import('../../src/host/own-list-store.mjs');
    createOwnListStore({ db: current.db, accountId: ACCOUNT_ID }).add(seller.claim, world.clock());
  }
  const closeClient = () => { current.db.close(); current.journal.close(); };
  closers.push(() => closeClient());
  world.service = () => current.service;
  world.protocol = () => current.protocol;
  world.ops = () => current.ops;
  world.coordinates = () => current.coordinates;
  /** A client restart: the database and the buyer's wallet journal close, and a new factory and service open over the same files. */
  world.restart = () => { closeClient(); current = open('open'); };
  /** Prepares a purchase of the host's Listing for the buyer, with its job id added to `jobs`: `{ id, token, get() }`. The same `key` answers with the same purchase. */
  world.purchase = async (key) => {
    const { operation } = await current.service.prepare({ accountId: ACCOUNT_ID, listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim,
      idempotencyKey: key, walletAddress: buyer.address, protocol: OFFLINE_AGREEMENT_MODE });
    world.jobs.add(operation.terms.protocol.jobId);
    return { id: operation.id, jobId: operation.terms.protocol.jobId, token: () => current.ops.handoffTokenFor(operation.id), get: () => current.ops.get(ACCOUNT_ID, operation.id) };
  };
}

// A reservation coordinator whose next proposals reservation is cut while `hooks.cut` is armed: 'accounting' before the journal
// reserve, 'nonce' after it. Everything else passes through.
function cutCoordinator(hooks, coordinator) {
  return { ...coordinator, async reserveCoordinated(input, ...rest) {
    const kind = hooks.cut;
    if (kind === null || input.route !== PATHS.proposals) return coordinator.reserveCoordinated(input, ...rest);
    hooks.cut = null;
    const reserve = input.checked.reserve;
    const checked = { ...input.checked, async reserve(...args) {
      if (kind === 'accounting') throw new Error('TEST cut before the journal reserve');
      await reserve(...args);
      hooks.cutOperations.push(input.operationId);
      throw new Error('TEST cut after the journal reserve');
    } };
    return coordinator.reserveCoordinated({ ...input, checked }, ...rest);
  } };
}

// The host's purchase capacity, read over its closed store: the report, the reservation rows, the classifications of the rows still
// reserving and the slot retirements.
function readCapacity({ dataDirectory, now, maxRecords, commitOnSignature }) {
  const path = join(dataDirectory, 'transport', 'transport.sqlite');
  const store = kit.createSellerTransportStore({ path, now });
  let report, releasedJobs, contextRecords;
  try {
    const { sessionState, admissionCounts } = kit.sellerStoreInternals(store);
    report = kit.createPurchaseCapacity({ store, now, maxRecords, commitOnSignature, sessionState }).capacityReport();
    releasedJobs = report.allocations.map(({ jobId }) => jobId).filter((jobId) => store.jobSlotReleased(jobId));
    contextRecords = admissionCounts().contextRecords;
  } finally { store.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const admissions = db.prepare('SELECT jobId, admittedAt FROM kit_context_admissions').all();
    const reservations = db.prepare('SELECT jobId, route, class, state FROM kit_reservations ORDER BY rowid').all().map((row) => ({ ...row }));
    const label = (result) => (result === null ? 'unclassified' : result.kind === 'not-published' ? 'not-published' : result.attempt === null ? result.effectState : `${result.effectState}/${result.attempt}`);
    const results = db.prepare('SELECT k.jobId, k.route, x.result FROM kit_reservations k LEFT JOIN kit_reservation_results x ON x.key = k.key WHERE k.state = ? ORDER BY k.rowid').all('reserving')
      .map((row) => ({ jobId: row.jobId, route: row.route, label: label(row.result === null ? null : JSON.parse(row.result)) }));
    const retirements = db.prepare('SELECT * FROM kit_slot_retirements').all().map((row) => ({ ...row }));
    return { report, admissions, reservations, results, retirements, releasedJobs, contextRecords };
  } finally { db.close(); }
}

/** The buyer wallet's base64url signature over a wallet message. */
export const walletSign = (message) => buyer.signBytes(Buffer.from(message, 'utf8')).toString('base64url');
