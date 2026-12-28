import { canonicalNodeEndpoint } from '@kynesyslabs/dacs/wire/node-endpoint';

/** Error thrown when a Demos network binding or RPC endpoint check fails. */
export class NetworkBindingError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'NetworkBindingError';
    this.code = code;
  }
}

/**
 * Checks a configured node RPC URL by the wire's one endpoint rule and returns it unchanged: a canonical https root
 * under any label, or a canonical plain-http root only for `network: 'testnet'` with the approved testnet
 * `chainIdentity`. Under any other or missing label no chain identity is passed on, so plain http is refused.
 * It reads nothing from the network and grants no payment; a purchase still binds to the chain before it pays.
 * Throws NetworkBindingError(rpc_endpoint_invalid) for anything else, with no URL or credential in its message.
 */
export function assertNodeRpcEndpoint({ rpcUrl, network, chainIdentity } = {}) {
  const root = canonicalNodeEndpoint(rpcUrl, network === 'testnet' ? { chainIdentity } : {});
  if (root === null) {
    throw new NetworkBindingError('rpc_endpoint_invalid', 'The node RPC URL must be a canonical root: https, or plain http on testnet under the approved chain identity; no path, credentials, query or fragment');
  }
  return root;
}
