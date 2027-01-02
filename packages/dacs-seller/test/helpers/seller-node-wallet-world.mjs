// The scripted TP-1 world for the seller's Node wallet: the client's scripted node and authority fixture, the real seller
// state lock over a private temporary data directory, the client's recording payment-evidence ledger as `approve.retained`,
// and the key record `init` writes for the fixture mnemonic. The client's purchase hold is lifted through its test-only hook,
// which tp1-node-fixture.mjs installs before any client module loads, so every module that reaches the client is imported
// after it. The seller test runner's fixture loader admits the kit guard.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { agreementRequest, api, finalization, mnemonicBytes, ok, recordedReads, scriptedNode, setPurchaseAdmission, T0 } from '../../../dacs-client/test/helpers/tp1-node-fixture.mjs';
import { recordedNetworkInfo } from './recorded-testnet-node.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

const { createAuthorityFixture } = await import('../../../dacs-client/test/fixtures/tp1-authority-reader.mjs');
const { recordingApproval } = await import('../../../dacs-client/test/helpers/payment-evidence-approval-double.mjs');
const { createSellerNodeWallet } = await import('../../src/devnet-demo/seller-node-wallet.mjs');
const { acquireSellerStateLock } = await import('../../src/devnet-demo/seller-state-lock.mjs');
const { deriveWalletIdentity } = await import('../../src/cli/node-identity.mjs');
const { SELLER_ISSUANCE_JOURNALS } = await import('../../src/devnet-demo/operator-approval.mjs');

export { api, createSellerNodeWallet, finalization, ok, setPurchaseAdmission, T0 };
/** The two client durable journals the wallet opens in its data directory: the composition's and the artifact anchor's. */
export const [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL] = SELLER_ISSUANCE_JOURNALS;
export const ENDPOINT = 'https://rpc.example.invalid/';
const PASS_WINDOW_MS = 10_000;
export const FIXTURE_MNEMONIC = new TextDecoder().decode(mnemonicBytes());

/** The `dacs-seller-key/v1` record bytes `init` writes for `mnemonic`. */
export const keyRecordBytes = (mnemonic = FIXTURE_MNEMONIC) => new TextEncoder().encode(JSON.stringify({ format: 'dacs-seller-key/v1', algorithm: 'ed25519', mnemonic }));

let derivedClaim;
/** The fixture mnemonic's claim, derived by the kit's own derivation (`init`'s), as the opened seller key reports it. */
export async function fixtureClaim() {
  if (!derivedClaim) {
    const identity = await deriveWalletIdentity(FIXTURE_MNEMONIC);
    identity.privateKey.fill(0);
    derivedClaim = identity.claim;
  }
  return derivedClaim;
}

