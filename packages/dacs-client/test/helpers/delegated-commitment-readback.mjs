// Unshipped test helper: arms the buyer's commitment readback with a test's own reader for the protocol service built after
// this module loads. Import it before the delegated world; every other read is the shipped one.
import * as moduleApi from 'node:module';
import { resolve } from './delegated-commitment-readback-loader.mjs';

if (moduleApi.registerHooks) moduleApi.registerHooks({ resolve });
else moduleApi.register(new URL('./delegated-commitment-readback-loader.mjs', import.meta.url));

const ARMED = Symbol.for('TEST-commitment-readback');

/** Arms the protocol's commitment readback with `read(commitmentRequest)` until `t` ends, or with null for the shipped one. */
export function armCommitmentReadback(t, read) {
  globalThis[ARMED] = read;
  t.after(() => { delete globalThis[ARMED]; });
}
