import { TP1_APPROVED_CHAIN_IDENTITY } from '@kynesyslabs/dacs/wire/node-endpoint';

export const PAGE_NETWORK_FORMAT = 'dacs-page-network/v1';
export const OWN_NETWORK_NOTICE = 'Own test network, not the public one.';

const HEX64 = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

export function validatePageNetworkEndpoint(endpoint, profileHash) {
  if (typeof endpoint !== 'string') return false;
  let url;
  try { url = new URL(endpoint); } catch { return false; }
  return endpoint === `${url.origin}/`
    && (url.protocol === 'https:' || (typeof profileHash === 'string' && HEX64.test(profileHash) && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)));
}

export function validatePageNetwork(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (Object.keys(record).sort().join(',') !== 'chainIdentity,format,name,nodeEndpoint,profileHash') return null;
  const { format, name, chainIdentity, profileHash, nodeEndpoint } = record;
  const isPublic = profileHash === 'public';
  if (format !== PAGE_NETWORK_FORMAT || name !== 'demos-testnet' || typeof chainIdentity !== 'string' || !HEX64.test(chainIdentity)
    || isPublic !== (chainIdentity === TP1_APPROVED_CHAIN_IDENTITY)
    || (!isPublic && (typeof profileHash !== 'string' || !HEX64.test(profileHash)))
    || (isPublic ? (nodeEndpoint !== null && !validatePageNetworkEndpoint(nodeEndpoint, 'public')) : !validatePageNetworkEndpoint(nodeEndpoint, profileHash))) return null;
  return Object.freeze({ format, name, chainIdentity, profileHash, nodeEndpoint });
}

export const PAGE_NETWORK = validatePageNetwork({
  format: PAGE_NETWORK_FORMAT, name: 'demos-testnet', chainIdentity: TP1_APPROVED_CHAIN_IDENTITY, profileHash: 'public', nodeEndpoint: null,
});