/** A private (0700) temporary data directory, removed after the test. */
export function privateDataDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-seller-node-wallet-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Fixture publications for the seller composition. */
export const sellerPublications = () => ({
  settlementPublication: { artifactKind: 'SettlementEvidence', authority: 'TEST-seller-settlement', phase: 'pay-dem', phaseIndex: 2, policy: api.DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' },
  deliveryPublication: { artifactKind: 'Deliverable', authority: 'TEST-seller-delivery', phase: 'deliver-storage-program', phaseIndex: 3, policy: api.DEVNET_DELIVERY_POLICY },
  demoArtifactPublication: { authority: 'TEST-RUN-seller-node-wallet-0001', policy: api.DEVNET_DEMO_ARTIFACT_POLICY, artifactKinds: [...api.DEVNET_DEMO_ARTIFACT_TYPES] },
});

const answer = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
// The serving node's answer to a valid confirmTx of `tx`.
const confirmation = tx => ok({ data: { valid: true, reference_block: 1, message: 'TEST-valid', gas_operation: null, transaction: tx },
  signature: { type: 'ed25519', data: `0x${'5'.repeat(128)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'6'.repeat(64)}` } });

/** The same signed transaction and envelope as a positive confirmation, with a refusal at its own height. */
export function refuseSignedConfirmation(transaction) {
  const reply = confirmation(transaction);
  Object.assign(reply.response.data, { valid: false, message: 'TEST-refused', reference_block: transaction.content.reference_block });
  return jsonResponse(reply);
}

// The client's scripted node answers getNetworkInfo without a build; the serving node also reports the `nodeVersion` recorded from
// the testnet node. An answer that already carries nodeVersion (a test's own reply) is left as it is.
async function withReviewedVersion(init, response) {
  if (JSON.parse(init?.body ?? 'null')?.params?.[0]?.message !== 'getNetworkInfo') return response;
  const reply = await response.clone().json().catch(() => null);
  if (reply?.result !== 200 || reply.response?.nodeVersion !== undefined) return response;
  return answer({ ...reply, response: { ...reply.response, nodeVersion: recordedNetworkInfo().nodeVersion } });
}

const WRITTEN_AFTER_PAYMENT = new Set(['SettlementEvidence', 'Deliverable']);
/** The `blockOf` of a node whose payments have blocks of their own: the seller writes its evidence and its Deliverable after the payment, so
 * their block is above every payment's. Every other write is in block 1. */
export const blockAfterPayments = (tx) => (WRITTEN_AFTER_PAYMENT.has(tx.content.data[1]?.metadata?.artifactKind) ? 1000 : 1);

/**
 * The client's scripted node, answering confirmTx as the serving node does and applying each broadcast, and getNetworkInfo with
 * the testnet node's recorded `nodeVersion`. `node.reply(row)`, when
 * set, answers a request first (a Response, or a promise of one); `node.reads` lists each nodeCall message and execute stage in order.
 * With `stateFile`, the chain (nonce, head, window fork, applied transactions and their blocks, confirmations and broadcasts) is read from it first and written to it
 * after each confirmation, broadcast and application, so a process killed at any request leaves what it sent.
 */
export function replayNode(stateFile) {
  const saved = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null;
  // Blocks of the last process. The worlds' standard rule places new writes only. A rule a test sets places every write,
  // except one with a later block of its own.
  const node = scriptedNode(), kept = new Map(saved?.blocks), timed = new Map(saved?.timed);
  const laterOf = tx => [...timed].find(([, { hash }]) => hash === tx.hash)?.[0];
  const ownBlock = node.blockOf;
  let blockOf = tx => laterOf(tx) ?? kept.get(tx.hash) ?? ownBlock(tx);
  Object.defineProperty(node, 'blockOf', {
    get: () => blockOf,
    set: choose => { blockOf = tx => laterOf(tx) ?? (choose === blockAfterPayments ? kept.get(tx.hash) : undefined) ?? choose(tx); },
  });
  node.applied = new class extends Map {
    set(hash, tx) {
      const later = this.has(hash) ? null : node.laterBlock?.(this.size);
      if (later) timed.set(later.number, { hash, seconds: later.seconds });
      return super.set(hash, tx);
    }
  }();
  node.reply = null; node.reads = [];
  if (saved) {
    node.nonce = saved.nonce; node.confirms.push(...saved.confirms); node.broadcasts.push(...saved.broadcasts);
    if (saved.head !== undefined) Object.assign(node, { head: saved.head, room10: saved.room10 });
    for (const tx of saved.applied) node.applied.set(tx.hash, tx);
  }
  node.save = () => { if (stateFile) writeFileSync(stateFile, JSON.stringify({ nonce: node.nonce, head: node.head, room10: node.room10,
    applied: [...node.applied.values()], blocks: [...node.applied.values()].map(tx => [tx.hash, node.blockOf(tx)]), timed: [...timed], confirms: node.confirms, broadcasts: node.broadcasts })); };
  // The scripted node calls intercept in the same step as fetch, so the signal recorded here is that request's.
  const fetch = node.fetch;
  let signal;
  node.fetch = async (url, init) => { signal = init?.signal; return withReviewedVersion(init, await fetch(url, init)); };
  node.intercept = async row => {
    row.signal = signal;
    const call = row.body?.params[0];
    if (!call) return undefined;
    node.reads.push(call.message || call.extra);
    if (call.extra === 'confirmTx') { node.confirms.push(structuredClone(call.data)); node.save(); }
    if (call.extra === 'broadcastTx') { node.broadcasts.push(structuredClone(call.data.response.data.transaction)); node.save(); }
    if (call.extra === 'confirmTx' && node.head - call.data.content.reference_block > (node.room10 === false ? 1 : 10)) {
      return answer(ok({ data: { valid: false, message: 'reference block expired', gas_operation: null, transaction: call.data } }));
    }
    const changed = await node.reply?.(row);
    if (changed) return changed;
    // A write made after a lease ended has a block of its own at the later clock time.
    if (timed.size && call.message === 'getLastBlockNumber') return answer(ok([...timed.keys()].at(-1)));
    if (call.message === 'getBlockByNumber' && timed.has(call.data.blockNumber)) {
      const { blockNumber: number } = call.data, { hash, seconds } = timed.get(number);
      const { response } = JSON.parse(recordedReads.reads.find(read => read.message === call.message).rawAnswer);
      Object.assign(response, { number, hash: node.blockHash(number) });
      Object.assign(response.content, { timestamp: seconds, previousHash: node.blockHash(number - 1), ordered_transactions: [hash] });
      return answer(ok(response));
    }
    if (call.extra === 'confirmTx') return answer(confirmation(call.data));
    if (call.extra === 'broadcastTx') {
      const tx = call.data.response.data.transaction;
      node.applied.set(tx.hash, structuredClone(tx)); node.nonce = tx.content.nonce; node.save();
      return answer({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } });
    }
    return undefined;
  };
  return node;
}

