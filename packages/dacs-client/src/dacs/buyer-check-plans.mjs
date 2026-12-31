// The plans of the buyer's own check records in the wallet journal: which one can go on, which one holds the wallet, and the release of an unused one.
import { BUYER_RECORD } from '../wallet/buyer-record-create.mjs';
import { createDemosSr2Adapter } from './demos-sr2-adapter.mjs';
import { planLane } from './demos-sr2-lane.mjs';
import { savedCreateCall } from './create-call-journal.mjs';

export const heldCheck = id => `The check of order ${id} was handed to the wallet and nothing proves yet how that ended, so this wallet stays held: nothing is sent again.`;
export const movedCheck = id => `The wallet's account number moved after the check of order ${id} was planned, so it can't be sent any more. Nothing was sent. Cancel this order to free the wallet.`;

/** The saved check plans of `writer`, as `[key, plan]`. Reads only. */
export async function checkPlans({ journal }, writer) {
  return (await journal.entries()).filter(([key, plan]) => key.startsWith('sr2/adapter/') && plan?.artifactKind === BUYER_RECORD && plan.writer === writer);
}

// A saved handoff whose key was not called, as far as the journal says. A called key has its own window proof.
async function isHeld({ journal, sourceCapability }, plan) {
  return plan.stage === 'handoff-issued' && (await savedCreateCall(plan, journal, sourceCapability))?.row.stage !== 'key-called';
}

/** `unused`: no plan or a prepared one. `held`: handed out with no called key. `other`: every later stage, which is only read back. */
export async function buyerCheckState(config, { writer, logicalAddress }) {
  const plans = (await checkPlans(config, writer)).filter(([, plan]) => plan.logicalAddress === logicalAddress);
  if (plans.length > 1) return 'other';
  const plan = plans[0]?.[1];
  if (!plan || plan.stage === 'prepared') return 'unused';
  return await isHeld(config, plan) ? 'held' : 'other';
}

/** The sentence for a wallet that a handed out check holds, or null. `idOf(jobId)` names the order. */
export async function heldCheckText(config, writer, idOf) {
  for (const [, plan] of await checkPlans(config, writer)) {
    const id = await isHeld(config, plan) && idOf(plan.artifact?.jobId);
    if (id) return heldCheck(id);
  }
  return null;
}

/** Frees one unused check plan. Rejects, and changes nothing, without the proof that nothing was handed out. */
export function freeUnusedCheckPlan({ rpcUrl, network, journal, sourceCapability }, planId, stillEnded) {
  const { adapterJournal, keyCallRow, neverHandedOut } = planLane({ network, journal, sourceCapability });
  return createDemosSr2Adapter({ rpcUrl, journal: adapterJournal, sourceCapability }).retireUnusedCheck({ planId, keyCallRow, neverHandedOut, stillEnded });
}
