// The composed kit host on loopback (the kit's own commitment fixture and startSellerHost) and a client-signed way to reach it.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } from '../../packages/dacs-seller/test/helpers/commitment-fixture.mjs';
import { NOW, buyer, seller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { onWindowDeployment } from '../../packages/dacs-seller/test/helpers/order-deployment.mjs';
import { hostAuthority } from '../../packages/dacs-seller/test/helpers/kit-wallet-session.mjs';
import { startSellerHost } from '../../packages/dacs-seller/src/host.mjs';
import { KIT_TP1_VET_MODE } from '../../packages/dacs-seller/test/helpers/seller-vet-mode.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from '../../packages/dacs-seller/test/helpers/wire-buyer.mjs';
import { fetchAsHost, proxyListener } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { createSellerTransportClientAuth } from '../../packages/dacs-client/test/helpers/legacy-seller-client-auth.mjs';
import { SELLER_TRANSPORT_HEADER } from '../../packages/dacs-client/test/helpers/old-seller-transport.mjs';

// The kit host's delegated-session key: a fixed 32-byte TEST value, so a restart on the same directory reopens the same sessions.
const TEST_KEY = Buffer.from('TEST'.repeat(8));

/**
 * Starts the kit's composed host over the kit's fixture capabilities in the factory form: a `dataDirectory` in `changes` replaces the
 * top-level one, every other member of `changes` replaces a member of the factory's result, and the factory opens the wallet-session port
 * and the payment-evidence journal under the host's lease. Both are released when the test ends, whether it passes or fails.
 * `changes.delegatedSessions` (`true`, or `{ encryptionKey }`) opts the host into delegated sessions; absent, it is the Base host.
 */
export async function composedKitHost(t, changes = {}) {
  const fixture = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT });
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-kit-client-host-'));
  // The fixture's agent options that the host does not take (it owns its directory and Vet mode and builds its own challenge ledger) are left out,
  // and so is the fixture's early commitment setting, so the host leaves that route unmounted unless `changes` sets it.
  const config = { ...fixture.config };
  const { nativeArtifactAnchor } = config;
  for (const key of ['durableDirectory', 'commitOnSignature', 'nativeArtifactAnchor', 'challengeLedger', 'vetMode']) delete config[key];
  const { dataDirectory: directory = dataDirectory, delegatedSessions, ...members } = changes;
  const delegated = delegatedSessions === true ? { encryptionKey: Uint8Array.from(TEST_KEY) } : delegatedSessions && typeof delegatedSessions === 'object' ? delegatedSessions : undefined;
  const builtCapabilities = async (lease) => ({ ...withoutPaymentEvidence(config), ...paymentEvidenceFor(lease),
    artifactAnchor: nativeArtifactAnchor, ...hostAuthority(), listener: proxyListener(), ...members });
  // The seller key signs the session answers itself, as the delegated test world does: the fixture's read-only role does not serve that purpose.
  const buildCapabilities = delegated === undefined ? builtCapabilities : async (lease) => {
    const built = await builtCapabilities(lease), { signer } = built;
    const readOnlyAnswerSigner = async (request) => (request.purpose === 'session-answer' ? Object.freeze({ claim: signer.claim, sign: (bytes) => signer.sign(bytes) }) : signer.readOnlyAnswerSigner(request));
    return { ...built, signer: { ...signer, readOnlyAnswerSigner } };
  };
  const host = await onWindowDeployment(startSellerHost, { dataDirectory: directory, ...(delegated === undefined ? {} : { delegatedSessions: delegated }), buildCapabilities });
  t.after(async () => { await host.close(); await rm(dataDirectory, { recursive: true, force: true }); });
  return { fixture, host, dataDirectory };
}

/** Legacy buyer signing fixture for the unflipped kit host cases. */
export const clientAuthFor = (host) => createSellerTransportClientAuth({ buyerSigner: { claim: buyer.claim, sign: buyer.signBytes }, seller: seller.claim,
  resolveJob: () => ({ listingPin: host.listingPin, agreementHash: sha256Hex('kit-client-host-agreement') }), now: () => NOW });

/** One client-signed POST to `host`: the status, the answer text and whether the answer carries a seller signature. */
export async function postSigned(host, auth, path, body) {
  const text = JSON.stringify(body);
  const { header } = await auth.request(path, body, text);
  return postHeader(host, path, header, text);
}

/** One POST of `text` to `host` under an already-built header: the status, the answer text and whether the answer carries a seller signature. */
export async function postHeader(host, path, header, text) {
  const response = await fetchAsHost()(host.url + path, { method: 'POST', headers: { 'content-type': 'application/json', [SELLER_TRANSPORT_HEADER]: header }, body: text });
  return { status: response.status, text: await response.text(), signed: response.headers.has(SELLER_TRANSPORT_HEADER) };
}

/** A request for `path` that the fixture's buyer signs under the wire domain, for the job and Agreement hash it names: `{ payload, header, text }`. */
export async function wireSignedRequest(host, path, body, { jobId, agreementHash }) {
  const signer = (wallet) => ({ claim: wallet.claim, sign: wallet.signBytes });
  const buyerWire = await wireBuyer({ buyer: signer(buyer), seller: signer(seller), listingPin: host.listingPin, clock: () => NOW });
  return buyerWire.signRequest(path, body, { jobId, agreementHash });
}
