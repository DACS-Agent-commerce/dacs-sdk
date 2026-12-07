// Unshipped child for the Directory hint's command tests: `node directory-hint-direct-child.mjs <mode> <data directory> <options JSON>`
// calls `runListingPublish` directly, once for each of `options.runs` (1 by default), with exactly its seven inputs (the data
// directory, a stdout sink, the identity seams, an approval callback, the rail authority, the deployment evidence reader and the
// node's fetch) over the Directory hint fixture node, with the production TLS pair routed to a loopback Directory harness.
// - mode `held`: the data directory the parent made with sellerDataDirectory; the node already holds the seller's signed Listing,
//   and with `options.seedStage5` (`true` for an adopted stage 5, or `{ origin }`) that Listing's stage 5 is stored first, as a confirmed
//   earlier publication; origin `local-stages` stores stages 1 to 4 before it.
// - mode `new`: a data directory from commandWorld; the node keeps its chain in chain.json beside it, and with
//   `options.stopAfter: 'create'` the process is killed the moment the CREATE has been applied.
// Options: `answers`, the names of the Directory's answers in the order its POSTs arrive (`ok` after they run out), any of `ok`,
// `already-registered`, `dropped`, `status`, `oversized`, `gzip`, `redirect` and `stall`; `deadlineMs`, a shorter deadline for the
// hint's connection helper; `callbackFault`, `plain` or `wrapped`, makes the hint's callback throw a private-detail exception,
// bare or wrapped as the TLS helper wraps one. The outcome is one `RESULT <JSON>` line: each run's stdout and refusal code, the
// POSTs the Directory received (with the stdout the run held when each arrived), the deadlines the helper was given, the Directory's
// connections and the node's chain writes.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { routeDirectoryHint, wrapTlsHelper } from './directory-hint-routing.mjs';
import { FIXTURE_MNEMONIC, setPurchaseAdmission } from './seller-node-wallet-world.mjs';
import { DIRECTORY_ANSWERS, answerJson, createHarnessTlsDependencies, startHttpsHarness } from './public-tls-harness.mjs';
import { startDirectoryHintCliFixtureNode } from './directory-hint-cli-fixture-node.mjs';
import { identityDouble } from './init-identity-fixture.mjs';
import { seller } from './protocol-fixture.mjs';

const nodeIdentity = await import('../../src/cli/node-identity.mjs');

// The seed whose identity double derives the protocol fixture's seller key, which signs the Listing the node holds.
const HELD_SELLER_SEED = 17;
const [mode, dataDirectory, optionsText] = process.argv.slice(2);
const options = JSON.parse(optionsText ?? '{}');
const cleanups = [];
const context = { after: (close) => { cleanups.push(close); } };
const PRIVATE_DETAIL = 'TEST callback fault: private detail';

const sink = () => { const out = { text: '' }; out.write = (text) => { out.text += text; return true; }; return out; };
const jsonHead = { 'content-type': 'application/json' };
const ANSWERS = {
  ok: (response) => answerJson(response, 200, { ok: true }),
  'already-registered': (response) => answerJson(response, DIRECTORY_ANSWERS.alreadyRegistered.status, DIRECTORY_ANSWERS.alreadyRegistered.body),
  dropped: (response) => response.socket.destroy(),
  status: (response) => answerJson(response, 507, { error: 'the Directory is full' }),
  oversized: (response) => { response.writeHead(200, jsonHead); response.end(Buffer.alloc(16_385, 0x20)); },
  gzip: (response) => { response.writeHead(200, { ...jsonHead, 'content-encoding': 'gzip' }); response.end('TEST'); },
  redirect: (response) => { response.writeHead(302, { location: 'https://elsewhere.example.test/' }); response.end(); },
  stall: (response) => { response.writeHead(200, jsonHead); response.write('{'); },
};

setPurchaseAdmission('testnet-tp1');
// The wallet loads the chain SDK through its quiet loader, which must run before anything else imports the SDK: the command's
// history scan does, and it runs first for a new Listing.
await (await import('../../../dacs-client/src/wallet/node-demos-loading.mjs')).loadNodeDemos();
const held = mode === 'held';
const fixture = await startDirectoryHintCliFixtureNode({ directory: dataDirectory, stateFile: join(dirname(dataDirectory), 'chain.json'), identity: seller,
  listing: JSON.parse(readFileSync(join(dataDirectory, 'seller.json'), 'utf8')) });
cleanups.push(() => fixture.close());
if (held) {
  await fixture.holdListing();
  if (options.seedStage5) await fixture.seedStage5(options.seedStage5 === true ? {} : options.seedStage5);
} else fixture.armPublication({ stopAfter: options.stopAfter ?? null });
// The identity seams: the identity double of the held seller's key, or the kit's real derivation over the fixture mnemonic.
const seams = held ? identityDouble(HELD_SELLER_SEED) : { generateWalletMnemonic: async () => FIXTURE_MNEMONIC, validateMnemonic: nodeIdentity.validateMnemonic,
  deriveWalletIdentity: nodeIdentity.deriveWalletIdentity };
// The default history scanner reads the node through the global fetch.
globalThis.fetch = fixture.publicationInputs({ stdout: sink(), identity: seams }).fetchImpl;

const queue = [...(options.answers ?? [])];
let current = sink();
const harness = await startHttpsHarness(context, { respond: (request, response, record) => {
  record.stdoutAtArrival = current.text;
  ANSWERS[queue.shift() ?? 'ok'](response);
} });
routeDirectoryHint(context, createHarnessTlsDependencies(harness));
const deadlines = [];
wrapTlsHelper(context, (real, helperOptions, dependencies, useSocket) => {
  deadlines.push(helperOptions.deadlineMs);
  const fault = (socket) => useSocket(socket, { addEventListener() { throw new Error(PRIVATE_DETAIL); }, removeEventListener() {} });
  const wrapped = async (socket) => {
    try { return await fault(socket); } catch (error) { throw Object.assign(new Error('TEST the helper wrapped it', { cause: error }), { code: 'public-tls-callback' }); }
  };
  const callback = { plain: fault, wrapped }[options.callbackFault] ?? useSocket;
  return real({ ...helperOptions, deadlineMs: options.deadlineMs ?? helperOptions.deadlineMs }, dependencies, callback);
});

const { runListingPublish } = await import('../../src/cli/listing-publish.mjs');
const runs = [];
for (let run = 0; run < (options.runs ?? 1); run += 1) {
  current = sink();
  const outcome = { refusal: null };
  try {
    await runListingPublish(fixture.publicationInputs({ stdout: current, identity: seams }));
  } catch (error) { outcome.refusal = error?.code ?? String(error); }
  runs.push({ ...outcome, stdout: current.text });
}
const requests = harness.requests().map(({ method, url, body, stdoutAtArrival }) => ({ method, url, body: body.toString('utf8'), stdoutAtArrival }));
process.stdout.write(`RESULT ${JSON.stringify({ runs, requests, connections: harness.connections, deadlines, chainWrites: fixture.chainWrites() })}\n`);
for (const close of cleanups.reverse()) await close();
process.exit(0);
