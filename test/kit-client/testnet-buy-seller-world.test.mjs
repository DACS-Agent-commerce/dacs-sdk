import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test } from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const seams = await installPaidWorldSeams({ mock });
const { createPaidWorld, assertPaidResult } = await import('./paid-world.mjs');
const { REASK_GAP_MS } = await import('../../packages/dacs-client/src/dacs/delegated-commands.mjs');

async function purchase(t, omitProtocolOption = null) {
  const world = await createPaidWorld(t, { seams });
  seams.omitProtocolOption = omitProtocolOption;
  const buyer = await world.open();
  const options = seams.protocolOptions.at(-1);
  assert.notEqual(options.passiveOnly, true);
  assert.equal(Object.hasOwn(options, 'buyerAccess'), omitProtocolOption !== 'buyerAccess');
  assert.equal(Object.hasOwn(options.dacsProtocol, 'sellerTransport'), omitProtocolOption !== 'sellerTransport');
  assert.equal(options.listingVerifier, buyer.verifier);
  assert.equal(options.service.kind, 'fixed-text');
  assert.equal(typeof options.chain.getTransactionFees, 'function');
  assert.equal(Object.hasOwn(options.dacsProtocol, 'sellerEndpoint'), false);
  const { publicEndpoint, ...input } = world.selection(buyer);
  assert.equal(publicEndpoint, world.config.publicOrigin);
  return { world, buyer, options, prepare: () => buyer.service.prepare(input) };
}

test('Agreement and native payment use the same delivery source as receipt reads', async (t) => {
  const { options } = await purchase(t);
  const { sourceCapability } = seams.receiptReaders.at(-1).options;
  assert.ok(sourceCapability.deliveryPublication);
  assert.equal(seams.walletTransport, sourceCapability);
  assert.equal(options.dacsProtocol.walletAgreement.sourceCapability, sourceCapability);
  assert.equal(options.dacsProtocol.nativeAgreementPayment, sourceCapability);
});

test('the paid buyer and seller have distinct wallet addresses', async (t) => {
  const { buyer, world } = await purchase(t);
  assert.equal(buyer.walletAddress, world.options.buyerAddress);
  assert.notEqual(buyer.walletAddress, world.signer.address);
});

test('the paid buyer verifies seller CREATEs from the shared node without signed CREATEs in command answers', async (t) => {
  const world = await createPaidWorld(t, { seams });
  const { record } = await world.run();
  assertPaidResult(world, record);
  assert.ok(world.nodeCreates.has('FinalityCommitmentRecord'));
  assert.ok(world.nodeCreates.has('Deliverable'));
  assert.ok(world.nodeCreates.has('SettlementEvidence'));
  const { delegatedCommandHandoffs } = world.active.at(-1).operation.state.protocol;
  const entries = Object.values(delegatedCommandHandoffs);
  assert.ok(entries.length > 0);
  for (const entry of entries) assert.equal(Object.hasOwn(entry.answer.result.answer, 'publicSignedCreates'), false);
});

async function refusedPrepare(t, omitted, code) {
  const { world, buyer, prepare } = await purchase(t, omitted);
  await assert.rejects(prepare, { code });
  assert.throws(() => buyer.soleRetainedPurchase(), { code: 'retained_purchase_not_singular' });
  assert.deepEqual(world.prompts, []);
  assert.deepEqual(world.node.confirms, []);
  assert.deepEqual(world.node.broadcasts, []);
  assert.equal(world.sellerCalls.length, 0);
  assert.deepEqual(world.passive, []);
  assert.deepEqual(world.status, []);
}

test('an endpoint alone cannot authorize a delegated begin', async t => {
  seams.endpointOnly = true;
  t.after(() => { seams.endpointOnly = false; });
  const setup = await purchase(t);
  await assert.rejects(begin(t, setup), { code: 'seller_agent_unavailable' });
  assert.equal(setup.world.sellerCalls.filter(call => call.method === 'POST').length, 0);
});

async function begin(t, setup) {
  const { world, buyer, prepare, options } = setup ?? await purchase(t);
  const { operation } = await prepare();
  const { accountId, operationId, token } = buyer.soleRetainedPurchase();
  assert.equal(operation.id, operationId);
  const { service, wallet, walletAddress: address } = buyer;
  const auth = { operationId, token };
  const sign = async (message) => {
    const signed = await wallet.request({ method: 'sign', params: [message] });
    assert.equal(signed.success, true);
    return signed.data.signature ?? signed.data;
  };
  const request = await service.agreementBeginRequest({ ...auth, address });
  await service.agreementBeginAccept({ ...auth, buyerProofSignature: await sign(request.message) });
  return { world, service, auth, accountId, sign, options, identity: () => service.agreementIdentity({ ...auth, address }) };
}

