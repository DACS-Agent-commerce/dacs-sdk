// The reviewed node build of the simulated talk: 1.0.0-rc.35 as order-deployment.mjs names it, on the chain of the recorded build.
// The shipped list holds no rc.35 build yet. price-talk-release.mjs adds this one for its own process only.
import { createHash } from 'node:crypto';
import { windowBuild } from '../../packages/dacs-seller/test/helpers/order-deployment.mjs';
import { RECORDED_REVIEWED_BUILD, shippedEvidenceReader } from '../../packages/dacs-seller/test/helpers/shipped-build-evidence.mjs';
import { rc35NetworkInfo } from '../helpers/rc35-node-answer.mjs';

// No artifact of a real node: the digest of a text.
const artifactSha256 = createHash('sha256').update('TEST-simulated-rc35-artifact').digest('hex');
export const simulatedBuild = Object.freeze({ ...RECORDED_REVIEWED_BUILD, ...windowBuild, artifactSha256 });

/** The evidence reader of the older node, naming the simulated build. Endpoint, chain and time stay the same. */
export const simulatedEvidenceReader = options => {
  const read = shippedEvidenceReader(options), { reportedVersion, commit, dirty } = simulatedBuild;
  return input => ({ ...read(input), reportedVersion, commit, dirty, artifactSha256 });
};

/** The older node's getNetworkInfo `answer` in the form of rc.35 at `currentHeight`. The chain id and the signature form stay the node's own. */
export function rc35Answer(answer, currentHeight) {
  const { forks: { signatureDomain }, chainId } = answer.response;
  const signatureDomainHeight = signatureDomain.activated ? signatureDomain.activationHeight : null;
  return { ...answer, response: { ...answer.response, ...rc35NetworkInfo({ currentHeight, chainId, signatureDomainHeight }) } };
}

/** Lets `node` answer getNetworkInfo as rc.35. `heightOf()` is the height that its forks name. */
export function answerAsRc35(node, heightOf) {
  const inner = node.fetch;
  node.fetch = async (url, init) => {
    const reply = await inner(url, init);
    return JSON.parse(init?.body ?? 'null')?.params?.[0]?.message === 'getNetworkInfo' && reply.ok ? Response.json(rc35Answer(await reply.json(), heightOf())) : reply;
  };
}
