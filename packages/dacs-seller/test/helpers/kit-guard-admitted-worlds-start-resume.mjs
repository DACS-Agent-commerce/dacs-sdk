// Valid worlds for the guarded entries of `dacs-seller start` and of the two explicit resumes of a withheld CREATE. They join
// the groups of kit-guard-admitted-worlds.mjs and run the same way: every module is imported inside a run, and `target`
// measures each call. Every target gets a fresh world built while admitted, so its held call is set up, then made with the
// guard off. The start entries run over the start command's purchase world (cli-start-purchase-world.mjs); `start` itself runs
// the copied package's bin in a child (runGuardedStartChild). For them `signs` counts this process's transaction signatures
// (not the child's) and `sends` the world node's broadcasts, the child's included, since it reaches that node over HTTPS. The
// child's own packaged-evidence reads, seller.json reads and signatures are counted in the child (runGuardedStartChild's `effects`).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { listeningOnFreePort } from './cli-start-hooks.mjs';
import { privateDirectory, target } from './kit-guard-world-target.mjs';

const JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0A';
// How often a wait for the start child's line or /ready looks again.
const POLL_MS = 20;
const READY = 200;
const READ_LIMITS = Object.freeze({ timeoutMs: 10_000 });
const PROOF_LIFETIME_MS = 30_000;
// The session admission's five methods the testnet wrapper passes through, and the one revocation answer it acts on.
const PASSED_THROUGH = ['admit', 'resolveVetRecord', 'readVetAnchorReceipt', 'verifyVetAnchorReceipt', 'readRevocationMarker'];
const NAME_INDEX_MISS = Object.freeze({ kind: 'catalog', status: 'active', readStatus: 'unavailable', readFailureReason: 'name-index-miss' });
// The preloads a start child must not inherit: both kit guard fixtures and the client admission.
const INHERITED_PRELOADS = ['kit-guard-fixture.mjs', 'kit-guard-fixture-held.mjs', 'kit-guard-client-admitted.mjs'];
const helperUrl = (name) => new URL(`./${name}`, import.meta.url).href;
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The calls start makes that the child counts: the packaged-evidence read and the read of the bound seller.json, each as the
// effect line its stand-in appends before it calls the real export.
const COUNTED_CALLS = [['/src/cli/seller-composition.mjs', 'readPackagedListingEvidence', 'packagedEvidenceRead'], ['/src/cli/config.mjs', 'readBoundSellerConfig', 'configRead']];
const countingStandIn = (realUrl, name, effect, effectsFile) => `import { ${name} as real } from ${JSON.stringify(realUrl)};\nexport * from ${JSON.stringify(realUrl)};\n`
  + `import { appendFileSync } from 'node:fs';\nexport function ${name}(...args) {\n  appendFileSync(${JSON.stringify(effectsFile)}, ${JSON.stringify(`${effect}\n`)});\n  return real(...args);\n}\n`;

