// The seller's operator-wallet signatures that are not CREATEs (the Listing, the identity presentation and the Vet component
// signatures), each made inside a pass of an issued runCreate, so the effect boundary's stop check and synchronous tail run
// right before the wallet is called.
import { isSellerCreatePass } from './create-pass.mjs';

// A retained signature is the wallet's own string form: unpadded base64url, or whatever printable text the wallet answered.
const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;

function passOf({ runCreate, operationId, lane, operationClass, currentAuthorization }) {
  if (!isSellerCreatePass(runCreate)) throw new TypeError('runCreate must be a pass that createSellerCreatePass or the wallet-session port issued');
  return { runCreate, input: { operationId, lane, operationClass, currentAuthorization, addsNoRow: true } };
}

// No new ask starts this many milliseconds after the first: the block wait of a record write (120 s) that holds the place, plus one wait for it.
const PLACE_WAIT_LIMIT_MS = 130_000;
// setTimeout fires at once for a longer delay.
const LONGEST_TIMER_MS = 2 ** 31 - 1;

// Runs `work(pass, markCalled)` in a pass of `op.runCreate`. While the seller's own record write holds the wallet's one place, the
// pass refuses tp1_fence_timeout after 10 s. That is the answer for every ordinary signature. With `op.twoSided === true`, a signature
// for a two-sided order, it is asked again until the limit, only while `currentAuthorization()` answers true (its
// own error is thrown) and never once `markCalled` ran, which `work` calls right before the signer.
// `op.waitEnd` (`{ inMs, error() }`, optional, two-sided only) ends the wait after `inMs` with `error()`, also in the middle of an ask. An
// ask left behind can sign nothing: its authorization throws that error. A signer already called is always waited for.
async function inPass(op, work) {
  const { runCreate, input } = passOf(op);
  if (op.twoSided !== true) return runCreate(input, (pass) => work(pass, () => {}));
  const started = performance.now(), { waitEnd } = op;
  let called = false, ended = null, timer;
  const authorized = waitEnd ? () => { if (ended) throw ended; return input.currentAuthorization(); } : input.currentAuthorization;
  const ask = async () => {
    for (;;) {
      try { return await runCreate({ ...input, currentAuthorization: authorized }, (pass) => work(pass, () => { called = true; })); } catch (error) {
        if (called || error?.code !== 'tp1_fence_timeout' || performance.now() - started >= PLACE_WAIT_LIMIT_MS || authorized?.() !== true) throw error;
      }
    }
  };
  if (!waitEnd) return ask();
  const end = new Promise((_, reject) => {
    timer = setTimeout(() => { if (!called) reject(ended = waitEnd.error()); }, Math.min(Math.max(waitEnd.inMs, 0), LONGEST_TIMER_MS));
  });
  try { return await Promise.race([ask(), end]); } finally { clearTimeout(timer); }
}

function encodeSignature(value) {
  if (typeof value !== 'string' || !PRINTABLE_ASCII.test(value)) throw new TypeError('the wallet signature must be a non-empty printable ASCII string');
  return Buffer.from(value, 'utf8');
}

/**
 * Makes one signature through the boundary's signPass in a pass of `op.runCreate` (`{ runCreate, operationId, lane,
 * operationClass, currentAuthorization, twoSided?, waitEnd? }`), so its bytes are retained under `operationId` on `lane`. `signValue()` calls the
 * wallet once and resolves the signature's string form. Resolves the retained string when the lane already holds one for
 * `operationId` (the wallet is not called), else the new one. Rejects with a TypeError for a runCreate the kit did not issue
 * (before anything is called) or for a signature that is not a non-empty printable ASCII string (nothing is retained), with
 * the boundary's refusal (for a two-sided order tp1_fence_timeout only after the asks of inPass, `waitEnd.error()` when that wait ended first), or with `signValue`'s own error.
 */
export async function signRetainedInPass(op, signValue) {
  const bytes = await inPass(op, ({ signPass }, markCalled) => signPass(async () => { markCalled(); return encodeSignature(await signValue()); }));
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Signs `bytes` with `sign` through the boundary's guarded signer in a pass of `op.runCreate` (same `op` as
 * signRetainedInPass); nothing is retained. Resolves `sign`'s answer. Rejects with a TypeError for a runCreate the kit did not
 * issue (before anything is called), with the boundary's refusal (before `sign` is called, for a two-sided order asked again as above), or with `sign`'s own error.
 */
export async function signInPass(op, sign, bytes) {
  return inPass(op, ({ guardedSigner }, markCalled) => guardedSigner((message) => { markCalled(); return sign(message); })(bytes));
}
