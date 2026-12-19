import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { networkIdentityRecord, withRigProfile } from '@kynesyslabs/dacs/rig';
import { canonicalize, listingAddress, sha256Hex } from '@kynesyslabs/dacs';
import { bindTp1Profile, TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { createAuthorityReader } from '@kynesyslabs/dacs-client';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createKeylessSignedRelayTransport, createNodeAuthorityCapability, createNodeTransportOwner, createQualificationObserverSource, readNodeAddressBalance } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosChainReader } from '../../packages/dacs-client/src/dacs/chain.mjs';
import { verifyDemosSignature } from '../../packages/dacs-client/src/signatures.mjs';
import { rigReadReply } from '../../packages/dacs-client/src/util/node-read-envelope.mjs';
import { sourceBlockReader } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { createNodeObserver } from '../../packages/dacs-client/src/wallet/node-observer.mjs';
import { openDoctorNode } from '../../packages/dacs-seller/src/devnet-demo/doctor-node.mjs';
import { readListingCreateHistory, readPackagedListingEvidence } from '../../packages/dacs-seller/src/cli/seller-composition.mjs';
import { retainedCreateAction } from '../../packages/dacs-seller/src/cli/listing-create-history.mjs';
import { readQualificationObservation } from '../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs';
import { makeProfile } from '../../scripts/rig/make-profile.mjs';
import replies from './node-replies-b4f11ef.json' with { type: 'json' };

const address = replies.find(row => row.message === 'getAddressInfo').data.address;
const quiet = { write() {} };

const head = JSON.parse(replies.find(row => row.message === 'getLastBlockNumber').raw).response;
const laterHead = head + 10000;

