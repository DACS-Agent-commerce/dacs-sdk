// A read-only node transport that answers as the node the seller kit's signed packaged deployment record describes. It
// answers only the block and network info reads; any other message throws, naming it. Nothing here opens a wallet,
// journal or network connection.
import { canonicalize, sha256Hex } from "@kynesyslabs/dacs/canonical";
import { TP1_APPROVED_IDENTITY_RECORD } from "@kynesyslabs/dacs/wire";
import { readPackagedDeploymentRecord } from "../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs";

// The observer DID the fixture gives the test seam; it is not the reviewed release observer.
const TEST_OBSERVER_CLAIM = `did:demos:agent:${"7e".repeat(32)}`;
const CLOCK_OFFSET_MS = 60_000;
const answer = (response) => new Response(JSON.stringify({ result: 200, response, require_reply: false, extra: null }), { headers: { "content-type": "application/json" } });

function blockAnswer(number, observedAt) {
  if (number === 0) return answer({ number: 0, status: "confirmed", hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, content: {} });
  return answer({ number, status: "confirmed", hash: "b".repeat(64),
    content: { timestamp: Math.floor(observedAt / 1000), previousHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ordered_transactions: [] } });
}

/**
 * Resolves `{fetchImpl, clock, sellerClaim, reads, expectedNode}`: a fetch that answers `getBlockByNumber` (block 0 is the
 * approved chain identity) and `getNetworkInfo` (with the record's node version), recording each message in `reads`; a clock
 * fixed 60 s after the record's `observedAt`; the test observer DID; and the node fields a release read of this node returns.
 */
export async function createReleaseNodeFixture() {
  const { payload } = JSON.parse(Buffer.from(await readPackagedDeploymentRecord()).toString("utf8"));
  const reads = [];
  const fetchImpl = async (_url, init) => {
    const { message, data } = JSON.parse(init.body).params[0];
    reads.push(message);
    if (message === "getBlockByNumber") return blockAnswer(data.blockNumber, payload.observedAt);
    if (message === "getNetworkInfo") {
      return answer({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1, nodeVersion: { version: payload.reportedVersion } });
    }
    throw new Error(`TEST-unscripted-node-read:${message}`);
  };
  const expectedNode = { version: payload.reportedVersion, buildIdentity: payload.artifactSha256, chainIdentity: payload.chainIdentity,
    recordSha256: sha256Hex(canonicalize(payload)) };
  return { fetchImpl, clock: Object.freeze({ now: () => payload.observedAt + CLOCK_OFFSET_MS }), sellerClaim: TEST_OBSERVER_CLAIM, reads, expectedNode };
}
