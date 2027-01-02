// The CLI fixture node in paid-world, on its recorded TP-1 identity. Publish a
// fresh Listing with the seller command. No public RPC or Directory traffic.
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { ENDPOINT, T0, ok } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';
import { runListingPublish } from '../../packages/dacs-seller/src/cli/listing-publish.mjs';
import { readListingPublication } from '../../packages/dacs-seller/src/cli/listing-publication-record.mjs';
import { railSteward } from '../../packages/dacs-seller/test/helpers/rail-authority-fixture.mjs';
import { shippedEvidenceReader } from '../../packages/dacs-seller/test/helpers/shipped-build-evidence.mjs';
import { createPassiveListingReader } from '../../packages/dacs-seller/src/devnet-demo/passive-listing-reader.mjs';
import { createTestnetAdmission } from '../../packages/dacs-seller/src/cli/testnet-admission.mjs';

import { newDataDirectory } from '../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs';
import { LISTING_ID } from '../../packages/dacs-seller/test/helpers/listing-publish-world.mjs';
import { relay } from './price-talk-relay-fixture.mjs';
import { ordinary } from './price-talk-course-log.mjs';
import { answerAsRc35, simulatedEvidenceReader } from './price-talk-rc35-build.mjs';
import { installRc35 } from './price-talk-rc35-node.mjs';
import { band, config as rangeConfig } from '../../packages/dacs-seller/test/helpers/range-listing.mjs';

// The two-sided set-up of whole-purchase-network.mjs, with this file's range Listing and relay.
export async function twoSidedNetwork(t, clockBounds, terms) {
  const { paidNetwork: fixedNetwork } = await import('./whole-purchase-network.mjs');
  const range = paidNetwork(t, terms), base = await fixedNetwork(t, { early: true });
  return onRc35({ ...base, initialize: range.initialize, config: { ...base.config, ...range.config, ...clockBounds },
    install(node) {
      base.install(node);
      if (ordinary) installRc35(t, node);
    } });
}

// Both parties meet the reviewed build 1.0.0-rc.35: in the seller's evidence, and in the node's own answer, which the relay check
// reads too. In the plain run its forks name the height of the chain, in the others one that grows with the clock.
export function onRc35(network) {
  // The same object also serves the seller's publish command (whole-purchase-network.mjs).
  Object.assign(network.evidence, { readDeploymentEvidence: simulatedEvidenceReader({ endpoint: ENDPOINT, clock: { now: Date.now } }) });
  return { ...network,
    install(node) {
      network.install(node);
      answerAsRc35(node, () => ordinary ? node.provenChain.head : 100 + Math.floor((Date.now() - T0) / 1000));
    } };
}

// `terms` changes the range of the Listing, for example its number of turns.
export function paidNetwork(t, terms) {
  const negotiation = {
    relay,
    maxOpenTalks: 4, maxOpenPerBuyer: 2,
    settings: { answerMode: 'rules', lowestPrice: '2.2', aimPrice: '2.4' },
  };
  t.mock.method(Date, 'now', () => T0);
  const evidence = { railAuthority: railSteward().railAuthority(), readDeploymentEvidence: shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: Date.now } }) };
  return {
    endpoint: ENDPOINT, policyOrigin: 'https://shop.example.com', evidence,
    config: { negotiation, receiptFeeCeilings: { payFeeCeilingOs: '18000000000', anchorFeeCeilingOs: '18000000000' } },
    initialize(t, configure) {
      return newDataDirectory(t, initial => {
        const config = configure(initial);
        delete config.listing.priceDem;
        config.listing.band = { ...band(), ...terms };
        config.listing.deadlineSecAfterCommit = rangeConfig().listing.deadlineSecAfterCommit;
        return config;
      });
    },
    install(node) {
      // Wrap node.fetch so mocks survive later globalThis.fetch replacements
      // (paid-world.mjs:274, price-talk-whole-purchase.mjs:91).
      const scripted = node.fetch;
      node.fetch = (url, init) => {
        const call = JSON.parse(init?.body ?? 'null')?.params?.[0];
        if (call?.message === 'getChainIdentity') return Promise.resolve(new Response('', { status: 404 }));
        if (call?.message === 'searchStoragePrograms' && call.data?.options?.exactMatch === false) {
          const rows = [...node.applied.values()].filter(tx => tx.content.type === 'storageProgram'
            && tx.content.data[1].programName.startsWith(call.data.query));
          return Promise.resolve(Response.json(ok(rows.map(({ content }) => ({ programName: content.data[1].programName, storageAddress: content.to })))));
        }
        return scripted(url, init);
      };
    },
    async publish({ dataDirectory, identity, fetchImpl }) {
      // The listing history scanner uses globalThis.fetch (listing-publish.mjs:418).
      const scannerFetch = t.mock.method(globalThis, 'fetch', fetchImpl);
      try {
        await runListingPublish({ dataDirectory, identity, fetchImpl, ...evidence, stdout: { write() {} }, authorize: async () => true });
        return (await readListingPublication(dataDirectory, LISTING_ID)).at(-1).listing;
      } finally { scannerFetch.mock.restore(); }
    },
    // The setup used in own-network-world, with the CLI node's identity.
    capabilities(result, published, node) {
      return { ...result, publishSignedCreates: true, async afterFinalize(hook) {
        const members = await result.afterFinalize(hook);
        const reader = createPassiveListingReader({ endpoint: ENDPOINT, fetchImpl: node.fetch });
        hook.lease.register(() => reader.close());
        const { logicalAddress, listing, reference, signedProjection } = published;
        return { ...members, sessionAdmission: createTestnetAdmission({ sessionAdmission: members.sessionAdmission,
          chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, observeIdentity: hook.observeIdentity, reader,
          logicalAddress, listing, reference, signedProjection, endpoint: ENDPOINT, stdout: { write: (_line, done) => done() }, now: Date.now }) };
      } };
    },
  };
}