test('only the two validated rc.33 attributes may be omitted from the signed-byte comparison', async () => {
  const { confirmationTransaction } = await import('@kynesyslabs/dacs-client/node-wallet');
  const reference_block = 4694;
  const content = { type: 'native', reference_block,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0' } };
  const signed = { content, signature: {}, hash: 'test', status: '', blockNumber: null };
  const attrs = { reference_block, total_fee: '2000000000' };
  const data = { reference_block, transaction: { ...signed, attrs } };
  const bytes = JSON.stringify(data);
  assert.equal(JSON.stringify(confirmationTransaction(data, true)), JSON.stringify(signed));
  assert.equal(JSON.stringify(data), bytes);
  assert.equal(confirmationTransaction(data, false), null);
  assert.equal(confirmationTransaction({ transaction: signed }, false), signed);
  assert.equal(confirmationTransaction({ ...data, transaction: signed }, true), null);
  assert.equal(confirmationTransaction({ ...data, reference_block: reference_block + 1 }, true), null);
  for (const bad of [null, [], {}, { reference_block }, { ...attrs, reference_block: '4694' },
    ...[0, '01', '-1', '1e9', '2000000001'].map(total_fee => ({ ...attrs, total_fee }))]) {
    assert.equal(confirmationTransaction({ ...data, transaction: { ...signed, attrs: bad } }, true), null);
  }
  // The comparison remains order-sensitive, including fields outside content.
  const reordered = { ...data, transaction: { hash: signed.hash, ...signed, attrs } };
  assert.notEqual(JSON.stringify(confirmationTransaction(reordered, true)), JSON.stringify(signed));
});

// b4f11efe manageExecution -> endpointValidation -> confirmTransaction.
// Neither the legacy Transaction.confirmTx helper nor its signature is on this path.
function listingAnswer(tx, key, scenario) {
  const reference = tx.content.reference_block;
  const missing = !Number.isSafeInteger(reference) || reference < 0;
  const busy = scenario === 'busy';
  // Exercise an exact head and a far-expired one, without guessing the window boundary.
  const current = scenario === 'expired' || scenario === 'slow' ? laterHead : head;
  const valid = !busy && !missing && reference === current;
  const reason = missing ? 'is missing or not a block height' : `${reference} is outside the allowed window at block ${current}`;
  const message = busy ? 'This node is busy validating transactions; retry shortly'
    : valid ? '[Tx Validation] Transaction signature verified\n'
    : `[Tx Validation] [REFERENCE BLOCK ERROR] content.reference_block ${reason}; sign the transaction again\n`;
  const data = { valid, reference_block: busy ? null : valid ? reference : current, message, gas_operation: null, transaction: busy ? null : tx };
  if (scenario === 'mismatched') data.reference_block++;
  if (valid && (tx.content.type === 'native' || scenario === 'create-attrs')) {
    const attrs = { reference_block: reference, total_fee: '2000000000' };
    data.transaction = { ...tx, attrs };
    if (scenario === 'wrong-block') attrs.reference_block++;
    if (scenario === 'high-fee') attrs.total_fee = '5500000001';
    if (scenario === 'extra-attr') attrs.other = 0;
    if (scenario === 'changed-bytes') data.transaction.status = 'other';
  }
  const digest = Buffer.from(sha256Hex(JSON.stringify(data)));
  const signature = { type: 'ed25519', data: '0x' + sign(null, digest, key.privateKey).toString('hex') };
  const rpc_public_key = busy ? null : { type: 'ed25519', data: '0x' + Buffer.from(key.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex') };
  return { result: 200, response: { data, signature, rpc_public_key }, require_reply: false, extra: scenario === 'empty' ? '' : null };
}

async function replay(t, scenario) {
  const dir = await mkdtemp(join(tmpdir(), 'rig-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const misses = [];
  const confirmations = [], broadcasts = [], calls = [], answers = [], relayed = [];
  const attestation = generateKeyPairSync('ed25519');
  let override, walletAddress, enrollment;
  const server = createServer(async (req, res) => {
    let json = '';
    for await (const chunk of req) json += chunk;
    const { method, params } = JSON.parse(json);
    const call = params?.[0];
    if (method === 'execute') {
      // No writes were captured. Echo a synthetic confirmation for the exact bytes
      // and reject every broadcast locally. No node receives these requests.
      if (call.extra === 'confirmTx') {
        confirmations.push(call.data);
        if (call.data.content.data[1]?.metadata?.artifactKind === 'Listing' || call.data.content.type === 'native' || call.data.content.data[1]?.metadata?.artifactKind === 'Agreement') {
          const answer = listingAnswer(call.data, attestation, scenario);
          answers.push(answer);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
          return;
        }
        const response = { data: { valid: true, reference_block: 1, message: 'TEST-valid', gas_operation: null, transaction: call.data },
          signature: { type: 'ed25519', data: '0x' + '5'.repeat(128) }, rpc_public_key: { type: 'ed25519', data: '0x' + '6'.repeat(64) } };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: 200, response, require_reply: false, extra: null }));
        return;
      }
      if (call.extra === 'broadcastTx') { broadcasts.push(call.data.response.data.transaction); relayed.push(call.data); }
      else misses.push(call.extra);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: 400, response: 'TEST refusal', require_reply: false, extra: null }));
      return;
    }
    if (method === 'nodeCall' && call.message === 'getParticipantEnrollmentProof' && enrollment) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(enrollment(call.data));
      return;
    }
    // A JS undefined header can reach a node as the literal string "undefined".
    // The observer and wallet preparation calls are all unauthenticated.
    if (['getNetworkInfo', 'getNetworkParameters', 'getAddressNonce', 'getLastBlockNumber'].includes(call.message) &&
        ['identity', 'signature', 'timestamp'].some(name => Object.hasOwn(req.headers, name))) {
      misses.push('unexpected authentication headers');
      res.writeHead(400).end();
      return;
    }
    calls.push(call.message);
    // The test-only wallet owns a different address from the captured zero-nonce account.
    const data = walletAddress && isDeepStrictEqual(call.data, { address: walletAddress }) ? { address } : call.data;
    const hit = req.method === 'POST' && req.url === '/' && method === 'nodeCall' && params.length === 1 &&
      replies.find(row => isDeepStrictEqual({ ...call, data }, { message: row.message, data: row.data }));
    if (!hit) {
      misses.push(call?.message);
      res.writeHead(404).end();
      return;
    }
    res.writeHead(hit.status, { 'content-type': 'application/json' });
    res.end(override?.(hit) ?? hit.raw);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    assert.deepEqual(misses, []);
  });
  const rpc = 'http://127.0.0.1:' + server.address().port;
  const options = { rpc, sellerOrigins: ['http://127.0.0.1:8787'], directoryOrigins: ['http://127.0.0.1:8788'],
    policyOrigins: ['http://127.0.0.1:8789'], keys: join(dir, 'keys'), out: join(dir, 'profile.json'),
    enrollment: join(dir, 'stamp'), artifact: join(dir, 'artifact') };
  await mkdir(options.keys, { mode: 0o700 });
  await writeFile(options.artifact, 'test executable');
  await writeFile(options.enrollment, attestation.publicKey.export({ format: 'jwk' }).x);
  const hash = await makeProfile(options);
  const previous = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = await readFile(join(options.keys, 'operator.pub'), 'utf8');
  t.after(() => {
    if (previous === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previous;
  });
  return { dir, options, hash, confirmations, broadcasts, calls, answers, relayed, attestation, answerEnrollment(answer) { enrollment = answer; }, bindAddress(value) { walletAddress = value; }, endpoint: rpc + '/', change(message, mutate) {
    override = row => {
      if (row.message !== message) return;
      const reply = JSON.parse(row.raw);
      mutate(reply);
      return JSON.stringify(reply);
    };
  } };
}

