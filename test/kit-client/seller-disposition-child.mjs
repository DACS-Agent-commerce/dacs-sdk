// Unshipped test child: a buyer process of its own that buys from the installed seller through the public purchase entries,
// reaching the seller only through its loopback listener with the Listing's public Host, and the node only through the buyer's
// HTTPS proxy. disposition-world.mjs starts it under the fixture loader's environment and the kit-client loader, and drives it
// one JSON line at a time. Every seller request it sends is recorded with its exact header and body bytes and the answer's, so
// the parent can check what the seller answered without trusting the buyer's own reading of it.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { canonicalize, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TP1_CAPABILITIES, TP1_COMMIT_PHASE, openWireEnvelope,
  verifyEndpointProof, verifyWireResponse, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { delegatedCommandBody } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { agreementTerms } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { bindFixture } from '../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs';
import { createEphemeralWallet } from '../../packages/dacs-client/test/fixtures/wallet.mjs';
import { fetchAsHost } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { beginCompletedPurchase, driveCompletedPurchase, openCompletedBuyerWorld, payCompletedPurchase, protocolStatus, savedOperation, submitCompletedAgreement,
  worldWireContext } from './client-purchase.mjs';

/** A fresh command for the same payment, retaining its authorization and scope. */
export function freshPaymentCommand(protocol, payment) {
  return delegatedCommandBody(protocol, randomUUID(), PAYMENTS_PATH, payment.body.payload, payment.scope.agreementHash);
}

// The discovery read's deadline: the world's open fails when the seller does not serve its document in time.
const DISCOVERY_TIMEOUT_MS = 10_000;
const PAYMENTS_PATH = DACS_SELLER_HTTP_PATHS.payments;
const COMMANDS_PATH = DACS_SELLER_SESSION_PATHS.commands;
// The header in which the seller returns the request it derived from the buyer's delegated command.
const DERIVED_REQUEST_HEADER = 'x-dacs-derived-request';
const HELD_REPLY_ATTEMPTS = 3;
// The recorder of each open world: every seller request it sent, in order.
const recorders = new WeakMap();
const b64 = (bytes) => (bytes === null ? null : Buffer.from(bytes).toString('base64'));

/**
 * The seller access of a buyer world without a node, for the installed seller's listener `route` (`{ url, publicOrigin }`, sent by
 * the parent): `{ sellerEndpointProof, sellerRoute }`. The proof reads the served discovery document through
 * `fixture.fetchAsHost` with the Listing's authority as Host, within DISCOVERY_TIMEOUT_MS, and verifies it with
 * `verifyEndpointProof` under the world's binding and connection, the installed Listing's eligibility and the
 * `readCommitmentReceipt` the world passes, unchanged. It rejects a non-200 answer and every refusal of the check.
 */
export function installedSellerAccess({ route, fixture }) {
  const sellerRoute = Object.freeze({ url: route.url, publicOrigin: route.publicOrigin });
  const sellerEndpointProof = async ({ binding, local, listingPin, publicEndpoint, now, readCommitmentReceipt }) => {
    const response = await fixture.fetchAsHost({ authority: new URL(publicEndpoint).host })(`${sellerRoute.url}${DACS_SELLER_DISCOVERY_PATH}`,
      { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
    if (response.status !== 200) throw new Error(`TEST-installed-discovery:${response.status}`);
    const { listing } = fixture, listed = { seller: fixture.sellerClaim, publicEndpoint, listingPin };
    const readListingEligibility = () => ({ ...listed, pricingKind: listing.pricing.kind, negotiation: 'negotiate-fixed-price', commitPhase: TP1_COMMIT_PHASE, rail: 'pay-dem',
      delivery: TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' }, output: TP1_CAPABILITIES.output, buyerRequestInput: false, notBefore: listing.validity.notBefore,
      expiresAt: listing.validity.notAfter });
    return verifyEndpointProof(new Uint8Array(await response.arrayBuffer()), { listing: listed, binding, local, now, readListingEligibility,
      ...(readCommitmentReceipt === undefined ? {} : { readCommitmentReceipt }) });
  };
  return { sellerEndpointProof, sellerRoute };
}

// The text of a request body, which the client sends as a string.
const textOf = (body) => (typeof body === 'string' ? body : Buffer.isBuffer(body) ? body.toString('utf8') : undefined);

// The request `entry` names on its route: a delegated command is named by the Base route its body carries.
function routeOf(entry) {
  if (entry.path !== COMMANDS_PATH) return entry.path;
  const text = textOf(entry.request.body);
  if (text === undefined) return entry.path;
  try {
    const route = JSON.parse(text)?.body?.route;
    return typeof route === 'string' ? route : entry.path;
  } catch { return entry.path; }
}

// The seller's derived request header `{ envelope, request }`.
const derivedOf = (header) => JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));

