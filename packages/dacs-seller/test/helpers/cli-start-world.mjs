// Unshipped test world for `dacs-seller start`: a data directory made by `runInit`, its seller.json completed with the published
// test-only enrollment attestation key and fixture receipt fee ceilings, the seller's adopted stage 5, and the CLI fixture node
// holding the seller's signed Listing CREATE and answering the node's signed enrollment proofs. Fixture values prove wiring only;
// none is a production default.
import { readFileSync } from 'node:fs';
import { startCliFixtureNode } from './cli-fixture-node.mjs';
import { entryFor, signResponse, successEnvelope, testOnlyNodeKey, unsignedResponse } from './enrollment-signing.mjs';
import { LISTING_ID, adoptedStageFields, publishedCreate, sellerDataDirectory, signedListing, writeConfig } from './listing-publish-world.mjs';

const { publishListingStage } = await import('../../src/cli/listing-publication-record.mjs');

const ENROLLMENT_METHOD = 'getParticipantEnrollmentProof';
/** The block a fixture enrollment proof is signed at; the fixture node answers every block above zero with ENROLLMENT_BLOCK_HASH. */
export const ENROLLMENT_HEIGHT = 120345;
export const ENROLLMENT_BLOCK_HASH = 'b'.repeat(64);
/** The published test-only enrollment attestation key `{ seedLabel, trustedNode }`. */
export const TEST_ENROLLMENT_KEY = JSON.parse(readFileSync(new URL('../vectors/enrollment/test-public-key.json', import.meta.url), 'utf8'));
/** Hand-set receipt fee ceilings for fixture configs. */
export const FIXTURE_RECEIPT_FEE_CEILINGS = Object.freeze({ payFeeCeilingOs: '2000000000', anchorFeeCeilingOs: '3000000000' });

const json = (value) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

/** The node's signed enrollment envelope for the live request `data` with `entries`, signed by `key`. */
export function signedEnrollmentAnswer(data, entries, key = testOnlyNodeKey()) {
  const { sellerClaim, participantClaim, listingPin, nonce } = data;
  const unsigned = unsignedResponse({ request: { sellerClaim, participantClaim, listingPin, nonce },
    observedBlock: { height: ENROLLMENT_HEIGHT, blockHash: ENROLLMENT_BLOCK_HASH } }, entries);
  return successEnvelope(signResponse(unsigned, key));
}

/**
 * Makes `node` (a replayNode) answer the enrollment method. Returns the control `{ requests, entries, reply }`: `requests` lists
 * each request's data; by default the answer is signed by the test-only key with `entries(participantClaim)` (one current entry);
 * a test may set `reply(data)` to a Response (or a promise of one) that replaces it. Every other read is the node's own.
 */
export function answerEnrollmentProofs(node, { entries = (claim) => [entryFor(claim)] } = {}) {
  const control = { requests: [], entries, reply: null };
  const answerOthers = node.intercept;
  node.intercept = async (row) => {
    const answered = await answerOthers(row);
    const call = row.body?.params?.[0];
    if (answered || call?.message !== ENROLLMENT_METHOD) return answered;
    control.requests.push(structuredClone(call.data));
    return control.reply ? control.reply(call.data) : json(signedEnrollmentAnswer(call.data, control.entries(call.data.participantClaim)));
  };
  return control;
}

/**
 * Makes `node` answer the storage program read of `native` with the program as a TP-1 node holds it, its creating transaction
 * included; the node's own answer from `applied` names no creating transaction.
 */
export function serveStorageProgram(node, native) {
  const answerOthers = node.intercept;
  node.intercept = async (row) => (row.body === null && new URL(row.url).pathname === `/storage-program/${native.storageAddress}`
    ? json(native) : answerOthers(row));
}

/**
 * The start world. Resolves `{ dataDirectory, parent, identity, config, endpoint, node, listing, published, stage5, enrollment }`:
 * the data directory and its private parent (removed after the test), the init identity double, the parsed-shape seller.json
 * written there, the CLI fixture node's endpoint and its `node` (the same replayNode instance `startCliFixtureNode` returned, with
 * `node.fetch` and `node.applied`), the seller-signed Listing, its CREATE (`published.tx` is in `node.applied` under its hash), the
 * adopted stage 5 record read back through the production passive reader, and the enrollment control of `answerEnrollmentProofs`.
 * `options.config(config)` may change seller.json before it is written; `options.listing(listing)` may change a copy of the signed
 * Listing before its CREATE is signed and stage 5 is adopted; `options.enrollment` is passed to `answerEnrollmentProofs`;
 * `options.node.observe(fixture)` is given `startCliFixtureNode`'s own result as soon as it returns.
 */
export async function startWorld(t, { config: change = (config) => config, listing: changeListing = () => {}, enrollment: enrollmentOptions, node: nodeOptions = {} } = {}) {
  const { parent, dataDirectory, identity, config: initConfig } = await sellerDataDirectory(t);
  const config = change({ ...initConfig, enrollmentAttestationKey: TEST_ENROLLMENT_KEY.trustedNode.publicKey,
    receiptFeeCeilings: { ...FIXTURE_RECEIPT_FEE_CEILINGS } });
  writeConfig(dataDirectory, config);
  const fixture = startCliFixtureNode(t);
  nodeOptions.observe?.(fixture);
  const { endpoint, node } = fixture;
  const listing = structuredClone(signedListing(config).listing);
  changeListing(listing);
  const published = publishedCreate(listing);
  node.applied.set(published.tx.hash, structuredClone(published.tx));
  serveStorageProgram(node, published.native);
  const stage5 = await publishListingStage(dataDirectory, LISTING_ID, 5, await adoptedStageFields(node, listing));
  const enrollment = answerEnrollmentProofs(node, enrollmentOptions);
  return { dataDirectory, parent, identity, config, endpoint, node, listing, published, stage5, enrollment };
}
