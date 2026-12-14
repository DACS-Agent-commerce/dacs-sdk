// Preload for the installed seller this harness starts: it registers the module hook that serves the installed start module
// with `delegatedSessions` set, so a buyer can use the delegated command path. It is loaded through NODE_OPTIONS only; the
// installed package runs otherwise unchanged. The prepared consumer's root comes from DACS_SELLER_APP, set beside the loader.
import { realpathSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const app = process.env.DACS_SELLER_APP;
if (typeof app !== 'string' || app.length === 0) throw new Error('TEST-delegated-seller-start:app');
const installed = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'src');
const start = pathToFileURL(realpathSync(join(installed, 'cli', 'start.mjs'))).href;
register('./delegated-seller-start-hook.mjs', import.meta.url, { data: { start } });
