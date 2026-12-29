import { AUTHORITY_READ_DEADLINE_MS } from '../public-admission.mjs';
import { OutboundError, RESPONSE_BYTE_LIMIT } from '../util/http.mjs';
import { activeRig, networkIdentityRecord, rememberNetwork } from '../util/network-selection.mjs';
import { fail } from './approved-record-pins.mjs';
import { createSourceObserver } from './devnet-native-transport.mjs';
import { withinAuthorityDeadline } from './node-observer.mjs';
import { createReadQueue } from './read-queue.mjs';

const AUTHORITY_READ_MESSAGES = Object.freeze(['getBlockByNumber', 'getNetworkInfo']);
const AUTHORITY_READ_MAX_LIST_ENTRIES = 1024;
const AUTHORITY_READ_CONCURRENCY = 4;

/** True when no array or object anywhere in `value` has more than `limit` entries; iterative, so deep or wide input cannot overflow the stack. */
export function listsWithin(value, limit) {
  const pending = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === null || typeof next !== 'object') continue;
    const members = Object.values(next);
    if (members.length > limit) return false;
    for (const member of members) pending.push(member);
  }
  return true;
}

/**
 * Returns the session's stage-one authority capability for a node owner: `{authorityRpc(body, {signal}), claim(), context(),
 * connectionGeneration()}`, with no sign or send. `authorityRpc` sends one node read over the owner's current transport and resolves
 * the decoded reply. Only `getBlockByNumber` and `getNetworkInfo`, and under a selected network profile also `getChainIdentity`, are sent (readonly_only otherwise). It takes no connection fence,
 * journal lock or signer, so it works while an effect pass holds the fence. A reply is limited to 4 MiB before decoding (authority_reply_too_large,
 * byte-limit OutboundError as cause) and 1024 entries per array or object after (authority_list_too_large). At most four reads run at once; the rest
 * queue inside the same 10 s deadline (tp1_authority_timeout, cause kept). A caller's abort rejects with its own reason. Any other failed fetch, body
 * read or decode rejects with its original error. `claim` is read synchronously by the production reader; `connectionGeneration()` is the owner's connection id.
 * Throws TypeError for an owner the observer refuses or a `claim` that is not a function.
 */
export function createNodeAuthorityCapability({ owner, claim } = {}) {
  if (typeof claim !== 'function') throw new TypeError('the wallet claim reader must be a function');
  const network = rememberNetwork();
  const source = createSourceObserver({ record: networkIdentityRecord(), owner, timeoutMs: AUTHORITY_READ_DEADLINE_MS });
  const runQueued = createReadQueue(AUTHORITY_READ_CONCURRENCY);
  async function authorityRpc(body, { signal } = {}) {
    network.assertSame();
    const request = body?.method === 'nodeCall' && body.params?.length === 1 ? body.params[0] : undefined;
    if (!AUTHORITY_READ_MESSAGES.includes(request?.message) && !(activeRig() && request?.message === 'getChainIdentity')) fail('readonly_only');
    const read = { method: 'nodeCall', params: [{ message: request.message, data: request.data }] };
    const answer = await withinAuthorityDeadline(({ signal: stop }) => runQueued(() => source.post(read, {}, { signal: stop }), stop), signal)
      .catch((error) => (error instanceof OutboundError && error.code === RESPONSE_BYTE_LIMIT ? fail('authority_reply_too_large', error) : Promise.reject(error)));
    if (!listsWithin(answer, AUTHORITY_READ_MAX_LIST_ENTRIES)) fail('authority_list_too_large');
    return answer;
  }
  return Object.freeze({ authorityRpc, claim, context: () => { network.assertSame(); return owner.getContext(); }, connectionGeneration: () => { network.assertSame(); return owner.currentLocal().connectionId; } });
}
