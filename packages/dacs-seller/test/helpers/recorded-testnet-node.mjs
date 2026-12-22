// Unshipped test helper: what the approved testnet's node really answered while it ran the reviewed build, and when the packaged
// deployment record observed it. A reviewed entry that holds any version but the node's own fails every test over this answer.
import { readFileSync } from 'node:fs';

const readText = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The node's getNetworkInfo answer, exactly as received. */
export const RECORDED_NETWORK_INFO_TEXT = readText('../fixtures/testnet-network-info.json');

/** A fresh copy of the recorded answer's `response`; `version`, when given, replaces its `nodeVersion.version`. */
export function recordedNetworkInfo(version) {
  const { response } = JSON.parse(RECORDED_NETWORK_INFO_TEXT);
  if (version !== undefined) response.nodeVersion.version = version;
  return response;
}

/** The packaged deployment record's observation time, in milliseconds. */
export const DEPLOYMENT_OBSERVED_AT = JSON.parse(readText('../../vectors/testnet-records/deployment-record.json')).payload.observedAt;
