// A scripted TEST node behind the real pinned source transport. It holds one signed CREATE, by default the seller's
// FinalityCommitmentRecord at the job's canonical commitment address: the native storage program, its executed
// transaction, the node's getNetworkInfo answer and the confirmed block that contains it. Tests change one fact, fail one read or hold
// one read; `trace` lists the source reads in order ('binding' for each chain-identity read, then the read's own name).
// Given the stored world's source pins it serves that world's committed purchase instead, on the stored world's clock.
// No network, chain or funds: the seller key is made from a fixed TEST seed.
import {
  canonicalize, contentHash, ed25519Sign, finalityCommitmentAddress, FINALITY_COMMITMENT_SEPARATOR, logicalToStorageProgramName,
  privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex, signComponentArtifact,
} from '@kynesyslabs/dacs';
import { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../../src/wallet/devnet-native-transport.mjs';
import { deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2TxRef } from '../../src/dacs/demos-sr2-adapter.mjs';
import { nodeInclusionAnswer, nodeStorageAnswer, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';

export const PINS = Object.freeze({ network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-offered', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-offered-owner' });
export const JOB_ID = '01HZY3K8V9Q2W4E6R7T8Y9X0AB';
export const COMMITMENT_ADDRESS = finalityCommitmentAddress(JOB_ID);
// The block that includes the CREATE, in seconds as the node reports it, and the first observation after it in ms.
export const BLOCK_SECONDS = 1_790_000_010;
export const FIRST_OBSERVATION_MS = 1_790_000_020_000;
// With the stored world's pins: the block is at that world's commit time, one second before its clock origin (wire-client-fixture.mjs
// T0), and sources observe at the origin itself.
export const STORED_OBSERVATION_MS = 1_793_102_400_000;
export const STORED_BLOCK_SECONDS = (STORED_OBSERVATION_MS - 1000) / 1000;
export const INACTIVE_DOMAIN = Object.freeze({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: null } }, chainId: 1 });

/** A TEST writer from a fixed seed byte: its Demos address, its claim and its signing function over bytes. */
export const writerFromSeed = (seedByte) => {
  const seed = new Uint8Array(32).fill(seedByte), hex = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex'), key = privateKeyFromSeed(seed);
  return { owner: `0x${hex}`, claim: `did:demos:agent:${hex}`, sign: (bytes) => Buffer.from(ed25519Sign(bytes, key)) };
};
export const SELLER = writerFromSeed(41);
export const BUYER = writerFromSeed(43);
export const LISTING = Object.freeze({ listingId: 'TEST-offered', listingVersion: 1, seller: { identity: { presentedBy: SELLER.claim } } });
const pin = { listingId: LISTING.listingId, version: LISTING.listingVersion, contentHash: contentHash(LISTING) };
export const AGREEMENT = Object.freeze({ jobId: JOB_ID, listingRef: pin,
  parties: [{ role: 'buyer', primaryClaim: BUYER.claim }, { role: 'seller', primaryClaim: SELLER.claim }] });

/** A FinalityCommitmentRecord for `fields`, signed by the TEST seller (resolves to the signed record). */
export const signedRecord = (fields = {}) => signComponentArtifact({ finalityCommitmentVersion: '1', jobId: JOB_ID, agreementHash: contentHash(AGREEMENT),
  listingRef: pin, parties: [BUYER.claim, SELLER.claim], pattern: 'fixed-price', createdAt: 1, ...fields },
FINALITY_COMMITMENT_SEPARATOR, { algorithm: 'ed25519', signer: SELLER.claim, sign: SELLER.sign });

/**
 * `writer`'s CREATE of `artifact` at `logicalAddress` (by default the seller's commitment), signed over
 * `messageFor(hash)` (the bare hash by default), on the network of `pins`. `writer` is `{ owner, sign }`.
 */
