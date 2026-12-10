// Preload that admits the operation guard of the package copy under test (package-under-test.mjs), as kit-guard-fixture.mjs
// admits the checkout's. It is separate from that preload so a child that checks off-state behaviour (heldNodeOptions) can keep
// the copy's redirection and evidence and drop the admission. Without DACS_SELLER_UNDER_TEST it changes nothing.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { PACKAGE_UNDER_TEST_ENV } from './package-under-test.mjs';
import { registerKitGuardFixture } from './kit-guard-fixture-register.mjs';

const root = process.env[PACKAGE_UNDER_TEST_ENV];
if (isMainThread && root !== undefined) registerKitGuardFixture([new URL('src/kit-operation-guard.mjs', pathToFileURL(join(root, '/'))).href]);
