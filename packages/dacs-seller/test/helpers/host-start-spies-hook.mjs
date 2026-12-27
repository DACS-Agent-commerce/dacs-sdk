// Module-customization hook behind importSpiedHost: the copy of src/host.mjs loaded with the spy query takes its ownership
// controller, stages, state lock, durable syncs, discovery publisher, HTTP servers, connection tracker and startup abort watcher from host-start-spies.mjs, records its lease's
// signal, and lets a test make its artifact drain reject. Unshipped, like the guard hook.
let spy = null;

/** Receives the spy module's URL and the query that marks the spied copy from `register(..., { data })`. */
export async function initialize(data) {
  spy = data;
}

// Each edit's text must occur exactly once in the host source, so a changed host fails here instead of loading unspied.
const edits = (spyUrl) => [
  ["import { createServer as createHttpServer } from 'node:http';\nimport { createServer as createHttpsServer } from 'node:https';",
    `import { createHttpServer, createHttpsServer } from '${spyUrl}';`],
  ["import { createDiscoveryPublisher } from './discovery-document.mjs';", `import { createDiscoveryPublisher } from '${spyUrl}';`],
  ["import { trackConnections } from './host-connections.mjs';", `import { trackConnections } from '${spyUrl}';`],
  ["import { createHostOwnership, hostStartUnsettled } from './dacs/host-ownership.mjs';", `import { createHostOwnership, hostStartUnsettled } from '${spyUrl}';`],
  ["import { openSellerStages } from './dacs/host-stages.mjs';", `import { openSellerStages } from '${spyUrl}';`],
  ["import { createSellerAgent, receiptFeeCeilingsConfig } from './dacs/seller-agent.mjs';", `import { createSellerAgent, receiptFeeCeilingsConfig } from '${spyUrl}';`],
  ["import { DURABLE_SYNC } from './devnet-demo/durable-file.mjs';",
    `import { DURABLE_SYNC, records as spiedRecords, faults as spiedFaults } from '${spyUrl}';`],
  ["import { acquireSellerStateLock } from './devnet-demo/seller-state-lock.mjs';", `import { acquireSellerStateLock } from '${spyUrl}';`],
  ["import { watchStartupAbort } from './host-startup-abort.mjs';", `import { watchStartupAbort } from '${spyUrl}';`],
  ['lease = phases.own(ownership);', 'lease = phases.own(ownership); spiedRecords.signals.push(lease.signal); spiedRecords.hostLeases.push(lease);'],
  ["import { boundedArtifactReads } from './bounded-artifact-reads.mjs';", `import { boundedArtifactReads as spiedArtifactReads } from './bounded-artifact-reads.mjs';
function boundedArtifactReads(...args) {
  const artifact = spiedArtifactReads(...args);
  return { ...artifact, drain: () => (spiedFaults.artifactDrain === null ? artifact.drain() : Promise.reject(spiedFaults.artifactDrain)) };
}`],
];

/** Serves the spied copy of the host with its edits; every other module loads unchanged. Throws if an edit's text is not found once. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (spy === null || new URL(url).search !== spy.query) return loaded;
  let source = String(loaded.source);
  for (const [from, to] of edits(spy.spyUrl)) {
    if (source.split(from).length !== 2) throw new Error(`the host-start spy cannot find, once, in ${url}: ${from}`);
    source = source.replace(from, () => to);
  }
  return { ...loaded, source };
}