/** The recording ledger double, its entries and settlements read from `stateFile` and written back after each change (`save()` writes now). */
export function persistedApproval(stateFile) {
  const approval = recordingApproval();
  if (existsSync(stateFile)) {
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    approval.entries.push(...saved.entries);
    for (const [ledgerId, outcome] of saved.settled) approval.settled.set(ledgerId, outcome);
  }
  approval.save = () => writeFileSync(stateFile, JSON.stringify({ entries: approval.entries, settled: [...approval.settled] }));
  for (const name of ['prepare', 'settle']) {
    const inner = approval[name];
    approval[name] = async (...args) => { try { return await inner(...args); } finally { approval.save(); } };
  }
  return approval;
}

/**
 * Counts the inner transaction signatures of every Node composition built after the call, through `mocker` (a test's `t.mock`
 * or node:test's `mock`): the result lists the nonce of each transaction a composition's Demos signed. `onSigned(transaction)`
 * runs after each one. With `onInnerSign`, the SDK crypto's own `sign` (beneath the client gate) calls `onInnerSign({ inTransaction })`
 * synchronously before each inner signature; `inTransaction` is true while a spied transaction signature runs.
 */
export async function spyTransactionSignatures(mocker, onSigned = () => {}, { onInnerSign } = {}) {
  const { Demos } = await (await import('../../../dacs-client/src/wallet/node-demos-loading.mjs')).loadNodeDemos();
  const spied = new WeakSet(), signatures = [], connectWallet = Demos.prototype.connectWallet;
  let inTransaction = 0, cryptoSpied = false;
  // The session's crypto is a proxy over the SDK's crypto, so its prototype is the SDK's own.
  const spyInnerSigns = (demos) => {
    if (cryptoSpied || !demos.crypto) return;
    cryptoSpied = true;
    const sdkCrypto = Object.getPrototypeOf(demos.crypto), innerSign = sdkCrypto.sign;
    mocker.method(sdkCrypto, 'sign', function spyInnerSign(...signArgs) {
      onInnerSign({ inTransaction: inTransaction > 0, message: signArgs[1] });
      return Reflect.apply(innerSign, this, signArgs);
    });
  };
  mocker.method(Demos.prototype, 'connectWallet', function spyConnectWallet(...args) {
    const prototype = Object.getPrototypeOf(this);
    if (prototype !== Demos.prototype && !spied.has(prototype)) {
      spied.add(prototype);
      const sign = prototype.sign;
      prototype.sign = async function spySign(transaction, ...rest) {
        inTransaction++;
        let signed;
        try { signed = await Reflect.apply(sign, this, [transaction, ...rest]); } finally { inTransaction--; }
        signatures.push(transaction.content.nonce);
        await onSigned(transaction);
        return signed;
      };
    }
    const connected = Reflect.apply(connectWallet, this, args);
    if (onInnerSign) Promise.resolve(connected).then(() => spyInnerSigns(this), () => {});
    return connected;
  });
  return signatures;
}

/**
 * Records the RPC-authentication signatures (`signMessage(..., { raw: true })`) of every Node composition built after the call,
 * through `mocker`: the result lists each signature's value in the order they were made. `onSigned(value)` runs after each one.
 */
export async function spyRpcSignatures(mocker, onSigned = () => {}) {
  const { Demos } = await (await import('../../../dacs-client/src/wallet/node-demos-loading.mjs')).loadNodeDemos();
  const spied = new WeakSet(), signatures = [], connectWallet = Demos.prototype.connectWallet;
  mocker.method(Demos.prototype, 'connectWallet', function spyConnectWallet(...args) {
    const prototype = Object.getPrototypeOf(this);
    if (prototype !== Demos.prototype && !spied.has(prototype)) {
      spied.add(prototype);
      const signMessage = prototype.signMessage;
      mocker.method(prototype, 'signMessage', async function spySignMessage(message, options) {
        const answer = await Reflect.apply(signMessage, this, [message, options]);
        if (options?.raw === true) { signatures.push(answer.data); onSigned(answer.data); }
        return answer;
      });
    }
    return Reflect.apply(connectWallet, this, args);
  });
  return signatures;
}

