// Preload for the kit-client harness only (never shipped, never a package option or environment switch).
// It admits the client's one purchase hold and the kit's operation guard for this process by serving their own sources with the
// one constant changed; it also exposes the real delegated seller adapter to the client tap. It replaces no action or assertion,
// and fails if a declaration or the adapter return has moved.
// It also registers the client tests' stored-flow loader, whose hook changes nothing unless a world builds its protocol service inside withSeller.
import { register } from 'node:module';
import '../../packages/dacs-seller/test/helpers/kit-guard-fixture.mjs';

const ADMISSION_STATE_URL = new URL('../../packages/dacs-client/src/dacs/purchase-admission-state.mjs', import.meta.url).href;

register('./purchase-admission-hook.mjs', import.meta.url, { data: { url: ADMISSION_STATE_URL } });
register('../../packages/dacs-client/test/helpers/stored-request-flow-loader.mjs', import.meta.url);
