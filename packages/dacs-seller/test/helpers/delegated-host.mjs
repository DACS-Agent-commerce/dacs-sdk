// Test world for paid delegated commands: the real delegated host (the seamed host module) started by the native payment world over
// its scripted Demos node, wallet journal, Listing, clock, seller and buyer. The buyer's session steps (begin, bootstrap and identity)
// are built here over that one host, Listing, clock and buyer, and every later step goes through the installed
// `POST /dacs/v1/sessions/commands` route. The endpoint proof, the command path and the HTTP handler's agent are seen through counters.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, fixedPriceAgreementLogicalAddress,
  identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile, verifyWireResponse } from '@kynesyslabs/dacs/wire';
import { AGREEMENT_CONTEXT_SOURCE } from '../../src/dacs/agreement-context-consumer.mjs';
import { addressForClaim } from '../../src/dacs/demos-claims.mjs';
import { DEM_RAIL, purchaseSupport } from '../../src/dacs/listing.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { DELEGATED_COMMANDS_PATH } from '../../src/dacs/seller-delegated-commands.mjs';
import { sellerContextScopeHash } from '../../src/dacs/seller-transport-auth.mjs';
import { commandOf, derivedOf } from './delegated-command-world.mjs';
import { KEY, seamedSellerHost, transportPath } from './delegated-custody-fixture.mjs';
import { BEGIN_PATH, BOOTSTRAP_PATH, IDENTITY_PATH, LIFETIME_MS, PROOF_DOMAIN, jobOf } from './delegated-session-routes-world.mjs';
import { fetchAsHost } from './listener-host.mjs';
import { nativePaymentWorld } from './native-payment-wire-fixture.mjs';
import { demToOs } from './party-identity.mjs';
import { signatureCommitmentSource, withCommitmentOnSignature } from './signature-commitment-options.mjs';
import { askedToSign, orderState } from './undecided-answer.mjs';
import { TEST_CONNECTION, authorityReader } from './wire-authority-fixture.mjs';

const DERIVED_HEADER = 'x-dacs-derived-request';
const { contextChallenge: CHALLENGE, context: CONTEXT, proposals: PROPOSALS, commitments: COMMITMENTS, commitmentSignature: SIGNATURE, payments: PAYMENTS,
  bundleRequest: BUNDLE_REQUEST, bundleCountersignature: COUNTERSIGNATURE, bundleBuyerCopy: BUYER_COPY } = DACS_SELLER_HTTP_PATHS;
// The agent methods the Base effect routes call, each counted in `counts.baseCalls`: a payment command reaches the delegated payment
// entry, the ordinary payment route the direct one.
const BASE_METHODS = ['receiveProposal', 'commit', 'submitPayment', 'submitDelegatedPayment', 'bundleRequest', 'countersign', 'confirmBuyerCopy'];
// An attempt file of the host's wire journal: one per operation attempt.
const JOURNAL_ATTEMPT = /^o-[0-9a-f]+-\d+$/;
// A countersignature body names a buyer signature; the seller refuses bundle finalization before it reads one.
const TEST_BUYER_SIGNATURE = 'TEST-buyer-countersignature';
// The member of each discovery document that says whether the seller takes new purchases.
const readyOf = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8')).payload.ready;

