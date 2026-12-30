// One signed recipe list for the simulated counterparty release. The real seller
// host pins it for each job and saves the read with its own decision.
import { simulatedBuyerRecipes } from '../../packages/dacs-client/test/helpers/simulated-buyer-recipes.mjs';

let release;
export function recipes() {
  return release ??= simulatedBuyerRecipes();
}
