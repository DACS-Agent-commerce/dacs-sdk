// The unshipped fixture loader for the kit's operation guard, admitted. The seller test runner preloads it into every
// test process (`--import`); importing it serves the checkout's guard module with the switch at 'testnet-tp1' and a
// test-only setter. A test that loads another copy of the guard calls registerKitGuardFixture with that copy's URL.
import { registerKitGuardFixture } from './kit-guard-fixture-register.mjs';

export { CHECKOUT_GUARD_URL, registerKitGuardFixture } from './kit-guard-fixture-register.mjs';

registerKitGuardFixture();
