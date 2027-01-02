// A private network for the paid world (paid-world.mjs). Its node answers every read that was recorded from a real private node with
// the recorded bytes. The scripted node of the world holds what this run writes; its answers get the recorded shape, the block a write
// names as the block that holds it, and the next block as proof of the write's result. No other network, no funds.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1, TP1_BASE_REVISION, TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { ownNetwork } from '../../packages/dacs-client/test/helpers/own-network.mjs';
import { T0 } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { newDataDirectory } from '../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs';
import { entryFor, signResponse, successEnvelope, testOnlyNodeKey } from '../../packages/dacs-seller/test/helpers/enrollment-signing.mjs';
import { readListingPublication } from '../../packages/dacs-seller/src/cli/listing-publication-record.mjs';
import { runListingPublish } from '../../packages/dacs-seller/src/cli/listing-publish.mjs';
import { readPackagedListingEvidence } from '../../packages/dacs-seller/src/cli/seller-composition.mjs';
import { createTestnetAdmission } from '../../packages/dacs-seller/src/cli/testnet-admission.mjs';
import { signatureDomainFromNetworkInfo } from '../../packages/dacs-seller/src/dacs/signature-domain.mjs';
import { createPassiveListingReader } from '../../packages/dacs-seller/src/devnet-demo/passive-listing-reader.mjs';
import replies from '../rig/node-replies-b4f11ef.json' with { type: 'json' };
import capture from '../rig/live-d-reads.json' with { type: 'json' };

const recorded = (message, data) => replies.find((row) => row.message === message && JSON.stringify(row.data) === JSON.stringify(data));
const captured = (message) => JSON.parse(capture.nodeReplies.find((row) => row.message === message).raw);
const HEAD = JSON.parse(recorded('getLastBlockNumber', {}).raw).response;

/** The domain every transaction signature carries on the private network, from its recorded network information. */
export const SIGNATURE_DOMAIN = signatureDomainFromNetworkInfo(JSON.parse(replies.find(({ message }) => message === 'getNetworkInfo').raw).response);

// What the real node attests: this one revision, in exactly these five fields, and these modules. It doesn't follow the build under test.
const ATTESTED = { id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION };

/**
 * The real node's answer to `getParticipantEnrollmentProof`. `rows` are all entries of its registry, `data` is the question, and
 * `at` is `{ chainIdentity, pinVersion, height, blockHash }` of the node. A participant without a row gets a signed answer with
 * empty `entries`. One row of any participant with another revision, other fields or other modules makes every answer a 503.
 */
export function enrollmentAnswer(rows, data, { chainIdentity, pinVersion, height, blockHash }) {
  const profile = canonicalize({ ...ATTESTED, chainIdentity, pinVersion }), modules = canonicalize(TESTNET_PROFILE_TP1.tuple);
  if (rows.some((row) => canonicalize(row.profile) !== profile || canonicalize(row.modules) !== modules)) {
    return { result: 503, response: 'enrollment_unavailable', require_reply: false, extra: null };
  }
  const { version, ...request } = data;
  return successEnvelope(signResponse({ version, request, chainIdentity, height, blockHash, complete: true,
    entries: rows.filter(({ claim }) => claim === request.participantClaim) }));
}

// How many blocks the private node's build accepts a signed height behind its own (referenceBlockRoom10).
const ROOM = 10;

// The scripted node's answer to `call`, in the shape the private node gives. `head` is its height, `blocks` the block of each write.
function privateAnswer({ message, data, extra }, value, head, blocks) {
  if (message === 'getAddressNonce') return { ...captured(message), response: value.response };
  if (message === 'searchStoragePrograms') {
    const envelope = captured(message);
    return { ...envelope, response: value.response.map(({ programName, storageAddress }) => ({ ...envelope.response[0], programName, storageAddress })) };
  }
  if (extra === 'confirmTx') {
    const signed = data.content.reference_block, confirmation = value.response.data;
    assert.ok(Number.isSafeInteger(signed));
    const allowed = signed <= head && signed >= head - ROOM;
    confirmation.reference_block = allowed ? signed : head;
    if (allowed) blocks.set(data.hash, signed);
    else Object.assign(confirmation, { valid: false, message: `[Tx Validation] [REFERENCE BLOCK ERROR] content.reference_block ${signed} is outside the allowed window at block ${head}; sign the transaction again\n` });
  }
  const block = blocks.get(data?.hash) ?? HEAD;
  if (message === 'getTxByHash' && value.result === 200) value.response.blockNumber = block;
  if (message === 'getTransactionStatus' && value.response?.state === 'included') {
    Object.assign(value.response, { blockNumber: block, checkedThroughBlock: block + 1, resultCommittedInBlock: block + 1 });
  }
  return value;
}