test('b4f11efe raw replies support rig generation, authority, observer and pre-signing reads', async t => {
  const { dir, options, hash, endpoint, change } = await replay(t);
  await withRigProfile(options.out, async rig => {
    assert.equal(rig.hash, hash);
    const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'buyer' });
    t.after(() => owner.close());
    const observer = createNodeObserver({ owner });
    assert.equal((await observer.observe()).chainIdentity, rig.chain.genesisHash);
    assert.equal((await observer.readNodeInfo('getNetworkInfo')).chainId, rig.signatureChainId);
    assert.equal((await observer.readNodeInfo('getNetworkParameters')).networkFee, 1);
    const authority = createNodeAuthorityCapability({ owner, claim: () => 'did:demos:agent:' + address.slice(2) });
    const readAuthority = createAuthorityReader({ authority, identityRecord: networkIdentityRecord(), claim: authority.claim,
      listings: { isRegistered: () => false }, purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: () => [] } });
    const binding = await bindTp1Profile({ record: networkIdentityRecord(), local: owner.currentLocal(), readAuthority });
    assert.equal(binding.profile.pinVersion, 'rig/' + hash);
    const chain = createDemosChainReader({ rpcUrl: endpoint, network: rig.record.network, pinnedIdentity: rig.chain.genesisHash });
    assert.equal((await chain.networkIdentity()).identity, rig.chain.genesisHash);
    assert.equal(await chain.getTransactionFees(), 3000000000n);
    assert.equal(await chain.getAddressNonce(address), 0);
    assert.equal(await chain.getAddressBalance(address), 1000000000000000n);
    assert.equal((await readNodeAddressBalance({ owner, address })).balanceOs, '1000000000000000');

    const journal = openDurableWalletJournal({ path: join(dir, 'wallet.sqlite'), mode: 'create' });
    const { nativeTransport } = await createKeylessSignedRelayTransport({ admission: { binding, currentLocal: owner.currentLocal },
      owner, journal, stopped: () => false, feeCeilingOs: '50000000000' });
    try {
      for (const { message, data, raw } of replies.filter(row => ['getNetworkInfo', 'getNetworkParameters', 'getAddressNonce'].includes(row.message))) {
        const read = () => nativeTransport.rpc({ method: 'nodeCall', params: [{ message, data }] }, {});
        assert.deepEqual(await read(), JSON.parse(raw));
        for (const extra of [{}, 'x']) {
          change(message, reply => { reply.extra = extra; });
          await assert.rejects(read());
        }
        change();
      }
    } finally {
      await nativeTransport.close();
      journal.close();
    }

    const node = openDoctorNode({ rpcUrl: endpoint, sellerClaim: 'did:demos:agent:' + '1'.repeat(64) });
    t.after(() => node.close());
    const seller = await bindTp1Profile({ record: networkIdentityRecord(), local: node.owner.currentLocal(), readAuthority: node.readAuthority });
    const { readDeploymentEvidence } = await readPackagedListingEvidence();
    const clock = { now: Date.now };
    const source = await createQualificationObserverSource({ owner: node.owner, binding: seller, clock });
    const qualify = () => readQualificationObservation({ ...source, binding: seller, readDeploymentEvidence, clock });
    assert.equal((await qualify()).authorityClass, 'live');
    change('getNetworkInfo', reply => { reply.response.tooMany = Array(64).fill(0); });
    await assert.rejects(qualify(), { code: 'deployment_unqualified' });
  }, quiet);
});

test('the generator admits null only for network info and rejects malformed successes', async t => {
  const { options, change } = await replay(t);
  for (const message of ['getNetworkInfo', 'getChainIdentity', 'getBlockByNumber']) {
    for (const extra of [{}, 'x', undefined, ...(message === 'getNetworkInfo' ? [] : [null])]) {
      change(message, reply => { reply.extra = extra; });
      await assert.rejects(makeProfile({ ...options, out: options.out + '.unexpected' }), /rig_input_invalid/);
    }
    for (const mutate of [reply => { reply.require_reply = true; }, reply => { reply.unknown = true; }]) {
      change(message, mutate);
      await assert.rejects(makeProfile({ ...options, out: options.out + '.unexpected' }), /rig_input_invalid/);
    }
  }
});

test('selection, observer and wallet reject unexpected metadata before unwrapping a success', async t => {
  const { options, endpoint, change } = await replay(t);
  await withRigProfile(options.out, async rig => {
    const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'buyer' });
    t.after(() => owner.close());
    const observer = createNodeObserver({ owner });
    const chain = createDemosChainReader({ rpcUrl: endpoint, network: rig.record.network });
    for (const extra of [{}, 'x']) {
      const bad = reply => { reply.extra = extra; };
      change('getNetworkInfo', bad);
      await assert.rejects(observer.observe());
      await assert.rejects(observer.readNodeInfo('getNetworkInfo'));
      change('getNetworkParameters', bad);
      await assert.rejects(observer.readNodeInfo('getNetworkParameters'));
      await assert.rejects(chain.getTransactionFees());
      change('getAddressNonce', bad);
      await assert.rejects(chain.getAddressNonce(address));
      change('getAddressInfo', bad);
      await assert.rejects(chain.getAddressBalance(address));
      await assert.rejects(readNodeAddressBalance({ owner, address }));
    }
    for (const message of ['getBlockByNumber', 'getChainIdentity']) {
      for (const extra of [null, {}, 'x']) {
        change(message, reply => { reply.extra = extra; });
        await assert.rejects(observer.observe());
      }
    }
    for (const mutate of [
      reply => { reply.require_reply = true; },
      reply => { reply.other = 1; },
      reply => { reply.response.other = 1; },
      reply => { reply.response.number = '0'; },
      reply => { reply.response.hash = 'f'.repeat(64); },
    ]) {
      change('getBlockByNumber', mutate);
      await assert.rejects(observer.observe());
    }
  }, quiet);
});

