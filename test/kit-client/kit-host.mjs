// The composed kit host on loopback (the kit's own commitment fixture and startSellerHost) and a client-signed way to reach it.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } from '../../packages/dacs-seller/test/helpers/commitment-fixture.mjs';
import { NOW, buyer, seller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { hostAuthority } from '../../packages/dacs-seller/test/helpers/kit-wallet-session.mjs';
import { KIT_TP1_VET_MODE, startSellerHost } from '../../packages/dacs-seller/src/host.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from '../../packages/dacs-seller/test/helpers/wire-buyer.mjs';
import { fetchAsHost, proxyListener } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { createSellerTransportClientAuth } from '../../packages/dacs-client/test/helpers/legacy-seller-client-auth.mjs';
import { SELLER_TRANSPORT_HEADER } from '../../packages/dacs-client/test/helpers/old-seller-transport.mjs';

/**
 * Starts the kit's composed host over the kit's fixture capabilities in the factory form: a `dataDirectory` in `changes` replaces the
 * top-level one, every other member of `changes` replaces a member of the factory's result, and the factory opens the wallet-session port
 * and the payment-evidence journal under the host's lease. Both are released when the test ends, whether it passes or fails.
 */
export async function composedKitHost(t, changes = {}) {
  const fixture = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT });
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-kit-client-host-'));
  // The fixture's agent options that the host does not take (it owns its directory and Vet mode and builds its own challenge ledger) are left out,
  // and so is the fixture's early commitment setting, so the host leaves that route unmounted unless `changes` sets it.
  const config = { ...fixture.config };
  const { nativeArtifactAnchor } = config;
  for (const key of ['durableDirectory', 'commitOnSignature', 'nativeArtifactAnchor', 'challengeLedger', 'vetMode']) delete config[key];
  const { dataDirectory: directory = dataDirectory, ...members } = changes;
  const host = await startSellerHost({ dataDirectory: directory, buildCapabilities: async (lease) => ({ ...withoutPaymentEvidence(config), ...paymentEvidenceFor(lease),
    artifactAnchor: nativeArtifactAnchor, ...hostAuthority(), listener: proxyListener(), ...members }) });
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
