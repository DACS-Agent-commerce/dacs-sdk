import assert from 'node:assert/strict';
import * as sdk from '@kynesyslabs/dacs';
import { datedClaims } from './dated-domain.mjs';
export * from '@kynesyslabs/dacs';

// The product's buyer shows only its own DID. The simulated one also shows its
// domain, so the check before the order reads the claims it will present.
export function unmetByOwnClaims(demand, own) {
  assert.deepEqual(own, []);
  return sdk.unmetByOwnClaims(demand, datedClaims());
}