test('the strict recovery reader checks rig build metadata and the numeric genesis projection', async t => {
  const { options } = await replay(t);
  await withRigProfile(options.out, async rig => {
    const policy = { cache: 'no-store', redirect: 'error' };
    const read = message => JSON.parse(replies.find(row => row.message === message).raw);
    const info = read('getNetworkInfo');
    const zero = read('getBlockByNumber');
    const reader = sourceBlockReader({ strictEnvelope: true, context: () => ({}), now: Date.now,
      post: async body => ({ getNetworkInfo: info, getBlockByNumber: zero, getChainIdentity: read('getChainIdentity') })[body.params[0].message] });
    for (const extra of [null, '']) {
      info.extra = extra;
      assert.equal((await reader.getChainIdentity(policy)).value.response.genesisHash, rig.chain.genesisHash);
    }
    for (const extra of [{}, 'x', undefined]) {
      info.extra = extra;
      await assert.rejects(reader.getChainIdentity(policy), { code: 'identity_mismatch' });
    }
    assert.deepEqual((await reader.getBlockByNumber(0, policy)).value, zero);
    for (const extra of [null, {}, 'x']) {
      zero.extra = extra;
      await assert.rejects(reader.getBlockByNumber(0, policy), { code: 'malformed_observation' });
    }
    zero.extra = '';
    zero.response.unknown = 1;
    await assert.rejects(reader.getBlockByNumber(0, policy), { code: 'malformed_observation' });
    const last = read('getLastBlockNumber');
    assert.equal(rigReadReply('getLastBlockNumber', last).response, 646);
    for (const extra of [{}, 'x']) assert.throws(() => rigReadReply('getLastBlockNumber', { ...last, extra }));
  }, quiet);
});

