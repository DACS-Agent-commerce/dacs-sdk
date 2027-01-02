// The buyer host inputs a keystore wallet session and the purchase factories take before the wallet exists: the approval
// path for sign and other non-paid requests, local read-only readers over the caller's purchase store, the caller's
// enrollment source, the session policy and the fixed host values. It reads no network, chain, key, file or setting.
import { OperationError } from '../client-errors.mjs';
import { exactKeys } from '../dacs/agreement-context-consumer.mjs';
import { LISTING_ID } from '../dacs/directory.mjs';
import { createHostStop, stopRefuses } from '../host-stop.mjs';
import { POSITIVE_OS_AMOUNT } from '../public-admission.mjs';
import { deepFreeze } from '../util/deep-freeze.mjs';
import { activeRig } from '../util/network-selection.mjs';
import { publicPurchase } from '../util/public-purchase.mjs';

/** The transport label of the buyer host's node connection, for both the wallet's transport owner and the enrollment opener. */
export const BUYER_HOST_TRANSPORT_AUTHORITY = 'dacs-client-buyer-host';

const OPTION_NAMES = ['db', 'ops', 'selection', 'publicOrigin', 'feeCeilingOs', 'stopped', 'approval', 'enrollment'];
const READER_KEY_MAX_LENGTH = 256;
const APPROVE_PURCHASE = 'approve-purchase';

const isHttpsOrigin = value => typeof value === 'string' && value.startsWith('https://') && URL.canParse(value) && new URL(value).origin === value;
// A reader key is a nonempty string of at most 256 characters with no `/`; any other key is unknown and reads nothing.
const isReaderKey = key => typeof key === 'string' && key !== '' && key.length <= READER_KEY_MAX_LENGTH && !key.includes('/');

// Each check in order; the first failure throws its code before any caller function or store is used.
function checkOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(name => !OPTION_NAMES.includes(name))) {
    throw new TypeError('buyer_host_inputs_options_invalid');
  }
  const { db, ops, selection, publicOrigin, feeCeilingOs, stopped, approval, enrollment } = options;
  if (typeof db?.prepare !== 'function') throw new TypeError('db_required');
  if (typeof ops?.get !== 'function') throw new TypeError('ops_required');
  if (!exactKeys(selection, ['listingId']) || typeof selection.listingId !== 'string' || !LISTING_ID.test(selection.listingId)) throw new TypeError('selection_invalid');
  if (activeRig() ? !activeRig().policyOrigins.includes(publicOrigin) : !isHttpsOrigin(publicOrigin)) throw new TypeError('public_origin_invalid');
  if (typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs)) throw new TypeError('fee_ceiling_required');
  if (typeof stopped !== 'function') throw new TypeError('stop_seam_invalid');
  const gate = createHostStop(stopped);
  if (typeof approval !== 'function') throw new TypeError('approval_required');
  if (typeof enrollment?.entriesFor !== 'function') throw new TypeError('enrollment_required');
  return gate;
}

/**
 * createBuyerHostInputs({db, ops, selection: {listingId}, publicOrigin, feeCeilingOs, stopped, approval, enrollment}) returns the frozen
 * {approve, listings: {isRegistered}, purchases: {findByJobId}, participantImplementations: {entriesFor}, transportAuthority,
 * sessionPolicyFor, endpointProofFor, config, purposes, feeCeilingOs}.
 * - `approve(request)` asks `approval` on every call while `stopped()` answers false, and answers true only for the answer `true`;
 *   it answers false without asking while writes are stopped, and passes a failure of `approval` on unchanged. It makes no paid-send permit.
 * - `isRegistered(sellerClaim)` is true when a stored purchase names that seller and the selected listing; `findByJobId(jobId)` returns the
 *   stored operation as `ops.get` gives it, or null; `entriesFor(claim)` returns the enrollment source's list, or [] for any other answer.
 *   A key that is not a nonempty string of at most 256 characters without `/` reads nothing.
 * - `sessionPolicyFor(operation)` returns {expiresAt} from the purchase's retained approval deadline, and throws
 *   OperationError(listing_not_selected) for another listing's purchase. `endpointProofFor` always throws OperationError(endpoint_proof_unavailable).
 * Construction throws TypeError(buyer_host_inputs_options_invalid|db_required|ops_required|selection_invalid|public_origin_invalid|
 * fee_ceiling_required|stop_seam_invalid|approval_required|enrollment_required) before it prepares a statement or calls a caller function.
 */
export function createBuyerHostInputs(options) {
  const gate = checkOptions(options);
  const { db, ops, selection: { listingId }, publicOrigin, feeCeilingOs, approval, enrollment } = options;
  const operationByJob = db.prepare('SELECT id, account_id FROM operations WHERE job_id = ?');
  // An exact prefix comparison: LIKE would treat `_`, which listing ids may hold, as a wildcard.
  const purchaseBySubjectPrefix = db.prepare("SELECT 1 FROM operations WHERE kind = 'purchase' AND substr(subject_id, 1, length(?)) = ? LIMIT 1");
  return deepFreeze({
    async approve(request) {
      if (stopRefuses(gate)) return false;
      return (await approval(request)) === true;
    },
    listings: {
      isRegistered(sellerClaim) {
        if (!isReaderKey(sellerClaim)) return false;
        const prefix = `${sellerClaim}/${listingId}/v`;
        return purchaseBySubjectPrefix.get(prefix, prefix) !== undefined;
      },
    },
    purchases: {
      findByJobId(jobId) {
        if (!isReaderKey(jobId)) return null;
        const row = operationByJob.get(jobId);
        return row === undefined ? null : publicPurchase(ops.get(row.account_id, row.id));
      },
    },
    participantImplementations: {
      async entriesFor(claim) {
        if (!isReaderKey(claim)) return [];
        const entries = await enrollment.entriesFor(claim);
        return Array.isArray(entries) ? entries : [];
      },
    },
    transportAuthority: BUYER_HOST_TRANSPORT_AUTHORITY,
    sessionPolicyFor(operation) {
      if (operation?.terms?.listing?.listingId !== listingId) throw new OperationError('listing_not_selected', 'the purchase is not for the selected listing');
      return Object.freeze({ expiresAt: Date.parse(operation.terms.approvalExpiresAt) });
    },
    endpointProofFor() {
      throw new OperationError('endpoint_proof_unavailable', 'no seller endpoint proof is available to the buyer host');
    },
    config: { demAmountEncoding: 'os-string', publicOrigin },
    purposes: { APPROVE_PURCHASE },
    feeCeilingOs,
  });
}