// The seller's signed answer to a delegated command `{ header, status, body }` whose derived request header is `derived`: the
// derived request envelope is opened and the answer verified against it, with the world's own admission and clock read now.
// Resolves `{ verified: true, receipt }` or `{ verified: false, code }` with the wire's refusal code.
async function verifyCommandAnswer(world, { derived, header, status, body }) {
  const { admission, now } = worldWireContext(world);
  try {
    const { envelope } = derivedOf(derived);
    const opened = await openWireEnvelope(Buffer.from(canonicalize(envelope)).toString('base64url'), 'request',
      { binding: admission.binding, local: admission.currentLocal(), purchaseProfile: admission.binding.profile, principal: envelope.payload.buyer });
    return { verified: true, receipt: await verifyWireResponse(opened.payload, { binding: admission.binding, local: admission.currentLocal(), header, status, body, now: now() }) };
  } catch (error) { return { verified: false, code: error?.code ?? null }; }
}

// A `fetchAsHost` that records each request in `recorded` as `{ path, route, port, host, request: { headers, header, body }, response:
// { status, header, derived, body }, verified }`, `verified` being `control.verified(entry)` for an answer the seller signed as a
// delegated command (null otherwise). `control.next(route)` is asked when the request arrives, so a slow seller answer cannot
// outlast the buyer's deadline before the change is taken; it may give, for that request, `{ reply }` (answer these bytes instead of
// the seller's) or `{ held }` (keep the seller's own reply until the `held` promise resolves; the connector the buyer sends through
// ends its wait at the buyer's own request deadline).
function recordingFetchAsHost(recorded, control) {
  return ({ authority }) => {
    const send = fetchAsHost({ authority });
    return async (url, init = {}) => {
      const target = new URL(url), headers = Object.fromEntries(new Headers(init.headers));
      const entry = { path: target.pathname, port: Number(target.port), host: authority, request: { headers, header: headers[DACS_SELLER_HTTP_HEADER.toLowerCase()] ?? null,
        body: init.body ?? null }, response: null };
      entry.route = routeOf(entry);
      recorded.push(entry);
      const change = control.next(entry.route);
      const response = await send(url, init);
      entry.response = { status: response.status, header: response.headers.get(DACS_SELLER_HTTP_HEADER), derived: response.headers.get(DERIVED_REQUEST_HEADER),
        body: new Uint8Array(await response.arrayBuffer()) };
      entry.verified = entry.response.header === null ? null : await control.verified(entry);
      if (change?.held) await change.held;
      const reply = change?.reply ?? entry.response, answerHeaders = new Headers(response.headers);
      answerHeaders.set('content-type', 'application/json');
      if (reply.header === null || reply.header === undefined) answerHeaders.delete(DACS_SELLER_HTTP_HEADER); else answerHeaders.set(DACS_SELLER_HTTP_HEADER, reply.header);
      if (reply.derived === undefined || reply.derived === null) answerHeaders.delete(DERIVED_REQUEST_HEADER); else answerHeaders.set(DERIVED_REQUEST_HEADER, reply.derived);
      return new Response(reply.body, { status: reply.status, headers: answerHeaders });
    };
  };
}

