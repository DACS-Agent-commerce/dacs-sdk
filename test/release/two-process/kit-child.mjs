// The seller process of a fixture purchase. It is copied into the installed consumer and starts the installed seller host. It is not the
// command `dacs-seller start`: the deployment evidence comes from the fixture node through the test-only seam, because no reviewed build
// runs here, the rail authority is made for the run, and the command's config file, session key file, abort queue and drain period are
// not used.
import { readFileSync, realpathSync } from "node:fs";
import { createRequire, register } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const EVIDENCE_LIMIT = 4096, EVIDENCE_WAIT_MS = 10_000, STOP_WAIT_MS = 20_000, PUBLISHED_STAGE = 5;
const sellerRoot = realpathSync(dirname(createRequire(import.meta.url).resolve("@kynesyslabs/dacs-seller/package.json")));
const installed = path => import(pathToFileURL(join(sellerRoot, "src", path)));
const loadingUrl = new URL("./node-demos-loading.mjs", import.meta.resolve("@kynesyslabs/dacs-client/node-wallet")).href;

/** Reads the fixture node's launch record. The seam compares each of its fields with the values this process was started with. */
async function readLaunchRecord(endpoint, { signal } = {}) {
  const timeout = AbortSignal.timeout(EVIDENCE_WAIT_MS);
  const response = await fetch(new URL("fixture/deployment-evidence", endpoint), { redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const text = await response.text();
  if (response.status !== 200 || Buffer.byteLength(text) > EVIDENCE_LIMIT) throw Error("fixture_deployment_unavailable");
  return JSON.parse(text);
}

async function startKit({ dataDirectory, seller, launch, railAuthority, seamUrl, orderUrl, sessionKey }, closers) {
  // The reviewed SDK load must come before the first seller call that imports the SDK.
  await (await import(loadingUrl)).loadNodeDemos();
  const { openFixtureDeploymentAdmission } = await import(seamUrl);
  const admission = openFixtureDeploymentAdmission({ expected: launch, readDeploymentEvidence: options => readLaunchRecord(launch.endpoint, options) });
  closers.push(() => admission.close());
  const { validateMnemonic, deriveWalletIdentity } = await installed("cli/node-identity.mjs");
  const { createSellerEnrollmentSource } = await installed("cli/seller-enrollment-source.mjs");
  const { createSellerCapabilityFactory, sellerNodeConnection } = await installed("cli/seller-composition.mjs");
  const { readListingPublication } = await installed("cli/listing-publication-record.mjs");
  const { createTestnetAdmission } = await installed("cli/testnet-admission.mjs");
  const { createPassiveListingReader } = await installed("devnet-demo/passive-listing-reader.mjs");
  const factory = createSellerCapabilityFactory(seller, { identity: { validateMnemonic, deriveWalletIdentity }, now: Date.now, railAuthority,
    readDeploymentEvidence: admission.readDeploymentEvidence, enrollmentSourceFactory: createSellerEnrollmentSource });
  const buildCapabilities = async lease => {
    const capabilities = await factory(lease);
    await globalThis.twoProcess.composed();
    // The fixture launch has no record expiry. Use the end of its published Listing.
    const { newOrdersUntil = capabilities.listing.validity.notAfter } = capabilities;
    return { ...capabilities, newOrdersUntil, publishSignedCreates: true, afterFinalize: async hook => {
      const members = await capabilities.afterFinalize(hook);
      const published = (await readListingPublication(hook.lease.dataDirectory, seller.listing.listingId)).find(record => record.stage === PUBLISHED_STAGE);
      const { endpoint, fetchImpl } = sellerNodeConnection(seller), reader = createPassiveListingReader({ endpoint, fetchImpl });
      hook.lease.register(() => reader.close());
      const { logicalAddress, listing, reference, signedProjection } = published;
      return { ...members, sessionAdmission: createTestnetAdmission({ sessionAdmission: members.sessionAdmission, chainIdentity: hook.binding.profile.chainIdentity,
        observeIdentity: hook.observeIdentity, reader, logicalAddress, listing, reference, signedProjection, endpoint, stdout: process.stdout, now: Date.now }) };
    } };
  };
  // New orders need a deployment whose node build has a proven execution window. The packaged record names none, so only the host's read of
  // the order deployment gets that build; it is registered before the host is first imported.
  register(new URL("./order-deployment-hook.mjs", orderUrl));
  const { onWindowDeployment } = await import(orderUrl);
  const { startSellerHost } = await import("@kynesyslabs/dacs-seller");
  const encryptionKey = Buffer.from(sessionKey, "hex");
  try { return await onWindowDeployment(startSellerHost, { dataDirectory, buildCapabilities, delegatedSessions: { encryptionKey } }); }
  finally { encryptionKey.fill(0); }
}

async function main() {
  const closers = [], stopping = new Promise(done => { for (const name of ["SIGTERM", "SIGINT"]) process.once(name, done); });
  try {
    const host = await startKit(JSON.parse(readFileSync(process.argv[2], "utf8")), closers);
    closers.push(() => host.close({ deadlineMs: STOP_WAIT_MS }));
    process.stdout.write("kit-listening " + JSON.stringify({ url: host.url, publicOrigin: host.publicOrigin, listingPin: host.listingPin }) + "\n");
    await stopping;
  } finally { for (const close of closers.reverse()) await close(); }
}

await main().then(() => process.exit(0), error => {
  const causes = [];
  for (let cause = error.cause; cause && causes.length < 8; cause = cause.cause) causes.push(cause.code ?? cause.message?.slice(0, 120));
  process.stderr.write("kit-refused " + JSON.stringify({ code: error.code ?? "kit_start_failed", entry: error.entry, causes, message: error.message?.slice(0, 200) }) + "\n");
  process.exit(1);
});
