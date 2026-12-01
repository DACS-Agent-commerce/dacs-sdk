// Unshipped test helper: records the input of every runCreate call an artifact anchor makes. Importing it registers
// anchor-run-create-spy-hook.mjs, so it must be imported before the anchor module is loaded: a test imports it first and loads
// the kit's modules with dynamic imports after it.
import { register } from 'node:module';

/** Each runCreate input an anchor passed, in order. */
export const runCreateInputs = [];

/** The runCreate an anchor is assembled with: `runCreate` after recording each input, with its pre-pass stop hook forwarded. */
export function observeRunCreate(runCreate) {
  if (typeof runCreate !== 'function') return runCreate;
  return Object.assign((input, work) => {
    runCreateInputs.push(input);
    return runCreate(input, work);
  }, { recordStoppedBeforePass: (stop) => runCreate.recordStoppedBeforePass(stop) });
}

register('./anchor-run-create-spy-hook.mjs', import.meta.url, { data: { spyUrl: import.meta.url } });
