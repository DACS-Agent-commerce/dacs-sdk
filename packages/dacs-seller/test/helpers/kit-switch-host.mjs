import { onWindowDeployment } from './order-deployment.mjs';
// A composed seller host for the guard's re-hold tests (kit-operation-switch.test.mjs): the factory-form host over the
// commitment fixture with the seller key's three roles counted apart, its wallet session over one scripted node, and a spied
// artifact anchor whose commitment CREATE can be one an earlier process retained (retained-create-recovery.mjs). The same
// composition as the KILL tests' host (seller-kill-boundaries.test.mjs), with no KILL controls: the guard is the test's to flip.
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

const { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } = await import('./commitment-fixture.mjs');
const { ORCHESTRATOR_MODE } = await import('./proposal-admission-fixture.mjs');
const { NOW, buyer, fixtureRecord, seller } = await import('./protocol-fixture.mjs');
const { enrollment, scriptedNode, testWalletSession } = await import('./kit-wallet-session.mjs');
const { FIXTURE_ENDPOINT, wireBuyer } = await import('./wire-buyer.mjs');
const { LISTING_AUTHORITY, proxyListener } = await import('./listener-host.mjs');
const { integrityRoleOf, readOnlyRoleOf } = await import('./agent-signing.mjs');
const { contributionVerifier } = await import('../../src/dacs/purchase-protocol.mjs');
const { startSellerHost } = await import('../../src/host.mjs');

const PATHS = DACS_SELLER_HTTP_PATHS;
const BUYER = { claim: buyer.claim, sign: buyer.signBytes };
const SELLER = { claim: seller.claim, sign: seller.signBytes };

// The seller key's three roles, each counted on its own: effect signatures, read-only answers and integrity records.
function countedRoles(counts) {
  const role = (name) => ({ claim: seller.claim, sign: (bytes) => { counts[name] += 1; return seller.signBytes(bytes); } });
  const roles = role('effect');
  roles.integritySigner = integrityRoleOf(role('integrity'));
  roles.readOnlyAnswerSigner = readOnlyRoleOf(role('readOnly'));
  return roles;
}

/**
 * The host world. `start()` starts a host over the same data directory and node (each start is a restart of the one before it);
 * `counts` holds the key roles' signatures; `anchor.pending`, when set to a `pendingCreate`, answers the commitment CREATE's
 * retained reads, and `anchor.reads` and `anchor.publishes` record what the host asked of its anchor; `executes()` counts the
 * node's confirmTx and broadcastTx calls. Every host is closed and the data directory removed when the test ends.
 */
export async function switchHost(t) {
  const f = await commitmentFixture(t, { vetMode: ORCHESTRATOR_MODE, publicEndpoint: FIXTURE_ENDPOINT });
  const dataDirectory = realpathSync(await mkdtemp(join(tmpdir(), 'TEST-switch-host-')));
  const { nativeArtifactAnchor, ...config } = f.config;
  for (const name of ['challengeLedger', 'durableDirectory', 'commitOnSignature', 'vetMode']) delete config[name];
  const counts = { effect: 0, integrity: 0, readOnly: 0 }, node = scriptedNode(), hosts = [];
  const anchor = { pending: null, reads: [], publishes: [] };
  const spiedAnchor = { ...nativeArtifactAnchor,
    publish: async (input) => { anchor.publishes.push(input.artifactKind); return nativeArtifactAnchor.publish(input); },
    readRetained: async (input, readOptions) => {
      anchor.reads.push({ artifactKind: input.artifactKind, resend: readOptions?.resend === true });
      if (anchor.pending && input.artifactKind === 'FinalityCommitmentRecord') return anchor.pending.readWith(readOptions);
      return nativeArtifactAnchor.readRetained(input, readOptions);
    } };
  const options = { dataDirectory, buildCapabilities: async (lease) => ({ ...withoutPaymentEvidence(config), ...paymentEvidenceFor(lease), signer: countedRoles(counts), artifactAnchor: spiedAnchor,
    walletSession: testWalletSession({ node }).walletSession, participantImplementations: enrollment(), listener: proxyListener(), now: () => NOW }) };
  t.after(async () => { for (const host of hosts) await host.close().catch(() => {}); await rm(dataDirectory, { recursive: true, force: true }); });
  return { f, counts, node, anchor, dataDirectory,
    start: async () => { const host = await onWindowDeployment(startSellerHost, options); hosts.push(host); return host; },
    current: () => hosts.at(-1),
    executes: () => node.calls.filter((message) => message === 'confirmTx' || message === 'broadcastTx').length };
}

/** Sends `text` to `host` at `path` with the Listing's Host header; resolves `{ status, header, bytes }`. */
export const post = (host, path, { method = 'POST', headers = {}, text } = {}) => new Promise((resolve, reject) => {
  const sent = httpRequest(`${host.url}${path}`, { method, headers: { host: LISTING_AUTHORITY, ...headers } }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, header: res.headers[DACS_SELLER_HTTP_HEADER], bytes: Buffer.concat(chunks) }));
  });
  sent.on('error', reject);
  sent.end(text);
});
const postSigned = async (host, signed) => ({ ...await post(host, signed.payload.path, { headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header }, text: signed.text }), payload: signed.payload });

/**
 * A job whose context `host` admitted over its wire. Each method sends one freshly signed request to the world's latest host
 * (`current()`, `host` until a restart) and resolves the answer:
 * `propose()`, `state()` (a state read), `cosignedState()` (the read that carries the seller's Agreement co-signature once the
 * proposal is answered) and `commit()`; `anchorAgreement(answer)` anchors the Agreement both parties signed from the seller's
 * proposal answer, and `verify(answer)` checks a signed answer under the binding (it rejects an unsigned or forged one).
 */
export async function admittedJob(w, host, jobId) {
  const body = await w.f.proposal(host, jobId);
  const { agreementHash } = body.transportIdentity;
  const buyerWire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock: () => NOW });
  const send = async (path, request, scope = { jobId, agreementHash }) => postSigned(w.current(), await buyerWire.signRequest(path, request, scope));
  return {
    verify: (answer) => buyerWire.authentication(() => null).verifyResponse(answer.payload, { header: answer.header, status: answer.status, responseBytes: answer.bytes }),
    propose: () => send(PATHS.proposals, body),
    state: () => send(PATHS.state, { transportIdentity: { jobId, buyer: buyer.claim, seller: seller.claim, agreementHash } }),
    cosignedState: () => send(PATHS.state, { transportIdentity: body.transportIdentity }),
    commit: () => send(PATHS.commitments, { jobId }),
    anchorAgreement: async (answer) => {
      const agreement = await finalizeFixedPriceAgreementContributions(body.proposal.plan, [body.proposal.buyerContribution, JSON.parse(answer.bytes).contribution], contributionVerifier);
      w.f.controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(agreement.jobId), agreement, buyer);
    } };
}