/**
 * A paid delegated host world. Options: `publishSignedCreates` (default true) as the native world takes it; `listingNotAfterMs`, the
 * Listing's validity after the clock's start (none by default); `maxReservationUnits`, the host's capacity capability (the host's
 * default when absent); `storeAgreement` (default true), false to leave the finalized Agreement out of the native world;
 * `vettedContext` and `sourceBinding` (none by default) as the native world takes them. Each host start calls
 * `onAgent(agent, boundary, handlerOptions)` before building the HTTP handler so a test may wrap its methods or adjust its options.
 * `hostSource(source)` (none by default) rewrites the host's source before the world's own seams; `capabilities(built)` (none by default),
 * which returns the capabilities each host start takes in place of the world's own `built` ones; `ticking` (default false) as the native
 * world takes it, true for a clock that moves with real time; `stampedAt` (its default when absent) as
 * the native world takes it, and so does `deadlineSecAfterCommit`, the Listing's term; `nativeOptions` (none by default), more options of the native
 * world as it takes them; and `commitOnSignature` (default
 * false), true to compose every start of the host with commitment on signature, so its capabilities and command path offer the
 * signature commitment route.
 *
 * Returns:
 * - `session()`: begins, bootstraps and identifies the buyer for the next job; resolves `{ jobId, capability, delegation, scope, bundle,
 *   plan, buyerContribution, agreementHash, txHash }`, which stays usable after `restart()`;
 * - `payload(session, route)`: resolves with the body the Base `route` accepts (proposal, commitment, payment, bundle request,
 *   countersignature, buyer copy, signature commitment), without dispatching or signing; rejects with a `TEST` error for another route,
 *   a commitment or signature commitment before the proposal bound an Agreement, or a payment before `paymentTransfer`. The signature
 *   commitment's is `{ jobId, agreement, signedProjectionText }`: the job's Agreement and the JSON text of the buyer's signed CREATE of
 *   it, built by the scripted node with its keys unsorted;
 * - `paymentTransfer(session)`: the buyer's one transfer of the Agreement's price to its payee on the node; repeats return the same hash;
 * - `command(session, { route, requestId, payload, headers })`: sends the command, with the extra request `headers` (none by default),
 *   and resolves `{ status, text, json, peerHeader, derivedHeader }` (the headers null for an unsigned refusal). A proposal first sends the session's context challenge and context step unless it sent
 *   them, and each must answer 200. A proposal answered `complete` with a bound Agreement hash has its peer header verified, the hash
 *   checked against the plan's, the Agreement finalized into the native world (unless `storeAgreement` is false) and the hash recorded
 *   on the session, which later commands carry in their scope; a failed check rejects with a `TEST` error;
 * - `verifyPeer(text, peerHeader)`: resolves once `peerHeader` verifies as the seller's answer to the signed request the world
 *   received with `text`; rejects for a text the world never received with a derived header;
 * - `restart()`, `lookupWith(fn)`, `createsAt(address)`, `advance(ms)`: the native world's;
 * - `restartOrdinary()`: `restart()` with a host that has no delegated sessions, over the same stores and with the world's `capabilities`
 *   applied to the native world's; the next restart is delegated again;
 * - `counts`: `proofReads` (discovery reads of the endpoint proof), `discoveryReady` (the last read's `ready`), `delegatedSignatures`,
 *   `responseSignatures` (command answers signed), `contextChallenges` (Base context challenges), `commandScopes` (the explicit
 *   resume scope each call of the command path received, in order), `baseCalls` (calls that reached each
 *   agent method of `BASE_METHODS`), `signatureCommitments` (calls that reached the agent's `commitOnSignature`), `buyerTransfers` (the buyer's transfers the node holds), `evidenceSignatures` (the native world's)
 *   and `journalRows` (wire-journal attempts);
 * - `failNextStart()`: the next host start starts the host, closes it and throws; returns `{ host }`, a promise of that closed host;
 * - `holdAfterCompletion()`: the next command that resolves waits after its command path returned (its row completed) and before the
 *   route writes its answer; returns `{ reached, release(error?) }`: `reached` settles once it waits, `release()` lets the answer go
 *   out, and `release(error)` makes the command throw `error`, so the route answers an unsigned refusal instead;
 * - `interceptNextBaseCall(method, replacement)`: the next call to the agent method `method` of `BASE_METHODS`, on this host or a
 *   restarted one, is counted in `counts.baseCalls` and answered by `replacement(...args)` (a throw propagates) in place of the method;
 *   every later call runs the method;
 * - `native`: the native payment world, and `seller` its seller's claim;
 * - `asked`: what the command path asked the key to sign, signed or not, in order (askedToSign), each with `state`, the job's `order` when
 *   the key was asked;
 * - `order(jobId)`: the state of a job's order at the seller, with the seller wallet's number and the CREATEs at the node (orderState);
 * - `agent()`: the seller agent of the host started last.
 * A session of another world is refused with a `TEST` error.
 */
