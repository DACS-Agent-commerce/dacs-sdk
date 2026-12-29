// A keyless relay of a buyer wallet's own signed TP-1 payment or Agreement CREATE. The wallet signs every transaction and every
// RPC authentication; the relay checks them and confirms and broadcasts the exact signed bytes through the client's effect
// boundary. It holds no key, signs nothing and loads no demosdk.
import { fail, hasOnlyDataMembers } from './approved-record-pins.mjs';
import { registerHeldTransportFacade } from './devnet-native-transport.mjs';
import { createHeldTransportFacade } from './held-transport-facade.mjs';
import { openKeylessInnerTransport } from './keyless-inner-transport.mjs';
import { relayPassContext } from './pass-context.mjs';

const RELAY_NODE_READS = ['getNetworkInfo', 'getNetworkParameters', 'getAddressNonce', 'getLastBlockNumber'];
const RELAY_EXECUTE_STAGES = ['confirmTx', 'broadcastTx'];
// The exact members of each wallet phase the relay forwards; a signature request may also name its transfer.
const WALLET_PHASE_KEYS = Object.freeze({ bind: ['phase', 'address'], signature: ['phase', 'address', 'binding'], broadcast: ['phase', 'address', 'leaseId', 'hash'],
  release: ['phase', 'address', 'leaseId'], readback: ['phase', 'address', 'hash'] });
const WALLET_PHASES = Object.keys(WALLET_PHASE_KEYS);
const READBACK_PHASES = ['readback'];
const TRANSFER_KEYS = ['nonce', 'to', 'amountOs', 'payloadDigest'];
const WRITE_REFUSED = 'keyless_relay_write_refused';

// A wallet request the relay forwards: one of `phases` with exactly that phase's members, a string lease id and hash, and for a
// signature an optional transfer of exactly its four terms. It is rebuilt from the checked members, so no server proof gets through.
function checkWalletRequest(request, phases) {
  const keys = request !== null && typeof request === 'object' && phases.includes(request.phase) ? WALLET_PHASE_KEYS[request.phase] : null;
  if (!keys) fail(WRITE_REFUSED);
  const named = Object.hasOwn(request, 'transfer');
  if (!hasOnlyDataMembers(request, named ? [...keys, 'transfer'] : keys) || (named && (request.phase !== 'signature' || !hasOnlyDataMembers(request.transfer, TRANSFER_KEYS)))
    || ['leaseId', 'hash'].some(name => Object.hasOwn(request, name) && typeof request[name] !== 'string')) fail(WRITE_REFUSED);
  return named ? { ...request, transfer: { ...request.transfer } } : { ...request };
}

// Whether `body` is a preparation read (taking no relay check) or one confirmTx or broadcastTx (taking at most one).
function isPreparationRead(body, relay) {
  const call = Array.isArray(body?.params) && body.params.length === 1 ? body.params[0] : null;
  if (body?.method === 'nodeCall' && RELAY_NODE_READS.includes(call?.message) && relay.length === 0) return true;
  if (body?.method !== 'execute' || !RELAY_EXECUTE_STAGES.includes(call?.extra) || relay.length > 1) fail(WRITE_REFUSED);
  return false;
}

// The host's stop check, read synchronously as the relay's last check before a node send: only `false` lets the send go.
function assertNotStopped(stopped) {
  let answer;
  try { answer = stopped(); } catch (cause) { fail('stop_check_failed', cause); }
  if (typeof answer?.then === 'function') Promise.resolve(answer).catch(() => {});
  if (typeof answer !== 'boolean') fail('stop_check_invalid');
  if (answer) fail('writes_stopped');
}