for (const scenario of ['valid', 'empty', 'expired', 'busy', 'mismatched', 'SettlementEvidence']) test(scenario === 'SettlementEvidence'
  ? 'rig seller can prepare and approve a SettlementEvidence CREATE through the Node wallet'
  : `rig Listing publish with b4f11efe confirm (${scenario})`, async t => {
  const { dir, options, endpoint, bindAddress, confirmations, broadcasts, calls, change, answers, relayed } = await replay(t, scenario);
  const { createSellerNodeWallet, walletOptions, sellerApproval, inWalletPass, api, evidenceInput } = await import('../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs');
  const { acquireSellerStateLock } = await import('../../packages/dacs-seller/src/devnet-demo/seller-state-lock.mjs');
  const { mnemonicSigner } = await import('../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs');
  const { listingCreateRequest } = await import('../../packages/dacs-seller/test/helpers/listing-create-fixture.mjs');
  const { createExactOperatorApproval, signedContentDebitOs } = await import('../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs');
  const signer = await mnemonicSigner();
  await withRigProfile(options.out, async rig => {
    const node = openDoctorNode({ rpcUrl: endpoint, sellerClaim: signer.claim });
    const owner = node.owner;
    const binding = await bindTp1Profile({ record: networkIdentityRecord(), local: owner.currentLocal(), readAuthority: node.readAuthority });
    const stateLock = await acquireSellerStateLock(dir);
    const prompts = [];
    const manual = createExactOperatorApproval({ maxTotalOs: '50000000000', evidencePath: join(dir, 'seller-approvals.jsonl'),
      sellerApproval: { mode: 'manual' }, authorize: async ({ request }) => { prompts.push(request); return true; } });
    const approve = Object.assign(manual, sellerApproval());
    const connection = { owner, admission: { binding, currentLocal: owner.currentLocal } };
    const { readDeploymentEvidence } = await readPackagedListingEvidence();
    const wallet = await createSellerNodeWallet(await walletOptions({ connection, directory: dir, stateLock,
      readDeploymentEvidence, approve, approvalMode: 'manual', clock: { now: Date.now } }));
    try {
      const account = wallet.address;
      bindAddress(account);
      if (scenario === 'SettlementEvidence') {
        const input = evidenceInput({ wallet });
        const adapter = wallet.paymentEvidenceAdapter;
        const { approval } = await adapter.approveAhead(input);
        const signed = await inWalletPass({ owner, wallet }, () => adapter.signCreate(input, { approval }), { deadline: Date.now() + 10000 });
        const tx = JSON.parse(signed.signedTransaction);
        assert.equal(tx.content.chainIdentity, rig.chain.genesisHash);
        assert.equal(tx.content.reference_block, head);
        verifyRigSignature(tx, rig);
        const retained = await adapter.approveAhead(input);
        assert.equal(retained.answer.txHash, signed.txHash);
        assert.equal(confirmations.length, 0);
        return;
      }
      const view = wallet.walletFactory({ anchorJournal: wallet.artifactJournal });
      const request = listingCreateRequest({ transport: wallet.sourceCapability, address: account, signer, nonce: 1, publicEndpoint: rig.sellerOrigins[0] });
      const profile = view.getWriteProfile();
      assert.equal(profile.nativeOnly, false);
      assert.ok(profile.demoArtifactPublication.artifactKinds.includes('Listing'));
      const { createDevnetDemoArtifactAnchor } = await import('../../packages/dacs-seller/src/devnet-demo/artifact-anchor.mjs');
      const { logicalAddress, transaction } = request.params[0];
      const context = { operationClass: 'job-create', currentAuthorization: () => true };
      const anchor = createDevnetDemoArtifactAnchor({ ...wallet, journal: wallet.artifactJournal, network: wallet.sourceCapability.pins.network,
        signer, binding, observeIdentity: node.readAuthority, stopped: () => false,
        runCreate: (_, work) => inWalletPass({ owner, wallet }, work, { deadline: Date.now() + 10000, context: api.passContext(context) }) });
      const publish = () => anchor.publish({ ...context, logicalAddress, artifact: transaction.content.data[1].data, artifactKind: 'Listing' });
      if (scenario === 'valid') {
        const missing = await view.approveAhead(request);
        assert.equal(missing.answer?.error?.code, 'invalid_params');
        transaction.content.reference_block = head;
        change('getNetworkInfo', reply => { reply.response.forks.signatureDomain.activated = false; });
        await assert.rejects(view.approveAhead(request), { code: 'profile_not_admitted' });
        for (const height of [-1, 1.5, '646', null, Number.MAX_SAFE_INTEGER + 1]) {
          change('getLastBlockNumber', reply => { reply.response = height; });
          await assert.rejects(publish(), { code: 'indeterminate' });
        }
        assert.equal(prompts.length, 0);
        assert.equal(confirmations.length, 0);
        change();
      }
      const result = await publish();
      assert.equal(prompts.length, 1, result.reason);
      assert.equal(result.noResend, true);
      const { content } = prompts[0];
      assert.equal(content.artifactKind, 'Listing');
      assert.ok(content.evidence.includes(`demos-tx:v1:${rig.signatureChainId}`));
      assert.equal(content.debit.networkFeeDem, '1');
      assert.equal(content.debit.rpcFeeDem, '1');
      assert.equal(content.debit.sdkGasDem, '1');
      assert.equal(content.nonce, 1);
      assert.equal(content.chainIdentity, rig.chain.genesisHash);
      assert.equal(content.networkBinding.pinVersion, rig.record.pinVersion);
      assert.equal(content.networkBinding.endpoint, endpoint);
      assert.equal(content.networkBinding.bindingId, profile.transportBinding.bindingId);
      assert.ok(calls.includes('getNetworkParameters') && calls.includes('getAddressNonce'));
      assert.equal(confirmations.length, 1, result.reason);
      assert.ok(calls.includes('getLastBlockNumber'));
      assert.equal(content.referenceBlock, head);
      assert.equal(confirmations[0].content.reference_block, head);
      assert.equal(sha256Hex(JSON.stringify(confirmations[0].content)), confirmations[0].hash);
      assert.equal(confirmations[0].content.chainIdentity, rig.chain.genesisHash);
      assert.equal(JSON.stringify(confirmations[0].content.data[1]), content.exactCreate);
      verifyRigSignature(confirmations[0], rig);
      const history = await readListingCreateHistory({ transport: wallet.sourceCapability, address: account, logicalAddress });
      const { data, signature, rpc_public_key } = answers[0].response;
      const ledger = await manual.approvedCreateRequests({ seller: signer.claim, address: account, sourceBinding: profile.transportBinding });
      assert.deepEqual(ledger.map(entry => entry.request), prompts);
      assert.equal(typeof signedContentDebitOs(confirmations[0].content, prompts[0]), 'bigint');
      assert.equal(signedContentDebitOs({ ...confirmations[0].content, reference_block: head + 1 }, prompts[0]), null);
      if (rpc_public_key) assert.ok(verifyDemosSignature({ address: rpc_public_key.data, message: sha256Hex(JSON.stringify(data)), signature: signature.data }));
      if (['busy', 'expired', 'mismatched'].includes(scenario)) {
        assert.equal(data.valid, scenario === 'mismatched');
        assert.match(result.reason, scenario === 'mismatched' ? /^upstream_unavailable/ : /^confirm_rejected/);
        assert.equal(broadcasts.length, 0);
        assert.deepEqual(history.records.map(record => record.state), ['signed', 'confirm-started', 'confirm-unknown']);
        assert.equal(history.records.at(-1).cause.code, scenario === 'mismatched' ? 'signed_bytes_changed' : 'stage_answer_not_accepted');
        assert.deepEqual(retainedCreateAction(history), { code: 'listing_publication_unresolved', detail: 'confirmation-not-usable' });
        if (scenario === 'expired') {
          // A new Listing has its own intent. The unbroadcast reference
          // refusal did not consume this test account's next nonce.
          const { fixtureListing } = await import('../../packages/dacs-seller/test/fixtures/listings.mjs');
          const artifact = fixtureListing(signer, { listingId: 'replacement', publicEndpoint: rig.sellerOrigins[0] });
          const replacement = listingAddress(signer.claim, artifact.listingId, artifact.listingVersion);
          change('getLastBlockNumber', reply => { reply.response = laterHead; });
          const next = await anchor.publish({ ...context, logicalAddress: replacement, artifact, artifactKind: 'Listing' });
          assert.equal(prompts.length, 2, next.reason);
          assert.equal(confirmations.length, 2);
          assert.equal(confirmations[1].content.nonce, 1);
          assert.notEqual(confirmations[1].content.to, confirmations[0].content.to);
          assert.equal(confirmations[1].content.reference_block, laterHead);
          assert.match(next.reason, /^broadcast_rejected/);
          assert.deepEqual(broadcasts, [confirmations[1]]);
        }
        return;
      }
      assert.equal(data.valid, true);
      assert.equal(history.records[2].state, 'confirm-acknowledged');
      assert.deepEqual(relayed, answers);
      assert.match(result.reason, /^broadcast_rejected/);
      assert.equal(broadcasts.length, 1, result.reason);
      assert.ok(JSON.stringify(broadcasts[0]) === JSON.stringify(confirmations[0]));
    } finally { await wallet.close(); await manual.stop(); stateLock.release(); await node.close(); }
  }, quiet);
});

function verifyRigSignature(tx, rig) {
  const projection = { address: tx.content.from, signature: tx.signature.data };
  assert.ok(verifyDemosSignature({ ...projection, message: `demos-tx:v1:${rig.signatureChainId}:${tx.hash}` }));
  assert.ok(!verifyDemosSignature({ ...projection, message: tx.hash }));
}

