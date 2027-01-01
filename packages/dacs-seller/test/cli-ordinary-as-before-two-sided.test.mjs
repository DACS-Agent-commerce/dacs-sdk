// The cases of cli-ordinary-as-before.test.mjs in the build that speaks the two-sided profile, chosen before the SDK is loaded.
await import('../../../test/wire/privateProfile.mjs');
await import('./cli-ordinary-as-before.test.mjs');
