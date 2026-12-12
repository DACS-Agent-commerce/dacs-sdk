// A seller session command client whose answers the test supplies. Tests that isolate their decisions from the transport replace
// the delegated adapter's one client import with this module, so the adapter, handoff entries, saves and decisions stay real.
// It signs nothing and answers only the delegated command route; a test cannot use it for the session's begin, bootstrap or
// identity steps.
import { canonicalize } from '@kynesyslabs/dacs';
import { isRecord } from '../../src/dacs/chain.mjs';

const notUsed = () => { throw new TypeError('TEST not used'); };
// The seller sends each signed CREATE as its signed JSON text; an object a test gave is written that way here too.
const signedCreateText = (value) => (typeof value === 'string' ? value : JSON.stringify(value));

/**
 * A session command client over `answer(route, payload)`, which returns the seller's answer object for the Base `route` and
 * inner `payload` of a delegated command. Resolves the adapter's `{ status, bodyBytes, request, replayed, finish }`: an answer
 * is a 200 with the canonical body `{ request, result: { answer } }`, `request` holding the command's `listingPin` and
 * `wireBodyHash`, and `finish` a no-op. A thrown `answer` rejects unchanged. `begin`, `bootstrap` and `identity` throw
 * `TypeError('TEST not used')`.
 */
export function commandClientStandIn({ answer }) {
  if (typeof answer !== 'function') throw new TypeError('a command-client stand-in needs an answer function');
  return Object.freeze({
    begin: notUsed,
    bootstrap: notUsed,
    identity: notUsed,
    async command({ body }) {
      const supplied = await answer(body.body.route, body.body.payload);
      const signedCreates = isRecord(supplied?.publicSignedCreates)
        ? { publicSignedCreates: Object.fromEntries(Object.entries(supplied.publicSignedCreates).map(([address, text]) => [address, signedCreateText(text)])) }
        : {};
      const projection = supplied?.signedProjection === undefined || supplied.signedProjection === null ? {} : { signedProjection: signedCreateText(supplied.signedProjection) };
      const request = { listingPin: body.scope.listingPin, wireBodyHash: body.bodyHash };
      return { status: 200, bodyBytes: Buffer.from(canonicalize({ request, result: { answer: { ...supplied, ...signedCreates, ...projection } } })),
        request, replayed: false, finish: () => {} };
    },
  });
}