/**
 * Drives one purchase of `world` (opened by this module) through the public entries to the seller's first payments answer:
 * `beginCompletedPurchase`, then `beforeFirstCreate({ operationId, jobId, railId, phaseIndex, terms })` (the planned Agreement's
 * job, rail, payment phase and terms) before the Agreement is signed, `submitCompletedAgreement`, `payCompletedPurchase` (one
 * `sendNativePayment`), `beforeReport({ operationId, jobId })` once the payment is issued, and one `reportWalletResult`. Resolves
 * `{ operationId, token, jobId, agreementHash, paymentHash, httpStatus, answer, outer, wire: { payload, request: { headers, header, body },
 * header, derived, status, body }, verified, receipt, paymentsRequests }` for the first payments command the report sent; `answer` is
 * the seller's inner answer inside the command answer, `outer` the whole command answer, and `payload` the request the seller derived
 * from the command. `verified` is true only when the derived request and the signed answer check; `paymentsRequests` counts the
 * payments commands the report sent. Throws `driver-agreement-mismatch` before `beforeFirstCreate` when the planned Agreement is not
 * the purchase's, and `TEST-no-payments-request:<the saved protocol state as JSON>` when the report sent none.
 */
export async function driveRejectedPurchase(world, { beforeFirstCreate, beforeReport }) {
  const recorded = recorders.get(world);
  const purchase = await beginCompletedPurchase(world), { operationId, token } = purchase, operation = purchase.planned.operation;
  const agreement = operation.state.protocol.planned.draft, terms = agreementTerms(agreement);
  if (agreement.jobId !== purchase.jobId || terms.rail !== operation.terms.rail || !Number.isSafeInteger(terms.paymentPhaseIndex)
    || operation.state.protocol.planned.plan.agreementHash !== purchase.agreementHash) throw new Error('driver-agreement-mismatch');
  await beforeFirstCreate({ operationId, jobId: agreement.jobId, railId: terms.rail, phaseIndex: terms.paymentPhaseIndex, terms });
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase, { hooks: {} });
  const from = recorded.length;
  await beforeReport?.({ operationId, jobId: agreement.jobId });
  const report = await world.service.reportWalletResult({ operationId, token, txHash: sent.data.hash });
  const payments = recorded.slice(from).filter((entry) => entry.route === PAYMENTS_PATH);
  if (payments.length === 0) throw new Error(`TEST-no-payments-request:${JSON.stringify(report.operation.state.protocol)}`);
  const [{ request, response }] = payments, outer = JSON.parse(Buffer.from(response.body).toString('utf8'));
  const payload = derivedOf(response.derived).envelope.payload;
  const { verified, receipt = null } = await verifyCommandAnswer(world, { derived: response.derived, ...response });
  return { operationId, token, jobId: purchase.jobId, agreementHash: purchase.agreementHash, paymentHash: sent.data.hash, httpStatus: response.status,
    answer: outer.result.answer, outer, wire: { payload, request: { headers: request.headers, header: request.header, body: request.body }, ...response }, verified, receipt,
    paymentsRequests: payments.length };
}

// The JSON form of a captured exchange: bytes as base64.
const exchangeJson = ({ path, route, port, host, request, response }, index) => ({ index, path, route, port, host, request: { header: request.header, body: request.body },
  response: response === null ? null : { status: response.status, header: response.header, derived: response.derived ?? null, body: b64(response.body) } });

// `answer` with one body byte changed: the first 'e' of its text becomes 'f', which keeps the JSON readable.
const alteredBody = (body) => { const bytes = Buffer.from(body); bytes[bytes.indexOf(0x65)] = 0x66; return new Uint8Array(bytes); };

// `header` (a signed response envelope) with its signature replaced by another key's signature over the same signed bytes.
function resignedHeader(header) {
  const envelope = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')), other = createEphemeralWallet();
  envelope.signature = Buffer.from(other.signBytes(wireEnvelopeSigningBytes(envelope.payload))).toString('base64url');
  return Buffer.from(canonicalize(envelope)).toString('base64url');
}

// The child's own copies of the replies a passive read may be handed instead of the seller's genuine signed rejection.
const answerVariants = (genuine) => ({ unsigned: { ...genuine, header: null }, resigned: { ...genuine, header: resignedHeader(genuine.header) },
  altered: { ...genuine, body: alteredBody(genuine.body) } });