export function signedCreate(artifact, { messageFor = (hash) => hash, writer = SELLER, logicalAddress = COMMITMENT_ADDRESS, artifactKind = 'FinalityCommitmentRecord', pins = PINS } = {}) {
  const programName = logicalToStorageProgramName(logicalAddress), storageAddress = deriveStorageAddress(writer.owner, programName, 1, '');
  const content = { type: 'storageProgram', from: writer.owner, from_ed25519_address: writer.owner, to: storageAddress, amount: 0, nonce: 1, timestamp: 1_790_000_000_000,
    network: pins.network, chainIdentity: pins.chainIdentity, transaction_fee: { network_fee: 1, rpc_fee: 1, additional_fee: 0, rpc_address: null },
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress, encoding: 'json', salt: '', data: artifact,
      metadata: { logicalAddress, contentHash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)), artifactKind,
        networkBinding: { network: pins.network, chainIdentity: pins.chainIdentity, pinVersion: pins.pinVersion } } }] };
  const hash = sha256Hex(JSON.stringify(content));
  const signature = Buffer.from(writer.sign(Buffer.from(messageFor(hash), 'utf8'))).toString('hex');
  return { hash, content, signature: { type: 'ed25519', data: `0x${signature}` } };
}

const reply = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

/** The node's `getTxByHash` answer for the signed CREATE `signed`, included in the node's block. */
export const executedAnswer = (signed) => nodeTransactionAnswer(signed, { blockNumber: 7 });

/**
 * The node world. `facts` holds the node's current answers (native, tx, status, block, networkInfo), each changeable by a test.
 * `failures` maps a read name ('binding', 'storage', 'getTxByHash', 'getTransactionStatus', 'getNetworkInfo', 'getBlockByNumber') to the
 * error its fetch throws or the HTTP status it answers; `failBindingAfterStorage` fails only the chain-identity read
 * that follows the native storage read. `hold(name)` returns a release function and keeps that read pending until it
 * is called. With `settlement`, the source is the SettlementEvidence transport for the pay-dem phase.
 * Given `pins` (the stored world's source pins), the source, its connection and the chain identity are those pins', the settlement
 * authority is the stored world's 'TEST-wire', the block is at STORED_BLOCK_SECONDS and sources observe at STORED_OBSERVATION_MS;
 * the commitment is read at `record`'s own job address for its signer. `transportOwner` reuses a production node owner
 * the caller also fences with; otherwise the node builds its own. Resolves `{ sourceCapability, facts, trace, projection, record,
 * sites(), offer(), fail(name, failure), failBindingAfterStorage(error), hold(name) }`.
 */