/** Answers `message` (a nodeCall message or an execute stage) with `respond(row)` and lets every other request through. */
export const replyTo = (node, message, respond) => { node.reply = row => ((row.body?.params[0].message || row.body?.params[0].extra) === message ? respond(row) : undefined); };
export const jsonResponse = answer;

/** Connects an owner to `node` and binds the TP-1 admission through the authority fixture, returned as `authority`. With `own` (the
 * client's own-network.mjs) the owner and the binding are that network's; call it under that network. Without it, `endpoint` is the node's. */
export async function nodeConnection(node = replayNode(), own = null, endpoint = ENDPOINT) {
  const network = own ? { endpoint: own.endpoint, chainIdentity: own.rig.chain.genesisHash } : { endpoint };
  const owner = api.createNodeTransportOwner({ ...network, transportAuthority: 'vector-authority', fetchImpl: node.fetch });
  const authority = createAuthorityFixture();
  const binding = await bindTp1Profile({ record: own?.rig.record ?? TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority: own?.authority ?? authority.read });
  return { node, owner, authority, admission: { binding, currentLocal: owner.currentLocal } };
}

/** The composed seller approval double: `retained` is the ledger (the recording one by default); `confirm` records each confirmed write and approves it. */
export function sellerApproval(retained = recordingApproval()) {
  const decisions = [];
  const approve = async (request) => {
    if (request?.method === 'sendTransaction') decisions.push({ request: structuredClone(request),
      approvalHash: createHash('sha256').update(JSON.stringify(request)).digest('hex'), approved: true });
    return true;
  };
  approve.approvedCreateRequests = async ({ writesTo, asked } = {}) => {
    if (writesTo !== undefined && (!decisions.length || (asked && !decisions.some(({ request }) => request.content.logicalAddress === writesTo)))) return null;
    return structuredClone(decisions);
  };
  approve.confirmed = [];
  approve.confirm = async validity => { approve.confirmed.push(validity); return true; };
  approve.retained = retained;
  return approve;
}

/**
 * The options of a first start over `connection` in `directory`, holding `stateLock`; `overrides` replace any of them. The
 * deployment evidence is the reviewed build's for the binding's endpoint, observed now on the options' clock.
 */
export async function walletOptions({ connection, directory, stateLock, ...overrides }) {
  const options = { admission: connection.admission, owner: connection.owner, dataDirectory: directory, journalMode: 'create', stateLock, signer: { claim: await fixtureClaim() },
    keyRecord: keyRecordBytes(), approve: sellerApproval(), approvalMode: 'policy', clock: { now: () => T0 }, publications: sellerPublications(), ...finalization, ...overrides };
  return { readDeploymentEvidence: shippedEvidenceReader({ endpoint: connection.admission.binding.local.endpoint, clock: options.clock }), ...options };
}

/**
 * Builds a seller Node wallet over a fresh scripted node in `directory` (a new private one by default). `t.after` closes the
 * wallet, the owner and the lock, and holds the client again. `restart()` closes the wallet and builds it again over the same
 * files, lock and node. With `own` the wallet is that network's (see nodeConnection). With `deployment` (`{ endpoint,
 * readDeploymentEvidence }`, see asked-line-deployment.mjs) it runs on that deployment, for a node of another build than the reviewed one.
 */
export async function sellerWalletWorld(t, { held = false, directory = privateDataDirectory(t), node = replayNode(), own = null, deployment = null, options = {} } = {}) {
  setPurchaseAdmission(held ? 'held' : 'testnet-tp1');
  const connection = await nodeConnection(node, own, deployment?.endpoint), stateLock = await acquireSellerStateLock(directory), diagnostics = [];
  const built = await walletOptions({ connection, directory, stateLock, diagnostics: entry => diagnostics.push(entry),
    ...(deployment && { readDeploymentEvidence: deployment.readDeploymentEvidence }), ...options });
  const world = { ...connection, directory, stateLock, diagnostics, options: built, approve: built.approve, approval: built.approve.retained, journals: [] };
  world.wallet = await createSellerNodeWallet(built);
  // The payment-evidence journals built over the wallet (payment-evidence-test-journals.mjs) close with it.
  const closeWallet = async () => { for (const journal of world.journals.splice(0)) journal.close(); await world.wallet.close(); };
  world.restart = async () => {
    await closeWallet();
    world.wallet = await createSellerNodeWallet({ ...built, journalMode: 'open', keyRecord: keyRecordBytes() });
  };
  t.after(async () => { setPurchaseAdmission('held'); await closeWallet(); await connection.owner.close(); stateLock.release(); });
  return world;
}

