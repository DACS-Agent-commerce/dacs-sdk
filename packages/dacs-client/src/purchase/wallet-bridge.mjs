// The wallet bridge one purchase operation hands to `walletAgreement.bridgeFor(operation)`.
// It builds the SDK's storage-anchor wallet bridge from the host's configuration and exposes
// only the four members the purchase service calls. That inner bridge keeps the journal, the
// source reads, the wallet handoff, the readback and the receipt verifier; this module adds no
// key, signer, state or acceptance rule of its own.
import { createDemosSr2WalletBridge, createPathOf, DemosSr2BridgeError, registerCreatePath } from '../dacs/demos-sr2-wallet-bridge.mjs';

const refuse = (message) => { throw new DemosSr2BridgeError('wallet-required', message); };

/**
 * Builds the wallet bridge for one purchase operation. Build a new one, with its own
 * callback, for each operation; nothing is shared or cached between calls.
 *
 * The options are one object, `{ walletFactory }`. This factory takes no `admission` option and runs no
 * Node version check: a given `admission` is ignored, and the hold and the paid-write fee ceiling are
 * enforced where the packaged wallet's request is made, not here.
 *
 * `walletFactory()` is called once, here, and must be synchronous: a returned promise or other thenable is
 * refused. It returns `{ rpcUrl, network, journal, sourceCapability, requestWallet }`:
 * the first four are the purchase service's own `walletAgreement` values (the journal and source
 * capability as the same objects, the journal being the buyer wallet's shared atomic journal),
 * and `requestWallet({ anchorJournal })` returns this operation's packaged wallet
 * `{ request, getPublicAccount, getWriteProfile }`. An optional `obtainPaidWritePermit(request,
 * { preparePaidWrite, authorizePaidWrite, feeCeilingOs? })` is passed to the inner bridge: before the handoff is
 * issued, `anchor` hands it the frozen request it will send and returns its refusal codes
 * (`paid-write-callback-required`, `paid-write-permit-required`, `paid-write-request-changed`).
 * A `feeCeilingOs` needs a wallet that keeps it: the paid-write members, or `enforcesFeeCeiling: true`; otherwise
 * `anchor` refuses `paid-write-limit-unsupported`. `keepsFeeLimit()` is true only for a wallet that keeps it. For
 * anything else, also a host's own bridge without this member, the purchase service refuses with that code before
 * the buyer signs the Agreement.
 * Apart from a callable `then`, other members of the result are ignored.
 *
 * @returns {{ keepsFeeLimit(): boolean, anchor(input: object, feeCeilingOs?: string): Promise<object>, resume(input: object): Promise<object>,
 *   verifyReceipt(input: object): Promise<'valid' | 'invalid' | 'indeterminate'> }} frozen; each member
 *   passes its arguments to the inner bridge's member of the same name and returns its result unchanged.
 * @throws {DemosSr2BridgeError} code `wallet-required` when the options are not an object (such as `null`, a
 *   primitive or an array), `walletFactory` is not a function, its result is a promise or other thenable, its result is
 *   not an object or has no `requestWallet` function, or `requestWallet` returns no packaged wallet. The inner
 *   bridge's other refusals (such as `profile-held` for the source capability, `journal-required`, or
 *   `invalid` for an `obtainPaidWritePermit` that is given and is not a function) keep their codes, and
 *   an error thrown by `walletFactory` escapes unchanged.
 */
export function createPurchaseWalletBridge(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) refuse('a purchase wallet configuration object is required');
  const { walletFactory } = options;
  if (typeof walletFactory !== 'function') refuse('a purchase wallet configuration callback is required');
  const configuration = walletFactory();
  if (configuration !== null && (typeof configuration === 'object' || typeof configuration === 'function')) {
    let then;
    try { then = configuration.then; } catch { /* Continue with the ordinary configuration checks. */ }
    if (typeof then === 'function') {
      const ignore = () => {};
      try {
        const result = Reflect.apply(then, configuration, [ignore, ignore]);
        // An async then can itself reject. Observe a returned promise without reading another then getter.
        if (result != null) Promise.prototype.then.call(result, ignore, ignore);
      } catch { /* A throwing then or a non-promise result does not change the refusal. */ }
      refuse('the purchase wallet configuration callback must be synchronous');
    }
  }
  if (configuration === null || typeof configuration !== 'object' || typeof configuration.requestWallet !== 'function') {
    refuse('the purchase wallet configuration has no requestWallet function');
  }
  const { rpcUrl, network, journal, sourceCapability, requestWallet, obtainPaidWritePermit } = configuration;
  const inner = createDemosSr2WalletBridge({ rpcUrl, network, journal, sourceCapability, walletFactory: requestWallet, obtainPaidWritePermit });
  return registerCreatePath(Object.freeze({
    keepsFeeLimit: () => inner.keepsFeeLimit(),
    anchor: (input, feeCeilingOs) => inner.anchor(input, feeCeilingOs),
    resume: (input) => inner.resume(input),
    verifyReceipt: (input) => inner.verifyReceipt(input),
  }), createPathOf(inner));
}
