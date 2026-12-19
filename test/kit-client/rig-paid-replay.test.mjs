import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { fakeNode } from '../rig/fake-node.mjs';
import replies from '../rig/node-replies-b4f11ef.json' with { type: 'json' };
import { installFactoryStandIns } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';
import capture from '../rig/live-d-reads.json' with { type: 'json' };

// Seller startup fsyncs the journal's ancestors. A TMPDIR under HOME would
// still require opening HOME. Keep this test process and its children outside it.
const home = homedir(), temp = tmpdir();
const parent = temp === home || temp.startsWith(home + sep)
  ? (existsSync('/tmp') ? '/tmp' : '/var/tmp') : temp;
const scratch = mkdtempSync(join(parent, 'dacs-rig-replay-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
process.env.HOME = scratch;
process.env.TMPDIR = scratch;

// Keep the real purchase reader and the seller's signed CREATE pointers. Only
// route the advertised seller origin to the in-process listener.
installFactoryStandIns();
register('./testnet-buy-https-loader.mjs', import.meta.url, { data: {
  url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href,
  // This in-process fixture persists both sides on the same filesystem under load.
  replayTimeoutMs: 300_000,
} });
const { composeTestnetBuyer, openBuyerReadback } = await import('../../scripts/testnet-buy/buyer.mjs');
const { readbackPurchase } = await import('../../scripts/testnet-buy/steps.mjs');
const { createPaidWorld, assertPaymentOnly } = await import('./paid-world.mjs');
const { newDataDirectory } = await import('../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs');
const { runListingPublish } = await import('../../packages/dacs-seller/src/cli/listing-publish.mjs');
const { loadServiceProducer } = await import('../../packages/dacs-seller/src/cli/service-producer.mjs');
const { createTestnetAdmission } = await import('../../packages/dacs-seller/src/cli/testnet-admission.mjs');
const { createPassiveListingReader } = await import('../../packages/dacs-seller/src/devnet-demo/passive-listing-reader.mjs');
const { T0 } = await import('../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs');
const { demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { readPackagedListingEvidence, sellerPublications, sellerPublicationAuthority } = await import('../../packages/dacs-seller/src/cli/seller-composition.mjs');
const { entryFor, signResponse, testOnlyNodeKey, successEnvelope } = await import('../../packages/dacs-seller/test/helpers/enrollment-signing.mjs');
const answer = (message, data) => replies.find(row => row.message === message && isDeepStrictEqual(row.data, data));

const proposals = '/dacs/v1/agreements/proposals', commitments = '/dacs/v1/commitments', paymentsRoute = '/dacs/v1/payments';
for (const lost of ['payment-confirm', 'payment-expired', 'nonce-consumed', commitments, proposals, paymentsRoute, 'payment-report', null]) test('rig buy with a delegated policy seller and rc.33 reads, ' +
  (lost ? 'lost answer and restart ' + lost : 'slow proposal and commitment'), async t => {
  let wall;
  t.mock.method(Date, 'now', () => T0 + (wall?.offsetMs ?? 0));
  const { options, endpoint } = await fakeNode(t, {}, { replies, enrollmentKey: testOnlyNodeKey().publicKey });
  // A blank seller.json is initialized before selecting its rig profile.
  const initialize = AsyncLocalStorage.bind(newDataDirectory);
  await withRigProfile(options.out, async rig => {
    const { network, chainIdentity, pinVersion } = rig.record;
    const pins = { network, chainIdentity, pinVersion, endpoint, transportAuthority: 'dacs-seller-tp1-node' };
    const source = JSON.parse(capture.nodeReplies.find(row => row.message === 'getStorageProgram').raw).response;
    // Keep the recorded declaration shape, rebinding a fresh test signature and
    // policy seller to this replay's operator, origins and enrollment signer.
    const binding = { ...source.metadata.networkBinding, ...pins, bindingId: demosNetworkBindingId(pins),
      ...sellerPublications(sellerPublicationAuthority()) };
    const entry = claim => {
      const item = entryFor(claim);
      Object.assign(item.profile, { chainIdentity, pinVersion });
      return item;
    };
    const height = JSON.parse(answer('getLastBlockNumber', {}).raw).response;
    let head = height, original;
    const confirmations = [];
    const interrupted = ['payment-confirm', 'payment-expired', 'nonce-consumed'].includes(lost);
    const blockOf = hash => original?.has(hash) ? height : head;
    const enrolled = [], admitted = [];
    const published = source.data;
    const search = JSON.parse(capture.nodeReplies.find(row => row.message === 'searchStoragePrograms').raw);
    const nonce = JSON.parse(capture.nodeReplies.find(row => row.message === 'getAddressNonce').raw);
    const { title, description, category, tags } = published.offering;
    const replay = {
      initialize, binding, entry, evidence: await readPackagedListingEvidence(), policyOrigin: rig.policyOrigins[0],
      afterFinalize(result, stage5, node) {
        return async hook => {
          const members = await result.afterFinalize(hook);
          const reader = createPassiveListingReader({ endpoint, fetchImpl: node.fetch });
          hook.lease.register(() => reader.close());
          const stdout = { write(line, done) { admitted.push(JSON.parse(line).testnetListingAdmission); done(); } };
          const sessionAdmission = createTestnetAdmission({ ...stage5, sessionAdmission: members.sessionAdmission,
            chainIdentity, observeIdentity: hook.observeIdentity, reader, endpoint, stdout, now: Date.now });
          return { ...members, sessionAdmission };
        };
      },
      config: { listing: { listingId: published.listingId, displayName: published.seller.displayName, title, description, category, tags,
        priceDem: published.pricing.price.amount, deadlineSecAfterCommit: published.terms.deadlineSecAfterCommit },
        service: { kind: 'fixed-text', text: 'DACS rig delivery received.' },
        rpcUrl: endpoint, publicOrigin: rig.sellerOrigins[0], directoryOrigin: rig.directoryOrigins[0],
        networkProfile: { kind: 'rig', file: options.out }, receiptFeeCeilings: { payFeeCeilingOs: '18000000000', anchorFeeCeilingOs: '18000000000' } },
      async publish(options) {
        const offline = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
        try {
          await runListingPublish({ ...options, ...replay.evidence, stdout: { write() {} },
            historyScanner: async () => ({ status: 'ok', anchors: [] }), authorize: async () => true });
        } finally { offline.mock.restore(); }
      },
      install(node) {
        const previous = node.fetch;
        node.fetch = async (url, init) => {
          const call = init.body && JSON.parse(init.body).params[0];
          if (!call) {
            const response = await previous(url, init);
            if (!response.ok || !new URL(url).pathname.startsWith('/storage-program/')) return response;
            const program = await response.json();
            const created = [...node.applied.values()].find(tx => tx.content.to === program.storageAddress && tx.content.type === 'storageProgram');
            return Response.json(created ? { ...program, createdByTx: created.hash, interactionTxs: [created.hash] } : program);
          }
          const { message, data } = call;
          if (message === 'getParticipantEnrollmentProof') {
            const { version, ...request } = data;
            enrolled.push(request);
            const signed = signResponse({ version, request, chainIdentity, height: 2, blockHash: rig.blockTwoHash, complete: true, entries: [entry(request.participantClaim)] });
            return Response.json(successEnvelope(signed));
          }
          const row = answer(message, data);
          if (message === 'getLastBlockNumber') return Response.json({ ...JSON.parse(row.raw), response: head });
          if (row) return Response.json(JSON.parse(row.raw));
          const response = await previous(url, init);
          if (response.status !== 200) return response;
          const value = await response.json();
          // Use the captured envelopes and name-index row shape with this
          // run's addresses, programs and per-wallet nonce.
          if (message === 'getAddressNonce' && original && lost === 'nonce-consumed' && data.address === confirmations[0].content.from) {
            return Response.json({ ...nonce, response: confirmations[0].content.nonce });
          }
          if (message === 'getAddressNonce') return Response.json({ ...nonce, response: value.response });
          if (message === 'searchStoragePrograms') {
            return Response.json({ ...search, response: value.response.map(({ programName, storageAddress }) =>
              ({ ...search.response[0], programName, storageAddress })) });
          }
          if (call.extra === 'confirmTx') {
            const native = data.content.type === 'native';
            const reference = native && interrupted ? height : head;
            assert.equal(data.content.reference_block, reference);
            value.response.data.reference_block = reference;
            if (native) {
              confirmations.push(data);
              // Leave buy-010's exact journal state (signed_bytes_changed)
              // before restart, then return rc.33's valid confirmation.
              const mismatch = interrupted && confirmations.length === 1;
              value.response.data.transaction.attrs = { reference_block: mismatch ? reference + 1 : reference, total_fee: '2000000000' };
            } else if (lost === 'payment-report') {
              // Also exercise a decorated CREATE through each writer. The
              // other cases keep the exact CREATE echo inferred from the rig capture.
              value.response.data.transaction.attrs = { reference_block: reference, total_fee: '2000000000' };
            }
          }
          if (message === 'getTxByHash' && value.result === 200) value.response.blockNumber = blockOf(data.hash);
          if (message === 'getTransactionStatus' && value.response?.state === 'included') value.response.blockNumber = blockOf(data.hash);
          if (message === 'getBlockByNumber' && original) {
            const block = value.response;
            block.content.ordered_transactions = block.content.ordered_transactions.filter(hash => blockOf(hash) === data.blockNumber);
            if (data.blockNumber === head) {
              block.hash = 'c'.repeat(64);
              block.content.timestamp = Math.floor(Date.now() / 1000);
            }
          }
          return Response.json(value);
        };
      },
    };
    const world = await createPaidWorld(t, { seams: {}, replay });
    const { listing } = world;
    wall = world.wall;
    assert.equal(world.stage5.origin, 'local-stages');
    assert.equal(world.node.broadcasts.length, 1);
    const produce = await loadServiceProducer(world.config.service, world.signer.claim);
    const listingRef = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
    const report = produce({ listing, agreement: { jobId: '0'.repeat(26), listingRef }, settlementId: `demos:${'0'.repeat(64)}` });
    assert.equal(listing.offering.deliverable.expectedSizeBytes, Buffer.byteLength(canonicalize(report)));
    t.diagnostic(`published ${listing.listingId} expectedSizeBytes=${listing.offering.deliverable.expectedSizeBytes}`);
    const vetWrites = () => world.node.broadcasts.filter(tx => tx.content.data?.[1]?.metadata?.artifactKind === 'CompositeVerificationRecord');
    const forward = globalThis.__dacsTestnetBuyFetchImpl;
    const commands = [], vetCounts = [], dispatched = [];
    globalThis.__dacsTestnetBuyFetchImpl = async (url, init) => {
      if (!init.body) return forward(url, init);
      const route = JSON.parse(Buffer.from(init.body)).body?.route;
      commands.push(route);
      if (commands.length > 20) {
        world.options.clock.advance(840_000);
        throw new Error('unexpected command loop');
      }
      if (route === lost) dispatched.push(Buffer.from(init.body));
      if (route === proposals) vetCounts.push(vetWrites().length);
      const started = performance.now();
      // The pinned connector uses one connection per send. Mirror that
      // here across simulated block waits and seller restarts.
      const response = await forward(url, { ...init, headers: { ...init.headers, connection: 'close' } });
      if (lost && route === lost && dispatched.length > 1) {
        t.diagnostic('replay status=' + response.status + ' lookup=' + init.headers['x-dacs-replay-only']);
        assert.equal(response.status, 200);
        assert.equal(init.headers['x-dacs-replay-only'], '1');
      }
      if ((lost && route === lost && dispatched.length === 1) || (!lost && [proposals, commitments].includes(route))) {
        assert.equal(response.status, 200);
        if (lost) {
          await response.arrayBuffer();
          if (route === paymentsRoute) world.options.latch.stop('unknown-outcome');
          throw Object.assign(new Error('seller https deadline expired'), { causeCode: 'timeout', dispatched: 'unknown' });
        }
        await new Promise(resolve => setTimeout(resolve, Math.max(0, 21_000 - (performance.now() - started))));
        init.signal.throwIfAborted();
        const elapsed = Math.floor(performance.now() - started);
        assert.ok(elapsed >= 20_000);
        t.diagnostic(route + ' elapsed ms=' + elapsed);
      }
      return response;
    };
    const stopBeforeReport = lost === 'payment-report';
    let { buyer, record } = await world.run({ stopBeforeReport });
    if (lost) {
      if (interrupted) {
        assert.ok(record.steps.some(row => row.step === 'payment-handoff' && row.code === 'upstream_unavailable'), JSON.stringify(record.steps));
        assert.equal(confirmations.length, 1);
        assert.equal(world.node.broadcasts.some(tx => tx.content.type === 'native'), false);
      }
      if (!interrupted && lost !== paymentsRoute && !stopBeforeReport) assert.ok(record.steps.some(row => row.code === 'agreement_commit_pending'), JSON.stringify(record.steps));
      if (stopBeforeReport) assert.ok(record.steps.some(row => row.step === 'payment-report'), JSON.stringify(record.steps));
      const { operationId } = buyer.soleRetainedPurchase();
      const job = world.prepared[0].terms.protocol.jobId;
      if (lost === proposals) {
        assert.equal(world.prompts.length, 4);
        assert.equal(world.nativeSignatures.length, 0);
      }
      assert.equal(vetWrites().length, 2);
      assert.equal(record.success, false);
      const before = commands.length;
      await buyer.close();
      const reopen = changes => composeTestnetBuyer({ ...world.options, mode: 'resume', ...changes });
      await assert.rejects(reopen({ now: () => T0 + 840_000 }), { code: 'token_window_elapsed' });
      await assert.rejects(reopen({ selection: { ...world.options.selection, version: 2 } }), { code: 'retained_purchase_mismatch' });
      assert.equal(commands.length, before);
      if (lost !== proposals) {
        // The original wire answer has expired. Keep every original CREATE
        // in its block and include subsequent transactions seven blocks later.
        original = new Set(world.node.applied.keys());
        world.wall.offsetMs += 70_000;
        head += lost === 'payment-expired' ? 10 : 7;
      }
      await world.restartSeller();
      ({ buyer, record } = await world.resume());
      assert.equal(record.purchaseId, operationId);
      if (interrupted) {
        assert.equal(world.nativeSignatures.length, 1);
        if (lost !== 'payment-confirm') {
          assert.equal(record.success, false);
          const expected = lost === 'payment-expired' ? 'reference_block_expired' : 'nonce_consumed';
          assert.ok(record.steps.some(row => row.code === expected || row.causeCode === expected), JSON.stringify(record.steps));
          await buyer.close();
          const again = await world.resume();
          assert.equal(again.record.success, false);
          assert.equal(world.nativeSignatures.length, 1);
          assert.equal(confirmations.length, 1);
          assert.equal(world.node.broadcasts.some(tx => tx.content.type === 'native'), false);
          return;
        }
        assert.equal(confirmations.length, 2, JSON.stringify(record.steps));
        assert.ok(JSON.stringify(confirmations[0]) === JSON.stringify(confirmations[1]));
        const payments = world.node.broadcasts.filter(tx => tx.content.type === 'native');
        assert.equal(payments.length, 1);
        const { attrs, ...broadcast } = payments[0];
        assert.deepEqual(attrs, { reference_block: height, total_fee: '2000000000' });
        assert.ok(JSON.stringify(broadcast) === JSON.stringify(confirmations[0]));
      }
      assert.equal(buyer.resume.operation.terms.protocol.jobId, job);
      const retained = buyer.resume.operation.state.protocol;
      if (lost === proposals) {
        const attempt = retained.attempts.at(-1);
        assert.deepEqual([attempt.step, attempt.outcome, attempt.causeCode], ['agreement', 'indeterminate', 'timeout']);
        assert.equal(commands[before], '/dacs/v1/agreements/state');
      } else if (stopBeforeReport || interrupted) {
        assert.equal(buyer.resume.operation.status, 'payment_handoff');
        assert.equal(commands[before], paymentsRoute);
      } else {
        if (lost === commitments) assert.equal(retained.stage, 'agreement-anchored');
        assert.equal(commands[before], lost);
        assert.equal(dispatched.length, 2);
        assert.deepEqual(dispatched[0], dispatched[1]);
      }
      assert.equal(world.node.broadcasts.filter(tx => tx.content.data?.[1]?.metadata?.artifactKind === 'Agreement').length, 1);
      assert.equal(new Set(world.prompts.map(prompt => canonicalize(prompt))).size, world.prompts.length);
      assert.equal(world.prepared.length, 1);
      assert.ok(!record.steps.some(row => row.step === 'prepare' || row.step === 'agreement-plan'));
      t.diagnostic('restarted both parties at ' + retained.stage + ' for same job');
    }
    assert.deepEqual(vetCounts, [2], 'one proposal, with both Vet CREATEs already retained at dispatch');
    assert.equal(vetWrites().length, 2);
    assert.equal(record.success, true, JSON.stringify(record.steps));
    for (const kind of ['Agreement', 'FinalityCommitmentRecord', 'SettlementEvidence', 'Deliverable']) {
      assert.equal(world.node.broadcasts.filter(tx => tx.content.data?.[1]?.metadata?.artifactKind === kind).length, 1, kind);
    }
    assert.ok(admitted.length);
    assert.ok(enrolled.length);
    assert.equal(enrolled[0].listingPin.contentHash, world.verification.contentHash);
    const payments = world.prompts.filter(prompt => prompt.content?.action === 'native DEM transfer');
    assert.equal(payments.length, 1);
    assert.equal(payments[0].content.referenceBlock, lost === commitments ? head : height);
    assert.equal(payments[0].content.amountOs, '1000000000');
    assert.equal(world.active.at(-1).operation.status, 'settled_verified');
    assertPaymentOnly(record.readback);
    await buyer.close();
    const writes = world.node.broadcasts.length;
    if (lost === commitments) {
      const completed = await world.resume();
      assert.equal(completed.record.success, true, JSON.stringify(completed.record.steps));
      assertPaymentOnly(completed.record.readback);
      assert.equal(world.node.broadcasts.length, writes);
      await completed.buyer.close();
    }
    const { purchasePolicy, clock } = world.options;
    const reopened = await openBuyerReadback({ ...world.options, validatedPolicy: purchasePolicy });
    try {
      assertPaymentOnly(await readbackPurchase({ ...reopened, clock }));
      assert.equal(world.node.broadcasts.length, writes);
    } finally { await reopened.close(); }
    assert.deepEqual(world.manual.asked.map(ask => ask.request.content.artifactKind), []);
    t.diagnostic('listing-verify=ok price-check=ok discovery-verify=ok enrollment=ok manual-asks=0');
    t.diagnostic(record.steps.map(row => row.step + '=' + row.outcome).join(' '));
  }, { write() {} });
});
