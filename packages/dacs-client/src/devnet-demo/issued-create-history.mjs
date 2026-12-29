// What the saved dispatch records of one signed CREATE say about its send.
import { isDeepStrictEqual } from 'node:util';
import { activeRig } from '../util/network-selection.mjs';
import { confirmationTransaction } from '../wallet/payload-helpers.mjs';
import { laneArtifacts } from './payment-dispatch-proof.mjs';

const STAGE = /^((?:recovery-)?(?:confirm|dispatch))-(started|withheld|unknown|acknowledged)$/;

function confirms(answer, signed) {
  const data = answer?.response?.data;
  return answer?.result === 200 && data?.valid === true && isDeepStrictEqual(confirmationTransaction(data, Boolean(activeRig())), signed);
}

/**
 * Reads one journal's payer lane `records` for the CREATE `signed`, saved there as `artifactHash` (undefined when that journal has no copy).
 * Returns null when the lane, or a record of this CREATE, is incomplete in itself or contradicts another one. Otherwise `held` says that a
 * record kept these bytes back, and `sent` that a dispatch was started and not withheld. An unknown answer, or a stop before the answer was
 * saved, contradicts nothing: the caller proves the inclusion on the chain. Neither value proves a send or an end.
 */
export function createDispatch(records, signed, artifactHash) {
  const artifacts = laneArtifacts(records, signed.content.from);
  if (!artifacts) return null;
  const started = new Set(), withheld = new Set();
  let held = false;
  for (const { state, passId, confirmation } of artifacts.get(artifactHash)?.records ?? []) {
    if (state === 'signed' || state === 'observed') continue;
    if (state === 'signed-held') { held = true; continue; }
    const [, stage, end] = STAGE.exec(state) ?? [];
    if (!stage) return null;
    const pass = `${stage}:${passId}`;
    if (end === 'started') { started.add(pass); continue; }
    if (!started.has(pass) || (state === 'confirm-acknowledged' && !confirms(confirmation, signed))) return null;
    if (end === 'withheld') { held = true; withheld.add(pass); }
  }
  return { held, sent: [...started].some(pass => /^(?:recovery-)?dispatch:/.test(pass) && !withheld.has(pass)) };
}