// Drops the purchase's retained commitment CREATE from its saved row, so its own receipt reader answers indeterminate before any
// source read: the state of a purchase with no usable kept commitment bytes.
function dropRetainedCommitment(world, operationId, address) {
  const saved = savedOperation(world, operationId), retained = saved.state.protocol.chainReadback ?? {};
  if (!Object.hasOwn(retained, address)) throw new Error('TEST-no-reader:no-retained-commitment-create');
  const kept = { ...retained };
  delete kept[address];
  world.ops.transition(operationId, saved.status, saved.status, { state: { protocol: { ...saved.state.protocol, chainReadback: kept } },
    event: 'protocol_chain_readback_cleared' });
}

// The purchase state a passive read leaves: the public status's protocol part and the saved row's status and stage.
function purchaseState(world, { operationId, token }) {
  const protocol = protocolStatus(world, { operationId, token }), saved = savedOperation(world, operationId);
  return { status: saved.status, stage: saved.state.protocol?.stage ?? null, payment: protocol.payment ?? null, paymentRecovery: protocol.paymentRecovery ?? null,
    nativeEvidence: saved.state.protocol?.nativeEvidence ?? null, delivery: saved.state.protocol?.delivery ?? null, settlement: saved.state.protocol?.settlement ?? null,
    terms: { jobId: saved.terms.protocol.jobId, rail: saved.terms.rail, phaseIndex: saved.state.protocol?.planned?.draft?.terms?.payoutBindings?.[0]?.phaseIndex ?? null } };
}

// One call's outcome: its result, or its thrown error's `{ name, code, message }`.
async function outcomeOf(call) {
  try { return { result: await call() }; } catch (error) { return { error: { name: error?.name ?? null, code: error?.code ?? null, message: String(error?.message ?? error) } }; }
}

/**
 * The child's program. `input` gives the `init` line `{ dbPath, journalPath, buyerEventsPath, buyerRpcEndpoint, sellerAuthority,
 * route, fixture: { listing, listingPin, sellerClaim, sellerPublicEndpoint, buyerClaim }, mnemonic }` (the buyer phrase as base64
 * UTF-8), then one command per line; each gets one JSON answer line on `output`, `{ type: <command>, ... }` or `{ type: 'failed',
 * error }`. Commands: `open { paths?, access, sellerRequestTimeoutMs? }` (access 'installed', 'none', 'wrong-origin' or 'no-reader';
 * 'no-reader' drops the purchase's retained commitment CREATE before its payments report, so its own receipt reader cannot
 * authenticate the offered commitment);
 * `drive` (driveRejectedPurchase, reporting `{ type: 'identifiers', ... }` at its seed point and waiting for `seeded` or `stop`);
 * `replay` (the first answer's request sent again as captured); `variants`; `recheck { variant? }` (variant 'unsigned', 'resigned',
 * 'altered' or 'held', a held reply lasting until the buyer's request deadline or `release`); `release`; `state`; `requests`; `complete { stopAfterFirstClaim? }`
 * (driveCompletedPurchase with that option, reporting `{ type: 'prepared', operationId, token }` right after prepare);
 * `resume { operationId, token }` (the purchase service's retained-command retry);
 * `reaskPayment { operationId }` (the last payment's unchanged scope and payload under a new command ID); `close`. `state` reads the purchase `drive` made, or the one its `{ operationId, token }` name.
 * Resolves 0 after
 * `close` or the end of input, with every world closed and the phrase zero-filled.
 */
