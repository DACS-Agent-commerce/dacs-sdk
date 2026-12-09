// `doctor --running`: the two checks only a running seller answers, both through its public origin. The served certificate is
// read from the peer of one admitted TLS connection; the signed discovery document is fetched through the public HTTPS fetch,
// bounded again here, and verified against the Listing the Listing check confirmed from the chain. Neither reads a local file.
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, TP1_CAPABILITIES, TP1_COMMIT_PHASE, verifyEndpointProof } from '@kynesyslabs/dacs/wire';
import { createDacsPublicHttpsFetchV1 } from '@kynesyslabs/dacs-node/public-fetch';
import { listingPin, protocolSupport } from '../dacs/purchase-protocol.mjs';
import { CERT_RENEWAL_MARGIN_DAYS, certificateDaysLeft, checkResult, failedCheck } from './doctor-result.mjs';
import { withAdmittedTlsConnection } from './public-tls.mjs';

const SERVED_CERTIFICATE = 'served-certificate', SIGNED_DISCOVERY = 'signed-discovery';
const TLS_PROBE_DEADLINE_MS = 10_000;
// One deadline over the discovery fetch and the read of its body.
const DISCOVERY_DEADLINE_MS = 10_000;
const DISCOVERY_MAX_BYTES = DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes;
// The shapes of a failure code shown as it is: the public TLS helper's, the public fetch's, a wire or discovery refusal's, and a
// platform's (a socket or certificate code), which is shown only as detail.
const PUBLIC_TLS_CODE = /^public-tls-[a-z-]{1,40}$/, PUBLIC_FETCH_CODE = /^public-fetch-[a-z-]{1,40}$/;
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/, PLATFORM_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const passed = (name, evidence) => checkResult(name, 'PASS', undefined, undefined, evidence);
const platformCode = (error) => (typeof error?.code === 'string' && PLATFORM_CODE.test(error.code) ? error.code : undefined);
const discoveryFailure = (code, detail) => Object.assign(new Error(code), { code, ...(detail === undefined ? {} : { detail }) });

// The served certificate's result: it must name `host` and have more than the renewal margin left at `nowMs`.
function servedCertificateResult(certificate, host, nowMs) {
  const validTo = certificate instanceof X509Certificate ? Date.parse(certificate.validTo) : Number.NaN;
  if (!Number.isFinite(validTo)) return failedCheck(SERVED_CERTIFICATE, 'certificate_unavailable');
  const named = isIP(host) === 0 ? certificate.checkHost(host) : certificate.checkIP(host);
  if (named === undefined) return failedCheck(SERVED_CERTIFICATE, 'certificate_wrong_host');
  const evidence = { daysLeft: certificateDaysLeft(validTo, nowMs) };
  return evidence.daysLeft <= CERT_RENEWAL_MARGIN_DAYS ? failedCheck(SERVED_CERTIFICATE, 'certificate_near_expiry', undefined, evidence) : passed(SERVED_CERTIFICATE, evidence);
}

// A failed probe: platform TLS refusing the host is certificate_wrong_host, the helper's own refusals keep their code, and any
// other connection or certificate failure keeps its platform code as detail.
function certificateFailure(error) {
  if (error?.code === 'ERR_TLS_CERT_ALTNAME_INVALID') return failedCheck(SERVED_CERTIFICATE, 'certificate_wrong_host', error.code);
  if (typeof error?.code === 'string' && PUBLIC_TLS_CODE.test(error.code)) return failedCheck(SERVED_CERTIFICATE, error.code);
  return failedCheck(SERVED_CERTIFICATE, 'certificate_connection_failed', platformCode(error));
}

// The certificate the public origin serves, read from the admitted connection's peer while it is open.
async function checkServedCertificate(publicOrigin, nowMs, tlsDependencies) {
  const { hostname } = new URL(publicOrigin);
  const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  try {
    return await withAdmittedTlsConnection({ origin: publicOrigin, deadlineMs: TLS_PROBE_DEADLINE_MS }, tlsDependencies,
      (socket) => servedCertificateResult(socket.getPeerX509Certificate(), host, nowMs));
  } catch (error) {
    return certificateFailure(error);
  }
}

// The body's bytes, counted before any decoding: past DISCOVERY_MAX_BYTES the stream is cancelled. Each read races `deadline`.
async function boundedBody(reader, deadline) {
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) return Buffer.concat(chunks, total);
      if (!(value instanceof Uint8Array)) throw discoveryFailure('discovery_body_unreadable');
      total += value.byteLength;
      if (total > DISCOVERY_MAX_BYTES) throw discoveryFailure('discovery_body_too_large');
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
}

