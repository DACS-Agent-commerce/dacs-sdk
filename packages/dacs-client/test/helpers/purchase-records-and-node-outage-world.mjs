// The worlds of purchase-records-and-node-outage.test.mjs: a wallet whose approvals, signatures and broadcasts are counted, the
// signed Agreements and payment records it writes, and a listing and a balance read by the shipped readers from a directory and
// a node that can go down. The wallet session, its journal, the wallet bridge and the readers are the real ones.
import { setPurchaseAdmission } from './wire-client-fixture.mjs';
import { createPrivateKey, sign } from 'node:crypto';
import { registerHooks } from 'node:module';
import { contentHash, paymentEvidenceAddress, signedBytes } from '@kynesyslabs/dacs';
import { fixtureListing, fixtureLocator, summaryFor } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { gateWorld, inPass } from './effect-gate-world.mjs';
import { finalizedWorld } from './finalized-node-world.mjs';
import { buildCountingSigns } from './keystore-world.mjs';
import { compositionWorld, NOW } from './public-composition-world.mjs';
import { fakeNode } from './public-demos-reader-node.mjs';
import { agreementRequest, T0 } from './tp1-node-fixture.mjs';
const { createDemosSr2WalletBridge } = await import('../../src/dacs/demos-sr2-wallet-bridge.mjs');
const { createDirectoryClient } = await import('../../src/dacs/directory.mjs');
const { createDemosChainReader } = await import('../../src/dacs/chain.mjs');
const { buildNativeTransferPayload } = await import('../../src/dacs/wallet-transactions.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');

// The shipped listing verifier refuses every payment rail while purchases are switched off. This copy of it alone reads the rail
// as the shipped display reader does, without that hold; its checks and reads are the shipped ones.
const src = (path) => new URL(`../../src/dacs/${path}`, import.meta.url).href;
const OPEN_VERIFIER = src('verification.mjs?open-rail');
const OPEN_LISTING = `export * from '${src('listing.mjs')}';
  import { validateListing as read, displayRailResolution } from '${src('listing-read-only.mjs')}';
  export const validateListing = (listing, options) => read(listing, { ...options, loadRailResolution: displayRailResolution });`;
registerHooks({ resolve: (specifier, context, next) => (context.parentURL === OPEN_VERIFIER && specifier === './listing.mjs'
  ? { url: `data:text/javascript,${encodeURIComponent(OPEN_LISTING)}`, shortCircuit: true } : next(specifier, context)) });
const { createListingVerifier } = await import(OPEN_VERIFIER);

const PAYMENT_PHASE = 2;
const PAYEE = `0x${'2'.repeat(64)}`;
// The seller key of the Agreement fixture.
const SELLER_KEY = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 2)]), format: 'der', type: 'pkcs8' });

/**
 * A buyer's wallet over a journal file. `marks()` counts what it approved, signed and sent so far; `write(input)` writes an
 * artifact to the chain through the wallet bridge.
 */
export async function buyerWallet(t) {
  const approvals = [];
  const w = await finalizedWorld(t, { input: { approve: async (request) => { approvals.push(request); return true; } } });
  const signed = await buildCountingSigns(t, w);
  return { w, approvals, marks: () => ({ approvals: approvals.length, signatures: signed.inSign, broadcasts: w.node.broadcasts.length }),
    write: (input) => walletBridge(w, w.journal).anchor(input) };
}

/** A seller's wallet, which may also write payment records. It writes in a pass, as a seller host does. */
export async function sellerWallet(t) {
  const approvals = [];
  const w = await gateWorld(t, { sessionOptions: { approve: async (request) => { approvals.push(request); return true; } } });
  return { w, approvals, marks: () => ({ approvals: approvals.length, signatures: w.signsInsideSign, broadcasts: w.node.broadcasts.length }),
    write: (input) => inPass(w, () => walletBridge(w, w.journal()).anchor(input)) };
}

const walletBridge = (w, journal) => createDemosSr2WalletBridge({ rpcUrl: w.owner.currentLocal().endpoint, network: w.session.wallet.getWriteProfile().network,
  journal, walletFactory: w.session.walletFactory, sourceCapability: w.session.transport, now: () => T0 });

export const payment = (w, { amountOs = '2500000000' } = {}) => ({ method: 'sendTransaction',
  params: [buildNativeTransferPayload({ from: w.session.wallet.getPublicAccount().address, to: PAYEE, amountOs, nonce: 1, timestamp: T0, encoding: 'os-string' })] });

