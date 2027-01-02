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
import { ENROLLMENT_HEIGHT } from '../../packages/dacs-seller/test/helpers/cli-start-world.mjs';
import { entryFor } from '../../packages/dacs-seller/test/helpers/enrollment-signing.mjs';
import { rc35NetworkInfo, rc35UnknownStatus, rc35UnknownTransaction } from '../helpers/rc35-node-answer.mjs';
import { createEarlyChain, EARLY_ENROLLMENT } from './early-chain.mjs';
import { enrollmentAnswer } from './own-network-world.mjs';
import { createProvenChain } from './proven-chain.mjs';

/**
 * `deployment` (asked-line-deployment.mjs `windowDeployment(t)`, imported before the seller's modules) makes this node the reviewed build
 * 1.0.0-rc.35: its version, its forks and its answers for an unknown hash, at that deployment's endpoint and with its evidence. A two-sided
 * buyer pays only on such a node. Without it the node stays the recorded older build.
 */
export async function paidNetwork(t, { commitResults = false, early = false, sellerDomains = [], deployment = null } = {}) {
  const endpoint = deployment?.endpoint ?? ENDPOINT;
  const enrollmentHeight = early ? EARLY_ENROLLMENT.height : ENROLLMENT_HEIGHT;
  const enrolled = claim => entryFor(claim, 'registry row 41 at block ' + enrollmentHeight);
  t.mock.method(Date, 'now', () => T0);
  let publishedSeller;
  const evidence = { railAuthority: railSteward().railAuthority(), readDeploymentEvidence: deployment?.readDeploymentEvidence ?? shippedEvidenceReader({ endpoint, clock: { now: Date.now } }) };
  const network = {
    ...(early && { entryFor: enrolled }),
    // The node's registry while `claim` is asked for.
    registry: claim => [enrolled(claim)],
    endpoint, policyOrigin: 'https://shop.example.com', evidence,
    config: { ...(deployment && { rpcUrl: endpoint }), receiptFeeCeilings: { payFeeCeilingOs: '18000000000', anchorFeeCeilingOs: '18000000000' } },
    install(node) {
      const blockClock = () => Math.floor(Date.now() / 1000);
      const chain = early ? createEarlyChain(blockClock) : createProvenChain({ commitResults, blockClock });
      const baseFetch = node.fetch;
      node.provenChain = chain;
      const baseHead = node.head < chain.startBlock.height ? node.head : 1;
      // replayNode restores this map in execution order and saves on apply.
      // Observe that boundary even when a hook loses the acknowledgement.
      for (const tx of node.applied.values()) chain.appendTx(tx);
      const refused = new Error('storage operation refused');
      const apply = node.applied.set.bind(node.applied);
      t.mock.method(node.applied, 'set', (hash, tx) => {
        if (hash !== tx.hash) throw new Error('inconsistent applied transaction key');
        if (!chain.hasTx(hash) && !chain.canApply(tx)) throw refused;
        chain.appendTx(tx);
        node.head = chain.head;
        return apply(hash, tx);
      });
      // transferReads installs its own fallback later in purchaseWorld.
      // Keep history on the execution height for every replayed write.
      let fallbackBlock = node.blockOf;
      const blockOf = tx => chain.blockOf(tx.hash) ?? fallbackBlock(tx);
      Object.defineProperty(node, 'blockOf', {
        configurable: true, enumerable: true,
        get: () => blockOf,
        set: fallback => { fallbackBlock = fallback; },
      });
      const baseHash = node.blockHash;
      node.blockHash = height => chain.getBlockAnswer(height)?.hash ?? baseHash(height);
      node.head = chain.head;
      // Let the CLI close check, call recorder and scripted replies run first.
      const replay = node.intercept;
      node.intercept = async row => {
        const response = await replay(row);
        if (response) return response;
        if (!row.body) {
          const path = new URL(row.url).pathname;
          if (!path.startsWith('/storage-program/')) return;
          const program = chain.getStorageProgramPage(decodeURIComponent(path.slice('/storage-program/'.length)));
          if (program) return Response.json(program);
          return;
        }
        if (row.body.method !== 'nodeCall') return;
        const { message, data } = row.body.params[0];
        if (message === 'getParticipantEnrollmentProof') {
          const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
          const answer = enrollmentAnswer(network.registry(data.participantClaim), data, { chainIdentity, pinVersion, ...EARLY_ENROLLMENT });
          // After activation the CLI node signs the answer at its own block. It refuses by the same rule.
          if (early || answer.result !== 200) return Response.json(answer, { status: answer.result });
        }
        if (message === 'getChainIdentity') return new Response('', { status: 404 });
        if (deployment && message === 'getNetworkInfo') return Response.json(ok(rc35NetworkInfo({ currentHeight: chain.head })));
        if (deployment && data?.hash && !chain.hasTx(data.hash)) {
          if (message === 'getTransactionStatus') return Response.json(rc35UnknownStatus(chain.head));
          if (message === 'getTxByHash') return Response.json(rc35UnknownTransaction(chain.head));
        }
        // Replay counts head reads and runs afterHeadRead. Its head follows the chain.
        if (message === 'getLastBlockNumber') return;
        const height = data?.blockNumber;
        if (message === 'getBlockByNumber' && (height === baseHead || height === enrollmentHeight)
            && height < chain.startBlock.height) return;
        const answer = chain.handleNodeCall(message, data);
        if (answer) return Response.json(answer);
      };
      node.fetch = async (url, init) => {
        const body = init?.body === undefined ? null : JSON.parse(init.body);
        const call = body?.params?.[0];
        // Only the simulated Listing's seller has an account record in this fixture.
        if (body?.method === 'gcr_routine' && call?.method === 'getIdentities') {
          const account = call.params?.[0];
          if (init.method !== 'POST' || !Array.isArray(body.params) || body.params.length !== 1
              || !Array.isArray(call.params) || call.params.length !== 1 || typeof account !== 'string'
              || !/^0x[0-9a-f]{64}$/.test(account) || 'did:demos:agent:' + account.slice(2) !== publishedSeller) {
            return Response.json({ result: 400, response: null });
          }
          return Response.json(ok({ account, web2: { domain: sellerDomains } }));
        }
        // The replay node has a template for *any* height. Ask it only for
        // its original head and the signed predecessor, never a proof block.
        const height = call?.data?.blockNumber;
        if (body?.method === 'nodeCall' && call?.message === 'getBlockByNumber'
            && (height === baseHead || height === enrollmentHeight) && height < chain.startBlock.height) {
          const response = await baseFetch(url, init);
          if (response.status !== 200) return response;
          const reply = await response.clone().json().catch(() => null);
          const hashes = reply?.response?.content?.ordered_transactions;
          if (reply?.result !== 200 || !Array.isArray(hashes)) return response;
          // The template lists every applied write, even on historical reads.
          reply.response.content.ordered_transactions = hashes.filter(hash => !chain.hasTx(hash));
          return Response.json(reply);
        }
        if (call?.extra === 'confirmTx' && Number.isSafeInteger(call.data?.content?.reference_block)) {
          const response = await baseFetch(url, init);
          if (response.status !== 200) return response;
          const reply = await response.clone().json().catch(() => null);
          if (reply?.result !== 200 || reply.response?.data?.valid !== true) return response;
          // The replay fixture assumes block 1. The buyer journals this field
          // and checks it against the reference in the signed transaction.
          reply.response.data.reference_block = call.data.content.reference_block;
          return Response.json(reply);
        }
        if (call?.extra === 'broadcastTx') {
          const tx = call.data?.response?.data?.transaction;
          let response;
          try {
            response = await baseFetch(url, init);
          } catch (error) {
            if (error !== refused) throw error;
            return Response.json({ result: 400, response: refused.message });
          }
          if (response.status !== 200) return response;
          const reply = await response.clone().json().catch(() => null);
          if (reply?.result !== 200 || !tx || !chain.hasTx(tx.hash) || reply.extra?.hash !== tx.hash) return response;
          reply.extra.confirmationBlock = chain.blockOf(tx.hash);
          reply.extra.lastBlockNumber = chain.head;
          return Response.json(reply);
        }
        return baseFetch(url, init);
      };
      // The listing history scanner uses the SDK's own fetch.
      t.mock.method(globalThis, 'fetch', (url, init) => node.fetch(url, init));
    },
    async publish({ dataDirectory, identity, sellerClaim, fetchImpl }) {
      publishedSeller = sellerClaim;
      await runListingPublish({ dataDirectory, identity, fetchImpl, ...evidence, stdout: { write() {} }, authorize: async () => true });
      const { listing } = (await readListingPublication(dataDirectory, 'TEST-listing')).at(-1);
      return listing;
    },
    // The setup used in own-network-world, with the CLI node's identity.
    capabilities(result, published, node) {
      // That deployment's evidence has no expiry, so the order period is the one of cli-start-purchase-world.mjs.
      return { ...result, ...(deployment && { newOrdersUntil: T0 + 7 * 86_400_000 }), publishSignedCreates: true, async afterFinalize(hook) {
        const members = await result.afterFinalize(hook);
        const reader = createPassiveListingReader({ endpoint, fetchImpl: node.fetch });
        hook.lease.register(() => reader.close());
        const { logicalAddress, listing, reference, signedProjection } = published;
        return { ...members, sessionAdmission: createTestnetAdmission({ sessionAdmission: members.sessionAdmission,
          chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, observeIdentity: hook.observeIdentity, reader,
          logicalAddress, listing, reference, signedProjection, endpoint, stdout: { write: (_line, done) => done() }, now: Date.now }) };
      } };
    },
  };
  return network;
}