for (const [kind, scenario] of [
  ['transfer', 'valid'], ['Agreement', 'valid'], ['transfer', 'slow'], ['Agreement', 'slow'], ['Agreement', 'create-attrs'],
  ...['wrong-block', 'high-fee', 'extra-attr', 'changed-bytes'].map(reason => ['transfer', reason]),
]) test(`rig paid driver signs the approved ${kind} (${scenario})`, async t => {
  const slow = scenario === 'slow';
  const { dir, options, endpoint, bindAddress, confirmations, broadcasts, change, answers, relayed } = await replay(t, scenario);
  const { addressOfFixture, keystoreDir, PASSPHRASE } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
  const { agreementRequest } = await import('../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs');
  const { openKeystoreWalletSession, DEVNET_SETTLEMENT_POLICY, DEVNET_DELIVERY_POLICY } = await import('@kynesyslabs/dacs-client/node-wallet');
  const { approvedSourcePolicy } = await import('../../packages/dacs-client/src/wallet/approved-record-pins.mjs');
  const { buildNativeTransferPayload } = await import('../../packages/dacs-client/src/dacs/wallet-transactions.mjs');
  const { createPaidApprovedWalletFactory } = await import('../../scripts/testnet-buy/approval.mjs');
  const { validatePurchasePolicy, openPurchasePolicy } = await import('../../scripts/testnet-buy/limits.mjs');
  const expectedAddress = await addressOfFixture(t), keystorePath = keystoreDir(t).file();
  bindAddress(expectedAddress);
  await withRigProfile(options.out, async rig => {
    const policy = validatePurchasePolicy({ use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300000,
      handoffTtlMs: 900000, origin: options.policyOrigins[0] });
    await openPurchasePolicy({ stateDir: dir, mode: 'buy', policy });
    await openPurchasePolicy({ stateDir: dir, mode: 'readback', policy });
    const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'buyer' });
    const journal = openDurableWalletJournal({ path: join(dir, 'buyer.sqlite'), mode: 'create' });
    const feeCeilingOs = '50000000000', prompts = [];
    const approval = { stopped: () => false, promptExact: async text => {
      prompts.push(JSON.parse(text));
      assert.equal(confirmations.length, 0);
      if (slow && prompts.length === 1) change('getLastBlockNumber', reply => { reply.response = laterHead; });
      return true;
    } };
    const session = await openKeystoreWalletSession({ owner, journal, keystorePath, passphrase: PASSPHRASE, expectedAddress,
      deliverySource: { ...approvedSourcePolicy(),
        settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', phaseIndex: 2, railId: 'demos-native:DEM' },
        deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3 } },
      identityRecord: networkIdentityRecord(), listings: { isRegistered: () => false }, purchases: { findByJobId: () => null },
      participantImplementations: { entriesFor: () => [] }, stopped: approval.stopped, approve: async r => r.method === 'sign', feeCeilingOs });
    try {
      const profile = session.wallet.getWriteProfile();
      assert.ok(profile.deliveryPublication && profile.settlementPublication && !profile.demoArtifactPublication);
      const agreement = await agreementRequest({ session, node: { nonce: 0 } });
      const preview = await session.preparePaidWrite(agreement, { feeCeilingOs });
      assert.equal(preview.content.content.chainIdentity, rig.chain.genesisHash);
      assert.equal(preview.content.content.networkBinding.bindingId, profile.transportBinding.bindingId);
      const wallet = createPaidApprovedWalletFactory({ session, binding: session.binding, owner, approval, ceilingOs: feeCeilingOs, now: Date.now })();
      const amountOs = '2500000000';
      const transfer = buildNativeTransferPayload({ from: expectedAddress, to: '0x' + '2'.repeat(64), amountOs, nonce: 1, timestamp: Date.now(), encoding: 'os-string' });
      const result = kind === 'Agreement' ? await wallet.request(agreement)
        : await wallet.request({ method: 'sendTransaction', params: [transfer] }, { agreedAmountOs: amountOs });
      assert.equal(prompts.length, slow ? 2 : 1, result.error?.code);
      assert.equal(prompts[0].content.networkBinding.chainIdentity, rig.chain.genesisHash);
      if (kind === 'transfer') assert.equal(prompts[0].content.debit.totalOs, '5500000000');
      else assert.equal(prompts[0].content.exactCreate, preview.content.content.exactCreate);
      assert.equal(prompts[0].content.nonce, 1);
      assert.ok(prompts[0].content.evidence.includes(`demos-tx:v1:${rig.signatureChainId}`));
      assert.equal(prompts[0].content.networkBinding.pinVersion, rig.record.pinVersion);
      assert.equal(confirmations.length, 1, result.error?.code);
      assert.equal(result.success, false);
      verifyRigSignature(confirmations[0], rig);
      assert.equal(prompts[0].content.referenceBlock, head);
      assert.equal(prompts.at(-1).content.referenceBlock, slow ? laterHead : head);
      assert.equal(confirmations[0].content.reference_block, prompts.at(-1).content.referenceBlock);
      if (['wrong-block', 'high-fee', 'extra-attr', 'changed-bytes'].includes(scenario)) {
        assert.equal(result.error.code, 'upstream_unavailable');
        assert.equal(broadcasts.length, 0);
        const unknown = (await journal.entries()).map(([, row]) => row).find(row => row.state === 'confirm-unknown');
        assert.equal(unknown?.cause.code, 'signed_bytes_changed');
        return;
      }
      assert.equal(broadcasts.length, 1, result.error?.code);
      assert.deepEqual(relayed, answers);
      const { attrs, ...signed } = broadcasts[0];
      if (kind === 'transfer' || scenario === 'create-attrs') assert.deepEqual(attrs, { reference_block: signed.content.reference_block, total_fee: '2000000000' });
      assert.equal(JSON.stringify(signed), JSON.stringify(confirmations[0]));
      if (kind === 'Agreement') {
        const { owner: writer, logicalAddress, transaction } = agreement.params[0];
        const client = await import('../../packages/dacs-client/src/dacs/commit-on-signature.mjs');
        const seller = await import('../../packages/dacs-seller/src/dacs/commit-on-signature.mjs');
        for (const { verifyAgreementCreateAuthorization } of [client, seller]) {
          verifyAgreementCreateAuthorization(confirmations[0], transaction.content.data[1].data, logicalAddress, writer);
        }
      }
    } finally { await session.close(); journal.close(); owner.close(); }
  }, quiet);
});

