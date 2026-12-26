import test from 'node:test';
import assert from 'node:assert/strict';
import { attestationBundleHash, canonicalize, contentHash, decodeDemosAnchorReceiptProof, identityBundleHash, isAnchorReceipt, sha256Hex } from '@kynesyslabs/dacs';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { DEMOS_SR2_FIXTURE_RECEIPT } from '../src/dacs/demos-sr2-adapter.mjs';
import { readbackFixture } from './helpers/sr2-readback-fixture.mjs';
import { buyer, seller } from './helpers/protocol-fixture.mjs';
import { fakeNode, silentStderr } from './helpers/rig-test-fixture.mjs';
import { makeProfile } from '../../../scripts/rig/make-profile.mjs';
import { nodeInclusionAnswer, nodeInclusionForms, unreadableInclusions } from '../../../test/helpers/node-transaction-answer.mjs';
const read = f => f.adapter.read(f.logicalAddress, { expectedWriter: f.expectedWriter });
const TWIN = `stor-${'b'.repeat(40)}`;
// Once listed, the writer also owns a conflicting program at the same logical address.
const twinFixture = () => readbackFixture({ respond: (url, init, state) => {
  if (new URL(url).pathname === `/storage-program/${TWIN}`) return new Response(JSON.stringify({ ...state.native, storageAddress: TWIN }), { headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' } });
} });
const listTwin = f => f.state.rows.push({ programName: f.native.programName, storageAddress: TWIN });

function signArtifact(f, artifact, artifactKind, hash) {
  const op = f.signed.content.data[1];
  op.data = structuredClone(artifact);
  op.metadata = { logicalAddress: f.logicalAddress, contentHash: hash, envelopeHash: sha256Hex(canonicalize(artifact)), ...(artifactKind === undefined ? {} : { artifactKind }) };
  f.signed.hash = sha256Hex(JSON.stringify(f.signed.content));
  f.signed.signature.data = `0x${seller.signBytes(Buffer.from(f.signed.hash)).toString('hex')}`;
  Object.assign(f.tx, structuredClone(f.signed), { status: 'confirmed', blockNumber: 1 });
  f.native.data = structuredClone(artifact); f.native.metadata = structuredClone(op.metadata);
  f.native.createdByTx = f.signed.hash; f.native.interactionTxs = [f.signed.hash];
  f.block.content.ordered_transactions = [f.signed.hash];
}
const payload = { report: 'TEST full payload', signature: 'TEST payload member', signatures: ['TEST payload member'] };
for (const [kind, artifact, hash] of [
  ['Deliverable', payload, sha256Hex(canonicalize(payload))],
  [undefined, payload, sha256Hex(canonicalize(payload))],
  ['Listing', { report: 'TEST signed artifact', signature: 'TEST signature' }, contentHash({ report: 'TEST signed artifact' })],
  ['Agreement', { report: 'TEST signed artifact', signatures: ['TEST signature'] }, contentHash({ report: 'TEST signed artifact' })],
  ['IdentityBundle', { claims: [], presentation: { signature: 'TEST presentation' } }, identityBundleHash({ claims: [] })],
  ...['AttestationBundle', 'FaultAttestationBundle', 'EvidenceBoundFaultAttestationBundle'].map(kind => [kind,
    { report: 'TEST bundle', signatures: ['TEST signature'], anchoredByRole: { buyer: 'TEST anchor' } }, attestationBundleHash({ report: 'TEST bundle' })]),
]) {
  test(`read accepts the artifact-specific digest for ${kind ?? 'raw JSON'}`, async () => {
    const f = readbackFixture(); signArtifact(f, artifact, kind, hash);
    const result = await read(f);
    assert.deepEqual(result.artifact, artifact); assert.equal(result.receipt.contentHash, hash);
    assert.equal((await f.adapter.recheck(result.receipt, { expectedWriter: f.expectedWriter })).status, 'present');
  });
  test(`read refuses a validly signed false artifact digest for ${kind ?? 'raw JSON'}`, async () => {
    const f = readbackFixture(); signArtifact(f, artifact, kind, 'b'.repeat(64));
    await assert.rejects(read(f), error => error.code === 'invalid' && /artifact content hash/.test(error.message));
  });
}
test('Deliverable digest retains signature-named payload fields', async () => {
  const f = readbackFixture(); signArtifact(f, payload, 'Deliverable', contentHash(payload));
  await assert.rejects(read(f), error => error.code === 'invalid' && /artifact content hash/.test(error.message));
});

test('authenticates signed CREATE and freshly rechecks across a journal restart', async () => {
  const f = readbackFixture(), result = await read(f);
  assert.equal(result.status, 'present'); assert.deepEqual(result.artifact, f.artifact);
  assert.equal((await f.adapter.recheck(result.receipt, { expectedWriter: f.expectedWriter })).status, 'present');
  const restarted = readbackFixture({ journal: f.journal });
  assert.equal((await read(restarted)).receipt.transactionRef.value, result.receipt.transactionRef.value);
});
const signOver = (f, message) => {
  f.signed.signature.data = `0x${seller.signBytes(Buffer.from(message)).toString('hex')}`;
  Object.assign(f.tx, structuredClone(f.signed), { status: 'confirmed', blockNumber: 1 });
};
const activeFork = (chainId, activationHeight = 0) => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } }, chainId });
const refusedAuthorization = error => error.code === 'invalid' && /exact writer authorization/.test(error.message);
const undecidedInWindow = error => error.code === 'indeterminate' && /^a signature over the hash alone in a block of the activation window cannot be decided from here$/.test(error.message);
const asksNetworkInfo = init => JSON.parse(init.body ?? '{}').params?.[0]?.message === 'getNetworkInfo';
test('readback under an inactive signature-domain fork accepts the bare hash and refuses the chain-bound signature', async () => {
  const bare = readbackFixture();
  signOver(bare, bare.signed.hash);
  assert.equal((await read(bare)).status, 'present');
  const bound = readbackFixture();
  signOver(bound, `demos-tx:v1:7:${bound.signed.hash}`);
  await assert.rejects(read(bound), refusedAuthorization);
});
test('readback under an active signature-domain fork accepts the chain-bound signature and refuses the bare hash', async () => {
  const bound = readbackFixture({ networkInfo: activeFork(7) });
  signOver(bound, `demos-tx:v1:7:${bound.signed.hash}`);
  assert.equal((await read(bound)).status, 'present');
  const bare = readbackFixture({ networkInfo: activeFork(7) });
  signOver(bare, bare.signed.hash);
  await assert.rejects(read(bare), refusedAuthorization);
});
test('readback refuses a signature over another message than the one the node fork selects', async () => {
  for (const message of [f => `demos-tx:v1:8:${f.signed.hash}`, f => `demos-tx:v2:7:${f.signed.hash}`, f => `demos-tx:v1:7:7:${f.signed.hash}`, f => `demos-tx:v1:7:${f.signed.hash}\n`]) {
    const f = readbackFixture({ networkInfo: activeFork(7) });
    signOver(f, message(f));
    await assert.rejects(read(f), refusedAuthorization);
  }
});
test('readback follows the node answer on each read, so a fork that activates later is seen', async () => {
  const f = readbackFixture();
  assert.equal((await read(f)).status, 'present');
  f.state.networkInfo = activeFork(7, 1);
  await assert.rejects(read(f), undecidedInWindow);
});
test('readback of a transaction included before the fork activated still accepts the bare hash, and one from the activation height on needs the chain-bound signature', async () => {
  // signOver puts the transaction in block 1.
  const early = readbackFixture({ networkInfo: activeFork(7, 100) });
  signOver(early, early.signed.hash);
  assert.equal((await read(early)).status, 'present', 'block 1, fork active from block 100');
  const earlyBound = readbackFixture({ networkInfo: activeFork(7, 100) });
  signOver(earlyBound, `demos-tx:v1:7:${earlyBound.signed.hash}`);
  await assert.rejects(read(earlyBound), refusedAuthorization);
  const late = readbackFixture({ networkInfo: activeFork(7, 1) });
  signOver(late, late.signed.hash);
  await assert.rejects(read(late), undecidedInWindow);
  const lateBound = readbackFixture({ networkInfo: activeFork(7, 1) });
  signOver(lateBound, `demos-tx:v1:7:${lateBound.signed.hash}`);
  assert.equal((await read(lateBound)).status, 'present', 'block 1, fork active from block 1');
});
// The activation window runs from the activation height A to A+50, both included.
for (const [name, block, bareVerdict] of [['the block before A', 99, 'present'], ['A', 100, undecidedInWindow], ['A+49', 149, undecidedInWindow], ['A+50', 150, undecidedInWindow], ['A+51', 151, refusedAuthorization]]) {
  test(`readback of a transaction included at ${name} ${bareVerdict === 'present' ? 'accepts' : bareVerdict === undecidedInWindow ? 'leaves undecided' : 'refuses'} a signature over the bare hash`, async () => {
    const included = message => {
      const f = readbackFixture({ networkInfo: activeFork(7, 100) });
      signOver(f, message(f.signed.hash));
      f.tx.blockNumber = f.block.number = block;
      return f;
    };
    const bare = included(hash => hash), bound = included(hash => `demos-tx:v1:7:${hash}`), other = included(hash => `demos-tx:v1:8:${hash}`);
    if (bareVerdict === 'present') assert.equal((await read(bare)).status, 'present');
    else await assert.rejects(read(bare), bareVerdict);
    if (block < 100) await assert.rejects(read(bound), refusedAuthorization);
    else assert.equal((await read(bound)).status, 'present');
    await assert.rejects(read(other), refusedAuthorization, 'a signature over another message is refused in every block');
  });
}
test('under a selected network profile, readback leaves a bare signature undecided across A to A+50 and refuses it at A-1 and A+51', async (t) => {
  const node = await fakeNode(t, {}, { generate: false });
  node.info.forks.signatureDomain.activationHeight = 100;
  await makeProfile(node.options);
  await withRigProfile(node.options.out, async () => {
    const statusEnvelope = (_url, init, state) => {
      if (init?.body && JSON.parse(init.body).params?.[0]?.message === 'getTransactionStatus') {
        return new Response(JSON.stringify({ result: 200, response: nodeInclusionAnswer(state.tx), require_reply: false, extra: '' }), { headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' } });
      }
    };
    for (const [name, block, bareVerdict] of [['A-1', 99, refusedAuthorization], ['A', 100, undecidedInWindow], ['A+49', 149, undecidedInWindow], ['A+50', 150, undecidedInWindow], ['A+51', 151, refusedAuthorization]]) {
      const included = message => {
        const f = readbackFixture({ networkInfo: activeFork(7, 100), respond: statusEnvelope });
        signOver(f, message(f.signed.hash));
        f.tx.blockNumber = f.block.number = block;
        return f;
      };
      const bare = included(hash => hash), bound = included(hash => `demos-tx:v1:7:${hash}`), other = included(hash => `demos-tx:v1:8:${hash}`);
      await assert.rejects(read(bare), bareVerdict, `${name}: bare`);
      if (block < 100) await assert.rejects(read(bound), refusedAuthorization, `${name}: bound`);
      else assert.equal((await read(bound)).status, 'present', `${name}: bound`);
      await assert.rejects(read(other), refusedAuthorization, `${name}: other chain`);
    }
  }, silentStderr());
});
test('readback verifies nothing when the node network answer is malformed or has an unsafe chain id', async () => {
  for (const networkInfo of [null, {}, { forks: {} }, activeFork(null), activeFork(-1), activeFork(2 ** 53), activeFork('7'), { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } }, chainId: 7 }, activeFork(7, null), activeFork(7, -1), activeFork(7, '0'), { forks: { osDenomination: { activated: true }, signatureDomain: { activated: 'yes' } } }]) {
    const f = readbackFixture({ networkInfo });
    await assert.rejects(read(f), error => error.code === 'indeterminate' && /getNetworkInfo|NUMBER-OUTSIDE/.test(error.message), JSON.stringify(networkInfo));
  }
});
test('readback verifies nothing when the node network answer cannot be read', async () => {
  const unreachable = readbackFixture({ respond: async (url, init) => { if (asksNetworkInfo(init)) throw new Error('TEST node unreachable'); } });
  await assert.rejects(read(unreachable), error => error.code === 'indeterminate');
  const refused = readbackFixture({ respond: async (url, init) => { if (asksNetworkInfo(init)) return new Response('TEST refused', { status: 500, headers: { 'x-dacs-simulation': 'fixture' } }); } });
  await assert.rejects(read(refused), error => error.code === 'indeterminate');
});
test('an adapter made with a caller-supplied signature chain id is refused', () => {
  for (const signatureChainId of ['7', '', 7, null]) assert.throws(() => readbackFixture({ adapter: { signatureChainId } }), { name: 'TypeError', message: /getNetworkInfo/ }, String(signatureChainId));
});
test('an empty name index cannot prove authenticated absence', async () => {
  const f = readbackFixture(); f.state.rows = [];
  await assert.rejects(read(f), error => error.code === 'indeterminate');
});
test('a known signed native address survives stale index visibility', async () => {
  const f = readbackFixture(); f.state.rows = [];
  const result = await f.adapter.read(f.logicalAddress, { expectedWriter: f.expectedWriter, signedProjection: f.signed });
  assert.equal(result.status, 'present'); assert(f.calls.some(c => c.path.startsWith('/storage-program/')));
});
test('receipt recheck survives index disappearance through its known native address', async () => {
  const f = readbackFixture(), result = await read(f); f.state.rows = [];
  assert.equal((await f.adapter.recheck(result.receipt, { expectedWriter: f.expectedWriter })).status, 'present');
});
for (const [label, supplied] of [
  ['signed projection', f => ({ signedProjection: f.signed })], ['native address', f => ({ nativeAddress: f.native.storageAddress })],
]) test(`a supplied ${label} still refuses multiple owned programs`, async () => {
  const f = twinFixture(); listTwin(f);
  await assert.rejects(f.adapter.read(f.logicalAddress, { expectedWriter: f.expectedWriter, ...supplied(f) }), /multiple programs/);
});
test('recheck refuses a receipt once the writer owns a conflicting program', async () => {
  const f = twinFixture(), { receipt } = await read(f); listTwin(f);
  await assert.rejects(f.adapter.recheck(receipt, { expectedWriter: f.expectedWriter }), /multiple programs/);
});
test('a simulated fixture receipt names itself and never claims Demos finality', async () => {
  const { receipt } = await read(readbackFixture());
  assert.equal(isAnchorReceipt(receipt), true);
  assert.deepEqual({ substrate: receipt.substrate, finalityProfile: receipt.finalityProfile, state: receipt.state, evidenceKind: receipt.evidence.kind }, DEMOS_SR2_FIXTURE_RECEIPT);
  assert.throws(() => decodeDemosAnchorReceiptProof(receipt), /Demos write evidence/);
});
for (const [label, mutate] of [
  ['content hash', r => { r.contentHash = 'b'.repeat(64); }], ['nonce', r => { r.nonce = '2'; }],
  ['writer', r => { r.writer = buyer.claim; }], ['native address', r => { r.nativeAddress = `stor-${'b'.repeat(40)}`; }],
  ['transaction', r => { r.transactionRef.value = 'b'.repeat(64); }],
  ['substrate to demos', r => { r.substrate = 'demos'; }], ['profile to Demos finality', r => { r.finalityProfile = 'demos-bft-confirmed-native-read'; }],
  ['state to finalized', r => { r.state = 'finalized'; }], ['proof kind to Demos', r => { r.evidence.kind = 'demos-bft-write-proof-v1'; }],
]) test(`recheck refuses changed receipt ${label}`, async () => {
  const f = readbackFixture(), { receipt } = await read(f); mutate(receipt);
  await assert.rejects(f.adapter.recheck(receipt, { expectedWriter: f.expectedWriter }));
});
test('recheck authenticates the current block and detects a reorg', async () => {
  const f = readbackFixture(), { receipt } = await read(f); f.block.hash = 'b'.repeat(64);
  await assert.rejects(f.adapter.recheck(receipt, { expectedWriter: f.expectedWriter }));
});
for (const [label, mutate] of [
  ['signature', f => { f.tx.signature.data = `0x${'00'.repeat(64)}`; }],
  ['data', f => { f.native.data.report = 'changed'; }], ['metadata', f => { f.native.metadata.contentHash = 'b'.repeat(64); }],
  ['owner', f => { f.native.owner = buyer.address; }], ['provenance', f => { f.native.createdByTx = 'b'.repeat(64); }],
  ['inclusion', f => { f.tx.status = 'pending'; }],
]) test(`read refuses unauthenticated ${label}`, async () => { const f = readbackFixture(); mutate(f); await assert.rejects(read(f)); });
const RESULT_PENDING = { code: 'indeterminate', message: 'the result of the including block is not recorded yet' };
const inBlock1 = nodeInclusionForms(1);
// The verdict on `receipt`, with the reason of an open one.
async function verdictOf(f, receipt) {
  let reason;
  const verdict = await f.adapter.verifyReceipt({ receipt, logicalAddress: f.logicalAddress, artifact: f.artifact, artifactKind: 'Deliverable', expectedWriter: f.expectedWriter }, { onIndeterminate: error => { reason = error.message; } });
  return reason === undefined ? verdict : `${verdict}: ${reason}`;
}
test('a record waits until the next block has recorded the result of its block, also after a restart', async () => {
  const f = readbackFixture(), { receipt } = await read(f);
  f.state.status = inBlock1.pending;
  await assert.rejects(read(f), RESULT_PENDING);
  await assert.rejects(f.adapter.recheck(receipt, { expectedWriter: f.expectedWriter }), RESULT_PENDING);
  assert.equal(await verdictOf(f, receipt), `indeterminate: ${RESULT_PENDING.message}`);
  const restarted = readbackFixture({ journal: f.journal });
  restarted.state.status = inBlock1.pending;
  await assert.rejects(read(restarted), RESULT_PENDING);
  restarted.state.status = inBlock1.committed;
  assert.deepEqual((await read(restarted)).artifact, f.artifact);
  assert.equal(await verdictOf(restarted, receipt), 'valid');
});
for (const [label, status] of Object.entries({
  'the result is pending': inBlock1.pending,
  'the result names another block': nodeInclusionAnswer({ blockNumber: 1 }, { resultCommittedInBlock: 3, checkedThroughBlock: 3 }),
  'the inclusion moves to another block': nodeInclusionForms(2).committed,
  'the result is unreadable': nodeInclusionAnswer({ blockNumber: 1 }, { resultCommittedInBlock: '2' }),
})) {
  test(`a record stays undecided when ${label} after reading the including block`, async () => {
    let afterBlock = inBlock1.committed;
    const f = readbackFixture({ respond(_url, init, state) {
      const call = init.body && JSON.parse(init.body).params[0];
      if (call?.message === 'getTxByHash') state.status = inBlock1.committed;
      if (call?.message === 'getBlockByNumber' && call.data.blockNumber === 1) state.status = afterBlock;
    } });
    const { receipt } = await read(f);
    afterBlock = status;
    await assert.rejects(read(f), { code: 'indeterminate' });
    await assert.rejects(f.adapter.recheck(receipt, { expectedWriter: f.expectedWriter }), { code: 'indeterminate' });
    assert.match(await verdictOf(f, receipt), /^indeterminate:/);
    afterBlock = inBlock1.committed;
    assert.equal(await verdictOf(f, receipt), 'valid');
  });
}
test('a record whose block disappears after a first reading is open again, never refused, and counts in the block that includes it next', async () => {
  const f = readbackFixture(), { receipt } = await read(f), { tx, block } = f.state;
  f.state.block = null;
  await assert.rejects(read(f), { code: 'indeterminate', message: 'the including block cannot be read' });
  assert.equal(await verdictOf(f, receipt), 'indeterminate: the including block cannot be read');
  Object.assign(f.state, { tx: null, status: { state: 'unknown' } });
  assert.equal(await verdictOf(f, receipt), 'indeterminate: transaction inclusion is not established');
  Object.assign(f.state, { tx: { ...tx, blockNumber: 3 }, block: { ...block, number: 3 }, status: nodeInclusionForms(3).pending });
  await assert.rejects(read(f), RESULT_PENDING);
  f.state.status = nodeInclusionForms(3).committed;
  assert.equal((await read(f)).receipt.blockRef.height, '3');
});
test('a record is not established by a transaction status whose block numbers do not fit', async () => {
  const f = readbackFixture(), { receipt } = await read(f), message = 'the transaction status does not establish its inclusion';
  for (const [label, status] of Object.entries({ ...unreadableInclusions(1), 'another including block': nodeInclusionAnswer({ blockNumber: 2 }) })) {
    f.state.status = status;
    await assert.rejects(read(f), { code: 'indeterminate', message }, label);
    assert.equal(await verdictOf(f, receipt), `indeterminate: ${message}`, label);
  }
});
test('a record counts at its inclusion on a node that does not report the recorded result', async () => {
  const f = readbackFixture();
  for (const status of inBlock1.withoutResult) {
    f.state.status = status;
    assert.equal(await verdictOf(f, (await read(f)).receipt), 'valid', JSON.stringify(status));
  }
});
test('original signed projection authenticates permitted executed integer normalization', async () => {
  const f = readbackFixture(); f.tx.content.nonce = '1'; f.tx.content.amount = '0'; f.tx.content.timestamp = String(f.tx.content.timestamp);
  assert.equal((await f.adapter.read(f.logicalAddress, { expectedWriter: f.expectedWriter, signedProjection: f.signed })).status, 'present');
});
test('distinct candidate discovery is capped before sequential native fanout', async () => {
  const f = readbackFixture(); f.state.rows = Array.from({ length: 50 }, (_, i) => ({ programName: f.native.programName, storageAddress: `stor-${i.toString(16).padStart(40, '0')}` }));
  await assert.rejects(read(f), /candidate/); assert.equal(f.calls.filter(c => c.path.startsWith('/storage-program/')).length, 0);
});
test('multiple owned native programs remain ambiguous', async () => {
  const f = twinFixture(); listTwin(f);
  await assert.rejects(read(f), /multiple programs/);
});
test('a full page followed by the same program never establishes bounded completeness', async () => {
  const f = readbackFixture(); f.state.rows = Array(50).fill(f.state.rows[0]); await assert.rejects(read(f), /pagination/);
});
for (const status of [403, 404]) test(`HTTP ${status} remains distinguishable with its cause`, async () => {
  const f = readbackFixture({ respond: () => new Response('TEST refused', { status, headers: { 'x-dacs-simulation': 'fixture' } }) });
  await assert.rejects(read(f), error => error.code === 'indeterminate' && error.status === status && error.cause?.status === status && error.message.includes(status === 404 ? 'not found' : String(status)));
});
test('transport timeout retains the original nested cause', async () => {
  const cause = new DOMException('TEST timeout', 'TimeoutError');
  const f = readbackFixture({ respond: () => { throw cause; } });
  await assert.rejects(read(f), error => error.code === 'indeterminate' && error.cause?.cause === cause && /timed out/i.test(error.message));
});
test('one aggregate deadline aborts a reader that ignores per-request deadlines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = readbackFixture({ respond: () => new Promise(() => {}) });
  const work = assert.rejects(read(f), error => error.code === 'indeterminate' && error.cause?.name === 'TimeoutError');
  t.mock.timers.tick(10001); await work;
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].init.signal.aborted, true);
});