// The entry preload of a start child: the pinned clock, the copy's guard served at `initial` (or, with `initial` null, left as
// shipped), a stand-in for start that writes the refusal it rejects with to `refusalFile`, so the test sees the error the bin
// prints only as its closed projection, a stand-in for the host's start that listens on a free port of the host's own choosing and
// takes the practice deployment (order-deployment.mjs), since a seller on the packaged record is never ready for new orders, and
// the counting of what start reads and signs: each line of `effectsFile` is one counted call.
function startChildPreload(kitUrl, initial, refusalFile, effectsFile) {
  const startUrl = JSON.stringify(new URL('src/cli/start.mjs', kitUrl).href), hostUrl = JSON.stringify(new URL('src/host.mjs', kitUrl).href);
  const hostStandIn = `import { startSellerHost as real } from ${hostUrl};\nexport * from ${hostUrl};\n`
    + `import { listeningOnFreePort } from ${JSON.stringify(helperUrl('cli-start-hooks.mjs'))};\n`
    + `import { onWindowDeployment } from ${JSON.stringify(helperUrl('order-deployment.mjs'))};\n`
    + 'export const startSellerHost = (options) => onWindowDeployment(real, { ...options, buildCapabilities: async (lease) => listeningOnFreePort(await options.buildCapabilities(lease)) });\n';
  const standIn = `import * as real from ${startUrl};\nexport * from ${startUrl};\nimport { writeFileSync } from 'node:fs';\n`
    + 'export const runStart = (options) => real.runStart(options).catch((error) => {\n'
    + `  writeFileSync(${JSON.stringify(refusalFile)}, JSON.stringify({ name: error.name, code: error.code, entry: error.entry }));\n  throw error;\n});\n`;
  const redirect = (target, replacement, from) => `redirectImport({ target: ${JSON.stringify(target)}, from: ${JSON.stringify(from)}, replacement: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(replacement)}`)} });`;
  const guardFixture = initial === null ? [] : [`import { registerKitGuardFixture } from ${JSON.stringify(helperUrl('kit-guard-fixture-register.mjs'))};`,
    `registerKitGuardFixture([${JSON.stringify(new URL('src/kit-operation-guard.mjs', kitUrl).href)}], { initial: ${JSON.stringify(initial)} });`];
  return [`import ${JSON.stringify(helperUrl('pinned-deployment-clock.mjs'))};`,
    `import { redirectImport } from ${JSON.stringify(helperUrl('cli-start-hooks.mjs'))};`,
    "import { appendFileSync } from 'node:fs';\nimport crypto from 'node:crypto';\nimport { register, syncBuiltinESMExports } from 'node:module';",
    `register(${JSON.stringify(helperUrl('order-deployment-hook.mjs'))});`,
    ...guardFixture,
    redirect('/src/cli/start.mjs', standIn, '/src/cli/main.mjs'),
    redirect('/src/host.mjs', hostStandIn, '/src/cli/start.mjs'),
    ...COUNTED_CALLS.map(([target, name, effect]) => redirect(target, countingStandIn(new URL(`.${target}`, kitUrl).href, name, effect, effectsFile), '/src/cli/start.mjs')),
    `const realSign = crypto.sign;\ncrypto.sign = (...args) => { appendFileSync(${JSON.stringify(effectsFile)}, ${JSON.stringify('signature\n')}); return realSign(...args); };\nsyncBuiltinESMExports();`,
    ''].join('\n');
}

/**
 * Runs `dacs-seller start --data-dir <dataDirectory>` as the bin of `world`'s package copy (cli-start-child.mjs's
 * startChildWorld) in a child whose kit guard starts admitted ('testnet-tp1') when `guard` is 'admitted' and off otherwise.
 * The child's NODE_OPTIONS are this process's without either kit guard fixture or the client admission preload, plus a
 * generated preload serving the copy's own guard module at that state, then kit-guard-client-admitted.mjs, in both states.
 * Resolves `{ pid, stdout, stderr, signal(name), exited, refusal(), effects(), preloads }`: both streams as `{ text }`, `exited` resolving
 * `{ code, signal }`, `refusal()` the `{ name, code, entry }` start rejected with, or null, and `effects()` what the child did of
 * the counted kinds: `{ packagedEvidenceReads, configReads, signatures }`, and `preloads`, whether the child was given the kit guard
 * fixture and the client admission preload: `{ kitGuardFixture, clientAdmission }`. A child still running when the world's
 * context ends is killed.
 */
export function runGuardedStartChild(world, guard) {
  return spawnStartChild(world, guard === 'admitted' ? 'testnet-tp1' : 'off', [helperUrl('kit-guard-client-admitted.mjs')]);
}

/**
 * Runs the same start child as runGuardedStartChild over the same package copy, with neither the kit guard fixture nor the
 * client admission preload, and NODE_OPTIONS cleared of every inherited guard or client preload: the copy's guard and the
 * client's hold read as shipped. Resolves what runGuardedStartChild resolves.
 */
export function runShippedStartChild(world) {
  return spawnStartChild(world, null, []);
}

async function spawnStartChild(world, initial, clientPreloads) {
  const { T0 } = await import('./seller-node-wallet-world.mjs');
  const directory = privateDirectory(world.t), kitUrl = pathToFileURL(`${world.kit}/`);
  const preload = join(directory, 'start-preload.mjs'), refusalFile = join(directory, 'refusal.json'), effectsFile = join(directory, 'effects.log');
  const preloadText = startChildPreload(kitUrl, initial, refusalFile, effectsFile);
  writeFileSync(preload, preloadText);
  const kept = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option !== '' && !INHERITED_PRELOADS.some((file) => option.includes(file)));
  const NODE_OPTIONS = [...kept, `--import=${pathToFileURL(preload).href}`, ...clientPreloads.map((url) => `--import=${url}`)].join(' ');
  const preloads = { kitGuardFixture: preloadText.includes('registerKitGuardFixture('), clientAdmission: NODE_OPTIONS.includes('kit-guard-client-admitted.mjs') };
  const args = ['--disable-warning=ExperimentalWarning', join(world.kit, 'bin', 'dacs-seller.mjs'), 'start', '--data-dir', world.dataDirectory];
  const child = spawn(process.execPath, args, { cwd: world.kit, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_OPTIONS, NODE_EXTRA_CA_CERTS: world.https.ca, DACS_SELLER_TEST_NOW_MS: String(T0) } });
  const stdout = { text: '' }, stderr = { text: '' };
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout.text += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr.text += chunk; });
  const exited = new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
  world.t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); return exited; });
  const refusal = () => (existsSync(refusalFile) ? JSON.parse(readFileSync(refusalFile, 'utf8')) : null);
  const effects = () => {
    const lines = existsSync(effectsFile) ? readFileSync(effectsFile, 'utf8').split('\n') : [], count = (effect) => lines.filter((line) => line === effect).length;
    return { packagedEvidenceReads: count('packagedEvidenceRead'), configReads: count('configRead'), signatures: count('signature') };
  };
  return { pid: child.pid, stdout, stderr, signal: (name) => child.kill(name), exited, refusal, effects, preloads };
}

// The status of the listening child's /ready, asked with its public origin's Host header.
const readyStatus = (url, publicOrigin) => new Promise((resolve, reject) => {
  get(new URL('/ready', url), { headers: { host: new URL(publicOrigin).host } }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);
});

// Resolves the child's /ready status once it answers 200, or null when the child ended without printing its listener.
async function readyOf(child, publicOrigin) {
  let ended = false;
  child.exited.then(() => { ended = true; });
  while (!ended && !/^public origin: /m.test(child.stdout.text)) await delay(POLL_MS);
  const url = child.stdout.text.match(/^listening: (\S+)$/m)?.[1];
  if (url === undefined) return null;
  for (let status = await readyStatus(url, publicOrigin); ; status = await readyStatus(url, publicOrigin)) {
    if (status === READY || ended) return status;
    await delay(POLL_MS);
  }
}

// `dacs-seller start`'s four entries, each over a fresh purchase world: the capability factory reached through a host start,
// the enrollment source and the testnet admission wrapper called directly, and start itself through the copy's bin.
// `controls.read[entry]` is whether the target call read the world's node; `controls.startChild` is what the start child left.
async function cliFactoryGroup(context) {
  const { startChildWorld } = await import('./cli-start-child.mjs');
  const { purchaseWorld } = await import('./cli-start-purchase-world.mjs');
  const { ENDPOINT, T0 } = await import('./seller-node-wallet-world.mjs');
  const { fixtureIdentity } = await import('./listing-publish-command-world.mjs');
  const { railSteward } = await import('./rail-authority-fixture.mjs');
  const { shippedEvidenceReader } = await import('./shipped-build-evidence.mjs');
  const { entryFor } = await import('./enrollment-signing.mjs');
  const { buyer } = await import('./protocol-fixture.mjs');
  const { TP1_APPROVED_IDENTITY_RECORD: RECORD } = await import('@kynesyslabs/dacs/wire');
  const { parseSellerConfig, sellerApprovalFromConfig, sellerEnrollmentTrustPin } = await import('../../src/cli/config.mjs');
  const { createSellerCapabilityFactory, sellerNodeConnection } = await import('../../src/cli/seller-composition.mjs');
  const { createSellerEnrollmentSource } = await import('../../src/cli/seller-enrollment-source.mjs');
  const { createTestnetAdmission } = await import('../../src/cli/testnet-admission.mjs');
  const { createPassiveListingReader } = await import('../../src/devnet-demo/passive-listing-reader.mjs');
  const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');
  const { startSellerHost } = await import('../../src/host.mjs');
  let current = null;
  const counts = { get signs() { return current?.signatures.length ?? 0; }, get sends() { return current?.node.broadcasts.length ?? 0; } };
  const fresh = (make) => async () => { current = await make(context); return current; };
  // As start resolves it: seller.json parsed, its approval setting resolved to the policy defaults when null.
  const configOf = (world) => {
    const parsed = parseSellerConfig(Buffer.from(JSON.stringify(world.config)));
    return { ...parsed, sellerApproval: sellerApprovalFromConfig(parsed) };
  };
  context.controls.read = {};
  const measured = (entry, make, call) => target(context, counts, { issued: true, prepare: fresh(make), call: async (world) => {
    const before = world.node.calls.length;
    try { return await call(world); } finally { context.controls.read[entry] = world.node.calls.length > before; }
  } });
  const signal = new AbortController().signal;
  return {
    createSellerCapabilityFactory: await measured('createSellerCapabilityFactory', purchaseWorld, async (world) => {
      const build = createSellerCapabilityFactory(configOf(world), { identity: fixtureIdentity, now: () => T0, railAuthority: railSteward().railAuthority(),
        readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } }), enrollmentSourceFactory: createSellerEnrollmentSource,
        fetchImpl: world.node.fetch });
      let built = null;
      const host = await startSellerHost({ dataDirectory: world.dataDirectory, buildCapabilities: async (lease) => listeningOnFreePort(built = await build(lease)) });
      try { return { phase: host.phase(), members: Object.keys(built).sort() }; } finally { await host.close(); }
    }),
    createSellerEnrollmentSource: await measured('createSellerEnrollmentSource', purchaseWorld, async (world) => {
      const config = configOf(world), { endpoint, fetchImpl, transportAuthority } = sellerNodeConnection(config, { fetchImpl: world.node.fetch });
      const source = createSellerEnrollmentSource({ endpoint, fetchImpl, transportAuthority, claim: world.signer.claim, listingPin: listingPin(world.listing),
        trustedNode: sellerEnrollmentTrustPin(config), clock: { now: () => T0 } });
      context.after(() => source.close());
      return { frozen: Object.isFrozen(source), signedSet: isDeepStrictEqual(await source.entriesFor(buyer.claim), [entryFor(buyer.claim)]) };
    }),
    runStart: await measured('runStart', startChildWorld, async (world) => {
      const child = await (context.shipped ? runShippedStartChild(world) : runGuardedStartChild(world, context.guard));
      const ready = await readyOf(child, world.config.publicOrigin);
      if (ready !== null) child.signal('SIGTERM');
      const exit = await child.exited, refusal = child.refusal();
      context.controls.startChild = { exit, listened: ready !== null, stderr: child.stderr.text, effects: child.effects(), preloads: child.preloads };
      if (refusal !== null) throw Object.assign(new Error(`the start child refused: ${refusal.code}`), refusal);
      return { ready, exit };
    }),
    createTestnetAdmission: await measured('createTestnetAdmission', purchaseWorld, async (world) => {
      const port = { ...Object.fromEntries(PASSED_THROUGH.map((name) => [name, async () => { throw new Error(`TEST ${name} is not part of the revocation read`); }])),
        readRevocationSurfaces: async () => [{ ...NAME_INDEX_MISS }] };
      const reader = createPassiveListingReader({ endpoint: ENDPOINT, fetchImpl: world.node.fetch });
      context.after(() => reader.close());
      const records = [], stdout = { write: (line, callback) => { records.push(line); queueMicrotask(() => callback(null)); return true; } };
      const { logicalAddress, reference, signedProjection } = world.stage5;
      const admission = createTestnetAdmission({ sessionAdmission: port, chainIdentity: RECORD.chainIdentity, observeIdentity: async () => RECORD.chainIdentity, reader,
        logicalAddress, listing: world.listing, reference, signedProjection, endpoint: ENDPOINT, stdout, now: () => T0 });
      const [surface] = await admission.readRevocationSurfaces({ jobId: JOB, listingPin: listingPin(world.listing) }, { ...READ_LIMITS, signal });
      return { frozen: Object.isFrozen(admission), passedThrough: PASSED_THROUGH.every((name) => admission[name] === port[name]), readStatus: surface.readStatus,
        records: records.length };
    }),
  };
}

// The two explicit resumes of a CREATE withheld by a re-applied purchase hold. resumeRetained runs on the resume host world's
// withheld commitment CREATE (seller-resume-host-world.mjs) with a verified action minted from the buyer's proof over the scope
// the state answer names; the Listing resume runs on the Listing world (seller-withheld-world.mjs). `signs` counts transaction
// signatures and `sends` broadcasts of the withheld CREATE.
async function resumeGroup(context) {
  const hosts = await import('./seller-resume-host-world.mjs');
  const listings = await import('./seller-withheld-world.mjs');
  const { buyer } = await import('./protocol-fixture.mjs');
  const { finalityCommitmentAddress, sha256Hex } = await import('@kynesyslabs/dacs');
  const { signExplicitCreateResume, wireRequestHash } = await import('@kynesyslabs/dacs/wire');
  const { createExplicitResume } = await import('../../src/dacs/explicit-resume.mjs');
  const { createResumeProofLedger } = await import('../../src/dacs/resume-proof-ledger.mjs');
  const { resumeDevnetDemoListingPublication } = await import('../../src/devnet-demo/listing.mjs');
  let current = null;
  const counts = { get signs() { return current?.signs() ?? 0; }, get sends() { return current?.sends() ?? 0; } };
  const nonceOf = (label) => Buffer.from(sha256Hex(`TEST-guard-resume-${label}`).slice(0, 32), 'hex').toString('base64url');
  const buyerSigner = { claim: buyer.claim, sign: buyer.signBytes };
  // The buyer's resume proof over the job's retained scope, verified and claimed by the host's explicit resume.
  const mintAction = async (r, jobId) => {
    const scope = (await r.state(jobId)).body.resumeHint, { wire } = r.world.driver, { agreementHash } = r.job(jobId);
    const explicit = createExplicitResume({ wire: { binding: wire.binding, local: wire.connection, now: r.clock.now }, ledger: createResumeProofLedger({ dataDirectory: r.files.dataDirectory }) });
    const signed = await wire.signRequest(scope.path, { jobId }, { jobId, agreementHash, nonce: nonceOf('request') });
    const payload = { version: '1', kind: 'explicit-create-resume', buyer: buyer.claim, seller: r.world.signer.claim, listingPin: signed.payload.listingPin, jobId, path: scope.path,
      agreementHash, requestHash: wireRequestHash(signed.payload), nonce: nonceOf('proof'), expiresAt: r.clock.now() + PROOF_LIFETIME_MS, profile: wire.binding.profile,
      operationId: scope.operationId, lane: scope.lane, hash: scope.hash };
    const header = await signExplicitCreateResume(payload, { signer: buyerSigner, binding: wire.binding, local: wire.connection(), now: r.clock.now() });
    return explicit.admitterFor({ header, request: signed.payload, delegation: null })();
  };
  const withheldCommitment = async () => {
    const r = await hosts.ownKeyWorld(context), jobId = hosts.resumeJob(1);
    const retained = await hosts.assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
    current = { signs: () => r.world.trace.events().filter((event) => event === 'sign').length, sends: () => r.broadcasts(jobId).length };
    return { r, jobId, retained, action: await mintAction(r, jobId) };
  };
  const withheldListing = async () => {
    const w = await listings.listingResumeWorld(context), retained = await listings.assertWithheld(w, await w.withhold());
    current = { signs: () => w.signatures.length, sends: () => w.node.broadcasts.length };
    return { w, retained, logicalAddress: await w.logicalAddress() };
  };
  return {
    resumeRetained: await target(context, counts, { issued: true, prepare: withheldCommitment, call: async ({ r, jobId, retained, action }) => {
      const answer = await r.world.port.artifactAnchor.resumeRetained({ logicalAddress: finalityCommitmentAddress(jobId), artifactKind: 'FinalityCommitmentRecord',
        explicit: action, currentAuthorization: () => true });
      return { status: answer.status, artifact: answer.artifact !== undefined, receipt: answer.receipt !== undefined, retainedSent: isDeepStrictEqual(r.broadcasts(jobId), [retained]) };
    } }),
    resumeDevnetDemoListingPublication: await target(context, counts, { issued: true, prepare: withheldListing, call: async ({ w, retained, logicalAddress }) => {
      const { address, txRef } = await resumeDevnetDemoListingPublication({ anchor: w.anchor, logicalAddress });
      return { stored: address.startsWith('stor-'), retainedTx: txRef === retained.hash, retainedSent: isDeepStrictEqual(w.node.broadcasts, [retained]) };
    } }),
  };
}

/** The start command and explicit resume worlds, each `{ entries, run }` as in ADMITTED_GROUPS. */
export const START_AND_RESUME_GROUPS = Object.freeze({
  'cli-factory': { entries: ['createSellerCapabilityFactory', 'createSellerEnrollmentSource', 'runStart', 'createTestnetAdmission'], run: cliFactoryGroup },
  resume: { entries: ['resumeRetained', 'resumeDevnetDemoListingPublication'], run: resumeGroup },
});
