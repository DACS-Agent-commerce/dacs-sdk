// Preload for the installed seller this harness starts: it registers the module hook that serves the installed session-answer,
// seller-key and SR-2 adapter modules so a delegated buyer's session answers verify. It is loaded through NODE_OPTIONS only; the
// installed package runs otherwise unchanged. The prepared consumer's root comes from DACS_SELLER_APP, set beside the loader.
import { realpathSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const app = process.env.DACS_SELLER_APP;
if (typeof app !== 'string' || app.length === 0) throw new Error('TEST-installed-seller-module:app');
const installed = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'src');
const sessionAnswer = pathToFileURL(realpathSync(join(installed, 'dacs', 'seller-session-answer.mjs'))).href;
const sellerKey = pathToFileURL(realpathSync(join(installed, 'seller-key.mjs'))).href;
const adapter = pathToFileURL(realpathSync(join(installed, 'dacs', 'demos-sr2-adapter.mjs'))).href;
register('./installed-seller-module-hook.mjs', import.meta.url, { data: { sessionAnswer, sellerKey, adapter } });
