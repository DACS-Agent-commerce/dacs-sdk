const reviewed = { version: '1.0.0-rc.35', commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false };
// Unshipped test helper: an open sign line whose key was asked and whose signature nobody saved, as a process that is gone left it,
// over the real policy ledger and the real seller lock, and a scripted chain that answers the reads of its proof.
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { nativePaymentContent, nodeTransactionAnswer, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { runAheadOperation } from '../../src/devnet-demo/create-operation.mjs';
import { createNeverSignedProof } from '../../src/devnet-demo/never-signed-line.mjs';
import { createExactOperatorApproval, parsePolicyLedger } from '../../src/devnet-demo/operator-approval.mjs';
import { acquireSellerStateLock } from '../../src/devnet-demo/seller-state-lock.mjs';
import { announceWalletAsk, recordWalletAsk } from '../../src/devnet-demo/wallet-asks.mjs';
import { JOBS, PAYMENT_TX_REF, T0, artifactAuthority, buyer, confirmationFor, pin, requestFor, sourceBinding } from './d5-policy-fixtures.mjs';

export const NONCE = 1, REFERENCE_BLOCK = 100;
const inOperation = (work, operationId) => runAheadOperation({ operationId, operationClass: 'job-create', currentAuthorization: () => true }, work);
const RECEIVER = `0x${'5'.repeat(64)}`;
const FATE_FORKS = Object.freeze({ l2psSettlement: { activated: true, activationHeight: 0 }, l2psGate: { activated: true, activationHeight: 0 }, osDenomination: { activated: true }, signatureDomain: { activated: false }, referenceBlockRoom10: { activated: true } });
export const windowNetworkInfo = () => ({ chainId: 1, forks: FATE_FORKS, nodeVersion: { ...reviewed } });
/** The build the seller saves of a node that answers windowNetworkInfo(). */
export const WINDOW_BUILD = '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a [[true,null],[null,null]]';
/** Makes `version` one more known build with the rules of 1.0.0-rc.33 until the test ends. */
export function knownVersion(t, version) {
  const { get } = Map.prototype;
  t.after(() => { Map.prototype.get = get; });
  Map.prototype.get = function lookup(key) { return Reflect.apply(get, this, [key === version ? '1.0.0-rc.33' : key]); };
}
const envelope = (response) => ({ result: 200, response, require_reply: false, extra: null });

/** An ed25519 key: its `address`, its seller claim and `signHex(text)`. */
export function walletKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519'), hex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  return { address: `0x${hex}`, claim: `did:demos:agent:${hex}`, signHex: (text) => `0x${sign(null, Buffer.from(text, 'utf8'), privateKey).toString('hex')}` };
}

/**
 * A chain at block `head` on which `address` has used the numbers up to `number`. `include(tx, block)` puts a signed transaction in a
 * block and uses its number. `blockHash(n)` is each block's hash, `forks` what the node reports, `build` its qualified build, and
 * `connectionId` and `identity` those of its connection. `answer(message, data, count)` may give a read's response instead (`count` is how
 * often this message was read, from 1) or throw; `reads` lists the messages read. `reads()` for createNeverSignedProof is `source`.
 * With `searched` a build with the window answers for a transaction it does not hold as 1.0.0-rc.33 does: 404 with the last block it searched.
 */
