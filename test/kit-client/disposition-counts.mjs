// What a purchase left behind, counted from the three records a test may read: the shared node's ledger, the seller's private
// approval ledger and the buyer's event file. The seller's approving decision for a storage CREATE is its one
// sign-authorization line; the approved confirmation that carries the same reservation id is evidence of that decision, not a
// second one. Hold, release, completion and context lines decide nothing here.
import { readFileSync } from 'node:fs';
import { parsePolicyLedger } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { readBuyerEvents } from './client-purchase.mjs';

// The seller's decisions in parsed ledger rows: one per sign-authorization line. Open holds, releases, completions and the
// confirmations that link to a sign line are other rows and are not decisions.
const decisionRows = (ledgerRows) => ledgerRows.filter((row) => row.signAuthorized === true);

// The action text of a storage CREATE's sign request.
const CREATE_ACTION = 'immutable DACS storage anchor CREATE';

// Whether the sign-authorization row `row` is the seller's approval of the storage CREATE `create`: its request is a CREATE request
// that names the CREATE's wallet, nonce, artifact kind and logical address. The parser has already checked that the exact request
// bytes the seller wrote hash to the row's approval hash, so they are not hashed again here.
function approves(row, create) {
  const content = row.request?.content;
  return content?.action === CREATE_ACTION && content.wallet === create.from && content.nonce === create.nonce
    && content.artifactKind === create.artifactKind && content.logicalAddress === create.logicalAddress;
}

/**
 * Pairs each storage CREATE of `newCreates` (`snapshot()` entries `{ hash, from, nonce, artifactKind, logicalAddress }`) with the one
 * sign-authorization row of `ledgerRows` (the `rows` of `parsePolicyLedger`) that approves it and whose linked confirmation
 * approved it. Returns `{ pairs, unpairedCreates, unpairedApprovals }`: `pairs` holds `{ create, approval }`; a CREATE with no such
 * row, with two, or whose row has no linked approved confirmation is unpaired; every sign-authorization row left over, and every
 * approved policy confirmation that links to no sign-authorization row, is an unpaired approval.
 */
export function pairCreatesWithApprovals(newCreates, ledgerRows) {
  const signRows = decisionRows(ledgerRows);
  // The parser adds a held row for an attempt whose hold line has no completion line yet; it stands for the hold, not an approval.
  const unlinked = ledgerRows.filter((row) => row.policy === true && row.decision === 'approved' && row.signAuthorized !== true && row.openAttempt !== true);
  const pairs = [], unpairedCreates = [], paired = new Set();
  for (const create of newCreates) {
    const matching = signRows.filter((row) => approves(row, create));
    const [approval] = matching;
    if (matching.length === 1 && approval.confirmed === 'approved' && !paired.has(approval)) {
      pairs.push({ create, approval });
      paired.add(approval);
    } else unpairedCreates.push(create);
  }
  return { pairs, unpairedCreates, unpairedApprovals: [...signRows.filter((row) => !paired.has(row)), ...unlinked] };
}

/**
 * Counts what a purchase left behind. `node` has `snapshot()` (`{ creates, payments }` of the shared ledger), `sellerLedgerPath` is the
 * seller's approval ledger and `buyerEventsPath` the buyer's event file. Returns `{ creates, payments, buyerSendTransactions,
 * nativePaymentApprovalAttempts, nativePaymentApprovals, sellerApprovals, ledgerDecisions }`: the applied storage CREATEs; the applied
 * native payments (no other kind of transaction counts); the buyer's `send`, `approval-attempt` and `approval-grant` records (a grant is written
 * only after the wallet call returned); and the sign-authorization rows, each one seller decision, counted by both `sellerApprovals`
 * and `ledgerDecisions` whether or not its confirmation has been written. Throws the parser's error for a malformed ledger, including a repeated reservation.
 */
export function dispositionCounts({ node, sellerLedgerPath, buyerEventsPath }) {
  const { creates, payments } = node.snapshot();
  const events = readBuyerEvents(buyerEventsPath), kindCount = (kind) => events.filter((event) => event.kind === kind).length;
  const decisions = decisionRows(parsePolicyLedger(readFileSync(sellerLedgerPath, 'utf8')).rows);
  return { creates: creates.length, payments: payments.length, buyerSendTransactions: kindCount('send'),
    nativePaymentApprovalAttempts: kindCount('approval-attempt'), nativePaymentApprovals: kindCount('approval-grant'),
    sellerApprovals: decisions.length, ledgerDecisions: decisions.length };
}
