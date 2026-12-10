// Preload for a re-held kit: serves the checkout's guard module with the switch at 'off' and the test-only setter, as a
// build whose shipped switch is off runs. A test child that checks off-state behaviour starts with this preload in place
// of the runner's admitted one (kit-guard-fixture.mjs); the two cannot be loaded together.
import { registerKitGuardFixture } from './kit-guard-fixture-register.mjs';

registerKitGuardFixture([], { initial: 'off' });
