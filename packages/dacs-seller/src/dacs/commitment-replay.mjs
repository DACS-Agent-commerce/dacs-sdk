// A delegated commitment's replay is a refusal of one request ID. It settles no wire work and releases no holds.
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, inspectWireOperation, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { requestNonceKey } from './seller-reservation-accounting.mjs';

const path = DACS_SELLER_HTTP_PATHS.commitments;
const signing = new WeakMap();
const text = JSON.stringify({ error: 'peer_request_replayed', message: 'peer_request_replayed' });

// The first reservation for the exact request. Accounting saves "new" before handing the attempt to the worker.
// A reservation still at "reserving" after reconciliation has spent revision 1, so it cannot make that handoff.
const FIRST_RESERVATION_SQL = `SELECT r.state, x.result FROM kit_reservations r
  LEFT JOIN kit_reservation_results x ON x.key = r.key
  WHERE r.key = ? AND r.jobId = ? AND r.route = ? AND r.buyer = ? AND r.operationId = ? AND r.requestHash = ?
    AND r.rev = 2 AND r.state IN ('reserving', 'new')`;

// A verified proposal precedes the durable commitment draft, which the agent saves before signing.
// Either accounting or the wire can refuse the repeat. Accounting keeps the request even before journal publication.
function beforeCommitment(agent, request) {
  const { jobId, agreementHash, buyer, seller } = request;
  const order = agent.durableSessionOf(jobId), identity = order?.transportIdentity;
  return order?.stage === 'proposed' && order.jobId === jobId && order.agreementHash === agreementHash
    && identity?.jobId === jobId && identity.buyer === buyer && identity.seller === seller && identity.agreementHash === agreementHash
    && order.sellerContribution?.signature?.value && !order.signatureCommitmentHeld && order.agreementSignedProjection === undefined
    && order.settlementBound === false && agent.retainsCommitmentWork(jobId) === false && agent.holdsRecordedPayment(jobId) === false;
}

function firstReservation(db, view, request) {
  const hash = wireRequestHash(request);
  const held = db.prepare(FIRST_RESERVATION_SQL).get(requestNonceKey(request), request.jobId, request.path, request.buyer, wireOperationId(request), hash);
  if (!held) return false;
  if (held.state === 'reserving') {
    const saved = JSON.parse(held.result);
    if (view.state === 'none') return saved?.kind === 'not-published' || (saved?.kind === 'published' && saved.effectState === 'no-attempt' && saved.attempt === null);
    if (saved?.kind !== 'published' || saved.attempt !== 0 || saved.effectState !== 'new') return false;
  }
  return (view.state === 'pending' || view.state === 'ended') && view.attempt === 0 && view.requestHash === hash && view.binding === wireOperationBinding(request);
}

// Read both sources before taking the command store's write lock. The leased row and reservation
// are checked against this view in the same synchronous turn.
function firstAttempt(agent, journal, request) {
  try { return beforeCommitment(agent, request) ? inspectWireOperation(journal, request) : null; }
  catch { return null; }
}

function proven(db, view, row, request, scope) {
  try {
    return row?.state === 'pending' && row.route === path && request.path === path && row.jobId === request.jobId
      && row.nonce === request.nonce && row.wireBodyHash === request.bodyHash && scope.agreementHash === request.agreementHash
      && canonicalize(JSON.parse(row.envelope).payload) === canonicalize(request)
      && firstReservation(db, view, request);
  } catch { return false; }
}

// The command offers one check to the read-only signer for this opened request and these exact bytes.
// The signer repeats it after checking authority. A concurrent completion supplies its stored answer.
export const commitmentReplay = Object.freeze({
  applies(row, status, baseAnswer) {
    return row.route === path && status === 409 && baseAnswer?.error === 'peer_request_replayed';
  },
  async sign({ row, dispatched, answer, journal, agent, scope, read, sign, uncertain }) {
    if (dispatched.status !== 409 || dispatched.text !== text) uncertain();
    const request = dispatched.openedRequest;
    let saved;
    const check = () => {
      const view = firstAttempt(agent, journal, request);
      read((db, current) => {
        if (current?.state === 'completed' && current.status === 409 && current.text === answer.text
          && current.derivedHeader === answer.derivedHeader && current.peerHeader) {
          saved = { ...answer, peerHeader: current.peerHeader };
          uncertain();
        }
        if (!view || current?.revision !== row.revision || !proven(db, view, current, request, scope)) uncertain();
      });
    };
    try {
      check();
      signing.set(request, { text: answer.text, check });
      const peerHeader = await sign();
      if (typeof peerHeader !== 'string' || !peerHeader) uncertain();
      return { peerHeader };
    } catch (error) {
      if (saved) return { saved };
      throw error;
    } finally { signing.delete(request); }
  },
  take(request, status, body) {
    const offered = signing.get(request);
    if (!offered || request.path !== path || status !== 409 || offered.text !== body) return null;
    signing.delete(request);
    return offered.check;
  },
  matches(row) {
    return row?.route === path && row.state === 'completed' && row.status === 409 && row.text === text
      && row.peerHeader === null && row.derivedHeader === null;
  },
});