/** Runs `work` inside one effect pass of the wallet's composition, opened as an effect-boundary host does. */
export async function inWalletPass(world, work, pass = {}) {
  const lease = await world.owner.acquireConnectionFence();
  try {
    const handle = world.wallet.effectPass({ fence: lease, deadline: T0 + PASS_WINDOW_MS, refreshAuthority() {}, finalStop() {}, synchronousChecks: [],
      feeCeilingOs: finalization.feeCeilingOs, context: api.passContext({ operationClass: 'payment-evidence', currentAuthorization: () => true }), ...pass });
    return await world.wallet.runInEffectPass(handle, work);
  } finally { lease.release(); }
}

const CHILD = new URL('./seller-node-wallet-child.mjs', import.meta.url);
const CHILD_TIMEOUT_MS = 120_000;

/**
 * Runs seller-node-wallet-child.mjs in MODE and resolves `{code, signal, stdout, stderr}` once it exits. With `killWhenReady`,
 * the child is killed (SIGKILL) once it prints `ready`. With `child` (`{ url, args }`), that module runs with those arguments
 * instead. Rejects when the child neither exits nor gets ready in time.
 */
export function runWalletChild(mode, directory, stateDirectory, { journalMode = 'create', killWhenReady = false, child: script = null } = {}) {
  const [url, args] = script === null ? [CHILD, [mode, directory, stateDirectory, journalMode]] : [script.url, script.args];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(url), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`the child ${mode} did not finish\n${stderr}`)); }, CHILD_TIMEOUT_MS);
    child.stdout.on('data', chunk => { stdout += chunk; if (killWhenReady && stdout.includes('ready\n')) child.kill('SIGKILL'); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

/** Builds the wallet again over the files a killed child left: the same directory, chain and approval ledger, journals opened. */
export const restartedWorld = (t, directory, stateDirectory) => sellerWalletWorld(t, { directory, node: replayNode(join(stateDirectory, 'chain.json')),
  options: { journalMode: 'open', approve: sellerApproval(persistedApproval(join(stateDirectory, 'approval.json'))) } });

/** A payment-evidence anchor input written by the wallet's own address. */
export const evidenceInput = (world, label = 'a') => ({ logicalAddress: `dacs4:payment:TEST-job-${label}:demos-native:DEM:2`, artifact: { TEST: `evidence-${label}` },
  writer: `did:demos:agent:${world.wallet.address.slice(2)}`, artifactKind: 'SettlementEvidence', jobId: `TEST-job-${label}`, receiptContentHash: 'e1'.repeat(32) });

// Requests through the composed walletFactory, for the approval accounting suites.
const JOB_CREATE = () => api.passContext({ operationClass: 'job-create', currentAuthorization: () => true });

/**
 * The seller approval double: it accepts every request after `gate(request)` resolves (or rejects), and `settle` records each
 * outcome, or throws `failure` when one is given.
 */
export function settlingApproval({ failure, gate = async () => {} } = {}) {
  const base = sellerApproval();
  const approve = async request => { await gate(request); approve.accepted.push(request); return true; };
  Object.assign(approve, { accepted: [], settled: [], confirm: base.confirm, retained: base.retained });
  approve.settle = async (request, outcome) => {
    if (failure) throw failure;
    approve.settled.push({ request, outcome });
  };
  return approve;
}
// The settlements of the transactions the wallet wrote; the message signature that precedes each is settled apart.
export const writesOf = approve => approve.settled.filter(({ request }) => request.method === 'sendTransaction');
export const outcomes = world => writesOf(world.approve).map(({ outcome }) => outcome);
export const settlingWorld = (t, { approve = settlingApproval(), ...options } = {}) => sellerWalletWorld(t, { options: { approve, ...options } });

/** An artifact CREATE request built through the walletFactory over `factoryOptions` (the artifact journal by default), and the wallet to send it with. */
export async function preparedWrite(world, factoryOptions = { anchorJournal: world.wallet.artifactJournal }) {
  const wallet = world.wallet.walletFactory(factoryOptions);
  return { wallet, request: await agreementRequest({ session: { wallet }, node: world.node }) };
}
export const sendWrite = (world, { wallet, request }) => inWalletPass(world, () => wallet.request(request), { context: JOB_CREATE() });
/** One artifact CREATE, prepared and sent. */
export const artifactWrite = async (world, factoryOptions) => ({ answer: await sendWrite(world, await preparedWrite(world, factoryOptions)) });
export const refuseConfirmation = world => replyTo(world.node, 'confirmTx', row => jsonResponse(ok({ data: { valid: false, message: 'TEST-insufficient-balance', gas_operation: null,
  transaction: row.body.params[0].data } })));

