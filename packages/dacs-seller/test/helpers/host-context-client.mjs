import { onWindowDeployment } from './order-deployment.mjs';
// Unshipped fixture: a buyer that reaches a started seller host over loopback HTTP, and a context provider capability with every callback
// the host needs. The buyer signs the challenge and the context request through the wire, delegated to a session key, or itself with `direct`.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { AGREEMENT_CONTEXT_SOURCE } from '../../src/dacs/agreement-context-consumer.mjs';
import { createDemDeliveryContext } from '../../src/dacs/dem-delivery-context-consumer.mjs';
import { provenUnsignedAbsence } from '../../src/dacs/native-dem-delivery-consumer.mjs';
import { purchaseSupport } from '../../src/dacs/listing.mjs';
import { KIT_TP1_VET_MODE, startSellerHost } from '../../src/host.mjs';
import { isSellerWalletSession } from '../../src/devnet-demo/seller-wallet-session.mjs';
import { commitmentFixture, paymentEvidenceFor } from './commitment-fixture.mjs';
import { presentationFor } from './context-wire-world.mjs';
import { HOST_CONTEXT_CALLBACKS, presentContextAnswer } from './host-context-callbacks.mjs';
import { JOB, NOW, buyer, seller, testWallet } from './protocol-fixture.mjs';
import { hostAuthority } from './kit-wallet-session.mjs';
import { TEST_CONNECTION, authorityReader } from './wire-authority-fixture.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from './wire-buyer.mjs';
import { fetchAsHost, proxyListener } from './listener-host.mjs';

const DELEGATION_LEAD_MS = 30_000;
const DELEGATION_LIFETIME_MS = 3_600_000;
const signerOf = (wallet) => ({ claim: wallet.claim, sign: wallet.signBytes });

export { presentContextAnswer };

/** The fixture's artifact anchor with the devnet anchor's no-intent proof: an address with no retained CREATE is proven unsigned. */
export const provingNoIntent = (anchor) => ({ ...anchor, readRetained: async (query, options) => {
  const read = await anchor.readRetained(query, options);
  return query.proofOfNoIntent === true && read.status === 'absent' ? provenUnsignedAbsence('TEST no CREATE intent') : read;
} });

/** Waits until the settled context row of `jobId` under `dataDirectory` has released its hold, then marks that release pending again in the store. */
export async function holdReleaseAgain(dataDirectory, jobId) {
  const db = new Database(join(dataDirectory, 'transport', 'transport.sqlite'));
  try {
    const pending = db.prepare(`SELECT json_extract(record, '$.cleanup.releasePending') AS pending FROM kit_context_admissions WHERE jobId = ? AND state = 'settled'`);
    for (let turn = 0; turn < 1000 && pending.get(jobId)?.pending !== 0; turn++) await new Promise((resolve) => setImmediate(resolve));
    if (pending.get(jobId)?.pending !== 0) throw new Error('TEST the settled row never released its hold');
    db.prepare(`UPDATE kit_context_admissions SET record = json_set(record, '$.cleanup.releasePending', json('true')) WHERE jobId = ?`).run(jobId);
  } finally { db.close(); }
}

/** A registered context capability in the host's Vet mode; `overrides` replace only the callbacks they name. */
export const contextCapability = (overrides = {}) => createDemDeliveryContext({ authority: 'TEST-host-context', vetMode: KIT_TP1_VET_MODE, resolveSeller: async () => null,
  resolveBuyer: async (input) => presentContextAnswer(input), ...HOST_CONTEXT_CALLBACKS, ...overrides });

/**
 * The kit's commitment fixture composed through `startSellerHost` with a complete context capability. `start(changes)` starts a host on the one
 * data directory in the factory form, `startHost({ dataDirectory, buildCapabilities })`: a `dataDirectory` in `changes` replaces the top-level
 * one, and every other member of `changes` replaces a member of the factory's result. The factory opens the wallet-session port and the
 * payment-evidence journal under the host's lease. Every host it started is closed, and the directory removed, when the test ends.
 * A `publicEndpoint` is put in the Listing, so the host serves its discovery document there.
 */