export function scriptedChain({ head = REFERENCE_BLOCK, number = NONCE - 1, searched = false } = {}) {
  const included = new Map(), counts = new Map();
  const chain = { head, number, forks: { ...FATE_FORKS }, build: null, connectionId: randomUUID(), identity: sourceBinding.chainIdentity, reads: [], answer: () => undefined,
    blockHash: (block) => (block === 0 ? sourceBinding.chainIdentity : block.toString(16).padStart(64, '0')),
    include(tx, block) { included.set(tx.hash, { tx, block }); chain.number = Math.max(chain.number, tx.content.nonce); return tx.hash; } };
  const block = (blockNumber) => (blockNumber > chain.head ? null : { number: blockNumber, status: 'confirmed', hash: chain.blockHash(blockNumber),
    content: { previousHash: chain.blockHash(blockNumber - 1), ordered_transactions: [...included.values()].filter((entry) => entry.block === blockNumber).map(({ tx }) => tx.hash) } });
  const shown = ({ tx, block: blockNumber }) => nodeTransactionAnswer(tx, { blockNumber });
  const answers = {
    getAddressNonce: () => chain.number,
    getLastBlockNumber: () => chain.head,
    getBlockByNumber: ({ blockNumber }) => block(blockNumber),
    getNetworkInfo: () => ({ forks: chain.forks, chainId: 1,
      nodeVersion: Object.hasOwn(chain.forks, 'referenceBlockRoom10') ? { ...reviewed } : { version: '0.9.8' } }),
    getTransactionHistory: ({ start, limit }) => [...included.values()].sort((left, right) => right.tx.content.nonce - left.tx.content.nonce).map(shown).slice(start, start + limit),
    getTransactionStatus: ({ hash }) => (included.has(hash) ? { state: 'included', blockNumber: included.get(hash).block } : { state: 'unknown' }),
    getTxByHash: ({ hash }) => shown(included.get(hash)),
  };
  const fetchImpl = async (_url, { body, signal }) => {
    signal?.throwIfAborted();
    const { message, data } = JSON.parse(body).params[0], count = (counts.get(message) ?? 0) + 1;
    counts.set(message, count);
    chain.reads.push(message);
    const own = await chain.answer(message, data, count);
    if (own === undefined && searched && Object.hasOwn(chain.forks, 'referenceBlockRoom10') && !included.has(data?.hash)) {
      const absent = { result: 404, require_reply: false }, checkedThroughBlock = chain.head;
      if (message === 'getTransactionStatus') return Response.json({ ...absent, response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' } });
      if (message === 'getTxByHash') return Response.json({ ...absent, response: null, extra: { reason: 'not_found', checkedThroughBlock } });
    }
    // A body the node does not have, as the node answers it.
    if (own === undefined && message === 'getTxByHash' && !included.has(data.hash)) return Response.json({ ...envelope('error'), result: 400 });
    return Response.json(envelope(own === undefined ? answers[message](data) : own));
  };
  /** Starts the counts that `answer` is given again from 1. */
  chain.recount = () => counts.clear();
  // As the session's own: the route check answers the connection. A test that sets `route` lets it answer that one instead.
  chain.proof = { source: { fetchImpl, currentLocal: () => ({ connectionId: chain.connectionId }), observeIdentity: async () => chain.identity },
    checkRoute: async () => chain.route ?? chain.proof.source.currentLocal().connectionId,
    readQualifiedBuild: async () => (typeof chain.build === 'function' ? chain.build() : chain.build) };
  return chain;
}

/**
 * The seller of one test, whose ledger holds one open Deliverable line of a process that is gone: its key was asked for a transaction at
 * account number NONCE that names block REFERENCE_BLOCK (`named` false: a line without the two). Resolves its `chain`, `line()`, `rows()`,
 * `text()`, `request`, `key`, the `history` its journal returns, the `clock` of its policies (`clock.now`), `stateLock` and:
 * - `policy(limits)`: another approval over the ledger;
 * - `approve(request, operationId)`: the policy's approval of a request whose wallet announced it, in its operation;
 * - `reconcile()`: the reconciliation of a start, `{ released, held }` with the reasons of the lines it kept;
 * - `ownWrite(change)`: the transaction this line's request approved, signed by its wallet, with `change(content)` applied before;
 * - `otherWrite(signer, named)`: another transfer of the wallet at the line's number, signed by `signer`, with the members `named`;
 * - `saveSigned(tx, operationId, states)`: puts the signed bytes of `tx` in the history, as `operationId` saved them, and the later `states`
 *   of that transaction, by default a confirmation and a broadcast that were started.
 */
export async function askedLineSeller(t, { named = true, asked = true, searched = false, artifactJournal } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'TEST-asked-line-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'ledger'), stateLock = await acquireSellerStateLock(directory);
  t.after(() => stateLock.release());
  const key = walletKey(), chain = scriptedChain({ searched }), history = [], clock = { now: T0 };
  const purchase = (jobId) => ({ jobId, seller: key.claim, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash: 'e'.repeat(64), amountOs: '1000000000',
    paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
  const requestOf = (options = {}) => requestFor({ nonce: NONCE, walletAddress: key.address, writer: key.claim, artifact: { producer: key.claim }, ...options });
  const deliveredPayloadHash = (job) => requestOf({ job }).content.contentHash;
  const policy = (limits = {}) => createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath: path, now: () => clock.now, sellerApproval: { mode: 'policy', ...limits },
    policy: { address: key.address, seller: key.claim, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async (jobId) => purchase(jobId), paymentPhaseIndex: () => 2,
      deliveryPhaseIndex: () => 3, deliveredPayloadHash } });
  const text = () => readFile(path, 'utf8'), rows = async () => parsePolicyLedger(await text()).rows;
  const approve = async (asked, operationId) => {
    announceWalletAsk(asked);
    if (await inOperation(() => policy().prepare(asked), operationId) !== true) throw new Error('TEST the fixture write was not approved');
  };
  const request = requestOf();
  await approve(request, 'TEST-operation-delivery');
  if (asked) recordWalletAsk(request, named ? { nonce: NONCE, referenceBlock: REFERENCE_BLOCK } : {});
  // This process's line under another reservation id is a gone process's line.
  const [{ reservationId: own }] = (await rows()).filter((row) => row.signAuthorized), reservationId = randomUUID();
  await writeFile(path, (await text()).replaceAll(own, reservationId));
  const seller = { approve, chain, clock, history, key, path, policy, request, requestOf, reservationId, rows, stateLock, text, historyError: null };
  seller.line = async () => (await rows()).find((row) => row.reservationId === reservationId);
  seller.prove = createNeverSignedProof({ artifactJournal, pins: sourceBinding, address: key.address, chain: chain.proof,
    stateLock: { path: stateLock.path, held: () => stateLock.held() && !seller.lockLost }, journal: { withOwnedOrAcquiredLane: artifactJournal?.withOwnedOrAcquiredLane, entries: async () => { if (seller.historyError) throw seller.historyError; return history; } } });
  seller.reconcile = async (approval = policy()) => {
    chain.recount();
    const { released, held } = await approval.reconcile(null, seller.prove);
    return { released: released.map((row) => row.reservationId), held: held.map((row) => row.openBecause) };
  };
  seller.ownWrite = (change = () => {}) => {
    const { gcr_edits, ...content } = structuredClone(confirmationFor(request).response.data.transaction.content);
    change(content);
    const { reference_block = REFERENCE_BLOCK, ...members } = content;
    // A seller's CREATE is signed with sorted members, then its edits and its reference block.
    return signedTransaction({ ...Object.fromEntries(Object.entries(members).sort(([left], [right]) => (left < right ? -1 : 1))), gcr_edits, reference_block }, key.signHex);
  };
  seller.otherWrite = (signer = key, named = {}) => signedTransaction({ ...nativePaymentContent({ from: key.address, to: RECEIVER, amount: '1', nonce: NONCE, timestamp: T0 }), ...named }, signer.signHex);
  seller.saveSigned = (tx, operationId, states = ['confirm-started', 'dispatch-started']) => {
    const bytes = Buffer.from(JSON.stringify(tx)), artifactHash = createHash('sha256').update(bytes).digest('hex'), lane = nativeWalletLaneKey(sourceBinding, key.address);
    for (const state of ['signed', ...states]) {
      history.push([`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/${state}`, { lane, artifactHash, passId: 'p1', state, operationId, ...(state === 'signed' ? { bytes: bytes.toString('base64') } : {}) }]);
    }
  };
  return seller;
}

/** Collects what this process writes to stderr about sign lines while the test runs: `{ state: 'open' | 'ended', says, ...}`. */
export function toldLines(t) {
  const written = [], write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) { written.push(String(text)); return Reflect.apply(write, this, [text, ...rest]); });
  return () => written.flatMap((text) => {
    const [, state, says, facts] = /^seller-policy-sign-line (stays open|ended): (.*?)(\{.*\})\n$/s.exec(text) ?? [];
    return state === undefined ? [] : [{ state: state === 'ended' ? 'ended' : 'open', says: says.trim(), ...JSON.parse(facts) }];
  });
}

export { JOBS };
