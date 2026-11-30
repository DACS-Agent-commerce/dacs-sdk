// A keyless effect boundary from the public factory over the real seller wire, a guarded session-key registry,
// a real durable history and actor fence, a controlled boundary clock and an approval port double.
// `k.signatures` counts the session signatures the registry made and `k.bytes` the requests that passed their
// last checks before the first byte. `k.patch` changes fields of the port's current answer, and `k.read(answer, id)`
// replaces the answer. `k.stopped` is the host's stop answer, or a function returning it. `k.beforeSign()` and
// `k.afterSign()`, when set, run around each signature, and `k.onBoundaryLocal()` whenever the boundary reads the connection.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { world, JOB, T0, PUBLIC_ENDPOINT } from './wire-client-fixture.mjs';
import { controlledClock } from './effect-boundary-fixture.mjs';
import { committedPurchase } from './wire-committed-purchase.mjs';
// The fixtures install the admission double, so the modules that read admission state load after them.
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { createEffectFence } = await import('../../src/wallet/effect-fence.mjs');
const { createEffectHistory } = await import('../../src/wallet/effect-history.mjs');
const { createSellerSessionKeys } = await import('../../src/dacs/seller-session-keys.mjs');
export const { sessionDelegationRev } = await import('../../src/dacs/session-delegation-revision.mjs');
export const { createKeylessEffectBoundary } = await import('@kynesyslabs/dacs-client/effect-boundary');

// Inside the fixture endpoint proof's two-minute window, so a request at the deadline is refused only by the key end.
export const DEADLINE = T0 + 60_000;
export const PATHS = wire.DACS_SELLER_HTTP_PATHS;
export const BODY = { transportIdentity: { jobId: JOB } };
const CLAIM_PREFIX = 'did:demos:agent:';
const canonicalBytes = (value) => Buffer.from(canonicalize(value));

/** A delegation the world's buyer signed for the session key `claim`, ending at `expiresAt`. */
export async function signedDelegation(w, claim, expiresAt) {
  const payload = { ...w.payload, sessionPublicKey: claim.slice(CLAIM_PREFIX.length), expiresAt };
  return { payload, signature: w.buyer.sign(await wire.sellerSessionDelegationSigningBytes(payload, w.binding, w.local)).toString('base64url') };
}

// The durable history and actor fence the boundary is given, over a fresh journal.
function boundarySources(t, currentLocal) {
  const directory = mkdtempSync(join(tmpdir(), 'keyless-boundary-'));
  const journal = openDurableWalletJournal({ path: join(directory, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const fence = createEffectFence({ currentLocal: () => createHash('sha256').update(canonicalize(currentLocal())).digest('hex'), acquire: async () => ({ release() {} }) });
  return { journal, history: createEffectHistory({ journal }), fence };
}

/**
 * Builds the boundary over `base` (a wire world; by default one whose proof names a committed purchase, whose evidence
 * `k.evidence` holds) and, unless `purchaseId` is null, starts the key of `purchaseId` (`k.start(id)` otherwise).
 * The approval was granted at `approvedAt` (null: never) with deadline `deadline`; the buyer's delegation ends at `expiresAt`.
 */
export async function keylessWorld(t, { purchaseId = 'TEST-purchase', approvedAt = T0, deadline = DEADLINE, expiresAt = deadline, base } = {}) {
  const made = base ? null : await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT });
  const w = base ?? await world(t, { pin: made.pin, agreementHash: made.agreementHash });
  const k = { w, clock: controlledClock(), stopped: false, stopCalls: 0, signatures: 0, bytes: 0, patch: {}, read: null,
    evidence: made && { commitment: canonicalBytes(made.anchored), agreement: canonicalBytes(made.agreement), signedListing: canonicalBytes(made.listing) },
    ...boundarySources(t, w.admission.currentLocal), registry: createSellerSessionKeys({ guarded: true }) };
  t.after(() => k.registry.stopAll());
  const scope = () => ({ purchaseId: k.purchaseId, buyer: w.buyer.claim, binding: w.binding });
  const current = () => ({ current: true, ...scope(), signedDelegation: k.delegation, rev: sessionDelegationRev(k.delegation), originalDeadline: deadline,
    currentDeadline: deadline, approvedAt, approvedAmountOs: '2500000000', terminal: false, withdrawn: false, ...k.patch });
  k.approval = {
    read: (id) => (k.read ? k.read(current(), id) : current()),
    readForStart: () => ({ ...scope(), originalDeadline: deadline, approvedAt, terminal: false }),
  };
  k.options = (patch = {}) => ({ binding: w.binding, currentLocal: () => { k.onBoundaryLocal?.(); return w.admission.currentLocal(); },
    stopped: () => { k.stopCalls++; return typeof k.stopped === 'function' ? k.stopped() : k.stopped; },
    history: k.history, fence: k.fence, approval: k.approval, now: () => w.state.time, stopSession: k.registry.boundaryStop, clock: k.clock, ...patch });
  k.boundary = createKeylessEffectBoundary(k.options());
  k.start = async (id) => {
    k.purchaseId = id;
    k.claim = k.registry.start(id, { approval: k.approval, now: () => w.state.time }).claim;
    k.delegation = await signedDelegation(w, k.claim, expiresAt);
    k.operation = { id, state: { protocol: { sessionDelegation: k.delegation } } };
  };
  if (purchaseId !== null) await k.start(purchaseId);
  // The registry's signer for `operation`, counting each signature it makes.
  k.signer = (operation = k.operation) => {
    const signer = k.registry.signerFor(operation), sign = signer.sign;
    signer.sign = async (bytes) => { await k.beforeSign?.(); const signature = await sign(bytes); k.signatures++; k.afterSign?.(); return signature; };
    return signer;
  };
  // The real wire over the keyless boundary; `evidence: true` signs with the committed purchase's evidence.
  k.wire = ({ operation = k.operation, evidence = false, ...patch } = {}) => w.createSellerWireAuthentication({ ...w.options, effectBoundary: k.boundary,
    sessionSigner: k.signer(operation), delegation: operation.state.protocol.sessionDelegation,
    approvalRef: { purchaseId: k.purchaseId, rev: sessionDelegationRev(operation.state.protocol.sessionDelegation) }, ...(evidence ? { evidence: async () => k.evidence } : {}), ...patch });
  k.request = (path = PATHS.proposals, auth = k.wire({ evidence: path === PATHS.payments })) => auth.request(path, BODY, JSON.stringify(BODY));
  k.transmit = async (signed) => { await signed.transmitGuards.prepareTransmit(); signed.transmitGuards.beforeTransmit(); k.bytes++; };
  k.send = async (path, auth) => k.transmit(await k.request(path, auth));
  k.states = async () => (await k.journal.entries()).filter(([key]) => key.startsWith('eb/')).map(([, record]) => record.state);
  return k;
}
