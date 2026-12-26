// Valid worlds for the guarded entries that live on a capability or behind a command: the Vet provider's methods, the kit
// client's methods, the three constructors that take a TP-1 token and the listing publish command. They join the groups of
// kit-guard-admitted-worlds.mjs and run the same way: every module is imported inside a run, and `target` measures each call.
import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_AGE_REPORT } from './credential-age-report.mjs';
import { target } from './kit-guard-world-target.mjs';

const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
// The node reads the passive Listing reader and the history scan make; any other node call would be a send.
const LISTING_READS = new Set(['getBlockByNumber', 'getChainIdentity', 'getNetworkInfo', 'getTransactionHistory', 'getTransactionStatus', 'getTxByHash', 'searchStoragePrograms']);
// The Listing stage files that hold a signature: the identity presentation's and the Listing's.
const SIGNATURE_STAGES = ['2-presentation.json', '4-listing-signature.json'];

// The finalized Vet provider of helpers/bilateral-vet-fixture.mjs. Each method runs on a provider built while admitted, over a
// fresh fixture; recovery and the seller's read run after the buyer's context resolved, on a provider built afresh, as a
// restart reads it. `signs` counts the fixture wallet's signatures and `sends` the local anchor's writes.
async function contextProviderGroup(context) {
  const { fixture } = await import('./bilateral-vet-fixture.mjs');
  const { createDevnetDemoAgreementContextProvider } = await import('../../src/devnet-demo/agreement-context.mjs');
  let vet = null;
  const counts = { get signs() { return vet?.controls.signs ?? 0; }, get sends() { return vet?.local.writes.length ?? 0; } };
  const world = () => { vet = fixture(); context.after(() => vet.base.close()); return { input: vet.input(), provider: createDevnetDemoAgreementContextProvider(vet.config) }; };
  const resolved = async () => {
    const { input, provider } = world(), first = await provider.resolveBuyer(input, { writable: () => true });
    return { input, first, provider: createDevnetDemoAgreementContextProvider(vet.config) };
  };
  const sameContext = (answer, first) => ({ disposition: answer.disposition, sameContext: isDeepStrictEqual(answer.value?.input, first.value.input) });
  return {
    'agreementContextProvider.resolveBuyer': await target(context, counts, { issued: true, prepare: world, call: async ({ input, provider }) => {
      const answer = await provider.resolveBuyer(input, { writable: () => true });
      return { disposition: answer.disposition, sameScope: isDeepStrictEqual(answer.value?.scope, input.scope) };
    } }),
    'agreementContextProvider.recoverBuyer': await target(context, counts, { issued: true, prepare: resolved,
      call: async ({ input, first, provider }) => sameContext(await provider.recoverBuyer(input), first) }),
    'agreementContextProvider.resolveSeller': await target(context, counts, { issued: true, prepare: resolved, call: async ({ input, first, provider }) => sameContext(
      await provider.resolveSeller({ jobId: input.scope.jobId, listingPin: vet.pin, buyerIdentityBundle: input.buyerIdentityBundle, generatedAt: input.scope.generatedAt }), first) }),
  };
}

// The kit's loopback client, built while admitted with commitOnSignature, over a bounded JSON transport double that names the
// method whose route it was sent to; this world has no seller host. `sends` counts transport calls.
async function agentClientGroup(context) {
  const { DACS_SELLER_HTTP_PATHS: paths } = await import('@kynesyslabs/dacs/wire');
  const { createSellerAgentClient } = await import('../../src/dacs/seller-http.mjs');
  const calls = {
    propose: [paths.proposals, (client) => client.propose({})],
    agreementState: [paths.state, (client) => client.agreementState('TEST-transport-identity')],
    commit: [paths.commitments, (client) => client.commit(JOB)],
    commitOnSignature: [paths.commitmentSignature, (client) => client.commitOnSignature(JOB, {}, 'TEST-signed-projection')],
    submitPayment: [paths.payments, (client) => client.submitPayment({})],
    bundleRequest: [paths.bundleRequest, (client) => client.bundleRequest(JOB)],
    countersign: [paths.bundleCountersignature, (client) => client.countersign(JOB, 'TEST-buyer-signature')],
    confirmBuyerCopy: [paths.bundleBuyerCopy, (client) => client.confirmBuyerCopy(JOB)],
    agreementContext: [paths.context, (client) => client.agreementContext({})],
    contextChallenge: [paths.contextChallenge, (client) => client.contextChallenge({})],
  };
  const methodOf = new Map(Object.entries(calls).map(([method, [path]]) => [path, method]));
  const counts = { signs: 0, sends: 0 };
  const transport = async (url) => {
    counts.sends++;
    return new Response(JSON.stringify({ ok: true, method: methodOf.get(new URL(url).pathname) }), { headers: { 'content-type': 'application/json' } });
  };
  const entries = {};
  for (const [method, [, call]] of Object.entries(calls)) {
    entries[`sellerAgentClient.${method}`] = await target(context, counts, { issued: true,
      prepare: () => createSellerAgentClient({ url: 'http://127.0.0.1:9', fetchImpl: transport, commitOnSignature: true }),
      call: async (client) => ({ answer: await call(client) }) });
  }
  return entries;
}

