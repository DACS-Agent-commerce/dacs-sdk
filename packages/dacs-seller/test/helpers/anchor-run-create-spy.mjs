// Unshipped test helper: records the input of every runCreate call an artifact anchor makes. Importing it registers
// anchor-run-create-spy-hook.mjs, so it must be imported before the anchor module is loaded: a test imports it first and loads
// the kit's modules with dynamic imports after it.
import { register } from 'node:module';

/** Each runCreate input an anchor passed, in order. */
export const runCreateInputs = [];
/** Each pass whose work resolved, as `{ input, answer }`: its input and what its work resolved with, in the order they resolved. */
export const runCreateAnswers = [];
/** `input(value)`, when set, returns the input the next runCreate call passes on instead of `value` (recorded as given). */
export const runCreateHooks = { input: null };

/** The runCreate an anchor is assembled with: `runCreate` after recording each input, with its pre-pass stop hook forwarded. */
export function observeRunCreate(runCreate) {
  if (typeof runCreate !== 'function') return runCreate;
  return Object.assign((input, work) => {
    runCreateInputs.push(input);
    return runCreate(runCreateHooks.input?.(input) ?? input, async (pass) => {
      const answer = await work(pass);
      runCreateAnswers.push({ input, answer });
      return answer;
    });
  }, { recordStoppedBeforePass: (stop) => runCreate.recordStoppedBeforePass(stop) });
}

register('./anchor-run-create-spy-hook.mjs', import.meta.url, { data: { spyUrl: import.meta.url } });
