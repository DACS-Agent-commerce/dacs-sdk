// Shared by the release-set verifier and the five-package preparation gate.
import { isRecord } from "./release-policy-rules.mjs";

// publishConfig must be exactly { access: "public", provenance: true }, as own keys: a registry, a tag or any other key
// would change where or how npm publishes.
const closedPublishPolicy = config => isRecord(config) && Object.keys(config).sort().join() === "access,provenance" &&
  config.access === "public" && config.provenance === true;

/**
 * Checks a manifest's release identity: the expected `name`, the MIT license, the repository URL and the closed publish
 * policy. Returns nothing; throws `<name>: release identity or publish policy is invalid`.
 */
export function validateReleaseIdentity(manifest, name) {
  if (manifest.name !== name || manifest.license !== "MIT" ||
      manifest.repository?.url !== "git+https://github.com/DACS-Agent-commerce/dacs-sdk.git" || !closedPublishPolicy(manifest.publishConfig)) {
    throw new Error(`${name}: release identity or publish policy is invalid`);
  }
}