/** Holds the node's answer to the next broadcast: `reached` resolves when it arrived, `release()` lets the node answer. */
export function holdBroadcast(node) {
  let arrive, release;
  const reached = new Promise((resolve) => { arrive = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  node.intercept = async ({ body }) => {
    if (body?.params?.[0]?.extra !== 'broadcastTx') return;
    arrive();
    await released;
  };
  return { reached, release };
}

/** The buyer's Agreement with `change` made to its terms before both parties sign it. */
export async function signedAgreement(w, change = () => {}) {
  const { owner: writer, logicalAddress, transaction } = (await agreementRequest(w, { complete: true })).params[0];
  const { signatures: [buyer, seller], ...terms } = transaction.content.data[1].data;
  change(terms);
  const message = `dacs-payee-bound-agreement:v1:${contentHash(terms)}`;
  const { data } = await w.session.wallet.request({ method: 'sign', params: [message] });
  const signatures = [{ ...buyer, value: Buffer.from(data.signature, 'hex').toString('base64url') },
    { ...seller, value: sign(null, Buffer.from(message), SELLER_KEY).toString('base64url') }];
  return { writer, artifactKind: 'Agreement', logicalAddress, artifact: { ...terms, signatures } };
}

/** The seller's payment record. `change` edits it before the seller's wallet signs it, or with `otherKey` another key. */
export async function paymentRecord(w, { change = () => {}, rail = 'demos-native:DEM', addressJob, signer, otherKey = false } = {}) {
  const writer = `did:demos:agent:${w.session.wallet.getPublicAccount().address.slice(2)}`, jobId = '01M5YKPJG0248H248H248H248H';
  const record = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', paymentTxRefs: [{ kind: 'demos', txHash: 'a'.repeat(64), blockNumber: 1 }],
    paymentAmount: { amount: '1', currency: 'DEM' }, settlementFinality: { model: 'bft-final', finalityObservedAt: T0 }, observedAt: T0 };
  change(record);
  const message = Buffer.from(signedBytes('dacs-evidence:v1:', contentHash(record))).toString('utf8');
  const { data } = await inPass(w, () => w.session.wallet.request({ method: 'sign', params: [message] }));
  const value = otherKey ? sign(null, Buffer.from(message), SELLER_KEY) : Buffer.from(data.signature, 'hex');
  return { writer, artifactKind: 'SettlementEvidence', logicalAddress: paymentEvidenceAddress(addressJob ?? jobId, rail, PAYMENT_PHASE),
    artifact: { ...record, signature: { algorithm: 'ed25519', signer: signer ?? writer, value: value.toString('base64url') } } };
}

/**
 * `seller`'s signed listing, in a directory and stored on a node, read by the shipped listing verifier. The node answers with the
 * stored listing, or with what `node.answer()` returns or throws.
 */
export function listedOnNode(seller, now) {
  const listing = fixtureListing(seller, { listingId: 'TEST-listing', now }), node = { answer: null };
  const summary = summaryFor(listing, fixtureLocator('TEST-listing'), { observedAt: now });
  const directory = createDirectoryClient({ origin: 'https://directory.example.test',
    fetchImpl: async (url) => Response.json(new URL(url).pathname.endsWith('/listings') ? { listings: [summary], total: 1 } : listing) });
  const stored = { success: true, data: listing, owner: seller.address, programName: 'TEST-listing' };
  const chain = createDemosChainReader({ rpcUrl: 'https://rpc.example.test', network: 'testnet',
    fetchImpl: async () => (node.answer ? node.answer() : Response.json(stored)) });
  return { node, contentHash: contentHash(listing), verify: createListingVerifier({ directory, chain, now: () => now }).verify };
}

/**
 * A buyer without a purchase, on a host that reads amounts as `encoding`. The shipped reader reads the balance from a node that
 * answers `node.balance` and fees that make 11.5 DEM the least a start needs. `effects()` is what is saved and asked so far.
 */
export async function buyerWithBalance(t, encoding) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const world = await compositionWorld(t), seller = createEphemeralWallet(), node = { balance: null };
  const answers = { getAddressInfo: () => ({ balance: node.balance }), getNetworkParameters: () => ({ networkFee: 1, rpcFee: 1, additionalFee: 0 }) };
  const source = fakeNode({ answer: ({ message }) => answers[message]?.() }), { getAddressBalance, getTransactionFees } = source.reader();
  const { db, ops, coordinates, store, protocol, accountId, wallet } = world;
  const service = createPurchaseService({ paymentInclusionMarginMs: 180_000, db, ops, coordinates, store, protocol, chain: Object.assign(world.chain, { getAddressBalance, getTransactionFees }),
    accounts: { listWallets: () => [{ address: wallet.address }] }, verifier: listedOnNode(seller, NOW), challenges: {}, purposes: { APPROVE_PURCHASE: 'TEST' },
    config: { demAmountEncoding: encoding, publicOrigin: 'https://portal.example.invalid' }, now: () => NOW, feeCeilingOs: '18000000000' });
  return { node, balanceReads: () => source.requests.filter((message) => message === 'getAddressInfo').length,
    start: () => service.prepare({ accountId, listingId: 'TEST-listing', version: 1, seller: seller.claim, idempotencyKey: 'TEST-start', protocol: 'dacs-sr2-wallet-agreement' }),
    effects: () => [world.rows(), world.counters.sellerLookups, world.native.calls.length, world.native.writes.length] };
}
