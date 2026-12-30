// Module-loader hooks that remove the reviewed demosdk diagnostic statements listed below, which
// the Node wallet session would otherwise print while it signs. Every other demosdk statement still
// prints, such as "Unknown native operation" for an unsupported nativeOperation.
// node-demos-loading.mjs registers the hooks once per process; nothing else should.
//
// For exactly the target files it names (demosdk's GCRGeneration.js and demosclass.js) the load
// hook looks the source's SHA-256 up in the reviewed table below, checks that each listed line is
// the recorded statement, replaces it with `;` on the same line (so line numbers stay), and checks
// the SHA-256 of the output. Any other source shape throws `node_wallet_sdk_unreviewed`. Every
// other URL passes through untouched. Nothing here assigns `console`, `process.stdout` or
// `process.stderr`.
//
// Reviewed diagnostics in the npm build of demosdk 4.0.35.
// GCRGeneration.js lines 254, 378, 381, 382 and demosclass.js lines 907, 2393, 2399, 2460-2462.
// The last warning spans three lines. The Node wallet documents this chain trust requirement in its README.
import { createHash } from 'node:crypto';

const UNREVIEWED = 'node_wallet_sdk_unreviewed';

// Keep each diagnostic tied to both its original source and the exact transformed output.
const REVIEWED_SOURCES = Object.freeze({
  'GCRGeneration.js': [{
    sourceSha256: 'f125dd426d60de501ee62de22ea73298e5dbf52309ead6c6762e90a8f0deb191',
    outputSha256: '214a76ae00144d839ab1b480dbf2eed573138a92b2d8de907d911605cc0b071e',
    statements: [
      { line: 254, text: 'console.log("[generate] Error creating gas edit: " + e);' },
      { line: 378, text: 'console.log("handleNativeOperations: ", tx.content.type);' },
      { line: 381, text: 'console.log("nativePayload: ", nativePayload);' },
      { line: 382, text: 'console.log("nativeOperation: ", nativePayload.nativeOperation);' },
    ],
  }],
  'demosclass.js': [{
    sourceSha256: '62fbf9eb472858361868c401a829b3e9c18c3b43e2e217277a877e752f782aba',
    outputSha256: '2153bb23441c2425fcd1e38e7122eec57f3c8101bc2303965089cda6373f0e4a',
    statements: [
      { line: 907, text: 'console.warn("[demos] fee derivation skipped:", e);' },
      { line: 2393, text: 'console.warn("getNetworkInfo refresh failed — using the last fork status this node reported until a refresh succeeds.");' },
      { line: 2399, text: 'console.warn("getNetworkInfo unavailable on target node (down, rate-limited, or not a Demos node); signing will fail with NetworkInfoUnavailableError until it answers.");' },
      { line: 2460, text: 'console.warn(`[demos] signing for the chain the node reports (${describeNonceReply(reportedChainId)}): ` +' },
      { line: 2461, text: '"no expectedChainId was pinned at connect, so the node decides which chain this signature is valid on. " +' },
      { line: 2462, text: '"Pass connect(rpc, { expectedChainId }) for any wallet that holds funds.");' },
    ],
  }],
});

let targetUrls = new Set();
let transformedUrls = new Set();

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const unreviewed = (url, reason) => Object.assign(new Error(`${url}: ${reason}`), { code: UNREVIEWED });

/**
 * Receives the registration data: `port` (answers any message with the target URLs transformed
 * so far) and `targets` (the file URLs to transform).
 */
export function initialize({ port, targets }) {
  targetUrls = new Set(targets);
  transformedUrls = new Set();
  port.on('message', () => port.postMessage([...transformedUrls]));
}

/** The source of `url` with its diagnostic statements emptied, checked against `reviewedSources`. The load hook always passes the table above. */
export function transformReviewedSource(url, bytes, reviewedSources) {
  const name = url.slice(url.lastIndexOf('/') + 1);
  const sourceSha256 = sha256(bytes);
  const entry = (Object.hasOwn(reviewedSources, name) ? reviewedSources[name] : []).find(candidate => candidate.sourceSha256 === sourceSha256);
  if (!entry) throw unreviewed(url, `source ${sourceSha256} is not a reviewed version`);
  const lines = bytes.toString('utf8').split('\n');
  for (const { line, text } of entry.statements) {
    if (lines[line - 1]?.trim() !== text) throw unreviewed(url, `line ${line} is not its reviewed statement`);
    lines[line - 1] = ';';
  }
  const output = lines.join('\n');
  if (sha256(Buffer.from(output)) !== entry.outputSha256) throw unreviewed(url, 'the transformed output is not the reviewed output');
  return output;
}

/** The module `load` hook: returns `nextLoad`'s result, with the diagnostic statements emptied when `url` is a target. Throws an error with code `node_wallet_sdk_unreviewed` for a target that is not a reviewed source. */
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!targetUrls.has(url)) return result;
  if (result.source == null) throw unreviewed(url, 'no source to review');
  const source = transformReviewedSource(url, Buffer.from(result.source), REVIEWED_SOURCES);
  transformedUrls.add(url);
  return { ...result, source };
}