test('rig enrollment sends the versioned request and verifies a synthetic signed answer against the captured block', async t => {
  const { dir, options, endpoint, attestation, answerEnrollment } = await replay(t);
  const { openBuyerEnrollment } = await import('@kynesyslabs/dacs-client');
  const { BUYER_HOST_TRANSPORT_AUTHORITY } = await import('../../packages/dacs-client/src/host/buyer-host-inputs.mjs');
  const { makeEnrollment } = await import('../../scripts/rig/make-enrollment.mjs');
  const { readSellerEnrollment } = await import('../../scripts/testnet-buy/buyer.mjs');
  const claim = 'did:demos:agent:' + '1'.repeat(64), participantClaim = 'did:demos:agent:' + '2'.repeat(64);
  const file = join(dir, 'seller-enrollment.json');
  await makeEnrollment({ file: options.out, claim, out: file }, quiet);
  await withRigProfile(options.out, async rig => {
    const listingPin = { listingId: 'rig-listing', version: 1, contentHash: 'a'.repeat(64) };
    const trustedNode = { chainIdentity: rig.chain.genesisHash, publicKey: rig.enrollmentAttestationKey };
    const input = { endpoint, transportAuthority: BUYER_HOST_TRANSPORT_AUTHORITY, claim, listingPin, trustedNode };
    await assert.rejects(openBuyerEnrollment({ ...input, endpoint: endpoint + 'elsewhere' }), { code: 'transport_mismatch' });
    const reader = await openBuyerEnrollment(input);
    t.after(() => reader.close());
    const rejected = replies.find(row => row.message === 'getParticipantEnrollmentProof');
    assert.deepEqual(rejected.data, {});
    assert.equal(JSON.parse(rejected.raw).response.error, 'invalid_enrollment_request');
    const seller = await readSellerEnrollment({ file });
    const entry = { ...seller.entriesFor(claim)[0], claim: participantClaim, modules: TESTNET_PROFILE_TP1.tuple };
    const block = replies.find(row => row.message === 'getBlockByNumber' && row.data.blockNumber === 2);
    const blockHash = JSON.parse(block.raw).response.hash;
    let sent;
    answerEnrollment(data => {
      sent = data;
      const { version, ...request } = data;
      const signed = { version, request, chainIdentity: rig.chain.genesisHash, height: 2, blockHash, complete: true, entries: [entry] };
      const signature = sign(null, Buffer.from('dacs-enrollment-answer/v1\n' + canonicalize(signed)), attestation.privateKey).toString('base64url');
      return JSON.stringify({ result: 200, response: { ...signed, signature }, extra: null, require_reply: false });
    });
    const entries = await reader.entriesFor(participantClaim);
    assert.deepEqual(sent, { version: 1, sellerClaim: claim, participantClaim, listingPin, nonce: sent.nonce });
    assert.match(sent.nonce, /^[0-9a-f]{64}$/);
    assert.equal(entries[0].profile.pinVersion, rig.record.pinVersion);
    answerEnrollment(() => rejected.raw);
    await assert.rejects(reader.entriesFor(participantClaim), { code: 'enrollment_unavailable' });
  }, quiet);
});

test('rig signature checks refuse a bare hash, another domain and string-only IDs at signing and receipt verification', async t => {
  const { options } = await replay(t);
  const { readTransactionSignaturePrefix, signsTransactionHash } = await import('../../packages/dacs-client/src/dacs/transaction-signature-domain.mjs');
  const { signatureDomainFromNetworkInfo, transactionSignatureMessage } = await import('../../packages/dacs-seller/src/dacs/signature-domain.mjs');
  const info = JSON.parse(replies.find(row => row.message === 'getNetworkInfo').raw).response;
  const hash = 'a'.repeat(64);
  assert.ok(signsTransactionHash(Buffer.from(hash), hash));
  await withRigProfile(options.out, async rig => {
    const prefix = `demos-tx:v1:${rig.signatureChainId}:`;
    assert.ok(signsTransactionHash(Buffer.from(prefix + hash), hash));
    assert.ok(!signsTransactionHash(Buffer.from(hash), hash));
    assert.ok(!signsTransactionHash(Buffer.from(`demos-tx:v1:${rig.signatureChainId + 1}:${hash}`), hash));
    assert.equal(await readTransactionSignaturePrefix(async () => info, 2), prefix);
    assert.equal(transactionSignatureMessage(signatureDomainFromNetworkInfo(info), hash, 2), prefix + hash);
    for (const other of [{ ...info, chainId: String(info.chainId) }, { ...info, chainId: info.chainId + 1 },
      { ...info, forks: { ...info.forks, signatureDomain: { activated: false } } }]) {
      assert.equal(await readTransactionSignaturePrefix(async () => other, 2), null);
      assert.throws(() => signatureDomainFromNetworkInfo(other), { code: 'signature_domain_unreadable' });
    }
  }, quiet);
  assert.ok(signsTransactionHash(Buffer.from(hash), hash));
});

