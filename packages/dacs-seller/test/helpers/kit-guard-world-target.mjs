// What every guard world module shares: a private directory removed by the probe's cleanup, and `target`, which sets up and
// measures one guarded entry's call under the probe child's guard state.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A private temporary directory, removed when the probe runs its cleanups. Returns its real path. */
export function privateDirectory(context) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-kit-guard-world-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const refusalOf = (error) => ({ name: error.name, code: error.code, entry: error.entry });

/**
 * Sets up and runs one target under the context's guard state and measures it: `{ refusal, outcome, signs, sends }`.
 * Held, an `issued` target is prepared while the fixture setter admits and the guard is set off before the call. `signs`
 * and `sends` are what `counts` gained across the call alone.
 */
export async function target(context, counts, { issued = false, prepare = async () => undefined, call }) {
  const flip = context.guard === 'held' && issued;
  if (flip) context.setGuard('testnet-tp1');
  const prepared = await prepare();
  if (flip) context.setGuard('off');
  context.noteClient();
  const before = { ...counts };
  let refusal = null, outcome = null;
  try { outcome = await call(prepared); } catch (error) { refusal = refusalOf(error); }
  return { refusal, outcome, signs: counts.signs - before.signs, sends: counts.sends - before.sends };
}
