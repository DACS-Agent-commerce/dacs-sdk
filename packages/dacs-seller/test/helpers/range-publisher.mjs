import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { canonicalize, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { publishListingStage as save, readListingPublication } from '../../src/cli/listing-publication-record.mjs';
import { resolveServiceReportSize as size } from '../../src/cli/service-producer.mjs';
import { attachListingSignature, listingSigningMessage, logicalListingAddress, purchaseSupport as support } from '../../src/dacs/listing.mjs';
import { authenticatedListingReadback as readback } from '../../src/devnet-demo/listing.mjs';
import { negotiation } from './range-installation.mjs';
import { seller, stageFields } from './range-listing.mjs';

export { LISTING_HISTORY_SCAN_LIMIT, listingRefusal, readListingPublication, syncListingStages, unsignedListingIdentity } from '../../src/cli/listing-publication-record.mjs';
export { LISTING_COMMAND_STOPPED, earlyPublicationRunning } from '../../src/cli/listing-publish-effects.mjs';
export * from '../../src/dacs/listing.mjs';

// Use the command's own config, state lock, history scan, stage files and restart decisions.
const publisher = new URL('../../src/cli/listing-publish.mjs?offline', import.meta.url).href;
const offlineConfig = new URL('../../src/cli/config.mjs?range', import.meta.url).href;
const testWire = new URL('./range-installation.mjs', import.meta.url).href;
const ports = new Set(['./init.mjs', './listing-publish-effects.mjs', './listing-publication-record.mjs', '../dacs/listing.mjs',
  './service-producer.mjs', './directory-hint.mjs', '../devnet-demo/listing.mjs', '../devnet-demo/passive-listing-reader.mjs']);
let current;

export async function offlinePublisher(t, { effects = true } = {}) {
  const entry = effects ? publisher : publisher + '-without-effects';
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === entry && specifier === './config.mjs') return { url: offlineConfig, shortCircuit: true };
    if (context.parentURL === offlineConfig && specifier === '@kynesyslabs/dacs/wire') return { url: testWire, shortCircuit: true };
    if (context.parentURL === entry && ports.has(specifier) && (effects || specifier !== './listing-publish-effects.mjs')) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  } });
  let command;
  try { command = await import(entry); } finally { hook.deregister(); }
  const verify = t.mock.method(crypto, 'verify', (algorithm, bytes, _public, value) =>
    algorithm === null && current.signatures.get(Buffer.from(bytes).toString('utf8')) === value.toString('base64url'));
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  return (dataDirectory, settings) => {
    const state = {
      dataDirectory, events: [], signatures: new Map(), hints: [], output: '', saved: null, stop: null,
      read: () => readListingPublication(dataDirectory, settings.listing.listingId),
      async run() {
        current = state;
        state.output = '';
        const config = { negotiation, ...settings, dataDirectory, keyPath: join(dataDirectory, 'seller-key.json') };
        await writeFile(join(dataDirectory, 'seller.json'), JSON.stringify(config));
        return command.runListingPublish({ dataDirectory, identity: {}, railAuthority: {}, readDeploymentEvidence: async () => ({}),
          stdout: { write(line) { state.output += line; } }, fetchImpl: assert.fail,
          historyScanner: async () => {
            step('scan');
            const listing = state.saved;
            return { status: 'ok', anchors: listing ? [{ address: 'listing', programName: logicalToStorageProgramName(logicalListingAddress(listing)), value: listing }] : [] };
          } });
      },
    };
    return state;
  };
}

function step(event) {
  current.events.push(event);
  if (current.stop === event) {
    current.stop = null;
    throw new Error('interrupted at ' + event);
  }
}

export const readStoredIdentity = async () => {
  step('identity');
  return { claim: seller };
};
export const createPassiveListingReader = () => ({ close: async () => {}, readPublishedListing: current.readPublishedListing });

export function purchaseSupport(draft, mode) {
  if (!current.refuseSupport) return support(draft, mode);
  assert.equal(mode, 'rfq');
  return { supported: false };
}

export function resolveServiceReportSize(...args) {
  step('size');
  return size(...args);
}
export async function publishListingStage(...args) {
  step('before ' + args[2]);
  const result = await save(...args);
  step('after ' + args[2]);
  return result;
}

export async function postDirectoryHint({ hint }) {
  current.hints.push({ hint, stages: (await current.read()).map(record => record.stage) });
  step('hint');
  return { outcome: 'accepted' };
}

export async function authenticatedListingReadback(input) {
  if (current.readPublishedListing) return readback(input);
  const { listing, expectedReference, signedProjection } = input;
  step('readback');
  assert.deepEqual(listing, current.saved);
  const { reference, observedAt } = stageFields()[4];
  if (expectedReference) assert.deepEqual(expectedReference, reference);
  const projection = current.tx ?? { record: 'listing' };
  if (signedProjection) assert.deepEqual(signedProjection, projection);
  return { reference, receipt: { observedAt }, signedProjection: projection };
}

export async function openListingPublication(input) {
  step('open');
  if (current.open) return current.open(input);
  const { dataDirectory, config } = input;
  const saveSignature = async (stage, fields) => publishListingStage(dataDirectory, config.listing.listingId, stage, fields);
  const signature = (message, marker) => {
    step(marker === 1 ? 'presentation' : 'listing');
    const value = Buffer.alloc(64, marker).toString('base64url');
    current.signatures.set(message, value);
    return value;
  };
  return {
    close: async () => {},
    readCreateHistory: async () => current.tx
      ? { signed: { tx: current.tx }, records: [{ state: 'dispatch-unknown' }], submission: null }
      : { signed: null, records: [], submission: null },
    async signPresentation(intent) {
      const saved = (await current.read())[1];
      if (saved) return saved.presentationSignature;
      const presentationSignature = signature(intent.message, 1);
      await saveSignature(2, { presentationSignature });
      return presentationSignature;
    },
    async publisher(draft) {
      const saved = (await current.read())[3];
      const value = saved?.signature.value ?? signature(listingSigningMessage(draft), 2);
      const listing = attachListingSignature(draft, value);
      if (!saved) await saveSignature(4, { signature: listing.signature });
      step('before create');
      current.saved = listing;
      current.tx = { hash: sha256Hex(canonicalize(listing)), content: listing, signature: listing.signature.value };
      step('create');
      const readback = await authenticatedListingReadback({ listing });
      return { listing, logicalAddress: logicalListingAddress(listing), readback };
    },
  };
}