export async function contextHostFixture(t, { publicEndpoint = FIXTURE_ENDPOINT, startHost = startSellerHost } = {}) {
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint, deferPaymentEvidence: true });
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-host-context-'));
  // The agent options the host does not take: it owns its directory, Vet mode and challenge ledger. Without the early commitment
  // setting the host leaves that route unmounted.
  const { nativeArtifactAnchor, ...config } = f.config;
  for (const key of ['durableDirectory', 'commitOnSignature', 'vetMode', 'challengeLedger']) delete config[key];
  const hosts = [];
  const start = async ({ dataDirectory: directory = dataDirectory, ...changes } = {}) => {
    const host = await onWindowDeployment(startHost, { dataDirectory: directory, buildCapabilities: async (lease) => ({ ...config, ...paymentEvidenceFor(lease), artifactAnchor: nativeArtifactAnchor,
      ...hostAuthority(), demDeliveryContext: contextCapability(), listener: proxyListener(),
      ...(isSellerWalletSession(changes.walletSession) ? { newOrdersUntil: config.listing.validity.notAfter } : {}), ...changes }) });
    hosts.push(host);
    return host;
  };
  t.after(async () => { for (const host of hosts) await host.close().catch(() => {}); await rm(dataDirectory, { recursive: true, force: true }); });
  return { ...f, config, start, dataDirectory, buyerFor: (host, options) => hostBuyer(host, f.config.listing, { jobId: JOB, ...options }) };
}

/**
 * A buyer for `host` (`ca` is the trust for a host in tls mode). `challenge(jobId)` posts the signed challenge request,
 * `context(jobId, nonce)` the signed context request over that challenge, and `requestContext(jobId)` both; each answers
 * `{ status, text, body, signed }`. Requests are delegated to a session key; `{ delegated: false }` signs the context request with the
 * buyer's own key instead; with `direct` the buyer signs each request itself, with no session delegation. `scopeFor(jobId)` is the
 * challenge scope the buyer sends, and `admit(jobId)` the first admission a proposal needs. `connection` and `readAuthority` are the buyer's own (the fixture authority by default). `signChallenge(jobId, options)` signs a
 * challenge request without sending it, `signContext(jobId, nonce, options)` the context request over that nonce, `signedChallenge(jobId)` does the
 * same as `signChallenge` and answers `{ path, header, text }`, `post(path, signed, { headers })` sends a signed request as it is, with any extra `headers` (its answer also carries the
 * response `header` and the request `payload`, and `verify(answer)` resolves when its response signature verifies under the buyer's binding), and `send(path, jobId, body)` signs `body` under a new envelope at the buyer's clock and posts it. Each
 * request sent is also pushed, as `{ url, init }`, onto `requests` when given. `orderProfile` signs under another profile than the build's. `agent` is the `fetchAsHost` option.
 */
