// A scripted TEST node behind the real pinned source transport. It holds one signed CREATE, by default the seller's
// FinalityCommitmentRecord at the job's canonical commitment address: the native storage program, its executed
// transaction, the node's getNetworkInfo answer and the confirmed block that contains it. Tests change one fact, fail one read or hold
// one read; `trace` lists the source reads in order ('binding' for each chain-identity read, then the read's own name).
// No network, chain or funds: the seller key is made from a fixed TEST seed.
import {
  canonicalize, contentHash, ed25519Sign, finalityCommitmentAddress, FINALITY_COMMITMENT_SEPARATOR, logicalToStorageProgramName,
  privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex, signComponentArtifact,
} from '@kynesyslabs/dacs';
import { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../../src/wallet/devnet-native-transport.mjs';
import { deriveStorageAddress } from '../../src/dacs/wallet-transactions.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2TxRef } from '../../src/dacs/demos-sr2-adapter.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';

export const PINS = Object.freeze({ network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-offered', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-offered-owner' });
export const JOB_ID = '01HZY3K8V9Q2W4E6R7T8Y9X0AB';
export const COMMITMENT_ADDRESS = finalityCommitmentAddress(JOB_ID);
// The block that includes the CREATE, in seconds as the node reports it, and the first observation after it in ms.
export const BLOCK_SECONDS = 1_790_000_010;
export const FIRST_OBSERVATION_MS = 1_790_000_020_000;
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
 * `messageFor(hash)` (the bare hash by default). `writer` is `{ owner, sign }`.
 */
export function signedCreate(artifact, { messageFor = (hash) => hash, writer = SELLER, logicalAddress = COMMITMENT_ADDRESS, artifactKind = 'FinalityCommitmentRecord' } = {}) {
  const programName = logicalToStorageProgramName(logicalAddress), storageAddress = deriveStorageAddress(writer.owner, programName, 1, '');
  const content = { type: 'storageProgram', from: writer.owner, from_ed25519_address: writer.owner, to: storageAddress, amount: 0, nonce: 1, timestamp: 1_790_000_000_000,
    network: PINS.network, chainIdentity: PINS.chainIdentity, transaction_fee: { network_fee: 1, rpc_fee: 1, additional_fee: 0, rpc_address: null },
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress, encoding: 'json', salt: '', data: artifact,
      metadata: { logicalAddress, contentHash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)), artifactKind,
        networkBinding: { network: PINS.network, chainIdentity: PINS.chainIdentity, pinVersion: PINS.pinVersion } } }] };
  const hash = sha256Hex(JSON.stringify(content));
  const signature = Buffer.from(writer.sign(Buffer.from(messageFor(hash), 'utf8'))).toString('hex');
  return { hash, content, signature: { type: 'ed25519', data: `0x${signature}` } };
}

const reply = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

/**
 * The node world. `facts` holds the node's current answers (native, tx, block, networkInfo), each changeable by a test.
 * `failures` maps a read name ('binding', 'storage', 'getTxByHash', 'getNetworkInfo', 'getBlockByNumber') to the
 * error its fetch throws or the HTTP status it answers; `failBindingAfterStorage` fails only the chain-identity read
 * that follows the native storage read. `hold(name)` returns a release function and keeps that read pending until it
 * is called. With `settlement`, the source is the SettlementEvidence transport for the pay-dem phase.
 */
export async function offeredCommitmentNode({ record: given, projection: givenProjection, settlement = false } = {}) {
  const record = given ?? await signedRecord(), projection = givenProjection ?? signedCreate(record);
  const op = projection.content.data[1];
  const facts = {
    native: { success: true, storageAddress: op.storageAddress, owner: projection.content.from, programName: op.programName, data: structuredClone(op.data),
      metadata: structuredClone(op.metadata), createdByTx: projection.hash, interactionTxs: [projection.hash] },
    tx: { ...structuredClone(projection), status: 'confirmed', blockNumber: 7 },
    block: { number: 7, status: 'confirmed', hash: 'a'.repeat(64), content: { timestamp: BLOCK_SECONDS, ordered_transactions: [projection.hash] },
      validation_data: { TEST: 'single-node-observation', chainIdentity: PINS.chainIdentity } },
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
    if (message === 'getBlockByNumber' && data.blockNumber === 0) return answer('binding', reply({ result: 200, response: { number: 0, status: 'confirmed', hash: PINS.chainIdentity, content: {} } }));
    const known = { getTxByHash: facts.tx, getNetworkInfo: facts.networkInfo, getBlockByNumber: facts.block,
      searchStoragePrograms: [{ storageAddress: facts.native.storageAddress, programName: facts.native.programName }] };
    if (!Object.hasOwn(known, message)) throw new Error(`TEST node: unexpected read ${message}`);
    return answer(message, reply({ result: 200, response: known[message] }));
  };
  const journal = { get: async () => null, put: async () => { throw new Error('TEST read-only journal'); }, entries: async () => [], withWalletLock: (_key, work) => work() };
  const context = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: PINS.transportAuthority, connectionId: 'TEST-connection' };
  const options = { boundary: readOnlyBoundary, expected: PINS, journal, now: () => FIRST_OBSERVATION_MS, fetchImpl,
    transportOwner: { getContext: () => ({ ...context }), acquireConnectionFence: () => ({ context: { ...context }, release() {} }) } };
  const sourceCapability = settlement
    ? createDevnetSettlementTransport({ ...options, settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-offered' } })
    : createDevnetAgreementTransport(options);
  return {
    sourceCapability, facts, trace, projection, record,
    /** The source reads after the chain-identity reads are removed. */
    sites: () => trace.filter((name) => name !== 'binding'),
    /** The anchored tuple the seller observed at FIRST_OBSERVATION_MS; the trace starts empty after it. */
    async offer() {
      const seller = createDemosSr2Adapter({ rpcUrl: PINS.endpoint, sourceCapability, journal: createInMemoryDemosSr2Journal(), now: () => FIRST_OBSERVATION_MS });
      const read = await seller.read(COMMITMENT_ADDRESS, { expectedWriter: SELLER.claim, expectedArtifactKind: 'FinalityCommitmentRecord', signedProjection: projection });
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