/**
 * Returns a Promise for `{nativeTransport}`: a frozen, registered Agreement transport view `{binding, walletBinding, giveBackLease, rpc, close}` that relays a
 * buyer wallet's own signed TP-1 native payment or Agreement CREATE, which the wallet claims for broadcast, through the confirm and broadcast
 * checks of the client's native transport. It holds no key and signs nothing. `isDevnetAgreementTransport(nativeTransport)` is true.
 *
 * Options, exactly: `{admission: {binding, currentLocal}, owner, journal, stopped, feeCeilingOs}`. `owner` is a transport owner (see
 * `createNodeTransportOwner`) and `journal` a durable native-transfer journal; the caller owns both and closes them. `stopped` is the host's
 * synchronous stop check, never called during construction. `feeCeilingOs` (a positive decimal OS amount, no default) bounds the sum of the
 * three fees the wallet signed; the payment amount is never compared with it.
 *
 * `walletBinding(request, headers, {signal}?)` takes the wallet phases `bind`, `signature` (with an optional `transfer`), `broadcast`, `release` and
 * `readback`, each with exactly its own members; `binding(request)` takes only a `readback`, which also runs while purchase actions are held.
 * Only bind and signature may take a host wait signal. A queue timeout rejects binding_busy, or outcome_unknown for
 * a settling wallet. Only giveBackLease({address,leaseHash}) returning {ended:true} establishes an unused lease ended.
 * `rpc(body, headers)` takes one `getNetworkInfo`, `getNetworkParameters`, `getLastBlockNumber` or `getAddressNonce` node call, and `rpc(body, headers,
 * {currentAuthorization})` one `confirmTx` or `broadcastTx`; the transport sends it only when `stopped()` answers `false` and
 * `currentAuthorization()` answers `true`, both synchronously, after every wait. Bytes whose confirmation outcome is unknown, or that another
 * operation already confirmed, reject `eb_readback_required`, also after a restart. `binding` readback only reads an issued broadcast and
 * rejects `not_issued` for a confirmation alone; to try again when no broadcast was issued, have the wallet sign new bytes. `close()` drains
 * calls in flight; later calls reject `transport_closed`.
 *
 * A broadcast may also supply `onConnectionReleased({ operationId, leaseId, address, hash, connection })` beside `currentAuthorization`.
 * After an exact mempool acknowledgement it runs once when the last user has released the owner fence. Match the lease and the
 * connection generation (`connection.connectionId`) to this call's holder. Inclusion and readback may still be pending.
 *
 * Rejects at construction with TypeError(admission_required | admission_input_untrusted | keyless_relay_options_invalid |
 * keyless_relay_fee_ceiling_invalid | keyless_relay_stop_invalid | keyless_relay_owner_invalid | keyless_relay_journal_invalid) and
 * OperationError(runtime_unsupported | profile_not_admitted (cause kept) | tp1_local_binding_changed). A call rejects
 * OperationError(keyless_relay_write_refused) for any other request or body before the transport sees it, TypeError(relay_authorization_invalid)
 * for a missing or malformed relay check, OperationError(profile_not_admitted) while held, the stop codes (writes_stopped | stop_check_failed |
 * stop_check_invalid), write-fee-cap over the ceiling, or the transport's own refusal.
 */
export async function createKeylessSignedRelayTransport(options) {
  const stopped = options?.stopped;
  const { inner, admission } = await openKeylessInnerTransport(options);
  const held = createHeldTransportFacade({ admission, transport: inner });
  const nativeTransport = Object.freeze({
    async binding(request) { return held.binding(checkWalletRequest(request, READBACK_PHASES)); },
    giveBackLease:held.giveBackLease,
    async walletBinding(request, headers, options) { return held.walletBinding(checkWalletRequest(request, WALLET_PHASES), headers, options); },
    async rpc(body, headers, ...relay) {
      if (isPreparationRead(body, relay)) return held.rpc(body, headers);
      const [authorization] = relay;
      const { onConnectionReleased } = relayPassContext(authorization);
      return held.rpc(body, headers, {
        currentAuthorization: () => { assertNotStopped(stopped); return authorization.currentAuthorization(); },
        ...(onConnectionReleased && { onConnectionReleased }),
      });
    },
    async close() { await inner.close(); },
  });
  registerHeldTransportFacade(nativeTransport, inner);
  return Object.freeze({ nativeTransport });
}