test('without buyer access prepare refuses before signing, sending or retaining a purchase', async (t) => {
  await refusedPrepare(t, 'buyerAccess', 'buyer_access_closed');
});

test('the composed buyer reaches identity with seller transport and refuses prepare without it', async (t) => {
  await t.test('a registered seller supplies the delegation message', async (t) => {
    const { identity } = await begin(t);
    assert.ok((await identity()).delegation.message);
  });
  await t.test('the seller channel is required', (t) => refusedPrepare(t, 'sellerTransport', 'seller_agent_unavailable'));
});

test('identity refuses an absent, revoked or mismatched Listing before delegation or payment', async (t) => {
  for (const change of ['absent', 'revoked', 'mismatched']) {
    await t.test(change, async (t) => {
      const firstRead = seams.calls.length;
      const { world, identity, auth, accountId, service } = await begin(t);
      assert.equal(seams.calls.slice(firstRead).some(({ fresh }) => fresh), false);
      if (change === 'mismatched') {
        seams.freshAnswer = (verified) => ({ ...verified, version: verified.version + 1,
          listing: { ...verified.listing, listingVersion: verified.version + 1 } });
      } else world.directory.set(change);
      await assert.rejects(identity, { code: 'listing_ineligible' });
      assert.equal(seams.calls.at(-1).fresh, true);
      if (change !== 'mismatched') assert.ok(world.calls.some(({ path }) => path === '/api/dacs/listings'));
      assert.ok(world.sellerCalls.some(({ path }) => path === '/.well-known/dacs-seller.json'));
      assert.equal(world.prompts.length, 1);
      assert.equal(seams.endpointProofs.length, 0);
      assert.equal(world.node.applied.size, 1);
      const { operation } = await service.status(accountId, auth.operationId, auth.token);
      for (const field of ['sessionDelegation', 'agreement', 'commitment', 'delivery']) assert.ok(!operation.state.protocol[field]);
    });
  }
});

test('only the delegated adapter contacts the registered seller and the buyer signs no session commands', async (t) => {
  const { world, identity, auth, service, sign, options } = await begin(t);
  const { delegation } = await identity();
  const { message } = await service.agreementDelegation({ ...auth, delegationSignature: await sign(delegation.message) });
  await service.agreementIdentityAccept({ ...auth, presentationSignature: await sign(message) });
  await service.agreementContextAccept(auth);
  const transport = options.dacsProtocol.sellerTransport;
  assert.equal(transport.sessionSignerFor, undefined);
  assert.equal(world.prompts.length, 3);
  assert.deepEqual([...new Set(world.sellerCalls.filter(({ method }) => method === 'POST').map(({ path }) => path))],
    ['begin', 'bootstrap', 'identity', 'commands'].map((route) => '/dacs/v1/sessions/' + route));
  for (const call of world.sellerCalls) {
    assert.equal(call.origin, world.config.publicOrigin);
    assert.equal(call.status, 200);
  }
  const count = world.calls.length;
  assert.throws(() => transport.delegatedCommandsFor({ terms: { seller: { claim: 'another seller' } } }), { code: 'selection_unbound' });
  assert.equal(world.calls.length, count);
});