// The three token-bearing constructors over helpers/seller-key-fixture.mjs's approved binding and a token admitTp1Authority
// issues for it while admitted, one fresh token per target. `sends` counts the write doubles the capabilities hold.
async function authorityGroup(context) {
  const { LOCAL, testBinding } = await import('./seller-key-fixture.mjs');
  const { admitTp1Authority } = await import('../../../dacs-client/src/wallet/node-wallet-session.mjs');
  const { createDemDeliveryContext } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
  const { createNativeDemDeliveryCapability, nativeDemDeliverySubmitsOf } = await import('../../src/dacs/native-dem-delivery-consumer.mjs');
  const { createDevnetDemoDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
  const binding = await testBinding(), counts = { signs: 0, sends: 0 };
  const write = async () => { counts.sends++; return { status: 'accepted' }; };
  const passive = { read: async () => ({}), verifyReceipt: async () => 'valid' };
  const issue = () => admitTp1Authority({ binding, currentLocal: () => LOCAL });
  const devnetCapability = (token, bound) => createDevnetDemoDeliveryCapability({ authority: token, binding: bound,
    anchor: { authority: token.label, publish: write, readRetained: async () => ({}), ...passive } });
  const labelled = (token, capability) => ({ labelled: capability.authority === token.label });
  const entries = {
    createDemDeliveryContext: await target(context, counts, { issued: true, prepare: issue,
      call: (token) => labelled(token, createDemDeliveryContext({ authority: token, binding, resolveBuyer: () => null, resolveSeller: () => null })) }),
    createNativeDemDeliveryCapability: await target(context, counts, { issued: true, prepare: issue,
      call: (token) => labelled(token, createNativeDemDeliveryCapability({ authority: token, binding, submitAuthorized: write, reconcile: async () => ({}), ...passive })) }),
    createDevnetDemoDeliveryCapability: await target(context, counts, { issued: true, prepare: issue, call: (token) => {
      const capability = devnetCapability(token, binding);
      return { ...labelled(token, capability), submits: typeof nativeDemDeliverySubmitsOf(capability).submit === 'function' };
    } }),
  };
  if (context.guard === 'admitted') context.controls.copiedBinding = await target(context, counts, { prepare: issue, call: (token) => devnetCapability(token, structuredClone(binding)) });
  return entries;
}

// listing publish and its Directory hint. listing publish runs over helpers/listing-publish-world.mjs: a data directory with no stage files and a scripted node whose history
// holds the seller's signed version-1 Listing CREATE, so the command adopts it and writes stage 5. `signs` counts signature
// stage files that appear and `sends` counts node calls that are not reads plus the stage-5 file.
async function listingPublishGroup(context) {
  const world = await import('./listing-publish-world.mjs');
  const { readListingPublication } = await import('../../src/cli/listing-publication-record.mjs');
  const { runListingPublish } = await import('../../src/cli/listing-publish.mjs');
  let w = null;
  const stored = (name) => w !== null && existsSync(join(w.dataDirectory, 'listing', world.LISTING_ID, name));
  const sentToNode = () => w?.node.calls.filter((call) => !call.startsWith('GET /storage-program/') && !LISTING_READS.has(call)).length ?? 0;
  const counts = { get signs() { return SIGNATURE_STAGES.filter(stored).length; }, get sends() { return sentToNode() + (stored('5-published.json') ? 1 : 0); } };
  const runListingPublishEntry = await target(context, counts, { prepare: async () => {
    const directory = await world.sellerDataDirectory(context), node = world.scriptedNode(world.publishedCreate(world.signedListing(directory.config).listing));
    world.installNodeFetch(context, node);
    w = { ...directory, node };
  }, call: async () => {
    const stdout = world.sink();
    await runListingPublish({ dataDirectory: w.dataDirectory, stdout, identity: w.identity });
    const published = (await readListingPublication(w.dataDirectory, world.LISTING_ID)).at(-1);
    return { reported: stdout.text === `listing: ${published.logicalAddress}\nversion: 1\nThis Listing asks buyers for no credential.\n${DEFAULT_AGE_REPORT}`, origin: published.origin, listingVersion: published.listingVersion };
  } });
  return { runListingPublish: runListingPublishEntry, postDirectoryHint: await directoryHintEntry(context) };
}

// The Directory hint's one POST over a loopback HTTPS harness the Directory's test host reaches through the harness TLS pair.
// `signs` is always 0 (the hint is unsigned) and `sends` counts the requests the harness received.
async function directoryHintEntry(context) {
  const { DIRECTORY_ORIGIN, createHarnessTlsDependencies, startHttpsHarness } = await import('./public-tls-harness.mjs');
  const { postDirectoryHint } = await import('../../src/cli/directory-hint.mjs');
  let harness = null;
  const counts = { signs: 0, get sends() { return harness?.requests().length ?? 0; } };
  const hint = { primaryClaim: `did:demos:agent:${'a1'.repeat(32)}`, displayName: 'TEST seller', listingAnchors: [`stor-${'b2'.repeat(20)}`] };
  return target(context, counts, {
    prepare: async () => {
      harness = await startHttpsHarness();
      context.after(() => harness.close());
      return createHarnessTlsDependencies(harness);
    },
    call: (dependencies) => postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint }, dependencies),
  });
}

/** The Vet provider, kit client, TP-1 token and listing publish worlds, each `{ entries, run }` as in ADMITTED_GROUPS. */
export const CAPABILITY_AND_COMMAND_GROUPS = Object.freeze({
  'context-provider': { entries: ['agreementContextProvider.resolveBuyer', 'agreementContextProvider.recoverBuyer', 'agreementContextProvider.resolveSeller'],
    run: contextProviderGroup },
  'agent-client': { entries: ['propose', 'agreementState', 'commit', 'commitOnSignature', 'submitPayment', 'bundleRequest', 'countersign', 'confirmBuyerCopy', 'agreementContext',
    'contextChallenge'].map((method) => `sellerAgentClient.${method}`), run: agentClientGroup },
  authority: { entries: ['createDemDeliveryContext', 'createNativeDemDeliveryCapability', 'createDevnetDemoDeliveryCapability'], run: authorityGroup },
  'listing-publish': { entries: ['runListingPublish', 'postDirectoryHint'], run: listingPublishGroup },
});