// The discovery document's bytes from `publicOrigin`, with one deadline over the GET and its body. A response that arrives
// after the deadline has its body cancelled.
async function readDiscoveryBytes(publicOrigin, dependencies) {
  const fetchDiscovery = createDacsPublicHttpsFetchV1({ timeoutMs: DISCOVERY_DEADLINE_MS, maxBytes: DISCOVERY_MAX_BYTES, dependencies });
  let timer;
  const deadline = new Promise((resolve, reject) => { timer = setTimeout(() => reject(discoveryFailure('discovery_timeout')), DISCOVERY_DEADLINE_MS); });
  const responding = fetchDiscovery(new URL(DACS_SELLER_DISCOVERY_PATH, publicOrigin).href, { method: 'GET', redirect: 'error' });
  try {
    let response;
    try { response = await Promise.race([responding, deadline]); } catch (error) {
      responding.then((late) => late.body?.cancel(), () => {}).catch(() => {});
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw discoveryFailure('discovery_http_refused', String(response.status));
    }
    if (response.body === null) throw discoveryFailure('discovery_body_unreadable');
    return await boundedBody(response.body.getReader(), deadline);
  } finally {
    clearTimeout(timer);
  }
}

// The eligibility decision for `listing`, from the chain-confirmed Listing and seller.json's service: only a configured
// fixed-text service and a Listing the kit's purchase protocol supports get one, with the Listing's own window.
function listingEligibility(config, listing) {
  if (config.service.kind !== 'fixed-text' || !protocolSupport(listing).supported) return null;
  return { seller: listing.seller.identity.presentedBy, publicEndpoint: listing.seller.publicEndpoint, listingPin: listingPin(listing), pricingKind: 'fixed',
    negotiation: 'negotiate-fixed-price', commitPhase: TP1_COMMIT_PHASE, rail: 'pay-dem', delivery: TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' },
    output: TP1_CAPABILITIES.output, buyerRequestInput: false, notBefore: listing.validity.notBefore, expiresAt: listing.validity.notAfter };
}

function discoveryFailureResult(error) {
  if (typeof error?.reasonCode === 'string' && PUBLIC_FETCH_CODE.test(error.reasonCode)) return failedCheck(SIGNED_DISCOVERY, error.reasonCode);
  if (typeof error?.code === 'string' && REFUSAL_CODE.test(error.code)) {
    return failedCheck(SIGNED_DISCOVERY, error.code, typeof error.detail === 'string' && REFUSAL_CODE.test(error.detail) ? error.detail : undefined);
  }
  return failedCheck(SIGNED_DISCOVERY, 'discovery_unreachable', platformCode(error));
}

// The public origin's signed discovery document, verified by the wire against the chain-confirmed `listing`.
async function checkSignedDiscovery({ config, listing, binding, local, now, localReadinessCauses }, discoveryDependencies) {
  if (listing === null) return failedCheck(SIGNED_DISCOVERY, 'listing_publication_unconfirmed');
  let proof;
  try {
    const bytes = await readDiscoveryBytes(config.publicOrigin, discoveryDependencies);
    const verified = { seller: listing.seller.identity.presentedBy, publicEndpoint: listing.seller.publicEndpoint, listingPin: listingPin(listing) };
    proof = await verifyEndpointProof(bytes, { listing: verified, binding, local, now, readListingEligibility: () => listingEligibility(config, listing) });
  } catch (error) {
    return discoveryFailureResult(error);
  }
  if (proof.ready) return passed(SIGNED_DISCOVERY);
  return failedCheck(SIGNED_DISCOVERY, 'seller_not_ready', undefined, localReadinessCauses.length > 0 ? { item: localReadinessCauses } : undefined);
}

/**
 * The running checks, as `[served-certificate, signed-discovery]` results; neither throws. The served certificate is read from
 * one admitted TLS connection to `config.publicOrigin` within 10 s: it fails certificate_unavailable, certificate_wrong_host,
 * certificate_near_expiry (with `daysLeft`), a `public-tls-*` code, or certificate_connection_failed with the platform code as
 * detail. Signed discovery fails listing_publication_unconfirmed when `listing` (the Listing check's confirmed Listing) is
 * null. Otherwise it GETs the origin's discovery document through the public HTTPS fetch, with one 10 s deadline over the GET
 * and its body and at most 16 KiB counted before decoding (discovery_timeout, discovery_body_too_large, a `public-fetch-*`
 * code, discovery_http_refused with the status), and verifies it with the wire against `listing`, `binding` and `local` at
 * `now`, failing with the wire's code. A verified `ready: false` fails seller_not_ready, with `localReadinessCauses` as its
 * items. `discoveryDependencies` and `tlsDependencies` replace the public fetch's and the TLS helper's production pairs.
 */
export async function checkRunningSeller({ config, listing, binding, local, now, localReadinessCauses }, { discoveryDependencies, tlsDependencies } = {}) {
  const certificate = await checkServedCertificate(config.publicOrigin, now, tlsDependencies);
  const discovery = await checkSignedDiscovery({ config, listing, binding, local, now, localReadinessCauses }, discoveryDependencies);
  return [certificate, discovery];
}