// On Node 22 a store that ran once is copied into every later promise of the process, and a world opens many stores. This disables each
// store that ran during `t` when `t` ends, or every world would slow the next ones down. A disabled store works again at its next run.
function disableStoresAfter(t) {
  const { prototype } = AsyncLocalStorage, { run } = prototype, stores = new Set();
  prototype.run = function (...args) { stores.add(this); return run.apply(this, args); };
  t.after(() => {
    prototype.run = run;
    for (const store of stores) store.disable();
  });
}

/**
 * Selects a private network until `t` ends and sets the clock to T0. Returns what ownNetwork does and `network`, the argument
 * createPaidWorld takes. Call createPaidWorld through `run`. `network.blocksLater` is how far the node is past the recorded head.
 */
export async function ownPaidNetwork(t) {
  disableStoresAfter(t);
  t.mock.method(Date, 'now', () => T0);
  // init writes a seller.json that names no profile yet, so it runs outside the profile's scope.
  const initialize = AsyncLocalStorage.bind(newDataDirectory);
  const own = await ownNetwork(t, { replies, enrollmentKey: testOnlyNodeKey().publicKey });
  const { rig, file, endpoint } = own, { chainIdentity, pinVersion } = rig.record;
  const enrolled = (claim) => {
    const entry = entryFor(claim);
    Object.assign(entry.profile, { chainIdentity, pinVersion });
    return entry;
  };
  const network = { blocksLater: 0, initialize, endpoint, entryFor: enrolled, policyOrigin: rig.policyOrigins[0], evidence: await own.run(() => readPackagedListingEvidence()),
    config: { rpcUrl: endpoint, publicOrigin: rig.sellerOrigins[0], directoryOrigin: rig.directoryOrigins[0], networkProfile: { kind: 'rig', file },
      receiptFeeCeilings: { payFeeCeilingOs: '18000000000', anchorFeeCeilingOs: '18000000000' } },
    // Every read of the scripted node goes through here first.
    install(node) {
      const scripted = node.fetch, blocks = new Map();
      node.fetch = async (url, init) => {
        const call = init?.body && JSON.parse(init.body).params[0];
        if (!call) return scripted(url, init);
        const { message, data } = call, row = recorded(message, data);
        if (message === 'getLastBlockNumber') return Response.json({ ...JSON.parse(row.raw), response: HEAD + network.blocksLater });
        if (row) return new Response(row.raw, { status: row.status, headers: { 'content-type': 'application/json' } });
        if (message === 'getParticipantEnrollmentProof') {
          const answer = enrollmentAnswer([enrolled(data.participantClaim)], data, { chainIdentity, pinVersion, height: 2, blockHash: rig.blockTwoHash });
          return Response.json(answer, { status: answer.result });
        }
        const response = await scripted(url, init);
        return response.status === 200 ? Response.json(privateAnswer(call, await response.json(), HEAD + network.blocksLater, blocks)) : response;
      };
    },
    // The seller's own command signs and writes the Listing. It also tells the Directory, which is no part of this world.
    async publish({ dataDirectory, identity, fetchImpl }) {
      const directory = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
      try {
        await runListingPublish({ dataDirectory, identity, fetchImpl, ...network.evidence, stdout: { write() {} },
          historyScanner: async () => ({ status: 'ok', anchors: [] }), authorize: async () => true });
      } finally { directory.mock.restore(); }
      return (await readListingPublication(dataDirectory, 'TEST-listing')).at(-1).listing;
    },
    // What the seller's start command adds to the factory's capabilities: its signed CREATEs in answers, and the admission of its own Listing.
    capabilities: (result, published, node) => ({ ...result, publishSignedCreates: true, async afterFinalize(hook) {
      const members = await result.afterFinalize(hook), reader = createPassiveListingReader({ endpoint, fetchImpl: node.fetch });
      hook.lease.register(() => reader.close());
      const { logicalAddress, listing, reference, signedProjection } = published;
      return { ...members, sessionAdmission: createTestnetAdmission({ sessionAdmission: members.sessionAdmission, chainIdentity, observeIdentity: hook.observeIdentity,
        reader, logicalAddress, listing, reference, signedProjection, endpoint, stdout: { write: (_line, done) => done() }, now: Date.now }) };
    } }) };
  return { ...own, network };
}