export async function commitmentFixtureNode({ record: given, projection: givenProjection, settlement = false, pins: givenPins, transportOwner: sharedOwner } = {}) {
  const stored = givenPins !== undefined, pins = givenPins ?? PINS;
  const record = given ?? await signedRecord(), projection = givenProjection ?? signedCreate(record);
  const observedAt = stored ? STORED_OBSERVATION_MS : FIRST_OBSERVATION_MS;
  const address = stored ? finalityCommitmentAddress(record.jobId) : COMMITMENT_ADDRESS, writerClaim = stored ? record.signature.signer : SELLER.claim;
  const facts = {
    native: nodeStorageAnswer(projection),
    tx: executedAnswer(projection),
    status: nodeInclusionAnswer(executedAnswer(projection)),
    block: { number: 7, status: 'confirmed', hash: 'a'.repeat(64), content: { timestamp: stored ? STORED_BLOCK_SECONDS : BLOCK_SECONDS, ordered_transactions: [projection.hash] },
      validation_data: { TEST: 'single-node-observation', chainIdentity: pins.chainIdentity } },
    networkInfo: structuredClone(INACTIVE_DOMAIN),
  };
  const trace = [], failures = new Map(), held = new Map();
  let storageServed = false, failBindingAfterStorage = null;
  const answer = async (name, value) => {
    trace.push(name);
    if (held.has(name)) await held.get(name);
    const failure = name === 'binding' && storageServed && failBindingAfterStorage ? failBindingAfterStorage : failures.get(name);
    if (failure instanceof Error) throw failure;
    if (typeof failure === 'number') return new Response('TEST node failure', { status: failure });
    if (name === 'storage') storageServed = true;
    return value;
  };
  const fetchImpl = async (_url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null, message = body?.params?.[0]?.message, data = body?.params?.[0]?.data;
    if (!body) return answer('storage', reply(facts.native));
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return answer('binding', reply({ result: 200, response: { number: 0, status: 'confirmed', hash: pins.chainIdentity, content: {} } }));
    const known = { getTxByHash: facts.tx, getTransactionStatus: facts.status, getNetworkInfo: facts.networkInfo, getBlockByNumber: facts.block,
      searchStoragePrograms: [{ storageAddress: facts.native.storageAddress, programName: facts.native.programName }] };
    if (!Object.hasOwn(known, message)) throw new Error(`TEST node: unexpected read ${message}`);
    return answer(message, reply({ result: 200, response: known[message] }));
  };
  const journal = { get: async () => null, put: async () => { throw new Error('TEST read-only journal'); }, entries: async () => [], withWalletLock: (_key, work) => work() };
  // The source reads take the production node owner's connection fence, as the buyer's own source does. A caller that holds
  // the same owner for its effect boundary hands it in, so a source read that kept that fence would wait. The fixture's pins
  // carry a TEST network label, so the owner's approved network is replaced by that label in the context it reports.
  const { createNodeTransportOwner } = await import('../../src/wallet/node-wallet-session.mjs');
  const owner = sharedOwner ?? createNodeTransportOwner({ endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, fetchImpl, chainIdentity: pins.chainIdentity });
  const transportOwner = Object.freeze({
    getContext: async () => ({ ...(await owner.getContext()), network: pins.network }),
    acquireConnectionFence: async (claim) => {
      const lease = await owner.acquireConnectionFence(claim);
      return { ...lease, context: { ...lease.context, network: pins.network } };
    },
  });
  const options = { boundary: readOnlyBoundary, expected: pins, journal, now: () => observedAt, fetchImpl, transportOwner };
  const authority = stored ? 'TEST-wire' : 'TEST-offered';
  const sourceCapability = settlement
    ? createDevnetSettlementTransport({ ...options, settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority } })
    : createDevnetAgreementTransport(options);
  return {
    sourceCapability, facts, trace, projection, record,
    /** The source reads after the chain-identity reads are removed. */
    sites: () => trace.filter((name) => name !== 'binding'),
    /** The anchored tuple the seller observed at the node's observation time; the trace starts empty after it. */
    async offer() {
      const seller = createDemosSr2Adapter({ rpcUrl: pins.endpoint, sourceCapability, journal: createInMemoryDemosSr2Journal(), now: () => observedAt });
      const read = await seller.read(address, { expectedWriter: writerClaim, expectedArtifactKind: 'FinalityCommitmentRecord', signedProjection: projection });
      trace.length = 0;
      return anchoredTuple(read.artifact, read.receipt);
    },
    fail: (name, failure) => { failures.set(name, failure); },
    failBindingAfterStorage: (error) => { failBindingAfterStorage = error; storageServed = false; },
    hold(name) { let release; held.set(name, new Promise((resolve) => { release = resolve; })); return () => { held.delete(name); release(); }; },
  };
}

/** The anchored tuple a seller offers for `receipt` and `record`: the wire's continuation input. */
export const anchoredTuple = (record, receipt) => ({ record, nativeAddress: receipt.nativeAddress, anchorTxRef: demosSr2TxRef(receipt), anchorReceipt: receipt });

/** The retained purchase the receipt reader is built from. */
export const retainedPurchase = (signedProjection) => ({ agreement: AGREEMENT, listing: LISTING, seller: SELLER.claim, jobId: JOB_ID, signedProjection });