// The Listing, seller signature and Directory observation use the exact bytes recorded on the rig.
// The replay operator and wallet are ephemeral. No signer from the original rig is available.
test('Recorded rig Listing passes the purchase reader, price, delegated endpoint registration and prepare', async t => {
  const { addressOfFixture, keystoreDir, PASSPHRASE } = await import('../../packages/dacs-client/test/helpers/keystore-world.mjs');
  const { composeTestnetBuyer } = await import('../../scripts/testnet-buy/buyer.mjs');
  const { createRunLatch, validatePurchasePolicy, openPurchasePolicy, assertListingWithinLimit } = await import('../../scripts/testnet-buy/limits.mjs');
  const { makeEnrollment } = await import('../../scripts/rig/make-enrollment.mjs');
  const { OFFLINE_AGREEMENT_MODE } = await import('@kynesyslabs/dacs-client');
  const { directoryListings, nodeReplies } = JSON.parse(await readFile(new URL('live-d-reads.json', import.meta.url)));
  const [summary] = directoryListings.listings;
  const now = t.mock.method(Date, 'now', () => summary.catalogObservedAt + 1000);
  const { dir, options, endpoint, bindAddress } = await replay(t);
  const program = JSON.parse(nodeReplies.find(row => row.message === 'getStorageProgram').raw).response;
  const { listingId, version, seller: { primaryClaim: seller }, publicEndpoint } = summary;
  const selection = { listingId, version, seller };
  const sellerEnrollmentFile = join(dir, 'enrollment.json');
  await makeEnrollment({ file: options.out, claim: seller, out: sellerEnrollmentFile }, quiet);
  const buyerAddress = await addressOfFixture(t), directoryOrigin = options.directoryOrigins[0];
  bindAddress(buyerAddress);
  const fetchImpl = async (input, init) => {
    const { origin, pathname } = new URL(input);
    if (origin === directoryOrigin && pathname === '/api/dacs/listings') return Response.json(directoryListings);
    if (origin === directoryOrigin && pathname.startsWith('/api/dacs/listings/')) return Response.json(program.data);
    assert.equal(origin + '/', endpoint);
    if (pathname === '/storage-program/' + program.storageAddress) return Response.json({ success: true, ...program });
    assert.equal(pathname, '/');
    return fetch(input, init);
  };
  await withRigProfile(options.out, async rig => {
    assert.equal(program.metadata.networkBinding.chainIdentity, rig.chain.genesisHash);
    const policy = validatePurchasePolicy({ use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300000,
      handoffTtlMs: 900000, origin: options.policyOrigins[0] });
    await openPurchasePolicy({ stateDir: dir, mode: 'buy', policy });
    const feeCeilingOs = '18000000000';
    const buyer = await composeTestnetBuyer({ stateDir: dir, mode: 'buy', rpcUrl: endpoint, transportAuthority: 'buyer',
      keystorePath: keystoreDir(t).file(), passphrase: PASSPHRASE, buyerAddress, feeCeilingOs, latch: createRunLatch(),
      approval: { approve: async () => false }, clock: { now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout }, now,
      fetchImpl, directoryOrigin, purchasePolicy: policy, sellerEnrollmentFile, selection });
    try {
      const verified = await buyer.verifier.verify(selection);
      assert.equal(verified.transactable, true, JSON.stringify(verified.checks));
      assert.equal(verified.contentHash, summary.contentHash);
      assert.equal(verified.evidence.chainMode, 'rig-chain-read');
      assert.equal(verified.evidence.chainNetwork, 'rig');
      assert.deepEqual(verified.evidence.networkProfile, rig.stamp);
      const fees = await buyer.readTransactionFees();
      assertListingWithinLimit(verified, feeCeilingOs, fees - 1000000000n);
      buyer.registerVerifiedSeller(verified, { publicOrigin: publicEndpoint });
      const { operation } = await buyer.service.prepare({ ...selection, accountId: buyer.accountId, walletAddress: buyer.walletAddress,
        idempotencyKey: 'rig-replay', protocol: OFFLINE_AGREEMENT_MODE });
      assert.equal(operation.terms.protocol.wireProfile.pinVersion, rig.record.pinVersion);
      const { operationId, token } = buyer.soleRetainedPurchase();
      const begin = await buyer.service.agreementBeginRequest({ operationId, token, address: buyer.walletAddress });
      assert.equal(begin.operation.state.protocol.sessionBegin.scope.seller, seller);
    } finally { await buyer.close(); }
  }, quiet);
});