/** Counts the requests that session keys sign from now on, until `t` ends. */
function countSessionKeySignatures(t) {
  const counted = { count: 0 }, { sign } = crypto, domain = Buffer.from(DACS_SELLER_HTTP_DOMAINS.request);
  crypto.sign = (...args) => {
    if (Buffer.from(args[1]).subarray(0, domain.length).equals(domain)) counted.count += 1;
    return sign(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { crypto.sign = sign; syncBuiltinESMExports(); });
  return counted;
}

/**
 * The node takes the seller's first identity record write without an answer, and includes it once the buyer has the seller's first
 * answer after that. Returns the context commands the buyer sends, each with the seller's answer.
 */
function undecidedIdentityWrite(world) {
  const { node } = world, { reply } = node, forward = world.options.fetchImpl, asks = [];
  let unanswered = null;
  node.reply = async (row) => {
    const { extra, data } = row.body.params[0], transaction = extra === 'broadcastTx' ? data.response.data.transaction : null;
    if (unanswered === null && transaction?.content.data[1].metadata?.artifactKind === 'CompositeVerificationRecord') {
      unanswered = structuredClone(transaction);
      throw new Error('TEST the connection closed before the answer');
    }
    return reply?.(row);
  };
  globalThis.__dacsTestnetBuyFetchImpl = world.options.fetchImpl = async (url, init) => {
    const at = performance.now(), response = await forward(url, init);
    if (new URL(url).pathname !== '/dacs/v1/sessions/commands') return response;
    const request = Buffer.from(init.body).toString();
    if (JSON.parse(request).body.route !== DACS_SELLER_HTTP_PATHS.context) return response;
    asks.push({ at, request, headers: { ...init.headers }, status: response.status, signature: response.headers.get(DACS_SELLER_HTTP_HEADER), answer: await response.clone().json() });
    if (asks.length === 1) {
      node.applied.set(unanswered.hash, unanswered);
      node.nonce = unanswered.content.nonce;
    }
    return response;
  };
  return asks;
}

/** Runs one purchase to its end. Resolves how often each thing was signed, sent and put on the chain for it. */
async function completedPurchase(t, prepare = () => {}) {
  const sessionKey = countSessionKeySignatures(t), world = await createPaidWorld(t, { seams });
  prepare(world);
  const { record } = await world.run();
  assertPaidResult(world, record);
  const byKind = (transactions) => {
    const counts = {};
    for (const { content } of transactions) {
      const kind = content.type === 'native' ? 'transfer' : content.data[1].metadata.artifactKind;
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    return counts;
  };
  return { walletApprovals: world.prompts.length, sessionKey: sessionKey.count, signed: byKind(world.signedTransactions),
    sent: byKind(world.node.broadcasts), included: byKind(world.node.applied.values()) };
}

test('when the outcome of the seller\'s first identity record write is unknown once, the buyer waits and sends the same request again, and the purchase goes on to its end with every signature and write of a plain one', async (t) => {
  let plain, asks, effects;
  await t.test('a plain purchase', async (t) => { plain = await completedPurchase(t); });
  await t.test('the write is unknown once, then known', async (t) => { effects = await completedPurchase(t, (world) => { asks = undecidedIdentityWrite(world); }); });
  const [first, second] = asks;
  assert.equal(asks.length, 2);
  assert.deepEqual([first.status, first.signature, first.answer.error], [503, null, 'operation_uncertain'], 'the seller signs no undecided answer');
  assert.equal(second.status, 200);
  assert.deepEqual([second.request, second.headers], [first.request, first.headers], 'the same request goes out again');
  assert.ok(second.at - first.at >= REASK_GAP_MS, 'the buyer waits for the gap');
  assert.deepEqual(effects, plain);
  const { CompositeVerificationRecord, Agreement, FinalityCommitmentRecord, transfer } = effects.sent;
  assert.deepEqual({ CompositeVerificationRecord, Agreement, FinalityCommitmentRecord, transfer },
    { CompositeVerificationRecord: 2, Agreement: 1, FinalityCommitmentRecord: 1, transfer: 1 });
});

test('the receipt reader verifies the seller commitment and distinguishes another kind, writer or artifact', async (t) => {
  const world = await createPaidWorld(t, { seams });
  const { buyer, record } = await world.run();
  assertPaidResult(world, record);
  const { reader, options } = seams.receiptReaders.at(-1);
  assert.equal(options.rpcUrl, world.options.rpcUrl);
  assert.equal(options.fetchImpl, world.options.fetchImpl);
  assert.equal(options.sourceCapability.pins.endpoint, world.options.rpcUrl);
  const protocol = world.active.at(-1).operation.state.protocol;
  const { anchorReceipt: receipt, record: artifact } = JSON.parse(Buffer.from(protocol.commitment.anchoredB64, 'base64'));
  const { logicalAddress } = receipt;
  assert.equal(receipt.writer, world.signer.claim);
  const { hash, content, signature } = world.node.applied.get(receipt.transactionRef.value);
  assert.equal(content.from, world.signer.address);
  const unsupported = { receipt, logicalAddress, artifact, expectedWriter: world.signer.claim,
    artifactKind: 'FinalityCommitmentRecord', receiptContentHash: contentHash(artifact) };
  // The node's storage answer does not name the CREATE that made the program, so the reader needs the signed CREATE as well.
  const input = { ...unsupported, signedProjection: { hash, content, signature } };
  assert.equal(await reader.verifyReceipt(unsupported), 'indeterminate');
  assert.equal(await reader.verifyReceipt(input), 'valid');
  assert.equal(await reader.verifyReceipt({ ...input, artifactKind: 'Deliverable' }), 'invalid');
  assert.equal(await reader.verifyReceipt({ ...input, expectedWriter: buyer.walletAddress }), 'indeterminate');
  const agreement = protocol.agreement.artifact;
  assert.equal(await reader.verifyReceipt({ ...input, artifact: agreement, receiptContentHash: contentHash(agreement) }), 'indeterminate');
});