export async function runDispositionChild(input, output) {
  // The loader's network trap admits a socket opened by host and port alone; the default agent's carries a null socket path.
  http.globalAgent = new (class extends http.Agent { createConnection(options, done) { return connect({ host: options.host, port: options.port }, done); } })();
  const say = (value) => output.write(`${JSON.stringify(value)}\n`);
  const lines = createInterface({ input })[Symbol.asyncIterator]();
  const next = async () => { const { value, done } = await lines.next(); return done ? null : JSON.parse(value); };
  const init = await next(), mnemonic = new Uint8Array(Buffer.from(init.mnemonic, 'base64'));
  const recorded = [], changes = [];
  let world = null, drive = null, releaseHeld = () => {}, noReader = false;
  const control = { next: (route) => (route === PAYMENTS_PATH ? changes.shift() ?? null : null),
    verified: async (entry) => (await verifyCommandAnswer(world, { derived: entry.response.derived, ...entry.response })).verified };
  // A recorded exchange with whether its answer verified when it arrived (null for an unsigned request or no answer). A delegated
  // command answer carries the Base route's answer inside `result.answer`; the exchange reports that answer's own body, as the
  // older direct route did.
  const checked = (entry, index) => {
    const exchange = exchangeJson(entry, index);
    if (exchange.response === null) return { ...exchange, verified: entry.verified ?? null };
    let answer;
    try {
      const body = JSON.parse(Buffer.from(entry.response.body).toString('utf8'));
      if (body !== null && typeof body === 'object' && body.request !== undefined && body.result !== null && typeof body.result === 'object') answer = body.result.answer;
    } catch { /* not a delegated command answer */ }
    return answer === undefined ? { ...exchange, verified: entry.verified ?? null }
      : { ...exchange, response: { ...exchange.response, body: b64(Buffer.from(canonicalize(answer))) }, verified: entry.verified ?? null };
  };
  const commands = {
    async open({ paths = {}, access, sellerRequestTimeoutMs }) {
      await world?.close();
      world = null;
      const { binding, currentLocal } = await bindFixture();
      const fixture = { ...init.fixture, buyerFixtureIdentity: { mnemonic: Uint8Array.from(mnemonic) }, profileBinding: binding, currentLocal,
        fetchAsHost: recordingFetchAsHost(recorded, control) };
      const installed = installedSellerAccess({ route: init.route, fixture });
      const sellerAccess = { installed, none: undefined, 'wrong-origin': { ...installed, sellerRoute: Object.freeze({ ...installed.sellerRoute, publicOrigin: 'https://other.example.invalid' }) },
        'no-reader': { ...installed, sellerEndpointProof: (proofInput) => installed.sellerEndpointProof({ ...proofInput, readCommitmentReceipt: undefined }) } }[access];
      const sent = recorded.length;
      world = await openCompletedBuyerWorld({ dbPath: init.dbPath, journalPath: init.journalPath, buyerEventsPath: init.buyerEventsPath, ...paths, fixture, now: () => Date.now(),
        buyerRpcEndpoint: init.buyerRpcEndpoint, sellerAuthority: init.sellerAuthority, sellerAccess, ...(sellerRequestTimeoutMs === undefined ? {} : { sellerRequestTimeoutMs }) });
      recorders.set(world, recorded);
      noReader = access === 'no-reader';
      return { buyerAddress: world.wallet.getPublicAccount().address, sentAtOpen: recorded.length - sent };
    },
    async drive() {
      drive = await driveRejectedPurchase(world, { beforeFirstCreate: async (identifiers) => {
        say({ type: 'identifiers', ...identifiers });
        if ((await next())?.type !== 'seeded') throw new Error('TEST-drive-stopped');
      }, beforeReport: async ({ operationId, jobId }) => {
        if (noReader) dropRetainedCommitment(world, operationId, finalityCommitmentAddress(jobId));
      } });
      return { ...drive, wire: { ...drive.wire, body: b64(drive.wire.body) } };
    },
    async replay() {
      const { request } = drive.wire, url = `${init.route.url}${COMMANDS_PATH}`;
      const sent = await fetchAsHost({ authority: new URL(init.fixture.sellerPublicEndpoint).host })(url, { method: 'POST', headers: request.headers, body: request.body });
      const answer = { status: sent.status, header: sent.headers.get(DACS_SELLER_HTTP_HEADER), derived: sent.headers.get(DERIVED_REQUEST_HEADER),
        body: new Uint8Array(await sent.arrayBuffer()) };
      return { ...answer, body: b64(answer.body), ...(await verifyCommandAnswer(world, answer)) };
    },
    async variants() {
      const variants = answerVariants(drive.wire);
      const codes = {};
      for (const [name, variant] of Object.entries(variants)) codes[name] = await verifyCommandAnswer(world, variant);
      const flippedHeader = { ...drive.wire, header: `${drive.wire.header.startsWith('e') ? 'f' : 'e'}${drive.wire.header.slice(1)}` };
      codes.flippedHeader = await verifyCommandAnswer(world, flippedHeader);
      return { codes };
    },
    async recheck({ variant }) {
      const from = recorded.length, { operationId, token } = drive;
      let outcome = null, unserved = 0;
      // The buyer's whole request budget (one second for a held reply) also covers its storage reads and signing. On a slow host it can
      // run out before the request is dispatched; that attempt sends nothing and the change is unserved, so the recheck is made again.
      for (let tries = 0; tries < HELD_REPLY_ATTEMPTS; tries += 1) {
        if (variant === 'held') changes.push({ held: new Promise((resolve) => { releaseHeld = resolve; }) });
        else if (variant !== undefined) changes.push({ reply: answerVariants(drive.wire)[variant] });
        outcome = await outcomeOf(async () => { const result = await world.service.protocolRecheck({ operationId, token }); return { status: result.operation.status, attempt: result.operation.state.protocol.attempts?.at(-1) ?? null }; });
        unserved = changes.splice(0).length;
        if (variant !== 'held' || unserved === 0 || outcome.result?.attempt?.dispatched !== false) break;
      }
      return { outcome, paymentsRequests: recorded.slice(from).filter((entry) => entry.route === PAYMENTS_PATH).length, unserved, state: purchaseState(world, drive) };
    },
    async release() { releaseHeld(); await new Promise((resolve) => { setImmediate(resolve); }); return { state: purchaseState(world, drive) }; },
    async state({ operationId = drive?.operationId, token = drive?.token }) { return { state: purchaseState(world, { operationId, token }) }; },
    async requests() { return { requests: await Promise.all(recorded.map(checked)) }; },
    async complete({ stopAfterFirstClaim }) {
      const from = recorded.length, onPrepared = (ids) => say({ type: 'prepared', ...ids });
      const outcome = await outcomeOf(() => driveCompletedPurchase(world, { onPrepared, stopAfterFirstClaim }));
      const payments = await Promise.all(recorded.slice(from).filter((entry) => entry.route === PAYMENTS_PATH).map(checked));
      return { mode: 'completed', payments, outcome: outcome.result ?? outcome.error };
    },
    async reaskPayment({ operationId }) {
      const previous = recorded.findLast((entry) => entry.route === PAYMENTS_PATH), from = recorded.length;
      const body = freshPaymentCommand(savedOperation(world, operationId).state.protocol, JSON.parse(textOf(previous.request.body)));
      // A new command asks about the same payment; replaying the old ID instead reconciles its original reservation.
      await recordingFetchAsHost(recorded, control)({ authority: new URL(init.fixture.sellerPublicEndpoint).host })(`${init.route.url}${COMMANDS_PATH}`,
        { method: 'POST', headers: previous.request.headers, body: canonicalize(body), signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
      return { sellerAnswers: recorded.slice(from).map(checked) };
    },
    async resume({ operationId, token }) {
      const from = recorded.length, outcome = await outcomeOf(() => world.service.protocolRecheck({ operationId, token }));
      const sellerAnswers = await Promise.all(recorded.slice(from).map(checked));
      const protocol = protocolStatus(world, { operationId, token });
      return { mode: 'resumed', recheck: outcome.result ?? null, status: { protocol: { payment: protocol.payment ?? null, paymentRecovery: protocol.paymentRecovery ?? null,
        stage: protocol.stage ?? null }, status: savedOperation(world, operationId).status }, sellerAnswers, outcome: outcome.result ? { status: outcome.result.operation.status } : outcome.error };
    },
  };
  try {
    for (let command = await next(); command !== null && command.type !== 'close'; command = await next()) {
      const done = await outcomeOf(() => commands[command.type](command));
      say(done.error ? { type: 'failed', command: command.type, error: done.error } : { type: command.type, ...done.result });
    }
    return 0;
  } finally {
    releaseHeld();
    await world?.close();
    mnemonic.fill(0);
    say({ type: 'closed' });
  }
}