export async function paidDelegatedHostWorld(t, { publishSignedCreates = true, listingNotAfterMs, maxReservationUnits, storeAgreement = true, vettedContext = null, sourceBinding = null,
  commitmentDispatches,
  onAgent, hostSource = (source) => source, capabilities = (built) => built, ticking = false, stampedAt, commitOnSignature = false, deadlineSecAfterCommit, nativeOptions = {} } = {}) {
  if (typeof commitOnSignature !== 'boolean') throw new TypeError('TEST commitOnSignature is a boolean');
  if (commitOnSignature) withCommitmentOnSignature(t);
  let native = null, failing = null, pausing = null, intercepting = null, binding = null, sessionCount = 0, hostAgent = null, ordinary = false;
  const asked = [];
  const counts = { proofReads: 0, discoveryReady: null, delegatedSignatures: 0, responseSignatures: 0, contextChallenges: 0, commandScopes: [], signatureCommitments: 0,
    baseCalls: Object.fromEntries(BASE_METHODS.map((name) => [name, 0])),
    get buyerTransfers() { return native.node.retain().transactions.filter(([, { content }]) => content.type === 'native' && content.from === native.buyerKey.address).length; },
    get evidenceSignatures() { return native.counts.evidenceSignatures; },
    get journalRows() { return readdirSync(join(native.dataDirectory, 'wire-journal')).filter((name) => JOURNAL_ATTEMPT.test(name)).length; } };
  // Two independent passes can race over the same commands and wire journal under the host's single directory lease.
  const wrap = {
    hostSource: (source) => hostSource(commitOnSignature ? signatureCommitmentSource(source) : source)
      // A test that moves the clock after restart can wait for the real startup pass first.
      .replace('    finishOpenPayments();', '    agent.initialPaymentPass = finishOpenPayments();')
      .replace('createOpenPaymentPass({ agent, wire,', 'makePaymentPass({ agent, wire,')
      .replace('const finishOpenPayments =', 'const makePaymentPass = options => { agent.newPaymentPass = () => createOpenPaymentPass(options); return agent.newPaymentPass(); }; const finishOpenPayments ='),
    endpointProof: (create, options) => create({ ...options,
      readDiscovery: async () => { counts.proofReads++; const bytes = await options.readDiscovery(); counts.discoveryReady = readyOf(bytes); return bytes; },
      handle: { ...options.handle, signDelegatedRequest: (input) => { const signed = options.handle.signDelegatedRequest(input); counts.delegatedSignatures++; return signed; } } }),
    delegatedCommand: (create, options) => {
      const made = create(options);
      return { handlers: made.handlers, command: async (ctx) => {
        counts.commandScopes.push(ctx.explicitResumeScope);
        const answer = await made.command({ ...ctx,
          // A replay can stop before the command asks the key to sign the Base answer.
          ...(commitmentDispatches && { dispatchSellerCommand: async (input) => {
            const result = await ctx.dispatchSellerCommand(input);
            if (input.path === COMMITMENTS) commitmentDispatches.push({
              request: { route: input.path, requestId: input.requestId }, status: result.status,
              answer: JSON.parse(result.text), state: order(input.jobId),
            });
            return result;
          } }),
          signCommandAnswer: async (input) => { const ask = askedToSign(input); asked.push({ ...ask, state: order(ask.request.jobId) }); const header = await ctx.signCommandAnswer(input); counts.responseSignatures++; return header; } });
        if (pausing === null) return answer;
        const held = pausing;
        pausing = null;
        held.reach();
        const error = await held.released;
        if (error !== undefined) throw error;
        return answer;
      } };
    },
    handlerOptions: (agent, options, boundary) => {
      hostAgent = agent;
      for (const name of BASE_METHODS) {
        const run = agent[name];
        agent[name] = (...args) => {
          counts.baseCalls[name]++;
          if (intercepting?.method !== name) return run.apply(agent, args);
          const { replacement } = intercepting;
          intercepting = null;
          return replacement(...args);
        };
      }
      onAgent?.(agent, boundary, options);
      const commitOnSignatureRun = agent.commitOnSignature;
      agent.commitOnSignature = (...args) => { counts.signatureCommitments++; return commitOnSignatureRun.apply(agent, args); };
      const { challengeOnWire } = options.context;
      return { ...options, context: { ...options.context, challengeOnWire: (...args) => { counts.contextChallenges++; return challengeOnWire(...args); } } };
    },
  };
  const seamed = await seamedSellerHost(t, wrap);
  // The native world's capabilities, with the world's capacity when it names one. The session routes sign their answers through the
  // seller key's session-answer purpose, which the native world's read-only role does not serve, so the seller key signs those itself.
  const delegatedCapabilities = (buildCapabilities) => async (lease) => {
    const built = await buildCapabilities(lease), { signer } = built;
    const readOnlyAnswerSigner = async (request) => (request.purpose === 'session-answer' ? Object.freeze({ claim: signer.claim, sign: (bytes) => signer.sign(bytes) })
      : signer.readOnlyAnswerSigner(request));
    return capabilities({ ...built, signer: { ...signer, readOnlyAnswerSigner }, ...(maxReservationUnits === undefined ? {} : { maxReservationUnits }) });
  };
  // Every host start is the seamed delegated host. An armed failNextStart closes the started host before it throws, since the native
  // world lists a host only once its start returned.
  const startHost = async ({ dataDirectory, buildCapabilities }) => {
    const running = ordinary ? await seamed.startSellerHost({ dataDirectory, buildCapabilities: async (lease) => capabilities(await buildCapabilities(lease)) })
      : await seamed.startSellerHost({ dataDirectory, delegatedSessions: { encryptionKey: Uint8Array.from(KEY) }, buildCapabilities: delegatedCapabilities(buildCapabilities) });
    if (failing === null) return running;
    const armed = failing;
    failing = null;
    await running.close();
    armed.resolve(running);
    throw new Error('TEST the host start failed after it started');
  };
  native = await nativePaymentWorld(t, { publishSignedCreates, listingNotAfterMs, startHost, vettedContext, sourceBinding, ticking, stampedAt, deadlineSecAfterCommit, ...nativeOptions });
  const { listing, buyerKey: buyer } = native, seller = listing.seller.identity.presentedBy, pin = listingPin(listing);
  const fetch = fetchAsHost({ authority: new URL(listing.seller.publicEndpoint).host });

  // POSTs the canonical `body` to `path` of the running host, with the request headers `headers` too.
  const post = async (path, body, headers = {}) => {
    const response = await fetch(`${native.host().url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: canonicalize(body) });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text), peerHeader: response.headers.get(DACS_SELLER_HTTP_HEADER), derivedHeader: response.headers.get(DERIVED_HEADER) };
  };
  const signed = (domain, value) => buyer.signBytes(Buffer.from(domain + canonicalize(value), 'utf8')).toString('base64url');
  // The begin body for `jobId`: the job's context challenge and the session scope, proven by the buyer.
  const beginBody = (requestId, jobId) => {
    const support = purchaseSupport(listing), at = native.clock();
    const challenge = { source: AGREEMENT_CONTEXT_SOURCE, wallet: addressForClaim(buyer.claim), jobId, buyer: buyer.claim, seller, listingPin: pin,
      rail: { railId: DEM_RAIL.railId, railVersion: DEM_RAIL.railVersion }, payee: support.payee, price: support.price, generatedAt: at };
    const scope = { buyer: buyer.claim, seller, jobId, listingPin: pin, contextScopeHash: sellerContextScopeHash(challenge), agreementHash: null, route: BEGIN_PATH, expiresAt: at + LIFETIME_MS };
    const proof = { requestId, jobId, buyer: buyer.claim, seller, listingPin: pin, scopeHash: sha256Hex(canonicalize(scope)), expiresAt: scope.expiresAt };
    return { requestId, scope, challengeScope: challenge, buyerProof: { payload: proof, signature: signed(PROOF_DOMAIN, proof) } };
  };
  // The buyer's delegation of job `jobId` to the session key `claim`, from a second ago for the session's lifetime.
  const ownBinding = () => binding ??= bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: authorityReader() });
  const delegationFor = async (claim, jobId) => {
    // The buyer names the profile of the wire this process was built with, as its client does.
    const at = native.clock(), { profile } = await ownBinding();
    const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, sessionPublicKey: claim.split(':').at(-1), seller, listingPin: pin, jobId,
      notBefore: at - 1000, expiresAt: at + LIFETIME_MS, profile };
    return { payload, signature: signed(DACS_SELLER_HTTP_DOMAINS.delegation, payload) };
  };
  // The identity bundle the buyer presents for the bootstrap's `sessionNonce`.
  const bundleFor = (sessionNonce) => {
    const unsigned = { bundleVersion: '1', presentedBy: buyer.claim, presentedAt: native.clock(), sessionNonce, claims: [{ ref: buyer.claim }] };
    const signature = buyer.signBytes(Buffer.from(`dacs-bundle-presentation:v1:${identityBundleHash(unsigned)}`, 'utf8')).toString('base64url');
    return { ...unsigned, presentation: { kind: 'per-claim', signatures: [{ ref: buyer.claim, signature }] } };
  };
  // The context routes each session sent and had answered 200, by session; a session is this world's only when it is listed here.
  const sentContext = new WeakMap();
  const owned = (s) => { if (!sentContext.has(s)) throw new Error('TEST the session is not one of this world\'s'); };
  const answered = (step, answer) => { if (answer.status !== 200) throw new Error(`TEST the ${step} step was refused: ${answer.text}`); return answer.json; };

  const session = async () => {
    const n = ++sessionCount, jobId = jobOf(n), begin = beginBody(`TEST-begin-${n}`, jobId);
    const { claim } = answered('begin', await post(BEGIN_PATH, begin));
    const delegation = await delegationFor(claim, jobId);
    const { sessionNonce } = answered('bootstrap', await post(BOOTSTRAP_PATH, { requestId: `TEST-bootstrap-${n}`, scope: begin.scope, claim, delegation }));
    const bundle = bundleFor(sessionNonce);
    const { capability } = answered('identity', await post(IDENTITY_PATH, { requestId: `TEST-identity-${n}`, scope: begin.scope, claim, sessionNonce, delegation, buyerIdentityBundle: bundle }));
    native.takeBuyerBundle(jobId, bundle);
    const scope = { buyer: buyer.claim, seller, jobId, listingPin: pin, contextScopeHash: begin.scope.contextScopeHash, agreementHash: null,
      route: DACS_SELLER_HTTP_PATHS.state, expiresAt: Math.min(begin.scope.expiresAt, delegation.payload.expiresAt) };
    const s = { jobId, capability, delegation, scope, bundle, plan: null, buyerContribution: null, agreementHash: null, txHash: null };
    sentContext.set(s, new Set());
    return s;
  };

  // The proposal body as the buyer's client builds it from the job's vetted input; the plan and the buyer's contribution stay on `s`.
  const proposalBody = async (s) => {
    s.plan = createFixedPriceAgreementSigningPlan(deriveFixedPriceAgreement(await native.inputOf(s.jobId)));
    s.buyerContribution = await createFixedPriceAgreementSignatureContribution(s.plan, 'buyer', { party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes });
    const material = { proposalVersion: '1', plan: s.plan, buyerContribution: s.buyerContribution }, proposal = { ...material, proposalHash: sha256Hex(canonicalize(material)) };
    return { proposal, buyerIdentityBundle: s.bundle,
      transportIdentity: { jobId: s.jobId, planHash: s.plan.planHash, agreementHash: s.plan.agreementHash, buyer: buyer.claim, seller, proposalHash: proposal.proposalHash } };
  };
  const payload = async (s, route) => {
    owned(s);
    if (route === PROPOSALS) return proposalBody(s);
    if ([COMMITMENTS, SIGNATURE].includes(route) && s.agreementHash === null) throw new Error('TEST no Agreement is bound before the commitment');
    if (route === SIGNATURE) return signatureCommitmentPayload(s.jobId);
    if (route === PAYMENTS && s.txHash === null) throw new Error('TEST the payment needs paymentTransfer first');
    if (route === PAYMENTS) return { jobId: s.jobId, txHash: s.txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
    if (route === COUNTERSIGNATURE) return { jobId: s.jobId, buyerSignature: TEST_BUYER_SIGNATURE };
    if ([COMMITMENTS, BUNDLE_REQUEST, BUYER_COPY].includes(route)) return { jobId: s.jobId };
    throw new Error(`TEST the world builds no body for ${route}`);
  };
  // The signature commitment body of job `jobId`: its Agreement and the buyer's signed CREATE of it as the scripted node builds it,
  // keys unsorted, carried as that CREATE's JSON text.
  const signatureCommitmentPayload = (jobId) => {
    const agreement = native.agreementOf(jobId);
    const signed = native.node.create(buyer, { logicalAddress: fixedPriceAgreementLogicalAddress(jobId), artifact: agreement, artifactKind: 'Agreement' });
    return { jobId, agreement, signedProjectionText: JSON.stringify(signed) };
  };
  const paymentTransfer = (s) => {
    owned(s);
    const agreement = native.agreementOf(s.jobId);
    if (agreement === undefined) throw new Error('TEST the transfer needs the job\'s Agreement');
    const payout = agreement.terms.payoutBindings[0];
    s.txHash ??= native.node.pay({ from: buyer.address, to: payout.payeeAddress, amountOs: demToOs(agreement.terms.price.amount) });
    return s.txHash;
  };

  // The `{ status, derivedHeader }` of each answer the world received with a derived header, by its exact text.
  const received = new Map();
  const verifyPeer = async (text, peerHeader) => {
    const record = received.get(text);
    if (record === undefined) throw new Error('TEST the world received no such signed answer');
    return verifyWireResponse(derivedOf({ derived: record.derivedHeader }).envelope.payload, { header: peerHeader, status: record.status, body: Buffer.from(text, 'utf8'),
      now: native.clock(), binding: await ownBinding(), local: TEST_CONNECTION });
  };
  const send = async (s, { route, requestId, payload: body, headers }) => {
    const answer = await post(DELEGATED_COMMANDS_PATH, commandOf(s, { requestId, route, payload: body, scope: { agreementHash: s.agreementHash } }), headers);
    if (answer.derivedHeader !== null) received.set(answer.text, { status: answer.status, derivedHeader: answer.derivedHeader });
    if ([CHALLENGE, CONTEXT].includes(route) && answer.status === 200) sentContext.get(s).add(route);
    return answer;
  };
  // The Agreement a proposal answer bound, taken in as the buyer does before it commits.
  const intake = async (s, answer) => {
    const { request, result } = answer.status === 200 ? JSON.parse(answer.text) : {};
    if (result?.answer?.disposition !== 'complete' || typeof request.agreementHash !== 'string') return;
    await verifyPeer(answer.text, answer.peerHeader).catch((cause) => { throw new Error('TEST the proposal answer is not the seller\'s', { cause }); });
    if (request.agreementHash !== s.plan.agreementHash) throw new Error('TEST the seller bound another Agreement');
    if (storeAgreement) await native.takeAgreement(s.jobId, s.plan, [s.buyerContribution, result.answer.contribution]);
    s.agreementHash = request.agreementHash;
  };
  const command = async (s, sent) => {
    owned(s);
    if (sent.route !== PROPOSALS) return send(s, sent);
    for (const [route, step] of [[CHALLENGE, 'challenge'], [CONTEXT, 'context']]) {
      if (!sentContext.get(s).has(route)) answered(route, await send(s, { route, requestId: `TEST-${step}-${s.jobId}`, payload: {} }));
    }
    const answer = await send(s, sent);
    await intake(s, answer);
    return answer;
  };
  const failNextStart = () => {
    let resolve;
    const host = new Promise((settle) => { resolve = settle; });
    failing = { resolve };
    return { host };
  };
  const holdAfterCompletion = () => {
    let reach, release;
    const reached = new Promise((resolve) => { reach = resolve; });
    pausing = { reach, released: new Promise((resolve) => { release = resolve; }) };
    return { reached, release: (error) => release(error) };
  };
  const interceptNextBaseCall = (method, replacement) => { intercepting = { method, replacement }; };
  const restartOrdinary = async () => {
    ordinary = true;
    try { await native.restart(); } finally { ordinary = false; }
  };
  const order = (jobId) => orderState(transportPath(native.dataDirectory), jobId, { number: native.node.accountNonce(native.sellerKey.address), creates: native.node.applied.length });
  return { seller, asked, order, restart: () => native.restart(), restartOrdinary, session, payload, paymentTransfer, command, verifyPeer, lookupWith: native.lookupWith, createsAt: native.createsAt, counts,
    advance: native.advance, native, failNextStart, holdAfterCompletion, interceptNextBaseCall, agent: () => hostAgent };
}