export async function hostBuyer(host, listing, { jobId: defaultJob, ca, buyer: buyerKey = buyer, seller: sellerKey = seller, clock = () => NOW, requests,
  connection = () => ({ ...TEST_CONNECTION }), readAuthority = authorityReader(), direct = false, agent, orderProfile = null }) {
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: connection(), readAuthority });
  const session = testWallet(99), support = purchaseSupport(listing);
  const wire = await wireBuyer({ buyer: signerOf(buyerKey), seller: signerOf(sellerKey), listingPin: host.listingPin, clock, connection, readAuthority, orderProfile });
  const scopeFor = (jobId) => ({ source: AGREEMENT_CONTEXT_SOURCE, wallet: buyerKey.address, jobId, buyer: buyerKey.claim, seller: sellerKey.claim, listingPin: host.listingPin,
    rail: { railId: 'demos-native:DEM', railVersion: 1 }, payee: support.payee, price: support.price, generatedAt: clock() });
  const delegationFor = (jobId) => {
    const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyerKey.claim, sessionPublicKey: session.claim.slice('did:demos:agent:'.length), seller: sellerKey.claim,
      listingPin: host.listingPin, jobId, notBefore: clock() - DELEGATION_LEAD_MS, expiresAt: clock() + DELEGATION_LIFETIME_MS, profile: orderProfile ?? binding.profile };
    return { payload, signature: buyerKey.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload))).toString('base64url') };
  };
  const sign = (path, jobId, body, { delegated = !direct } = {}) => wire.signRequest(path, body, { jobId, agreementHash: sha256Hex(canonicalize(body.scope)),
    delegation: delegated ? delegationFor(jobId) : null, signer: signerOf(delegated ? session : buyerKey), text: JSON.stringify(body) });
  const hostFetch = fetchAsHost({ ca, agent, ...(listing.seller.publicEndpoint ? { authority: new URL(listing.seller.publicEndpoint).host } : {}) });
  const post = async (path, signed, { signal, headers = {} } = {}) => {
    const init = { method: 'POST', headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header, ...headers }, body: signed.text, signal };
    requests?.push({ url: host.url + path, init });
    const response = await hostFetch(host.url + path, init);
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text), signed: response.headers.has(DACS_SELLER_HTTP_HEADER), header: response.headers.get(DACS_SELLER_HTTP_HEADER), payload: signed.payload };
  };
  // Resolves when the answer's response signature verifies, under the buyer's binding, for the request it answers.
  const verify = (answer) => wire.authentication(() => null).verifyResponse(answer.payload, { header: answer.header, status: answer.status, responseBytes: Buffer.from(answer.text) });
  // `options.signal` lets the caller abandon the request.
  const send = async (path, jobId, body, options) => post(path, await sign(path, jobId, body, options), options);
  const signChallenge = (jobId = defaultJob, options) => sign(DACS_SELLER_HTTP_PATHS.contextChallenge, jobId, { scope: scopeFor(jobId) }, options);
  const signedChallenge = async (jobId = defaultJob) => {
    const signed = await signChallenge(jobId);
    return { path: DACS_SELLER_HTTP_PATHS.contextChallenge, header: signed.header, text: signed.text };
  };
  const challenge = (jobId = defaultJob, options) => send(DACS_SELLER_HTTP_PATHS.contextChallenge, jobId, { scope: scopeFor(jobId) }, options);
  const contextBody = (jobId, nonce) => {
    const bundle = presentationFor(buyerKey, nonce, clock());
    return { scope: { ...scopeFor(jobId), buyerBundleHash: identityBundleHash(bundle) }, buyerIdentityBundle: bundle };
  };
  const signContext = (jobId, nonce, options) => sign(DACS_SELLER_HTTP_PATHS.context, jobId, contextBody(jobId, nonce), options);
  const context = async (jobId, nonce, options) => {
    const body = contextBody(jobId, nonce);
    return { ...await send(DACS_SELLER_HTTP_PATHS.context, jobId, body, options), bundle: body.buyerIdentityBundle };
  };
  const requestContext = async (jobId = defaultJob, options) => {
    const issued = await challenge(jobId);
    if (issued.status !== 200) throw new Error(`TEST the challenge was refused: ${issued.text}`);
    return context(jobId, issued.body.sessionNonce, options);
  };
  // The first admission a proposal needs: the challenge, then the context request over it. Returns the presentation the host accepted.
  // A refusal is thrown with the code and status the host answered.
  const refusal = (step, answer) => Object.assign(new Error(`TEST the ${step} was refused: ${answer.text}`), {
    code: answer.body?.error, status: answer.status, detail: answer.body?.message,
  });
  const admit = async (jobId = defaultJob) => {
    const issued = await challenge(jobId);
    if (issued.status !== 200) throw refusal('challenge', issued);
    const answered = await context(jobId, issued.body.sessionNonce);
    if (answered.status !== 200) throw refusal('context request', answered);
    return answered.bundle;
  };
  return { challenge, context, requestContext, scopeFor, admit, send, signChallenge, signContext, signedChallenge, post, verify, verifyDiscovery: wire.verifyDiscovery };
}
